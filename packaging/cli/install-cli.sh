#!/usr/bin/env bash
# Install the RACoN CLI, select a serving model, and install the startup worker service.
set -euo pipefail

SERVER="${RACON_SERVER_URL:-https://racon.metademic.org}"
TARBALL="metademic-racon-1.6.0.tgz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

command -v curl >/dev/null 2>&1 || { echo "curl is required." >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "Node.js 22.19 or newer is required." >&2; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "npm is required." >&2; exit 1; }

if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=19)?0:1)'; then
    echo "Node.js 22.19 or newer is required (found $(node -v))." >&2
    exit 1
fi

echo "Downloading RACoN CLI from ${SERVER}"
curl -fsSL "${SERVER}/downloads/${TARBALL}" -o "${TMP}/${TARBALL}"
curl -fsSL "${SERVER}/downloads/client.json" -o "${TMP}/client.json"

node - "${TMP}/client.json" <<'NODE'
const fs = require('fs');
const client = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
if (!client.api_base || !client.auth_token) {
  console.error('The downloaded client.json is invalid.');
  process.exit(1);
}
NODE

NPM_PREFIX="$(npm config get prefix 2>/dev/null || true)"
case "${NPM_PREFIX}" in
    /*) ;;
    *) NPM_PREFIX="" ;;
esac
if [ -z "${NPM_PREFIX}" ] || [ ! -w "${NPM_PREFIX}" ]; then
    NPM_PREFIX="${HOME}/.local"
fi
echo "Installing @metademic/racon into ${NPM_PREFIX}"
npm install -g --prefix "${NPM_PREFIX}" "${TMP}/${TARBALL}"

CLI="${NPM_PREFIX}/bin/racon-cli"
if [ ! -x "${CLI}" ]; then
    echo "RACoN CLI binary was not created at ${CLI}." >&2
    exit 1
fi

case "$(uname -s)" in
    Darwin) DATA_DIR="${HOME}/Library/Application Support/RACoN" ;;
    *) DATA_DIR="${XDG_DATA_HOME:-${HOME}/.local/share}/RACoN" ;;
esac
mkdir -p "${DATA_DIR}"
STAMP="$(date +%Y%m%d-%H%M%S)"
for name in client.json gateway.json .env; do
    if [ -f "${DATA_DIR}/${name}" ]; then
        cp -p "${DATA_DIR}/${name}" "${DATA_DIR}/${name}.bak-${STAMP}"
    fi
done
install -m 600 "${TMP}/client.json" "${DATA_DIR}/client.json"
node - "${TMP}/client.json" "${DATA_DIR}/gateway.json" <<'NODE'
const fs = require('fs');
const [src, dest] = process.argv.slice(2);
const client = JSON.parse(fs.readFileSync(src, 'utf8'));
fs.writeFileSync(dest, JSON.stringify({ url: client.api_base, api_key: client.auth_token }, null, 2) + '\n');
fs.chmodSync(dest, 0o600);
NODE

COORDINATOR="$(node - "${TMP}/client.json" <<'NODE'
const fs = require('fs');
const client = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
process.stdout.write(client.coordinator_url || client.api_base || 'https://racon.metademic.org');
NODE
)"
JOIN_CODE="${RACON_JOIN_CODE:-RCN-PUBLIC-JOIN}"
ENV_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/environment.d"
mkdir -p "${ENV_DIR}"
if [ -f "${ENV_DIR}/racon.conf" ]; then
    cp -p "${ENV_DIR}/racon.conf" "${ENV_DIR}/racon.conf.bak-${STAMP}"
fi
printf 'RACON_COORDINATOR_URL=%s\nRACON_JOIN_CODE=%s\n' "${COORDINATOR}" "${JOIN_CODE}" > "${ENV_DIR}/racon.conf"
umask 077
printf 'RACON_COORDINATOR_URL=%s\nRACON_JOIN_CODE=%s\n' "${COORDINATOR}" "${JOIN_CODE}" > "${DATA_DIR}/.env"

echo
echo "RACoN CLI installed: $("${CLI}" --version 2>/dev/null || echo '1.6.0')"
echo "Server:  ${SERVER}"
echo "Worker:  ${COORDINATOR}"
echo "Config:  ${DATA_DIR}/client.json"
if RACON_DATA_DIR="${DATA_DIR}" RACON_COORDINATOR_URL="${COORDINATOR}" RACON_JOIN_CODE="${JOIN_CODE}" \
    "${CLI}" setup --yes; then
    echo "Worker startup service installed and a serving model is selected."
else
    echo "Model/service setup did not finish. After fixing the runtime, run: racon-cli setup" >&2
fi
case ":${PATH}:" in
    *":${NPM_PREFIX}/bin:"*) ;;
    *) echo "Add ${NPM_PREFIX}/bin to PATH, then reopen your shell." ;;
esac
echo "Run: racon-cli          Paste a key: racon-cli login"
