#!/data/data/com.termux/files/usr/bin/bash
# RACoN Mesh setup for Android / Termux.
# Builds llama-server + ggml-rpc-server with RPC support on the phone and
# optionally installs the RACoN CLI package tarball passed as $1.
set -euo pipefail

echo "== RACoN Mesh setup for Termux =="
pkg update -y
pkg install -y nodejs-lts git cmake clang make binutils pkg-config

LLAMA_DIR="${RACON_TERMUX_LLAMA_DIR:-$HOME/llama.cpp}"
if [ ! -d "$LLAMA_DIR/.git" ]; then
  git clone --depth 1 https://github.com/ggml-org/llama.cpp "$LLAMA_DIR"
else
  git -C "$LLAMA_DIR" pull --ff-only || true
fi

cmake -S "$LLAMA_DIR" -B "$LLAMA_DIR/build" \
  -DCMAKE_BUILD_TYPE=Release \
  -DGGML_RPC=ON \
  -DLLAMA_CURL=OFF

JOBS="$(nproc 2>/dev/null || echo 4)"
cmake --build "$LLAMA_DIR/build" --target llama-server -j"$JOBS"
if ! cmake --build "$LLAMA_DIR/build" --target ggml-rpc-server -j"$JOBS"; then
  cmake --build "$LLAMA_DIR/build" --target rpc-server -j"$JOBS"
fi

LLAMA_SERVER="$(find "$LLAMA_DIR/build" -type f -name llama-server -perm -111 2>/dev/null | head -n 1 || true)"
RPC_SERVER="$(find "$LLAMA_DIR/build" -type f \( -name ggml-rpc-server -o -name rpc-server \) -perm -111 2>/dev/null | head -n 1 || true)"
if [ -z "$LLAMA_SERVER" ] || [ -z "$RPC_SERVER" ]; then
  echo "ERROR: build finished but llama-server / RPC server binary was not found under $LLAMA_DIR/build" >&2
  exit 1
fi

BASHRC="$HOME/.bashrc"
touch "$BASHRC"
grep -v '^export RACON_\(LLAMA_SERVER\|RPC_SERVER\)=' "$BASHRC" > "$BASHRC.racon.tmp" || true
mv "$BASHRC.racon.tmp" "$BASHRC"
{
  echo "export RACON_LLAMA_SERVER=\"$LLAMA_SERVER\""
  echo "export RACON_RPC_SERVER=\"$RPC_SERVER\""
} >> "$BASHRC"

if [ "${1:-}" != "" ] && [ -f "$1" ]; then
  echo "Installing RACoN CLI package: $1"
  npm install -g "$1"
fi

cat <<EOF

Built:
  llama-server: $LLAMA_SERVER
  rpc-server:   $RPC_SERVER

Next steps in Termux:
  source ~/.bashrc
  racon-cli login
  racon-cli service install
  racon-cli mesh share on --mesh-host <your-phone-private-LAN-or-Tailscale-IP> --mesh-threads 4
  racon-cli mesh status
EOF
