#!/usr/bin/env bash
# Back up the RACoN PostgreSQL database and configuration.
#
# Usage:
#   sudo bash backup.sh                 database and .env
#   sudo bash backup.sh --with-models   also archive the shared model volume
set -Eeuo pipefail

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
WITH_MODELS=0

if [ "${1:-}" = "--with-models" ]; then
    WITH_MODELS=1
elif [ $# -gt 0 ]; then
    echo "Usage: sudo bash backup.sh [--with-models]" >&2
    exit 2
fi

cd "$APP_DIR" || { echo "RACoN is not installed at $APP_DIR" >&2; exit 1; }
docker info >/dev/null 2>&1 || { echo "Cannot reach the Docker daemon" >&2; exit 2; }

read_env() {
    local key="$1"
    [ -f .env ] || return 0
    sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" .env \
        | tail -n 1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

PGUSER="$(read_env POSTGRES_USER)"
PGDB="$(read_env POSTGRES_DB)"
PGUSER="${PGUSER:-racon}"
PGDB="${PGDB:-racon}"
STAMP="$(date +%Y%m%d-%H%M%S)"
DEST="$APP_DIR/backups/$STAMP"

install -d -m 0700 "$DEST"

echo "Dumping PostgreSQL"
docker exec racn-postgres pg_dump -U "$PGUSER" -d "$PGDB" --no-owner --no-privileges \
    > "$DEST/racon-postgres.sql"

echo "Copying configuration"
cp "$APP_DIR/.env" "$DEST/env.backup"
chmod 600 "$DEST/env.backup"
if [ -f "$APP_DIR/chat/chat.env" ]; then
    cp -p "$APP_DIR/chat/chat.env" "$DEST/chat.env.backup"
    chmod 600 "$DEST/chat.env.backup"
fi
{
    echo "RACoN backup"
    echo "Created: $(date -Is)"
    echo "Host: $(hostname)"
    echo "Source: $APP_DIR"
    echo "PostgreSQL dump: racon-postgres.sql"
    echo
    docker compose -f docker-compose.yml -f docker-compose.linux.yml ps || true
} > "$DEST/README.txt"

if [ "$WITH_MODELS" -eq 1 ]; then
    MODELS_VOLUME="$(docker inspect racn-coordinator \
        --format '{{range .Mounts}}{{if eq .Destination "/models"}}{{.Name}}{{end}}{{end}}' 2>/dev/null || true)"
    if [ -n "$MODELS_VOLUME" ]; then
        echo "Archiving the model volume ($MODELS_VOLUME)"
        docker run --rm \
            -v "${MODELS_VOLUME}:/models:ro" \
            -v "$DEST:/backup" \
            --entrypoint sh racon-server:1.4 \
            -c 'tar -czf /backup/models.tar.gz -C /models .'
    else
        echo "WARNING: could not identify the model volume; skipping models" >&2
    fi
fi

( cd "$DEST" && find . -maxdepth 1 -type f ! -name SHA256SUMS -print0 \
    | sort -z | xargs -0 sha256sum > SHA256SUMS )

echo
echo "Backup written to $DEST"
ls -lh "$DEST"
