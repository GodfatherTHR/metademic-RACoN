# RACoN on Ubuntu / Linux — Build & Package (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.6.0

## 1. Server deployment (Docker Compose)

The production Linux server runs the Compose stack + host chat/tunnel services. See
[`SERVER_DEPLOYMENT.md`](SERVER_DEPLOYMENT.md), [`LINUX_SERVER.md`](LINUX_SERVER.md), and
[`OPERATIONS.md`](OPERATIONS.md). Compose files: `docker-compose.yml`,
`docker-compose.linux.yml`; Dockerfiles in `docker/`. Deployment scripts/units in
`deploy/linux/`.

## 2. Desktop/CLI development

Prerequisites: Python 3.12, Node.js 22.19+ (CLI/desktop UI), optional llama.cpp/Ollama.

```bash
python3.12 -m venv .venv
. .venv/bin/activate
pip install -e ".[dev]"
pytest -q
```

Run desktop shell: `python -m racon.desktop` (preferred loopback port 1420).
Run unified backend directly: `python -m backend.racon.api` (with local `.env` placeholders).

## 3. CLI packaging/install (Linux/macOS)

```bash
cd apps/cli
npm install --ignore-scripts
npm test
cd ../..
npm pack ./apps/cli --pack-destination downloads
```

Install options: `downloads/install-cli.sh` (downloads tarball, configures client.json,
runs `racon-cli setup --yes` to select model + startup service), `npm install -g
@metademic/racon`, or Homebrew formula `packaging/homebrew/racon-cli.rb`. Version 1.6.0
requires Node.js 22.19+.

Startup service: `racon-cli setup` / `racon-cli service install` installs systemd user unit
(Linux), macOS launch agent, Windows Startup launcher, or Termux wake-lock launcher; logs in
data dir `worker-service.log`.

## 4. Desktop release builds (historical/optional)

Scripts exist in `scripts/` (`build_linux.sh`, `build_linux_docker.ps1`, etc.) and specs
`RACoN*.spec` for PyInstaller/installer artifacts. Large binaries/installers are excluded
from git and published separately via website downloads/releases. Current research focus is
source + containers + CLI; see [`BUILD_WINDOWS.md`](BUILD_WINDOWS.md) for Windows packaging
notes.
