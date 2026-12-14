#!/usr/bin/env bash
# Restart RACoN containers that stopped or turned unhealthy, and reconcile the compose
# stack if a container is missing. Runs from racon-watchdog.timer every two minutes.
set -uo pipefail

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
SITE_PORT=""
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.linux.yml)
CONTAINERS=(racn-postgres racn-coordinator racn-webapp racn-model-registry racn-llama racon-site)

cd "$APP_DIR" 2>/dev/null || exit 0
docker info >/dev/null 2>&1 || exit 0

if [ -f .env ]; then
    SITE_PORT="$(sed -n 's/^[[:space:]]*RACON_SITE_PORT[[:space:]]*=[[:space:]]*//p' .env \
        | tail -n 1 | tr -d '\r')"
fi
SITE_PORT="${SITE_PORT:-80}"

missing=0
for container in "${CONTAINERS[@]}"; do
    state="$(docker inspect -f '{{.State.Status}}' "$container" 2>/dev/null || echo missing)"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || echo none)"

    if [ "$state" != "running" ]; then
        logger -t racon-watchdog "container ${container} is ${state}; reconciling the stack"
        missing=1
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
fi

if ! curl -fsS --max-time 8 http://127.0.0.1:8765/health >/dev/null 2>&1; then
    logger -t racon-watchdog "coordinator health check failed; restarting racn-coordinator"
    docker restart racn-coordinator >/dev/null 2>&1 || true
fi

if ! curl -fsS --max-time 8 "http://127.0.0.1:${SITE_PORT}/" >/dev/null 2>&1; then
    logger -t racon-watchdog "website health check failed on port ${SITE_PORT}; restarting racon-site"
    docker restart racon-site >/dev/null 2>&1 || true
fi
