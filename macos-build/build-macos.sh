#!/usr/bin/env bash
# Builds RACoN Desktop 2.2 (Tauri 2) for macOS.
# Uses the portable Node.js tarball in ./vendor for this Mac's architecture.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_VERSION="22.23.2"
BUNDLES="app,dmg"
SKIP_INSTALL=0

usage() {
  cat <<'EOF'
Usage: ./build-macos.sh [options]

Options:
  --skip-install        Skip npm dependency installation (after first successful build)
  --bundles <list>      Tauri bundles to build (default: app,dmg)
  --bundles=<list>      Same as --bundles <list>
  -h, --help            Show this help
EOF
}

step() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --skip-install) SKIP_INSTALL=1; shift ;;
    --bundles) BUNDLES="${2:-}"; shift 2 ;;
    --bundles=*) BUNDLES="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

[[ "$(uname -s)" == "Darwin" ]] || fail "This script must run on macOS."
ARCH="$(uname -m)"
case "$ARCH" in
  arm64) NODE_ARCH="arm64" ;;
  x86_64) NODE_ARCH="x64" ;;
  *) fail "Unsupported Mac architecture: $ARCH (expected arm64 or x86_64)." ;;
esac

printf 'RACoN Desktop 2.2 - macOS build\n'
printf 'Folder: %s\n' "$ROOT"
printf 'Architecture: %s\n' "$ARCH"

# 1. Portable Node from vendor tarball ---------------------------------------------
step "Preparing portable Node.js for macOS-$NODE_ARCH"
VENDOR_DIR="$ROOT/vendor"
[[ -f "$VENDOR_DIR/SHA256SUMS.txt" ]] || fail "vendor/SHA256SUMS.txt is missing; copy the complete macos-build folder."
(cd "$VENDOR_DIR" && shasum -a 256 -c SHA256SUMS.txt >/dev/null) || fail "Node archive checksum verification failed. Re-copy the macos-build folder."

TARBALL="$VENDOR_DIR/node-v${NODE_VERSION}-darwin-${NODE_ARCH}.tar.gz"
[[ -f "$TARBALL" ]] || fail "Missing $TARBALL for this Mac architecture."

rm -rf "$VENDOR_DIR/node"
mkdir -p "$VENDOR_DIR/node"
tar -xzf "$TARBALL" -C "$VENDOR_DIR/node"
NODE_BIN="$(find "$VENDOR_DIR/node" -type f -path '*/bin/node' | head -n 1 || true)"
[[ -n "$NODE_BIN" && -x "$NODE_BIN" ]] || fail "Could not find node in the extracted archive."
NODE_DIR="$(dirname "$(dirname "$NODE_BIN")")"

export PATH="$NODE_DIR/bin:$PATH"
export RACON_NODE_BIN="$NODE_BIN"
export NODE_ENV=development
printf 'Node: %s (%s)\n' "$("$NODE_BIN" --version)" "$NODE_BIN"

# 2. Xcode Command Line Tools + Rust -------------------------------------------------
step "Checking macOS toolchain"
if ! xcode-select -p >/dev/null 2>&1; then
  fail "Xcode Command Line Tools are not installed. Run: xcode-select --install"
fi

if ! command -v cargo >/dev/null 2>&1; then
  if [[ -x "$HOME/.cargo/bin/cargo" ]]; then
    export PATH="$HOME/.cargo/bin:$PATH"
  else
    fail "Rust is not installed. Install it once with:
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable
Then run: source \"\$HOME/.cargo/env\" and rerun this script."
  fi
fi
printf 'Cargo: %s\n' "$(cargo --version)"

# 3. App dependencies ---------------------------------------------------------------
APP_DIR="$ROOT/app"
[[ -f "$APP_DIR/package.json" ]] || fail "app/package.json missing; copy the complete macos-build folder."
cd "$APP_DIR"

if [[ "$SKIP_INSTALL" -eq 0 ]]; then
  step "Installing app dependencies"
  if ! npm ci --include=dev --no-audit --no-fund; then
    printf '\nnpm ci failed; trying npm install instead...\n'
    npm install --include=dev --no-audit --no-fund
  fi
else
  printf '\nSkipping npm install (--skip-install).\n'
fi

# 4. Stage bundled runtime ----------------------------------------------------------
step "Staging bundled CLI + Node runtime"
"$NODE_BIN" scripts/prepare-runtime.mjs

RUNTIME_NODE="$APP_DIR/src-tauri/resources/node"
RUNTIME_BRIDGE="$APP_DIR/src-tauri/resources/racon_bridge.mjs"
[[ -f "$RUNTIME_NODE" && -f "$RUNTIME_BRIDGE" ]] || fail "Runtime staging incomplete under app/src-tauri/resources."
printf 'Bundled runtime node: %s\n' "$RUNTIME_NODE"

# 5. Tauri build -------------------------------------------------------------------
step "Building RACoN Desktop (bundles: ${BUNDLES:-none})"
printf 'The first build downloads Rust crates; this can take several minutes.\n'
TAURI_ARGS=(run tauri -- build)
if [[ -z "$BUNDLES" ]]; then
  TAURI_ARGS+=(--no-bundle)
else
  TAURI_ARGS+=(--bundles "$BUNDLES")
fi
npm "${TAURI_ARGS[@]}"

# 6. Report outputs ----------------------------------------------------------------
RELEASE_DIR="$APP_DIR/src-tauri/target/release"
BUNDLE_DIR="$RELEASE_DIR/bundle"
printf '\nBuild complete.\n'
if [[ -d "$BUNDLE_DIR/macos/RACoN.app" ]]; then
  printf 'App: %s\n' "$BUNDLE_DIR/macos/RACoN.app"
fi
if [[ -x "$RELEASE_DIR/racon-desktop" ]]; then
  printf 'Executable: %s\n' "$RELEASE_DIR/racon-desktop"
fi
DMG="$(find "$BUNDLE_DIR/dmg" -maxdepth 1 -name '*.dmg' -type f 2>/dev/null | head -n 1 || true)"
if [[ -n "$DMG" ]]; then
  printf 'DMG: %s\n' "$DMG"
fi
printf '\nCopy the .dmg (or RACoN.app) to install on another Mac.\n'
printf 'If macOS blocks an unsigned local build: right-click the app > Open, or run:\n'
printf '  xattr -dr com.apple.quarantine /Applications/RACoN.app\n'
