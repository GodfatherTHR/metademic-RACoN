#!/usr/bin/env bash
# Production deployment for RACoN on Ubuntu (CI/CD and manual use).
#
# Usage:
#   sudo bash deploy/linux/deploy.sh --source /path/to/checkout --ref <git-sha>
#   sudo bash deploy/linux/deploy.sh --source /path/to/checkout --ref <git-sha> --dry-run
#   sudo bash deploy/linux/deploy.sh --rollback
#
# The script syncs tracked source into APP_DIR while preserving runtime secrets and data,
# backs up PostgreSQL/config first, deploys only changed components, verifies health, and
# records the deployed SHA. It never runs rsync --delete-excluded.
set -Eeuo pipefail

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.linux.yml)
CHAT_USER="${RACON_CHAT_USER:-jaz}"
LOCK_FILE="${RACON_DEPLOY_LOCK:-/run/lock/racon-deploy.lock}"
LOG_FILE="${RACON_DEPLOY_LOG:-/var/log/racon-deploy.log}"
STATE_DIR="$APP_DIR/.deploy"
LAST_SHA_FILE="$STATE_DIR/last-sha"
PREVIOUS_DIR="$STATE_DIR/previous"
SOURCE_DIR=""
TARGET_REF=""
DRY_RUN=0
FORCE=0
SKIP_BACKUP=0
ROLLBACK=0

log() { printf '[deploy %s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
warn() { printf '[deploy %s] WARNING: %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() { printf '[deploy %s] ERROR: %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; exit 1; }

usage() {
    cat <<'EOF'
Usage:
  sudo bash deploy/linux/deploy.sh --source DIR --ref SHA [--dry-run] [--force] [--skip-backup]
  sudo bash deploy/linux/deploy.sh --rollback

Options:
  --source DIR    Clean git checkout of the repository to deploy
  --ref SHA       Target git commit (default: HEAD of --source)
  --dry-run       Print sync/build/restart plan without changing anything
  --force         Deploy all components (ignore last deployed SHA)
  --skip-backup   Skip the pre-deploy PostgreSQL/config backup (not recommended)
  --rollback      Restore the source snapshot/images saved before the last deploy
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --source) [ $# -ge 2 ] || die "--source requires a directory"; SOURCE_DIR="$2"; shift 2 ;;
        --ref) [ $# -ge 2 ] || die "--ref requires a commit"; TARGET_REF="$2"; shift 2 ;;
        --dry-run) DRY_RUN=1; shift ;;
        --force) FORCE=1; shift ;;
        --skip-backup) SKIP_BACKUP=1; shift ;;
        --rollback) ROLLBACK=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "Unknown option: $1" ;;
    esac
done

if [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
    die "Run as root (sudo) to deploy."
fi
[ -d "$APP_DIR" ] || die "APP_DIR not found: $APP_DIR"

mkdir -p "$(dirname "$LOCK_FILE")" "$STATE_DIR"
exec 9>"$LOCK_FILE"
flock -n 9 || die "Another deploy is already running (lock: $LOCK_FILE)"

if [ "$DRY_RUN" -eq 0 ]; then
    mkdir -p "$(dirname "$LOG_FILE")"
    exec > >(tee -a "$LOG_FILE") 2>&1
fi
trap 'rc=$?; if [ $rc -ne 0 ]; then printf "[deploy] FAILED at line %s (exit %s)\n" "$LINENO" "$rc" >&2; fi' ERR

# Paths that are runtime-only on the server and must survive every source sync.
RSYNC_EXCLUDES=(
    --exclude='/.git/'
    --exclude='/.github/'
    --include='/.env.example'
    --exclude='/.env'
    --exclude='/.env.*'
    --exclude='/chat/chat.env'
    --exclude='/chat/.venv/'
    --exclude='/chat/models/'
    --exclude='/downloads/'
    --exclude='/models/'
    --exclude='/backups/'
    --exclude='/data/'
    --exclude='/website/serve/vendor/'
    --exclude='/.deploy/'
    --exclude='/cloudflared/'
    --exclude='/racon.env'
    --exclude='/CREDENTIALS.txt'
    --exclude='/INSTALL-REPORT.txt'
    --exclude='/AGENT-PROMPT.txt'
    --exclude='/HANDOFF.md'
    --exclude='/KIT-MANIFEST.md'
    --exclude='/START-HERE.md'
    --exclude='/cloudflared-config.yml.bak*'
    # Runtime-built / runtime-data paths that are not tracked in the repo.
    --exclude='/apps/desktop/dist/'
    --exclude='/web-tools/searxng-data/'
    --exclude='/web-tools/searxng/settings.yml'
    # Preserve operator/agent-only directories that are not part of the server source tree.
    --exclude='/.agents/'
    --exclude='/.claude/'
    --exclude='/.commandcode/'
    --exclude='/.hallmark/'
    --exclude='/.openidea/'
    --exclude='/racon_original/'
    --exclude='/cli-anything/'
    --exclude='/build/'
    --exclude='/dist/'
    --exclude='/racon.egg-info/'
    --exclude='/.pytest_cache/'
    --exclude='/.venv/'
    --exclude='/.venv-linux/'
    --exclude='node_modules/'
    --exclude='__pycache__/'
    --exclude='*.pyc'
    --exclude='.pytest_cache/'
    --exclude='*.gguf'
    --exclude='*.dump'
    --exclude='*.tgz'
    --exclude='*.tar.gz'
    --exclude='*.exe'
    --exclude='*.deb'
    --exclude='*.msi'
    --exclude='*.dmg'
    --exclude='*.log'
    --exclude='*.pfx'
    --exclude='*.p12'
    --exclude='*.pem'
    --exclude='*.key'
    --exclude='client.json'
    --exclude='gateway.json'
    --exclude='installer/client.json'
    --exclude='*credentials*.json'
    --exclude='*.bak*'
)

require_docker() {
    docker info >/dev/null 2>&1 || die "Cannot reach the Docker daemon"
}

compose() {
    (
        cd "$APP_DIR"
        unset AUTH_TOKEN RACON_CLIENT_TOKEN POSTGRES_PASSWORD POSTGRES_USER POSTGRES_DB \
            RACON_DOWNLOADS_DIR RACON_SITE_PORT COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES \
            2>/dev/null || true
        COMPOSE_PROJECT_NAME=racon docker compose "${COMPOSE_FILES[@]}" "$@"
    )
}

read_env() {
    local key="$1" file="${2:-$APP_DIR/.env}"
    [ -f "$file" ] || return 0
    sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$file" \
        | tail -n 1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

site_port() {
    local port
    port="$(read_env RACON_SITE_PORT)"
    printf '%s\n' "${port:-80}"
}

wait_url() {
    local url="$1" seconds="${2:-90}" waited=0
    while [ "$waited" -lt "$seconds" ]; do
        if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then
            return 0
        fi
        sleep 2
        waited=$((waited + 2))
    done
    return 1
}

wait_container_healthy() {
    local name="$1" seconds="${2:-90}" waited=0 status=""
    while [ "$waited" -lt "$seconds" ]; do
        status="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$name" 2>/dev/null || true)"
        if [ "$status" = "healthy" ]; then
            return 0
        fi
        if [ "$status" = "unhealthy" ]; then
            warn "Container $name reported unhealthy"
            return 1
        fi
        sleep 2
        waited=$((waited + 2))
    done
    warn "Container $name was not healthy after ${seconds}s (last status: ${status:-unknown})"
    return 1
}

sync_source() {
    local source="$1" extra=()
    if [ "$DRY_RUN" -eq 1 ]; then
        extra+=(--dry-run --itemize-changes)
    fi
    local chown_arg=()
    if [ "$(id -u)" -eq 0 ]; then
        chown_arg+=(--chown=root:root)
    fi
    rsync -a --delete "${chown_arg[@]}" "${RSYNC_EXCLUDES[@]}" "${extra[@]}" "$source"/ "$APP_DIR"/
    if [ "$DRY_RUN" -eq 1 ]; then
        return 0
    fi
    # Keep host chat files writable by the chat service user; secrets stay mode 600.
    if id "$CHAT_USER" >/dev/null 2>&1; then
        chown -R "$CHAT_USER:$CHAT_USER" "$APP_DIR/chat" 2>/dev/null || true
    fi
    [ -f "$APP_DIR/.env" ] && chmod 600 "$APP_DIR/.env" || true
    [ -f "$APP_DIR/chat/chat.env" ] && chmod 600 "$APP_DIR/chat/chat.env" || true
    chmod 755 "$APP_DIR"/deploy/linux/*.sh 2>/dev/null || true
    chown root:root "$APP_DIR"/deploy/linux/*.sh 2>/dev/null || true
}

backup_before_deploy() {
    [ "$SKIP_BACKUP" -eq 1 ] && { warn "Skipping pre-deploy backup"; return 0; }
    if [ "$DRY_RUN" -eq 1 ]; then
        log "Would run deploy/linux/backup.sh and copy chat/chat.env into the backup"
        return 0
    fi
    log "Creating pre-deploy PostgreSQL/config backup"
    if [ -x "$APP_DIR/deploy/linux/backup.sh" ] || [ -f "$APP_DIR/deploy/linux/backup.sh" ]; then
        RACON_APP_DIR="$APP_DIR" bash "$APP_DIR/deploy/linux/backup.sh" || die "Pre-deploy backup failed"
    else
        die "Missing deploy/linux/backup.sh"
    fi
    local latest
    latest="$(ls -1dt "$APP_DIR"/backups/* 2>/dev/null | head -n 1 || true)"
    if [ -n "$latest" ] && [ -f "$APP_DIR/chat/chat.env" ]; then
        cp -p "$APP_DIR/chat/chat.env" "$latest/chat.env.backup"
        chmod 600 "$latest/chat.env.backup"
    fi
    log "Pre-deploy backup: ${latest:-$APP_DIR/backups}"
}

save_previous_snapshot() {
    [ "$DRY_RUN" -eq 1 ] && return 0
    mkdir -p "$PREVIOUS_DIR"
    chmod 700 "$STATE_DIR" "$PREVIOUS_DIR"
    local tmp="$PREVIOUS_DIR/source.tar.gz.tmp"
    # Snapshot tracked/source files only; protected runtime paths are excluded.
    tar --exclude='./.git' --exclude='./.github' --exclude='./.env' --exclude='./.env.*' \
        --exclude='./chat/chat.env' --exclude='./chat/.venv' --exclude='./chat/models' \
        --exclude='./downloads' --exclude='./models' --exclude='./backups' --exclude='./data' \
        --exclude='./website/serve/vendor' --exclude='./.deploy' --exclude='./cloudflared' \
        --exclude='./.agents' --exclude='./.claude' --exclude='./.commandcode' \
        --exclude='./.hallmark' --exclude='./.openidea' --exclude='./racon_original' \
        --exclude='./cli-anything' --exclude='./build' --exclude='./dist' \
        --exclude='./apps/desktop/dist' --exclude='./web-tools/searxng-data' \
        --exclude='./web-tools/searxng/settings.yml' \
        --exclude='./racon.egg-info' --exclude='./.pytest_cache' \
        --exclude='./.venv' --exclude='./.venv-linux' --exclude='*/node_modules' \
        --exclude='__pycache__' --exclude='*.pyc' --exclude='.pytest_cache' \
        --exclude='*.gguf' --exclude='*.dump' --exclude='*.tgz' --exclude='*.tar.gz' \
        --exclude='*.exe' --exclude='*.deb' --exclude='*.log' --exclude='*.pem' --exclude='*.key' \
        --exclude='client.json' --exclude='gateway.json' --exclude='*credentials*.json' \
        -czf "$tmp" -C "$APP_DIR" .
    mv -f "$tmp" "$PREVIOUS_DIR/source.tar.gz"
    for pair in \
        "racon-server:1.4 racon-server:rollback" \
        "racon-site:0.2.0 racon-site:rollback" \
        "racn-model-registry:latest racn-model-registry:rollback" \
        "racn-llama:latest racn-llama:rollback"; do
        local src="${pair%% *}" dst="${pair##* }"
        if docker image inspect "$src" >/dev/null 2>&1; then
            docker tag "$src" "$dst" || true
        fi
    done
    log "Saved previous source snapshot and rollback image tags"
}

rollback_deploy() {
    [ -f "$PREVIOUS_DIR/source.tar.gz" ] || die "No rollback source snapshot found at $PREVIOUS_DIR/source.tar.gz"
    require_docker
    log "Restoring previous source snapshot"
    local tmp
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' RETURN
    tar -xzf "$PREVIOUS_DIR/source.tar.gz" -C "$tmp"
    rsync -a --delete --chown=root:root "${RSYNC_EXCLUDES[@]}" "$tmp"/ "$APP_DIR"/
    rm -rf "$tmp"
    trap - RETURN
    if id "$CHAT_USER" >/dev/null 2>&1; then
        chown -R "$CHAT_USER:$CHAT_USER" "$APP_DIR/chat" 2>/dev/null || true
    fi
    [ -f "$APP_DIR/.env" ] && chmod 600 "$APP_DIR/.env" || true
    [ -f "$APP_DIR/chat/chat.env" ] && chmod 600 "$APP_DIR/chat/chat.env" || true
    for pair in \
        "racon-server:rollback racon-server:1.4" \
        "racon-site:rollback racon-site:0.2.0" \
        "racn-model-registry:rollback racn-model-registry:latest" \
        "racn-llama:rollback racn-llama:latest"; do
        local src="${pair%% *}" dst="${pair##* }"
        if docker image inspect "$src" >/dev/null 2>&1; then
            docker tag "$src" "$dst" || true
        fi
    done
    if command -v systemctl >/dev/null 2>&1; then
        systemctl restart racon-chat.service >/dev/null 2>&1 || warn "Could not restart racon-chat.service"
    fi
    if ! compose up -d --no-deps racn-coordinator racn-model-registry racn-llama racn-site >/dev/null 2>&1; then
        warn "Compose rollback restart had warnings"
    fi
    log "Rollback restart requested"
}

# ------------------------------- rollback mode -------------------------------
if [ "$ROLLBACK" -eq 1 ]; then
    require_docker
    rollback_deploy
    if [ -x "$APP_DIR/deploy/linux/verify.sh" ]; then
        RACON_APP_DIR="$APP_DIR" bash "$APP_DIR/deploy/linux/verify.sh" || die "Rollback verification failed"
    fi
    log "Rollback complete"
    exit 0
fi

# ------------------------------- deployment ----------------------------------
[ -n "$SOURCE_DIR" ] || die "--source is required"
[ -d "$SOURCE_DIR" ] || die "Source directory not found: $SOURCE_DIR"
SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd -P)"
git -C "$SOURCE_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "Source is not a git checkout: $SOURCE_DIR"
if [ -z "$TARGET_REF" ]; then
    TARGET_REF="$(git -C "$SOURCE_DIR" rev-parse HEAD)"
fi
git -C "$SOURCE_DIR" cat-file -e "$TARGET_REF^{commit}" 2>/dev/null || die "Unknown target ref: $TARGET_REF"
if [ -n "$(git -C "$SOURCE_DIR" status --porcelain --untracked-files=no)" ]; then
    die "Source checkout has uncommitted tracked changes; deploy from a clean merge commit"
fi
require_docker

LAST_SHA=""
[ -f "$LAST_SHA_FILE" ] && LAST_SHA="$(cat "$LAST_SHA_FILE" 2>/dev/null || true)"
ALL_COMPONENTS=0
if [ "$FORCE" -eq 1 ] || [ -z "$LAST_SHA" ] || ! git -C "$SOURCE_DIR" cat-file -e "$LAST_SHA^{commit}" 2>/dev/null; then
    ALL_COMPONENTS=1
    CHANGED_FILES=""
else
    CHANGED_FILES="$(git -C "$SOURCE_DIR" diff --name-only "$LAST_SHA" "$TARGET_REF" 2>/dev/null || true)"
    if [ "$LAST_SHA" = "$TARGET_REF" ] && [ -z "$CHANGED_FILES" ]; then
        log "Already deployed at $TARGET_REF; syncing and verifying anyway"
        ALL_COMPONENTS=0
    fi
fi

NEED_BACKEND=0
NEED_REGISTRY=0
NEED_LLAMA=0
NEED_SITE=0
NEED_CHAT=0
NEED_CHAT_PIP=0
NEED_UNITS=0
if [ "$ALL_COMPONENTS" -eq 1 ]; then
    NEED_BACKEND=1; NEED_REGISTRY=1; NEED_LLAMA=1; NEED_SITE=1; NEED_CHAT=1; NEED_CHAT_PIP=1; NEED_UNITS=1
else
    while IFS= read -r file; do
        [ -n "$file" ] || continue
        case "$file" in
            .github/*) ;;
            backend/*|protocols/*|racon/*|cli/*|db/*|docker/*|pyproject.toml|requirements*.txt|docker-compose.yml|docker-compose.linux.yml)
                NEED_BACKEND=1 ;;
        esac
        case "$file" in
            docker/Dockerfile.model_registry|docker/model_registry_server.py) NEED_REGISTRY=1 ;;
            docker/Dockerfile.llama|docker/llama_server.py) NEED_LLAMA=1 ;;
            website/*) NEED_SITE=1 ;;
            chat/requirements.txt) NEED_CHAT=1; NEED_CHAT_PIP=1 ;;
            chat/*) NEED_CHAT=1 ;;
            deploy/linux/*.service|deploy/linux/*.timer) NEED_UNITS=1 ;;
        esac
    done <<< "$CHANGED_FILES"
fi

log "Target: $TARGET_REF (previous: ${LAST_SHA:-none})"
if [ "$ALL_COMPONENTS" -eq 1 ]; then
    log "Plan: sync all components (first deploy or --force)"
else
    log "Changed files:"
    if [ -n "$CHANGED_FILES" ]; then printf '%s\n' "$CHANGED_FILES" | sed 's/^/  /'; else log "  (none)"; fi
fi
log "Components: backend=$NEED_BACKEND registry=$NEED_REGISTRY llama=$NEED_LLAMA site=$NEED_SITE chat=$NEED_CHAT units=$NEED_UNITS"

if [ "$DRY_RUN" -eq 1 ]; then
    log "Dry run: source sync preview"
    sync_source "$SOURCE_DIR"
    backup_before_deploy
    log "Dry run complete; no changes applied"
    exit 0
fi

backup_before_deploy
save_previous_snapshot
log "Syncing source into $APP_DIR (runtime paths preserved)"
sync_source "$SOURCE_DIR"

DEPLOY_OK=1
if [ "$NEED_BACKEND" -eq 1 ] || [ "$NEED_REGISTRY" -eq 1 ] || [ "$NEED_LLAMA" -eq 1 ]; then
    log "Building/restarting backend services"
    # Ensure PostgreSQL is healthy before touching application containers.
    compose up -d racn-postgres >/dev/null
    local_pg_user="$(read_env POSTGRES_USER)"
    local_pg_db="$(read_env POSTGRES_DB)"
    local_pg_user="${local_pg_user:-racon}"
    local_pg_db="${local_pg_db:-racon}"
    local_waited=0
    until compose exec -T racn-postgres pg_isready -U "$local_pg_user" -d "$local_pg_db" >/dev/null 2>&1; do
        sleep 2; local_waited=$((local_waited + 2))
        [ "$local_waited" -lt 60 ] || die "PostgreSQL did not become ready"
    done
    build_services=()
    [ "$NEED_BACKEND" -eq 1 ] && build_services+=(racn-coordinator)
    [ "$NEED_REGISTRY" -eq 1 ] && build_services+=(racn-model-registry)
    [ "$NEED_LLAMA" -eq 1 ] && build_services+=(racn-llama)
    if [ "${#build_services[@]}" -gt 0 ]; then
        if ! compose build "${build_services[@]}"; then
            warn "Backend image build failed"
            DEPLOY_OK=0
        fi
        if [ "$DEPLOY_OK" -eq 1 ] && ! compose up -d --no-deps "${build_services[@]}"; then
            warn "Backend container start failed"
            DEPLOY_OK=0
        fi
        if [ "$DEPLOY_OK" -eq 1 ]; then
            for service in "${build_services[@]}"; do
                container="$service"
                [ "$service" = "racn-site" ] && container="racon-site"
                if ! wait_container_healthy "$container" 120; then
                    DEPLOY_OK=0
                    break
                fi
            done
        fi
    fi
    if [ "$DEPLOY_OK" -eq 1 ] && ! wait_url "http://127.0.0.1:8765/health" 120; then
        warn "Coordinator health check failed"
        DEPLOY_OK=0
    fi
fi

if [ "$NEED_SITE" -eq 1 ]; then
    log "Building/restarting website"
    if ! compose build racn-site; then
        warn "Website image build failed"
        DEPLOY_OK=0
    fi
    if [ "$DEPLOY_OK" -eq 1 ] && ! compose up -d --no-deps racn-site; then
        warn "Website container start failed"
        DEPLOY_OK=0
    fi
    if [ "$DEPLOY_OK" -eq 1 ] && ! wait_container_healthy racon-site 90; then
        warn "Website container did not become healthy"
        DEPLOY_OK=0
    fi
    if [ "$DEPLOY_OK" -eq 1 ] && ! wait_url "http://127.0.0.1:$(site_port)/" 60; then
        warn "Website health check failed"
        DEPLOY_OK=0
    fi
fi

if [ "$NEED_CHAT" -eq 1 ]; then
    log "Updating host web chat service"
    if [ "$NEED_CHAT_PIP" -eq 1 ] && [ -f "$APP_DIR/chat/requirements.txt" ]; then
        if id "$CHAT_USER" >/dev/null 2>&1; then
            runuser -u "$CHAT_USER" -- "$APP_DIR/chat/.venv/bin/pip" install -q -r "$APP_DIR/chat/requirements.txt" || { warn "Chat pip install failed"; DEPLOY_OK=0; }
        else
            "$APP_DIR/chat/.venv/bin/pip" install -q -r "$APP_DIR/chat/requirements.txt" || { warn "Chat pip install failed"; DEPLOY_OK=0; }
        fi
    fi
    if command -v systemctl >/dev/null 2>&1; then
        systemctl restart racon-chat.service || { warn "Could not restart racon-chat.service"; DEPLOY_OK=0; }
    fi
    if [ "$DEPLOY_OK" -eq 1 ] && ! wait_url "http://172.17.0.1:8080/chat/api/health" 60; then
        warn "Web chat health check failed"
        DEPLOY_OK=0
    fi
fi

if [ "$NEED_UNITS" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
    log "Refreshing systemd unit files from deploy/linux"
    for unit in racon-stack.service racon-watchdog.service racon-watchdog.timer; do
        if [ -f "$APP_DIR/deploy/linux/$unit" ]; then
            sed "s|/opt/racon|$APP_DIR|g" "$APP_DIR/deploy/linux/$unit" > "/etc/systemd/system/$unit"
            chmod 644 "/etc/systemd/system/$unit"
        fi
    done
    systemctl daemon-reload || true
fi

if [ "$DEPLOY_OK" -eq 1 ]; then
    log "Running verification"
    if ! RACON_APP_DIR="$APP_DIR" bash "$APP_DIR/deploy/linux/verify.sh"; then
        warn "Verification failed"
        DEPLOY_OK=0
    fi
fi

if [ "$DEPLOY_OK" -ne 1 ]; then
    warn "Deployment failed; collecting diagnostics and attempting rollback"
    compose logs --tail=60 racn-coordinator 2>/dev/null || true
    if command -v journalctl >/dev/null 2>&1; then
        journalctl -u racon-chat.service -n 40 --no-pager 2>/dev/null || true
    fi
    if rollback_deploy; then
        warn "Rolled back to previous source/images"
    else
        warn "Automatic rollback failed; manual recovery required"
    fi
    exit 1
fi

mkdir -p "$STATE_DIR"
printf '%s\n' "$TARGET_REF" > "$LAST_SHA_FILE.tmp"
mv -f "$LAST_SHA_FILE.tmp" "$LAST_SHA_FILE"
date -u +%FT%TZ > "$STATE_DIR/last-deploy-at"
chmod 700 "$STATE_DIR"
log "Deployment succeeded: $TARGET_REF"
