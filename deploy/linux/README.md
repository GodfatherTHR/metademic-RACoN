# Linux Deployment Scripts (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.6.0

Scripts/units for deploying the RACoN stack on Ubuntu/Debian. Always use the base Compose
file with the Linux overlay:

```bash
docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d
```

The supported install flow copies/deploys to `/opt/racon` (source, compose files, env,
downloads, models, scripts) and installs systemd units for stack boot + watchdog. Server
environment files (`.env`, `chat/chat.env`) are mode 600 and **not** in git/snapshots.

| Command | Purpose |
|---|---|
| `sudo bash install.sh` | Idempotent deploy/install (fresh secrets if needed, preserve existing data by default) |
| `status.sh` | Container state, health, URLs |
| `verify.sh` | HTTP + auth-scope checks |
| `update.sh` | Rebuild/pull images, restart stack |
| `backup.sh [--with-models]` | PostgreSQL dump + config backup with manifest (treat as secret) |
| `uninstall.sh [--purge]` | Stop stack; keeps data unless `--purge` explicitly requested |
| `watchdog.sh` | Reconcile/restart unhealthy containers/HTTP checks |

Systemd units: `racon-stack.service` (compose up at boot), `racon-watchdog.timer` /
`.service` (two-minute checks), plus host `racon-chat.service` and `cloudflared.service`.
Scale/context config lives in `/opt/racon/.env` + `chat/chat.env`; current public routes
(including `/admin`, `/demicdb`, `/api/*`, `/v1/*`, worker ingress, `/chat`) are described in
[`../../docs/WEBSITE_CLOUDFLARE.md`](../../docs/WEBSITE_CLOUDFLARE.md).


## CI/CD deployment

`deploy.sh` is the production sync/deploy entrypoint used by the self-hosted GitHub Actions
runner and for manual deploys (`sudo bash deploy/linux/deploy.sh --source <checkout> --ref <sha>`,
`--dry-run`, `--rollback`). See [`../../docs/CI_CD.md`](../../docs/CI_CD.md). `verify.sh` checks
the current Compose stack + host chat/cloudflared services (legacy `racn-webapp` is optional).

Full guides: [`../../docs/LINUX_SERVER.md`](../../docs/LINUX_SERVER.md),
[`../../docs/SERVER_DEPLOYMENT.md`](../../docs/SERVER_DEPLOYMENT.md),
[`../../docs/OPERATIONS.md`](../../docs/OPERATIONS.md).
