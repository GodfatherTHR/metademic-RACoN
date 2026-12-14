#!/usr/bin/env bash
# RACoN server installer for Ubuntu/Debian x86_64.
#
# Run from the USB kit:
#   sudo bash install.sh
#
# The installer is idempotent. It never deletes /opt/racon data, volumes or the USB kit.
# It preserves an existing /opt/racon/.env, PostgreSQL volume and downloaded models.

set -Eeuo pipefail

KIT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"

# The repository copy of this script lives in deploy/linux; the USB kit copy lives at the
# kit root next to racon-src.tar.gz. Resolve both layouts.
if [ -f "$KIT_DIR/racon-src.tar.gz" ]; then
    KIT_ROOT="$KIT_DIR"
else
    KIT_ROOT="$(cd -- "$KIT_DIR/../.." && pwd -P)"
fi

APP_DIR="${RACON_APP_DIR:-/opt/racon}"
SOURCE_ARCHIVE="${RACON_SOURCE_ARCHIVE:-$KIT_ROOT/racon-src.tar.gz}"
ENV_SOURCE="$KIT_ROOT/racon.env"
COMPOSE_OVERLAY="$KIT_ROOT/docker-compose.linux.yml"
DEPLOY_SOURCE="$KIT_ROOT/deploy/linux"
COMPOSE=(docker compose -f docker-compose.yml -f docker-compose.linux.yml)

SITE_PORT="${RACON_SITE_PORT:-}"
RESTORE_DB=""
SKIP_MODELS=0
FORCE_BUILD=0
USE_IMAGES=1
WITH_CLOUDFLARED="auto"
WITH_TAILSCALE=1
TAILSCALE_AUTHKEY=""
ALLOW_SLEEP=0
DRY_RUN=0

log()  { printf '\n[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
warn() { printf '\nWARNING: %s\n' "$*" >&2; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

usage() {
    cat <<'EOF'
RACoN Ubuntu server installer

Usage:
  sudo bash install.sh [options]

Options:
  --site-port PORT         Website port (default: 80, or RACON_SITE_PORT)
  --build                  Rebuild all images from source even if shipped images exist
  --no-images              Ignore the shipped image archives and build from source
  --skip-models            Do not copy GGUF files from the USB kit into the stack
  --restore-db FILE        Restore this PostgreSQL dump into a fresh database
  --with-cloudflared       Install the Cloudflare tunnel (default: auto when credentials exist)
  --no-cloudflared         Do not install the Cloudflare tunnel
  --no-tailscale           Do not install or configure Tailscale
  --tailscale-authkey KEY  Authenticate Tailscale with this auth key
  --allow-sleep            Keep the normal suspend and hibernate behaviour
  --dry-run                Validate the kit and print the plan without changing the system
  -h, --help               Show this help

Files created on the server:
  /opt/racon/.env              runtime secrets and settings (mode 600)
  /opt/racon/CREDENTIALS.txt   access URLs and tokens (mode 600)
  /opt/racon/backups/          database and configuration backups
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --site-port) SITE_PORT="${2:?missing port}"; shift 2 ;;
        --build) FORCE_BUILD=1; shift ;;
        --no-images) USE_IMAGES=0; shift ;;
        --skip-models) SKIP_MODELS=1; shift ;;
        --restore-db) RESTORE_DB="${2:?missing file}"; shift 2 ;;
        --with-cloudflared) WITH_CLOUDFLARED=1; shift ;;
        --no-cloudflared) WITH_CLOUDFLARED=0; shift ;;
        --no-tailscale) WITH_TAILSCALE=0; shift ;;
        --tailscale-authkey) TAILSCALE_AUTHKEY="${2:?missing key}"; shift 2 ;;
        --allow-sleep) ALLOW_SLEEP=1; shift ;;
        --dry-run) DRY_RUN=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "Unknown option: $1" ;;
    esac
done

if [ "$DRY_RUN" -eq 0 ] && [ "$(id -u)" -ne 0 ]; then
    command -v sudo >/dev/null 2>&1 || die "Run as root: sudo bash $0"
    exec sudo --preserve-env=RACON_APP_DIR,RACON_SITE_PORT bash "$KIT_DIR/install.sh" "$@"
fi

# A stale shell value must never override /opt/racon/.env during compose interpolation.
# SITE_PORT was captured above, so the documented flag and the env file remain authoritative.
unset AUTH_TOKEN RACON_CLIENT_TOKEN POSTGRES_PASSWORD POSTGRES_USER POSTGRES_DB \
    RACON_DOWNLOADS_DIR RACON_SITE_PORT COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES \
    2>/dev/null || true

if [ "$DRY_RUN" -eq 0 ]; then
    mkdir -p /var/log
    exec > >(tee -a /var/log/racon-install.log) 2>&1
    trap 'code=$?; printf "\nInstall failed at line %s (exit %s). Log: /var/log/racon-install.log\n" "$LINENO" "$code" >&2' ERR
fi

read_env() {
    local key="$1" file="${2:-$APP_DIR/.env}"
    [ -f "$file" ] || return 0
    sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$file" \
        | tail -n 1 \
        | tr -d '\r' \
        | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

ensure_env() {
    local key="$1" value="$2"
    grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$APP_DIR/.env" && return 0
    printf '%s=%s\n' "$key" "$value" >> "$APP_DIR/.env"
}

set_env() {
    local key="$1" value="$2" tmp
    tmp="$(mktemp)"
    awk -v key="$key" -v val="$value" '
        index($0, key "=") == 1 { print key "=" val; found=1; next }
        { print }
        END { if (!found) print key "=" val }
    ' "$APP_DIR/.env" > "$tmp"
    cat "$tmp" > "$APP_DIR/.env"
    rm -f "$tmp"
}

gen_secret() {
    if command -v openssl >/dev/null 2>&1; then
        openssl rand -hex 32
    else
        head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'
    fi
}

require_kit() {
    [ -f "$SOURCE_ARCHIVE" ] || die "Missing source archive: $SOURCE_ARCHIVE"
    [ -f "$ENV_SOURCE" ] || die "Missing environment template: $ENV_SOURCE"
    [ -f "$COMPOSE_OVERLAY" ] || die "Missing compose overlay: $COMPOSE_OVERLAY"

    if [ -f "$KIT_ROOT/SHA256SUMS.txt" ]; then
        local expected actual
        expected="$(awk '$2 == "./racon-src.tar.gz" {print $1}' "$KIT_ROOT/SHA256SUMS.txt" | head -n 1)"
        if [ -n "$expected" ]; then
            actual="$(sha256sum "$SOURCE_ARCHIVE" | awk '{print $1}')"
            [ "$expected" = "$actual" ] || die "Source archive checksum failed: $SOURCE_ARCHIVE"
            log "Source archive checksum verified"
        fi
    fi
}

install_packages() {
    export DEBIAN_FRONTEND=noninteractive
    export NEEDRESTART_MODE=a
    log "Installing base packages"
    apt-get update -y
    apt-get install -y --no-install-recommends \
        ca-certificates curl gnupg lsb-release iproute2 rsync tar gzip openssl ufw
}

install_docker() {
    local waited=0
    if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
        log "Docker and the Compose plugin are already installed"
        systemctl enable --now docker >/dev/null 2>&1 || true
        until docker info >/dev/null 2>&1; do
            sleep 1
            waited=$((waited + 1))
            [ "$waited" -lt 30 ] || die "Docker is installed but the daemon is not responding"
        done
        return 0
    fi

    log "Installing Docker Engine and the Compose plugin"
    . /etc/os-release
    local docker_distro="${ID:-ubuntu}"
    if [ "$docker_distro" != "ubuntu" ] && [ "$docker_distro" != "debian" ]; then
        case "${ID_LIKE:-}" in
            *ubuntu*) docker_distro="ubuntu" ;;
            *debian*) docker_distro="debian" ;;
            *) docker_distro="ubuntu" ;;
        esac
    fi
    local codename="${VERSION_CODENAME:-stable}"
    local arch
    arch="$(dpkg --print-architecture)"

    install -m 0755 -d /etc/apt/keyrings
    if curl -fsSL "https://download.docker.com/linux/${docker_distro}/gpg" \
            -o /etc/apt/keyrings/docker.asc; then
        chmod a+r /etc/apt/keyrings/docker.asc
        printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
            "$arch" "$docker_distro" "$codename" > /etc/apt/sources.list.d/docker.list
        apt-get update -y || true
        if ! apt-get install -y docker-ce docker-ce-cli containerd.io \
                docker-buildx-plugin docker-compose-plugin; then
            warn "Docker repository install failed, trying the distribution packages"
            rm -f /etc/apt/sources.list.d/docker.list
            apt-get update -y || true
            apt-get install -y docker.io || true
            apt-get install -y docker-compose-v2 || apt-get install -y docker-compose-plugin || true
        fi
    else
        warn "Could not reach download.docker.com, trying the distribution packages"
        apt-get install -y docker.io || true
        apt-get install -y docker-compose-v2 || apt-get install -y docker-compose-plugin || true
    fi

    systemctl enable --now docker >/dev/null 2>&1 || true
    command -v docker >/dev/null 2>&1 || die "Docker installation failed"
    waited=0
    until docker info >/dev/null 2>&1; do
        sleep 1
        waited=$((waited + 1))
        [ "$waited" -lt 60 ] || die "The Docker daemon did not start"
    done
    docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is not available"
    log "Docker: $(docker --version)"
    log "Compose: $(docker compose version | head -n 1)"

    local target_user="${SUDO_USER:-}"
    if [ -n "$target_user" ] && [ "$target_user" != "root" ] && id "$target_user" >/dev/null 2>&1; then
        usermod -aG docker "$target_user" || true
        log "Added $target_user to the docker group (log out and in to use docker without sudo)"
    fi
}

copy_models() {
    local dest="$APP_DIR/models"
    local usb_root
    usb_root="$(dirname "$KIT_ROOT")"
    local found=0

    install -d -m 0755 "$dest"
    while IFS= read -r -d '' file; do
        local base
        base="$(basename "$file")"
        if [ -f "$dest/$base" ]; then
            log "Model already present: $base"
        else
            log "Importing model $base ($(du -h "$file" | cut -f1))"
            cp -n "$file" "$dest/" || warn "Could not copy $base"
        fi
        found=1
    done < <(find "$KIT_ROOT/models" "$usb_root" -maxdepth 1 -type f -iname '*.gguf' -print0 2>/dev/null | sort -zu)

    if [ "$found" -eq 0 ]; then
        log "No GGUF files found in kit/models or on the USB root"
    fi
}

load_images() {
    local dir="$KIT_ROOT/images"
    [ -d "$dir" ] || return 1
    local tars=()
    shopt -s nullglob
    tars=("$dir"/*.tar)
    shopt -u nullglob
    [ "${#tars[@]}" -gt 0 ] || return 1

    if [ -f "$dir/SHA256SUMS" ]; then
        log "Verifying image archives"
        ( cd "$dir" && sha256sum -c SHA256SUMS ) || die "Image checksum verification failed"
    fi

    local tar
    for tar in "${tars[@]}"; do
        log "Loading Docker image archive $(basename "$tar")"
        docker load -i "$tar" || return 1
    done
    return 0
}

images_ready() {
    local image
    for image in \
        racon-server:1.4 \
        racon-webapp:1.4 \
        racn-model-registry:latest \
        racn-llama:latest \
        racon-site:0.2.0 \
        postgres:16-alpine; do
        docker image inspect "$image" >/dev/null 2>&1 || return 1
    done
}

wait_for_url() {
    local url="$1" timeout="$2" waited=0
    while [ "$waited" -lt "$timeout" ]; do
        if curl -fsS --max-time 5 "$url" >/dev/null 2>&1; then
            return 0
        fi
        sleep 5
        waited=$((waited + 5))
    done
    return 1
}

write_credentials() {
    local ip ts_ip client_token admin_token join_code
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    ip="${ip:-127.0.0.1}"
    ts_ip="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
    client_token="$(read_env RACON_CLIENT_TOKEN)"
    admin_token="$(read_env AUTH_TOKEN)"
    join_code="$(read_env RACON_JOIN_CODE)"

    umask 077
    {
        echo "RACoN server credentials"
        echo "Generated: $(date -Is)"
        echo
        echo "Website:        http://${ip}:${SITE_PORT}/"
        echo "Desktop UI:     http://${ip}:3000/?token=${client_token}"
        echo "Admin console:  http://${ip}:8765/admin"
        echo "OpenAI API:     http://${ip}:8765/v1"
        if [ -n "$ts_ip" ]; then
            echo "Tailnet UI:     http://${ts_ip}:3000/?token=${client_token}"
            echo "Tailnet API:    http://${ts_ip}:8765/v1"
        fi
        echo "Public site:    https://racon.metademic.org (when the Cloudflare tunnel is installed)"
        echo
        echo "AUTH_TOKEN=${admin_token}"
        echo "RACON_CLIENT_TOKEN=${client_token}"
        echo "RACON_JOIN_CODE=${join_code}"
        echo
        echo "Token values are also in ${APP_DIR}/.env"
    } > "$APP_DIR/CREDENTIALS.txt"
    chmod 600 "$APP_DIR/CREDENTIALS.txt"
}

install_cloudflared() {
    local cred_dir="$KIT_ROOT/cloudflared"
    if [ ! -d "$cred_dir" ]; then
        warn "Cloudflare credentials not found in $cred_dir; skipping the tunnel"
        return 0
    fi
    local cred_json
    cred_json="$(find "$cred_dir" -maxdepth 1 -type f -name '*.json' | head -n 1)"
    if [ -z "$cred_json" ]; then
        warn "No tunnel credentials JSON in $cred_dir; skipping the tunnel"
        return 0
    fi

    if ! command -v cloudflared >/dev/null 2>&1; then
        log "Installing cloudflared"
        install -m 0755 -d /usr/share/keyrings
        if curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg \
                -o /usr/share/keyrings/cloudflare-main.gpg; then
            printf 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main\n' \
                > /etc/apt/sources.list.d/cloudflared.list
            apt-get update -y || true
            apt-get install -y cloudflared || warn "cloudflared package install failed"
        else
            warn "Could not reach pkg.cloudflare.com; skipping cloudflared"
        fi
    fi
    command -v cloudflared >/dev/null 2>&1 || return 0

    install -d -m 0700 /etc/cloudflared
    install -m 0600 "$cred_json" "/etc/cloudflared/$(basename "$cred_json")"
    local cred_path="/etc/cloudflared/$(basename "$cred_json")"
    sed -e "s|__SITE_PORT__|${SITE_PORT}|g" \
        -e "s|__CREDENTIAL_FILE__|${cred_path}|g" \
        "$cred_dir/config.linux.yml" > /etc/cloudflared/config.yml
    chmod 600 /etc/cloudflared/config.yml

    cloudflared service install >/dev/null 2>&1 || true
    systemctl enable cloudflared >/dev/null 2>&1 || true
    systemctl restart cloudflared || warn "cloudflared did not start; check: journalctl -u cloudflared -n 50"
    log "Cloudflare tunnel installed. If the Windows tunnel is still running, stop it to avoid split traffic."
}

install_tailscale() {
    if command -v tailscale >/dev/null 2>&1; then
        systemctl enable --now tailscaled >/dev/null 2>&1 || true
    else
        log "Installing Tailscale"
        if curl -fsSL https://tailscale.com/install.sh | sh; then
            systemctl enable --now tailscaled >/dev/null 2>&1 || true
        else
            warn "Tailscale installation failed; the server still works on the local network"
            return 0
        fi
    fi

    local authkey ts_hostname
    authkey="${TAILSCALE_AUTHKEY:-$(read_env TS_AUTHKEY)}"
    ts_hostname="$(read_env TS_HOSTNAME)"
    ts_hostname="${ts_hostname:-racon-server}"
    if [ -n "$authkey" ]; then
        log "Authenticating Tailscale as ${ts_hostname}"
        tailscale up --authkey "$authkey" --hostname "$ts_hostname" --accept-routes \
            || warn "Tailscale authentication failed; run: sudo tailscale up"
    else
        warn "Tailscale is installed but not signed in. Run this once: sudo tailscale up"
    fi
}

main() {
    require_kit

    if [ -r /etc/os-release ]; then
        . /etc/os-release
    fi
    case "${ID:-}" in
        ubuntu|debian) ;;
        *) warn "Tested on Ubuntu and Debian; continuing on ${PRETTY_NAME:-unknown}" ;;
    esac

    if [ "$(uname -m)" != "x86_64" ]; then
        warn "This host is $(uname -m). The shipped images are amd64, so the installer will build from source."
        USE_IMAGES=0
    fi

    if [ "$DRY_RUN" -eq 1 ]; then
        log "Dry run"
        echo "  Kit:            $KIT_ROOT"
        echo "  Source archive: $SOURCE_ARCHIVE"
        echo "  Install dir:    $APP_DIR"
        echo "  Site port:      ${SITE_PORT:-80}"
        echo "  Shipped images: $([ "$USE_IMAGES" -eq 1 ] && echo yes || echo no)"
        echo "  Database dump:  ${RESTORE_DB:-auto-detect in $KIT_ROOT/db}"
        echo "  Cloudflared:    $WITH_CLOUDFLARED"
        echo "  Tailscale:      $WITH_TAILSCALE"
        return 0
    fi

    install_packages
    install_docker

    log "Installing RACoN source into $APP_DIR"
    install -d -m 0755 "$APP_DIR"
    if [ -f "$APP_DIR/docker-compose.yml" ]; then
        log "Existing installation found; source files will be updated, .env and data are preserved"
    fi
    tar -xzf "$SOURCE_ARCHIVE" -C "$APP_DIR"
    install -m 0644 "$COMPOSE_OVERLAY" "$APP_DIR/docker-compose.linux.yml"
    if [ -d "$DEPLOY_SOURCE" ]; then
        install -d -m 0755 "$APP_DIR/deploy/linux"
        cp -a "$DEPLOY_SOURCE/." "$APP_DIR/deploy/linux/"
        chmod +x "$APP_DIR"/deploy/linux/*.sh 2>/dev/null || true
    fi
    local handoff_doc
    for handoff_doc in START-HERE.md HANDOFF.md AGENT-PROMPT.txt KIT-MANIFEST.md; do
        if [ -f "$KIT_ROOT/$handoff_doc" ]; then
            install -m 0644 "$KIT_ROOT/$handoff_doc" "$APP_DIR/$handoff_doc"
        fi
    done

    if [ ! -f "$APP_DIR/.env" ]; then
        install -m 0600 "$ENV_SOURCE" "$APP_DIR/.env"
    fi
    sed -i 's/\r$//' "$APP_DIR/.env"
    chmod 600 "$APP_DIR/.env"

    ensure_env POSTGRES_USER racon
    ensure_env POSTGRES_DB racon
    ensure_env RACON_JOIN_CODE RCN-PUBLIC-JOIN
    ensure_env RACON_AUTO_APPROVE_WORKERS true
    ensure_env RACON_CORS_ORIGINS '*'
    ensure_env RACON_DOWNLOADS_DIR "$APP_DIR/downloads"

    if [ -z "$SITE_PORT" ]; then
        SITE_PORT="$(read_env RACON_SITE_PORT)"
    fi
    SITE_PORT="${SITE_PORT:-80}"
    [[ "$SITE_PORT" =~ ^[0-9]+$ ]] || die "Invalid --site-port: $SITE_PORT"
    set_env RACON_SITE_PORT "$SITE_PORT"

    local auth_token client_token pg_password
    auth_token="$(read_env AUTH_TOKEN)"
    if [ -z "$auth_token" ] || [ "$auth_token" = "replace-with-a-long-random-admin-token" ]; then
        set_env AUTH_TOKEN "$(gen_secret)"
        warn "Generated a new admin AUTH_TOKEN; see $APP_DIR/CREDENTIALS.txt"
    fi
    client_token="$(read_env RACON_CLIENT_TOKEN)"
    if [ -z "$client_token" ] || [ "$client_token" = "replace-with-a-long-random-client-token" ]; then
        set_env RACON_CLIENT_TOKEN "$(gen_secret)"
        warn "Generated a new RACON_CLIENT_TOKEN; installed clients must use it"
    fi
    pg_password="$(read_env POSTGRES_PASSWORD)"
    if [ -z "$pg_password" ] || [ "$pg_password" = "change-this-password" ] || [ "$pg_password" = "racon" ]; then
        set_env POSTGRES_PASSWORD "$(gen_secret)"
        log "Generated a strong PostgreSQL password"
    fi

    local downloads_dir
    downloads_dir="$(read_env RACON_DOWNLOADS_DIR)"
    downloads_dir="${downloads_dir:-$APP_DIR/downloads}"
    ensure_env RACON_DOWNLOADS_DIR "$downloads_dir"
    install -d -m 0755 "$APP_DIR/models" "$downloads_dir" "$APP_DIR/backups" "$APP_DIR/data"

    if [ -d "$KIT_ROOT/downloads" ]; then
        log "Copying website downloads"
        cp -a "$KIT_ROOT/downloads/." "$downloads_dir/"
    fi
    if [ "$SKIP_MODELS" -eq 0 ]; then
        copy_models
    fi

    if command -v ss >/dev/null 2>&1; then
        if ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${SITE_PORT}$"; then
            if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'racon-site'; then
                die "Port ${SITE_PORT} is already in use. Stop the service or rerun with --site-port 8080."
            fi
        fi
    fi

    if [ "$USE_IMAGES" -eq 1 ]; then
        load_images || warn "Shipped images could not be loaded; the installer will build from source"
    fi
    if [ "$FORCE_BUILD" -eq 1 ] || ! images_ready; then
        log "Building the RACoN images from source (needs internet for base images)"
        docker compose "${COMPOSE[@]}" build
    fi
    images_ready || die "The RACoN images are not available after the build"

    local pg_user pg_db
    pg_user="$(read_env POSTGRES_USER)"
    pg_db="$(read_env POSTGRES_DB)"
    pg_user="${pg_user:-racon}"
    pg_db="${pg_db:-racon}"

    log "Starting PostgreSQL"
    docker compose "${COMPOSE[@]}" up -d racn-postgres
    local waited=0
    until docker exec racn-postgres pg_isready -U "$pg_user" -d "$pg_db" >/dev/null 2>&1; do
        sleep 2
        waited=$((waited + 2))
        if [ "$waited" -ge 120 ]; then
            die "PostgreSQL did not become ready"
        fi
    done

    local db_dump="$RESTORE_DB"
    if [ -z "$db_dump" ]; then
        local candidate
        for candidate in "$KIT_ROOT"/db/*.sql "$APP_DIR"/db/*.sql; do
            if [ -f "$candidate" ]; then
                db_dump="$candidate"
                break
            fi
        done
    fi
    if [ -n "$db_dump" ] && [ -f "$db_dump" ]; then
        local existing
        existing="$(docker exec racn-postgres psql -U "$pg_user" -d "$pg_db" \
            -tAc "select to_regclass('public.nodes')" 2>/dev/null | tr -d '[:space:]' || true)"
        if [ -z "$existing" ]; then
            log "Restoring PostgreSQL state from $(basename "$db_dump")"
            if docker exec -i racn-postgres psql -v ON_ERROR_STOP=1 \
                    -U "$pg_user" -d "$pg_db" < "$db_dump"; then
                log "Database restore complete"
            else
                warn "Database restore failed; continuing with an empty database"
            fi
        else
            log "Database already contains RACoN tables; skipping the restore"
        fi
        install -d -m 0700 "$APP_DIR/backups"
        install -m 0600 "$db_dump" "$APP_DIR/backups/$(basename "$db_dump")"
    fi

    log "Starting the full RACoN stack"
    if images_ready; then
        docker compose "${COMPOSE[@]}" up -d --remove-orphans --no-build
    else
        docker compose "${COMPOSE[@]}" up -d --remove-orphans
    fi

    if [ "$SKIP_MODELS" -eq 0 ]; then
        local model_file base copied=0
        while IFS= read -r -d '' model_file; do
            base="$(basename "$model_file")"
            if ! docker exec racn-coordinator test -f "/models/$base" >/dev/null 2>&1; then
                log "Adding $base to the shared model volume"
                if docker cp "$model_file" "racn-coordinator:/models/$base" >/dev/null 2>&1; then
                    copied=1
                else
                    warn "Could not copy $base into the model volume"
                fi
            fi
        done < <(find "$APP_DIR/models" -maxdepth 1 -type f -iname '*.gguf' -print0 2>/dev/null)
        if [ "$copied" -eq 1 ]; then
            docker restart racn-coordinator >/dev/null
        fi
    fi

    log "Waiting for the coordinator"
    if ! wait_for_url "http://127.0.0.1:8765/health" 240; then
        docker compose "${COMPOSE[@]}" ps || true
        docker compose "${COMPOSE[@]}" logs --tail=80 racn-coordinator || true
        die "The coordinator did not become healthy"
    fi
    log "Waiting for the website"
    if ! wait_for_url "http://127.0.0.1:${SITE_PORT}/" 120; then
        warn "The website did not answer on port ${SITE_PORT}; check: docker logs racon-site"
    fi

    if [ -d /run/systemd/system ]; then
        log "Installing and enabling the systemd units"
        local unit
        for unit in racon-stack.service racon-watchdog.service racon-watchdog.timer; do
            sed "s|/opt/racon|${APP_DIR}|g" "$APP_DIR/deploy/linux/$unit" \
                > "/etc/systemd/system/$unit"
            chmod 0644 "/etc/systemd/system/$unit"
        done
        systemctl daemon-reload
        systemctl enable --now racon-stack.service >/dev/null
        systemctl enable --now racon-watchdog.timer >/dev/null
        log "Autostart enabled: racon-stack.service and racon-watchdog.timer"
    else
        warn "systemd is not running; the stack is up, but boot autostart was not installed"
    fi

    if [ "$ALLOW_SLEEP" -eq 0 ] && [ -d /run/systemd/system ]; then
        log "Disabling suspend and hibernate so the server stays online"
        systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target \
            >/dev/null 2>&1 || true
        install -d -m 0755 /etc/systemd/logind.conf.d
        cat > /etc/systemd/logind.conf.d/racon-server.conf <<'EOF'
[Login]
HandleLidSwitch=ignore
HandleLidSwitchExternalPower=ignore
HandleLidSwitchDocked=ignore
HandleSuspendKey=ignore
HandleHibernateKey=ignore
IdleAction=ignore
EOF
        systemctl restart systemd-logind >/dev/null 2>&1 || true
    fi

    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
        log "Opening RACoN ports in ufw"
        local port
        for port in "$SITE_PORT" 3000 8765 8001 8080; do
            ufw allow "$port/tcp" >/dev/null 2>&1 || true
        done
    fi

    if [ "$WITH_TAILSCALE" -eq 1 ]; then
        install_tailscale
    fi

    if [ "$WITH_CLOUDFLARED" = "1" ] || { [ "$WITH_CLOUDFLARED" = "auto" ] && [ -d "$KIT_ROOT/cloudflared" ]; }; then
        install_cloudflared
    fi

    write_credentials

    {
        echo "RACoN install report"
        echo "Generated: $(date -Is)"
        echo "Host: $(uname -a)"
        echo
        echo "Docker: $(docker --version)"
        echo "Compose: $(docker compose version | head -n 1)"
        echo
        docker compose "${COMPOSE[@]}" ps || true
    } > "$APP_DIR/INSTALL-REPORT.txt"

    if [ -f "$APP_DIR/deploy/linux/verify.sh" ]; then
        bash "$APP_DIR/deploy/linux/verify.sh" || warn "Verification reported failures; see the output above"
    fi

    local primary_ip
    primary_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    primary_ip="${primary_ip:-127.0.0.1}"
    log "RACoN is installed and running"
    printf '\n  Website:     http://%s:%s/\n' "$primary_ip" "$SITE_PORT"
    printf '  Desktop UI:  http://%s:3000/\n' "$primary_ip"
    printf '  Admin:       http://%s:8765/admin\n' "$primary_ip"
    printf '  Public site: https://racon.metademic.org\n'
    printf '  Tokens:      sudo cat %s/CREDENTIALS.txt\n' "$APP_DIR"
    printf '\n  Next session prompt: cat %s/AGENT-PROMPT.txt\n\n' "$KIT_ROOT"
}

main "$@"
