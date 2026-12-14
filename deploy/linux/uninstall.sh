#!/usr/bin/env bash
# Stop and disable the RACoN server stack.
#
# Usage:
#   sudo bash uninstall.sh            stop the stack, keep /opt/racon and all volumes
#   sudo bash uninstall.sh --purge    also delete /opt/racon, backups and Docker volumes
#
# The USB kit is never touched.
set -Eeuo pipefail

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
PURGE=0
[ "${1:-}" = "--purge" ] && PURGE=1

case "$APP_DIR" in
    /|/opt|/usr|/var|/home) echo "Refusing unsafe APP_DIR: $APP_DIR" >&2; exit 2 ;;
esac

if [ "$PURGE" -eq 1 ]; then
    echo "This deletes $APP_DIR, every RACoN backup and these Docker volumes:"
    echo "  racon_racon-data  racon_racon-models  racon_racon-postgres-data"
    read -r -p "Type DELETE to continue: " answer
    [ "$answer" = "DELETE" ] || { echo "Cancelled"; exit 1; }
fi

echo "Stopping systemd units"
systemctl disable --now racon-stack.service racon-watchdog.timer >/dev/null 2>&1 || true
rm -f /etc/systemd/system/racon-stack.service \
      /etc/systemd/system/racon-watchdog.service \
      /etc/systemd/system/racon-watchdog.timer
systemctl daemon-reload >/dev/null 2>&1 || true

unset AUTH_TOKEN RACON_CLIENT_TOKEN POSTGRES_PASSWORD POSTGRES_USER POSTGRES_DB \
    RACON_DOWNLOADS_DIR RACON_SITE_PORT COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES \
    2>/dev/null || true

if [ -f "$APP_DIR/docker-compose.yml" ]; then
    echo "Stopping containers"
    ( cd "$APP_DIR" && docker compose -f docker-compose.yml -f docker-compose.linux.yml \
        down --remove-orphans ) || true
fi

if [ "$PURGE" -eq 1 ]; then
    echo "Removing Docker volumes"
    docker volume rm racon_racon-data racon_racon-models racon_racon-postgres-data \
        >/dev/null 2>&1 || true

    echo "Stopping the Cloudflare tunnel service"
    systemctl disable --now cloudflared >/dev/null 2>&1 || true

    echo "Removing $APP_DIR"
    rm -rf -- "$APP_DIR"
    echo "Purge complete"
else
    echo "Stack stopped. $APP_DIR, backups and Docker volumes were kept."
fi
