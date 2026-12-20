# RACoN Server Deployment (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.3

RACoN’s deployable server is the Docker Compose stack plus optional host services (web chat,
Cloudflare tunnel, SearXNG). Public domain: `https://racon.metademic.org`.

> **Credentials:** never commit server `.env`, `chat.env`, tunnel credentials, API keys or
> DB dumps. Use fresh per-install secrets. Tests/local research need no production creds.

## 1. Components

`docker-compose.yml`:
- `racn-postgres` (PostgreSQL 16; db `racon`; internal 5432)
- `racn-coordinator` (`racon-server:1.4`, host :8765; unified FastAPI)
- `racn-model-registry` (:8001; shared models volume)
- `racn-llama` (:8080; optional llama.cpp proxy)
- `racn-webapp` (:3000; legacy web shell, optional)

`docker-compose.linux.yml` adds:
- `racon-site` (`racon-site:0.2.0`, host :80; static site + downloads bind mount
  `./downloads:/usr/share/nginx/downloads:ro`, read-only container).

Host services:
- `racon-chat.service`: web chat FastAPI, `172.17.0.1:8080` (Docker bridge only).
- `cloudflared.service`: Cloudflare Tunnel for public routes.
- optional SearXNG `127.0.0.1:8888` for web chat search.
- `racon-stack.service` + `racon-watchdog.timer` on Linux kit for boot/recovery.

Named volumes: `racon_racon-data`, `racon_racon-models`, `racon_racon-postgres-data`.

## 2. Configuration

Copy `.env.example` → `.env` and set fresh local/production values:
- `AUTH_TOKEN` (admin/root-equivalent), `RACON_CLIENT_TOKEN` (limited client),
  `POSTGRES_USER/PASSWORD/DB`, `RACON_JOIN_CODE`, `RACON_AUTO_APPROVE_WORKERS`,
  `RACON_CORS_ORIGINS`, `RACON_PUBLIC_URL=https://racon.metademic.org`.
- Coordinator pins `RACON_RUNTIME=llama_cpp` unless `RACON_SERVER_RUNTIME=ollama`;
  context via `RACON_SERVER_CONTEXT_SIZE` (default 32768), not desktop `RACON_CONTEXT_SIZE`.
- Optional: `TOGETHER_ENABLED`/`TOGETHER_API_KEY`, `HF_TOKEN`, Supabase keys, cluster flags.

Web chat config `chat/chat.env` (mode 600) from `chat/chat.env.example` (coordinator URL/token,
Ollama fallback, semantic cache, SearXNG, memory, optional Google OAuth, PostgreSQL vars).

## 3. Start/update

```bash
docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d --build
# update images after source changes
docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d --build --no-deps racn-coordinator
# web chat
sudo systemctl restart racon-chat.service
# website only
docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d --build --no-deps racon-site
```

Current website container also proxies `/chat` → host chat service and `/health` → coordinator
with deferred Docker DNS resolver.

## 4. Cloudflare Tunnel ingress

`website/cloudflared/config.yml` (sanitized repo copy; live credentials at
`/etc/cloudflared/` on the server) routes:

| Path | Service |
|---|---|
| `^/v1/.*`, `^/health$`, `^/api/.*` | `http://127.0.0.1:8765` |
| `^/admin(/.*)?$` | coordinator (`/admin`, admin API) |
| `^/demicdb(/.*)?$` | coordinator (`/demicdb`, DemicDB API) |
| `^/chat/completions/?$`, `^/models/?$` | coordinator OpenAI aliases |
| `^/(enroll\|heartbeat\|discover\|worker/health)$`, `^/tasks/(claim\|progress\|report)$` | coordinator worker ingress (signed) |
| everything else, including `/chat` via nginx proxy | website `http://127.0.0.1:80` |

Worker ingress is protected by Ed25519 signatures + invite/join code; admin/DemicDB data
requires admin token.

## 5. Workers

- Remote/install `racon-cli` (`install-cli.sh/.ps1`, npm global `@metademic/racon`, or
  Homebrew formula), then:
  - `racon-cli login` (optional, for using network inference with profile API key);
  - `racon-cli setup` chooses/downloads a serving model and installs the startup worker
    service; `racon-cli models serve <id>` adjusts advertised models.
- Legacy desktop worker can still enroll via `RACON_COORDINATOR_URL`/join code.
- Coordinator defaults worker public coordinators to `https://racon.metademic.org`; local
  loopback coordinator only with `RACON_WORKER_LOCAL=1` or explicit URL.


## 5b. CI/CD deployment

Production auto-deploy is documented in [`CI_CD.md`](CI_CD.md): protected `main` PR merges trigger
the `deploy` workflow on the self-hosted Ubuntu runner, which invokes `deploy/linux/deploy.sh`
(backup → protected rsync → selective compose/chat deploy → verify → rollback on failure).
Never put `.env`, `chat/chat.env`, tunnel credentials or backups in git.

## 6. Verification / troubleshooting

```bash
curl -fsS https://racon.metademic.org/health
curl -fsS https://racon.metademic.org/chat/api/health
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
docker logs --tail 100 racn-coordinator
```
- 502/connection refused during startup: wait for coordinator health; rebuild only if persistent.
- `racn-webapp` host not found `racn-coordinator`: legacy service DNS/network issue; not
  required for current public stack (admin/DemicDB/chat/site independent).
- Model download failures: check coordinator outbound HTTPS/disk; catalog downloads verify
  SHA-256; Ollama pulls need local Ollama.
- No worker available: check `/admin` Workers/world map, worker service status, join code.

Operational runbook: [`OPERATIONS.md`](OPERATIONS.md); Linux kit:
[`LINUX_SERVER.md`](LINUX_SERVER.md); Cloudflare details:
[`WEBSITE_CLOUDFLARE.md`](WEBSITE_CLOUDFLARE.md).
