# RACoN Deployment Handoff (Current)

**Updated:** 2026-12-16
**Current app version:** 1.5.3
**Current CLI version:** 1.6.0
**Source of truth:** this GitHub repository (`main`) + the private server environment/config
files that are intentionally excluded from git.

> **Credentials notice:** this repository and the research snapshot contain **no**
> production credentials (no `.env`, `chat.env`, database passwords, API keys, OAuth
> secrets, or Cloudflare tunnel credentials). See [`SECURITY.md`](SECURITY.md) and
> [`COLLABORATOR.md`](COLLABORATOR.md). A researcher does not need any credentials.

---

## 1. Current Deployed Linux Shape

The production Linux server runs:

| Component | Where | Notes |
|---|---|---|
| Website (`racon-site`) | Docker, nginx :80 | Static site, join/serve pages, downloads; proxies `/chat` to host chat service; `/health` proxied to coordinator |
| Coordinator (`racn-coordinator`) | Docker, :8765 | Unified FastAPI: worker ingress, jobs, admin, DemicDB, gateway, admin UI; image `racon-server:1.4` |
| PostgreSQL (`racn-postgres`) | Docker, internal :5432 | PostgreSQL 16, database `racon`, 22 tables; volume `racon-postgres-data` |
| Model registry (`racn-model-registry`) | Docker, :8001 | GGUF catalog/storage view |
| Llama proxy (`racn-llama`) | Docker, :8080 | Optional llama.cpp backend/proxy |
| Web shell (`racn-webapp`) | Docker, :3000 | Legacy web shell; optional |
| Web chat (`racon-chat.service`) | Host systemd, `172.17.0.1:8080` | Standalone FastAPI chat service, `chat.env` mode 600 |
| SearXNG | Docker/local, `127.0.0.1:8888` | Optional self-hosted web search for chat |
| Cloudflare Tunnel (`cloudflared.service`) | Host systemd | Outbound tunnel for `https://racon.metademic.org` |
| Worker startup service | Per-user systemd/launchd/Startup folder | Installed by `racon-cli setup` or global npm postinstall |

Base compose: `docker-compose.yml`; Linux website overlay: `docker-compose.linux.yml`.
Deployment helpers/units: `deploy/linux/` (`install.sh`, `status.sh`, `verify.sh`,
`update.sh`, `backup.sh`, `uninstall.sh`, `racon-stack.service`, watchdog timer).

---

## 2. Public Route Map (Cloudflare Tunnel)

Current ingress in `website/cloudflared/config.yml`:

- `/v1/*`, `/health`, `/api/*` → coordinator `127.0.0.1:8765`
- `/admin(/.*)?` → coordinator (admin dashboard + admin APIs)
- `/demicdb(/.*)?` → coordinator (DemicDB UI + API)
- `/chat/completions/?`, `/models/?` → coordinator OpenAI aliases
- `/enroll`, `/heartbeat`, `/discover`, `/worker/health`, `/tasks/claim|progress|report`
  → coordinator worker ingress
- everything else (`/`, `/join`, `/serve`, `/downloads/*`, `/assets/*`, `/chat` via nginx
  proxy) → website container `127.0.0.1:80`

Admin and DemicDB data APIs live under `/api/v1/admin/*` and are admin-token gated; raw
worker IPs/names are not exposed by `/api/v1/admin/world-map` (HMAC labels + approximate
geolocation only).

---

## 3. Current Feature Set (Deployed / Repository State)

- **Web chat**: `/chat`, `/chat/profile`; email/password + optional Google OAuth; guest
  allowance; streaming answers; semantic response cache with local embedding fallback;
  SearXNG web search with citations; per-user persistent memory; per-user API keys; one
  active key per user; one active device at a time (`X-RACoN-Device`); owner/admin CLI
  `chat/manage_users.py`.
- **Gateway**: OpenAI `/v1/models`, `/v1/chat/completions`; intent router (`racon`,
  `racon-single[:model]`, `racon-task[:model]`, `racon-agent`, explicit models); fast task
  model selection; DAG events/keepalive/fallback; deterministic model router.
- **Orchestration**: validated DAG plans, capacity/warm-aware worker selection, lease
  reservations, retries, partial/failed reporting, cancellation, idempotent late reports,
  interrupted-job recovery, 600s default task timeout (900 max).
- **Agentic scheduler**: optional Together-AI layer (`TOGETHER_ENABLED`), heuristic +
  small-model decision, tool planning/execution/merge, local-first option, decision cache.
- **Deterministic scheduler**: objectives latency/throughput/efficiency/balanced; Laya
  shadow/assisted advisors with deterministic fallback; persisted decisions.
- **Workers**: Ed25519 signed protocol; CLI worker with model serving selection
  (`worker-config.json`, `serving_models`); local/startup service on Windows/Linux/macOS/
  Termux; `racon-cli` login/config; legacy desktop agent retained.
- **CLI**: pi agent runtime + TUI + local tools/approvals/workspace guard; model
  download/SHA verification/Ollama pull; `setup`; API key login/logout; startup service;
  installer/npm/Homebrew packaging (version 1.6.0 tarball on website downloads).
- **Admin**: `/admin` with world map (offline SVG geometry, IP geolocation cache, HMAC
  encrypted labels, green online/black offline-seen pins), workers, API keys, routing,
  users, scheduler, downloads/invites, diagnostics.
- **DemicDB**: `/demicdb` admin login; PostgreSQL overview/vitals; full catalog/schema map;
  paginated/sortable/filterable rows; structure view; insert/edit/delete with safe catalog
  validation and parameter binding; live polling.
- **Current database schema**: PostgreSQL 16 `racon` with 22 tables (15 coordinator/control
  + 7 `web_chat_*`); see [`AGENTS.md`](AGENTS.md) §5 and [`db/README.md`](db/README.md).

---

## 4. Deployment / Operations Notes

- Configuration lives in server-side environment files (`.env` for Docker compose;
  `chat/chat.env` mode 600 for chat). They are excluded from git and snapshots.
- Compose pinning notes:
  - Coordinator container pins `RACON_RUNTIME=llama_cpp` unless `RACON_SERVER_RUNTIME=ollama`;
  - Coordinator context uses `RACON_SERVER_CONTEXT_SIZE` default 32768 (does not inherit
    desktop `.env` 262144, which can make llama-server exit on constrained hosts).
- Worker service startup:
  - Global npm install runs `scripts/postinstall.mjs` to install the per-user service
    (skip with `RACON_NO_AUTO_SERVICE=1` or CI).
  - Installers run `racon-cli setup --yes` to choose/download a serving model and install
    the startup service.
  - Manual: `racon-cli setup`, `racon-cli service status|start|stop|restart|uninstall`.
- Backups: use PostgreSQL dump (`deploy/linux/backup.sh` or compose `pg_dump`); dumps contain
  key hashes/chat data and are secrets. Never commit `db/racon-postgres.sql` dumps.
- Verification: `deploy/linux/verify.sh`, public route checks, `curl /health`, admin/DemicDB
  token checks, `pytest` focused suites, `npm --prefix apps/cli test`.
- Public browser-node WASM vendor bundle (`website/serve/vendor/`, ~71 MB) is kept out of
  git as a large binary; deployed site carries it. Small `serve.js`/`worker.js` and images
  are tracked.

---

## 5. Historical USB Kit Note

Earlier Windows→Linux USB kit procedures (pre-2026-12 Linux deployment) are superseded by
this current state and the repository docs. The current handoff for agents is
[`AGENTS.md`](AGENTS.md); current deployment/operations guides are
[`docs/SERVER_DEPLOYMENT.md`](docs/SERVER_DEPLOYMENT.md),
[`docs/LINUX_SERVER.md`](docs/LINUX_SERVER.md), and
[`docs/OPERATIONS.md`](docs/OPERATIONS.md). No credential files are ever included here.
