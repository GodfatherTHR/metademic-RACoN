# RACoN on Linux — Server Deployment & Autostart (Current)

**Updated:** 2026-12-16

Current Linux deployment uses Docker Compose plus host services. Scripts/units are in
`deploy/linux/`; full operations runbook in [`OPERATIONS.md`](OPERATIONS.md); deployment
overview in [`SERVER_DEPLOYMENT.md`](SERVER_DEPLOYMENT.md).

> **No credentials in repo.** `.env`, `chat.env`, tunnel creds, DB dumps and API keys are
> server-only and excluded from git/snapshots.

## 1. Layout

- `/opt/racon`: compose files (`docker-compose.yml`, `docker-compose.linux.yml`), `.env`
  (mode 600), `downloads/` bind-mounted read-only into website, optional `models/`,
  deployment scripts/units, source checkout.
- `/opt/racon/chat`: web chat service (`chat.env` mode 600, `.venv`, `static/`, systemd unit
  `racon-chat.service`).
- Docker volumes: `racon_racon-data`, `racon_racon-models`, `racon_racon-postgres-data`.
- `/etc/cloudflared/config.yml` + credentials (host-only, never commit).
- Per-user worker data: usually `~/.local/share/RACoN/` (`worker-config.json`,
  `worker-status.json`, `worker-service.log`, `device-id`, models).

## 2. Boot/autostart

- Docker Compose services use `restart: unless-stopped`.
- `deploy/linux/racon-stack.service` (oneshot, RemainAfterExit) runs compose up at boot
  after Docker/network; stops on shutdown.
- `deploy/linux/racon-watchdog.timer` runs every two minutes (`watchdog.sh`) reconciling
  missing/unhealthy containers and HTTP health checks.
- `cloudflared.service` enabled at boot for public tunnel.
- `racon-chat.service` enabled for web chat.
- CLI worker per-user startup service installed by `racon-cli setup` (systemd user unit
  `racon-cli-worker.service`, with linger request). On non-systemd hosts / Termux, CLI uses
  its launcher/wake-lock.

## 3. Install/update helpers

```bash
# from kit/deploy copy
sudo bash deploy/linux/install.sh          # idempotent install/update; preserves data by default
sudo deploy/linux/status.sh
sudo deploy/linux/verify.sh
sudo deploy/linux/update.sh
sudo deploy/linux/backup.sh [--with-models]
sudo deploy/linux/uninstall.sh             # keeps data
sudo deploy/linux/uninstall.sh --purge     # deletes deployment + volumes (explicit only)
```

Typical install order (current): base packages/Docker/Compose → extract source to
`/opt/racon` → write/validate env templates with fresh secrets → restore DB only if empty →
start Compose → wait health → install systemd units/watchdog → configure cloudflared/host
services (chat, optional SearXNG) → verify.

## 4. Security/systemd hardening notes

- Never publish PostgreSQL host port; coordinator binds host :8765 behind Cloudflare.
- Suspend/hibernate should be disabled for always-on hosts; full-disk encryption boot
  passphrase or BIOS power-loss policy can affect unattended boot.
- UFW/firewall: only required host ports (website if local, admin/API via tunnel/private
  network). Prefer tunnel/localhost access for admin.
- Keep `.env`/`chat.env` mode 600 and outside git; rotate secrets on exposure.
- Public tunnel routes defined in `website/cloudflared/config.yml`; admin/DemicDB data
  remains token-gated.
- Watchdog should not be used to mask repeated crashes: check `docker logs racn-coordinator`,
  `journalctl -u racon-chat.service`, `journalctl -u cloudflared`.


## 4b. CI/CD updates

Automated updates use `deploy/linux/deploy.sh` (called by the self-hosted GitHub Actions runner
on protected `main` merges) and preserve `/opt/racon/.env`, `chat/chat.env`, `.venv`, `downloads/`,
`models/`, `backups/`, `data/` and other runtime paths. See [`CI_CD.md`](CI_CD.md).

## 5. Reboot verification

After reboot without external media:

```bash
sudo /opt/racon/deploy/linux/status.sh
sudo /opt/racon/deploy/linux/verify.sh
curl -fsS https://racon.metademic.org/health
curl -fsS https://racon.metademic.org/chat/api/health
```

All containers running/healthy and verification zero failures; check `/admin` and `/demicdb`
login pages and worker world map/chat.
