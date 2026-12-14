#!/usr/bin/env bash
# Show the RACoN stack state, health and access URLs.
set -uo pipefail

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
cd "$APP_DIR" 2>/dev/null || { echo "RACoN is not installed at $APP_DIR" >&2; exit 1; }
unset AUTH_TOKEN RACON_CLIENT_TOKEN POSTGRES_PASSWORD POSTGRES_USER POSTGRES_DB \
    RACON_DOWNLOADS_DIR RACON_SITE_PORT COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES \
    2>/dev/null || true

read_env() {
    local key="$1"
    [ -f .env ] || return 0
    sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" .env \
        | tail -n 1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

if ! docker info >/dev/null 2>&1; then
    echo "Cannot reach the Docker daemon." >&2
    echo "Run this script with sudo, or log out and back in after the docker group change." >&2
    exit 2
fi

SITE_PORT="$(read_env RACON_SITE_PORT)"
SITE_PORT="${SITE_PORT:-80}"

echo "RACoN stack"
echo "==========="
docker compose -f docker-compose.yml -f docker-compose.linux.yml ps

echo
echo "Health"
echo "------"
for container in racn-postgres racn-coordinator racn-webapp racn-model-registry racn-llama racon-site; do
    state="$(docker inspect -f '{{.State.Status}}' "$container" 2>/dev/null || echo missing)"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || echo none)"
    printf '  %-22s %-10s %s\n' "$container" "$state" "$health"
done

echo
echo "Endpoints"
echo "---------"
coordinator="$(curl -fsS --max-time 5 http://127.0.0.1:8765/health 2>/dev/null || true)"
if [ -n "$coordinator" ]; then
    echo "  coordinator          $coordinator"
else
    echo "  coordinator          unreachable"
fi
site_code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${SITE_PORT}/" 2>/dev/null || true)"
echo "  website              http://127.0.0.1:${SITE_PORT}/  (HTTP ${site_code:-000})"

primary_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
primary_ip="${primary_ip:-127.0.0.1}"
ts_ip="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"

echo
echo "Access"
echo "------"
echo "  Website       http://${primary_ip}:${SITE_PORT}/"
echo "  Desktop UI    http://${primary_ip}:3000/"
echo "  Admin         http://${primary_ip}:8765/admin"
echo "  API           http://${primary_ip}:8765/v1"
if [ -n "$ts_ip" ]; then
    echo "  Tailnet UI    http://${ts_ip}:3000/"
    echo "  Tailnet API   http://${ts_ip}:8765/v1"
fi
echo "  Public site   https://racon.metademic.org"
echo
echo "Tokens are in ${APP_DIR}/CREDENTIALS.txt (run: sudo cat ${APP_DIR}/CREDENTIALS.txt)"
echo "Logs:   docker compose -f docker-compose.yml -f docker-compose.linux.yml logs -f"
echo "Unit:   systemctl status racon-stack.service"
echo "Timer:  systemctl list-timers racon-watchdog.timer"
