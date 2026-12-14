#!/usr/bin/env bash
# Rebuild the RACoN images from the source in /opt/racon and restart the stack.
#
# Usage:
#   sudo bash update.sh            rebuild from current source
#   sudo bash update.sh --pull     rebuild and pull newer base images
#   sudo bash update.sh --no-verify
set -Eeuo pipefail

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
PULL=0
VERIFY=1

while [ $# -gt 0 ]; do
    case "$1" in
        --pull) PULL=1; shift ;;
        --no-verify) VERIFY=0; shift ;;
        -h|--help)
            echo "Usage: sudo bash update.sh [--pull] [--no-verify]"
            exit 0
            ;;
        *) echo "Unknown option: $1" >&2; exit 2 ;;
    esac
done

cd "$APP_DIR" || { echo "RACoN is not installed at $APP_DIR" >&2; exit 1; }
unset AUTH_TOKEN RACON_CLIENT_TOKEN POSTGRES_PASSWORD POSTGRES_USER POSTGRES_DB \
    RACON_DOWNLOADS_DIR RACON_SITE_PORT COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES \
    2>/dev/null || true
docker info >/dev/null 2>&1 || { echo "Cannot reach the Docker daemon" >&2; exit 2; }

if [ "$PULL" -eq 1 ]; then
    docker compose -f docker-compose.yml -f docker-compose.linux.yml build --pull
else
    docker compose -f docker-compose.yml -f docker-compose.linux.yml build
fi

docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d --remove-orphans

echo "Waiting for the coordinator health check"
for _ in $(seq 1 60); do
    if curl -fsS --max-time 5 http://127.0.0.1:8765/health >/dev/null 2>&1; then
        break
    fi
    sleep 3
done

if [ "$VERIFY" -eq 1 ] && [ -f deploy/linux/verify.sh ]; then
    bash deploy/linux/verify.sh
fi
