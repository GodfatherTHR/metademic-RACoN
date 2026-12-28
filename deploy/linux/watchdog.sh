#!/usr/bin/env bash
# Restart RACoN containers that stopped or turned unhealthy, and reconcile the compose
# stack if a container is missing. Runs from racon-watchdog.timer every two minutes.
set -uo pipefail

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
SITE_PORT=""
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.linux.yml)
CONTAINERS=(racn-postgres racn-coordinator racn-model-registry racn-llama racon-site)

cd "$APP_DIR" 2>/dev/null || exit 0
docker info >/dev/null 2>&1 || exit 0

if [ -f .env ]; then
    SITE_PORT="$(sed -n 's/^[[:space:]]*RACON_SITE_PORT[[:space:]]*=[[:space:]]*//p' .env \
        | tail -n 1 | tr -d '\r')"
fi
SITE_PORT="${SITE_PORT:-80}"

check_http() {
    local url="$1"
    local attempts="${2:-3}"
    local timeout="${3:-10}"
    local delay="${4:-2}"
    local attempt
    for ((attempt = 1; attempt <= attempts; attempt++)); do
        if curl -fsS --max-time "$timeout" "$url" >/dev/null 2>&1; then
            return 0
        fi
        if (( attempt < attempts )); then
            sleep "$delay"
        fi
    done
    return 1
}

missing=0
just_reconciled=0
coordinator_restarted=0

for container in "${CONTAINERS[@]}"; do
    state="$(docker inspect -f '{{.State.Status}}' "$container" 2>/dev/null || echo missing)"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || echo none)"

    if [ "$state" != "running" ]; then
        logger -t racon-watchdog "container ${container} is ${state}; reconciling the stack"
        missing=1
        continue
    fi

    # The coordinator gets extra verification below so a single slow health probe under
    # host load never triggers a restart loop.
    if [ "$container" = "racn-coordinator" ]; then
        continue
    fi

    if [ "$health" = "unhealthy" ]; then
        logger -t racon-watchdog "container ${container} is unhealthy; restarting it"
        docker restart "$container" >/dev/null 2>&1 || true
    fi
done

if [ "$missing" -eq 1 ]; then
    "${COMPOSE[@]}" up -d --remove-orphans >/dev/null 2>&1 || \
        logger -t racon-watchdog "compose up failed"
    just_reconciled=1
fi

if [ "$just_reconciled" -eq 0 ]; then
    coord_state="$(docker inspect -f '{{.State.Status}}' racn-coordinator 2>/dev/null || echo missing)"
    coord_health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' racn-coordinator 2>/dev/null || echo none)"
    if [ "$coord_state" = "running" ]; then
        case "$coord_health" in
            healthy)
                # Docker's own probe (10s interval, 6 retries) is already green.
                coordinator_restarted=0
                ;;
            starting)
                # Still inside the 20s start period; do not penalise a fresh start.
                :
                ;;
            *)
                # Unhealthy or no container healthcheck: require three failed HTTP probes
                # (~30s) before restarting, so short load spikes do not cause an outage.
                if ! check_http "http://127.0.0.1:8765/health" 3 10 2; then
                    if [ "$coord_health" = "unhealthy" ] || [ "$coord_health" = "none" ]; then
                        logger -t racon-watchdog "coordinator HTTP health check failed 3 times (container health=${coord_health}); restarting racn-coordinator"
                        docker restart racn-coordinator >/dev/null 2>&1 || true
                        coordinator_restarted=1
                    fi
                fi
                ;;
        esac
    else
        logger -t racon-watchdog "coordinator is ${coord_state}; reconciling the stack"
        "${COMPOSE[@]}" up -d --remove-orphans >/dev/null 2>&1 || \
            logger -t racon-watchdog "compose up failed"
        coordinator_restarted=1
    fi
fi

if [ "$coordinator_restarted" -eq 0 ] && ! check_http "http://127.0.0.1:${SITE_PORT}/" 3 8 1; then
    logger -t racon-watchdog "website health check failed 3 times on port ${SITE_PORT}; restarting racon-site"
    docker restart racon-site >/dev/null 2>&1 || true
fi
