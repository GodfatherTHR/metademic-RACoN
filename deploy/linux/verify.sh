#!/usr/bin/env bash
# Verify the running RACoN stack with real HTTP requests and container checks.
# Exit code 0 means every required check passed.
set -uo pipefail

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
cd "$APP_DIR" 2>/dev/null || { echo "RACoN is not installed at $APP_DIR" >&2; exit 1; }

read_env() {
    local key="$1"
    [ -f .env ] || return 0
    sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" .env \
        | tail -n 1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

PASS=0
FAIL=0

check() {
    local name="$1" expected="$2" actual="$3"
    if [ "$actual" = "$expected" ]; then
        printf '  PASS  %-46s %s\n' "$name" "$actual"
        PASS=$((PASS + 1))
    else
        printf '  FAIL  %-46s expected %s, got %s\n' "$name" "$expected" "$actual"
        FAIL=$((FAIL + 1))
    fi
}

http() {
    local url="$1"
    shift
    local out
    out="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$@" "$url" 2>/dev/null || true)"
    echo "${out:-000}"
}

code() {
    local path="$1"
    shift
    http "http://127.0.0.1:8765${path}" "$@"
}

if ! docker info >/dev/null 2>&1; then
    echo "Cannot reach the Docker daemon. Run with sudo or join the docker group." >&2
    exit 2
fi

ADMIN_TOKEN="$(read_env AUTH_TOKEN)"
CLIENT_TOKEN="$(read_env RACON_CLIENT_TOKEN)"
SITE_PORT="$(read_env RACON_SITE_PORT)"
SITE_PORT="${SITE_PORT:-80}"

echo "RACoN verification"
echo "=================="
echo
echo "Containers"
echo "----------"
for container in racn-postgres racn-coordinator racn-model-registry racon-site; do
    state="$(docker inspect -f '{{.State.Status}}' "$container" 2>/dev/null || echo missing)"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || echo none)"
    check "$container state" "running" "$state"
    if [ "$health" != "none" ]; then
        check "$container health" "healthy" "$health"
    fi
done
if docker inspect racn-llama >/dev/null 2>&1; then
    state="$(docker inspect -f '{{.State.Status}}' racn-llama 2>/dev/null || echo missing)"
    check "racn-llama state" "running" "$state"
fi

echo
echo "HTTP"
echo "----"
check "coordinator /health" "200" "$(http http://127.0.0.1:8765/health)"
check "worker /worker/health" "200" "$(http http://127.0.0.1:8765/worker/health)"
check "public world map" "200" "$(http http://127.0.0.1:8765/api/v1/public/world-map)"
check "admin page" "200" "$(http http://127.0.0.1:8765/admin)"
check "DemicDB page" "200" "$(http http://127.0.0.1:8765/demicdb)"
check "website /" "200" "$(http "http://127.0.0.1:${SITE_PORT}/")"
if curl -sS --max-time 10 "http://127.0.0.1:${SITE_PORT}/" 2>/dev/null | grep -q 'id="voice"'; then
    check "website voice setup section" "present" "present"
else
    check "website voice setup section" "present" "missing"
fi
check "website /health (proxy)" "200" "$(http "http://127.0.0.1:${SITE_PORT}/health")"
check "website /downloads/manifest.json" "200" "$(http "http://127.0.0.1:${SITE_PORT}/downloads/manifest.json")"
check "web chat /chat/api/health" "200" "$(http http://172.17.0.1:8080/chat/api/health)"
check "web chat RAG page" "200" "$(http http://172.17.0.1:8080/chat/rag)"
check "web chat voice status" "200" "$(http http://172.17.0.1:8080/chat/api/voice/status)"
chat_network="$(curl -sS --max-time 10 http://172.17.0.1:8080/chat/api/network 2>/dev/null || true)"
if printf '%s' "$chat_network" | grep -Eq '"reachable"[[:space:]]*:[[:space:]]*true'; then
    check "chat coordinator reachable" "true" "true"
else
    check "chat coordinator reachable" "true" "false"
fi
check "model registry /health" "200" "$(http http://127.0.0.1:8001/health)"

echo
echo "Host services"
echo "-------------"
if command -v systemctl >/dev/null 2>&1; then
    check "racon-chat.service active" "active" "$(systemctl is-active racon-chat.service 2>/dev/null || true)"
    check "cloudflared.service active" "active" "$(systemctl is-active cloudflared.service 2>/dev/null || true)"
fi

echo
echo "Authentication"
echo "--------------"
if [ -z "$CLIENT_TOKEN" ] || [ -z "$ADMIN_TOKEN" ]; then
    echo "  FAIL  tokens are missing from $APP_DIR/.env"
    FAIL=$((FAIL + 1))
else
    check "client token /api/v1/status" "200" \
        "$(code /api/v1/status -H "X-RACON-TOKEN: ${CLIENT_TOKEN}")"
    check "client token /v1/models" "200" \
        "$(code /v1/models -H "X-RACON-TOKEN: ${CLIENT_TOKEN}")"
    check "client token /api/v1/network/availability" "200" \
        "$(code /api/v1/network/availability -H "X-RACON-TOKEN: ${CLIENT_TOKEN}")"
    check "client token /api/v1/admin/overview" "403" \
        "$(code /api/v1/admin/overview -H "X-RACON-TOKEN: ${CLIENT_TOKEN}")"
    check "admin token /api/v1/admin/overview" "200" \
        "$(code /api/v1/admin/overview -H "X-RACON-TOKEN: ${ADMIN_TOKEN}")"
    check "no token /api/v1/status" "401" \
        "$(code /api/v1/status)"
fi

echo
echo "Database"
echo "--------"
PGUSER="$(read_env POSTGRES_USER)"
PGDB="$(read_env POSTGRES_DB)"
PGUSER="${PGUSER:-racon}"
PGDB="${PGDB:-racon}"
if docker exec racn-postgres pg_isready -U "$PGUSER" -d "$PGDB" >/dev/null 2>&1; then
    check "postgres pg_isready" "ok" "ok"
else
    check "postgres pg_isready" "ok" "failed"
fi

echo
echo "Public (best-effort)"
echo "-------------------"
for public_url in https://racon.metademic.org/health https://racon.metademic.org/chat/api/health; do
    public_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$public_url" 2>/dev/null || true)"
    if [ "$public_code" = "200" ]; then
        echo "  PASS  ${public_url} 200"
    else
        echo "  WARN  ${public_url} ${public_code:-000} (tunnel may be reconnecting)"
    fi
done

echo
echo "Summary: ${PASS} passed, ${FAIL} failed"
if [ "$FAIL" -ne 0 ]; then
    echo
    echo "Recent coordinator log:"
    docker compose -f docker-compose.yml -f docker-compose.linux.yml logs --tail=30 racn-coordinator 2>/dev/null || true
    exit 1
fi
exit 0
