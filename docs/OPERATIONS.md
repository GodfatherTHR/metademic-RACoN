# RACoN Operations & Runbook (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.3

All commands assume the repo/deployment at `/opt/racon` on Linux. **No production
credentials are stored in the repo**; server config lives in gitignored env files.

## 1. Service map

| Component | Runtime | Notes |
|---|---|---|
| `racn-postgres` | Docker | PostgreSQL 16, db `racon`, 22 user tables; host port not published |
| `racn-coordinator` | Docker :8765 | Unified FastAPI: worker ingress, gateway, jobs, admin, DemicDB, admin UI |
| `racn-model-registry` | Docker :8001 | GGUF storage/catalog view |
| `racn-llama` | Docker :8080 | Optional llama.cpp backend/proxy |
| `racn-webapp` | Docker :3000 | Legacy web shell; optional |
| `racon-site` | Docker :80 (Linux overlay) | Website nginx, downloads mount, `/chat` proxy, `/health` proxy |
| `racon-chat.service` | Host systemd, `172.17.0.1:8080` | Standalone web chat FastAPI |
| `cloudflared.service` | Host systemd | Public tunnel for `racon.metademic.org` |
| SearXNG | Docker/local :8888 | Optional web search for chat |
| `racon-stack.service` / watchdog | Host systemd (Linux kit) | Compose boot + 2-minute recovery |

Compose commands:

```bash
cd /opt/racon
docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d
docker compose -f docker-compose.yml -f docker-compose.linux.yml ps
docker compose -f docker-compose.yml -f docker-compose.linux.yml logs -f racn-coordinator
```

## 2. Current public routes

Cloudflare ingress (`website/cloudflared/config.yml`):
- `/v1/*`, `/health`, `/api/*`, `/admin`, `/demicdb`, `/chat/completions`, `/models`,
  worker ingress paths → coordinator `127.0.0.1:8765`
- everything else → website `127.0.0.1:80` (nginx proxies `/chat` to chat service).

Admin/DemicDB APIs are admin-token gated; inference keys are `/v1` only.

## 3. Health checks

```bash
curl -fsS http://127.0.0.1:8765/health
curl -fsS http://127.0.0.1/health
curl -fsS http://127.0.0.1:8080/chat/api/health
curl -fsS https://racon.metademic.org/health
curl -fsS https://racon.metademic.org/chat/api/health
systemctl status racon-chat.service cloudflared.service
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}'
```

Token scope checks (use local env value, never paste in docs):
- admin token → `GET /api/v1/admin/overview` 200;
- client token → admin endpoint 403, status 200;
- no token → 401; `rk_` key → `/v1/models` 200, admin 403.

## 4. Logs

```bash
docker logs --tail 100 racn-coordinator
docker logs --tail 100 racn-postgres
docker logs --tail 100 racon-site
journalctl -u racon-chat.service -n 100 --no-pager
journalctl -u cloudflared -n 100 --no-pager
tail -f /home/<user>/.local/share/RACoN/worker-service.log   # CLI worker
```

## 5. Database backup / restore

Backups contain key hashes, chat data, routing history — treat as secrets.

```bash
# Logical dump via compose container
docker exec racn-postgres pg_dump -U racon -d racon -Fc > /secure/racon-$(date +%Y%m%d).dump
# Kit helper
sudo /opt/racon/deploy/linux/backup.sh               # config + dump + manifest
sudo /opt/racon/deploy/linux/backup.sh --with-models
```

Restore (empty/recreated DB; stop writers first):

```bash
docker exec -i racn-postgres pg_restore -U racon -d racon --clean --if-exists < backup.dump
```

Schema DDL only: `db/schema-postgres.sql`. Never commit data dumps.

## 6. Model / worker operations

- Add/select model via CLI: `racon-cli models catalog`, `models pull <id>`,
  `models serving`, `models serve <id>`; `racon-cli setup` picks/downloads + installs startup
  service.
- Worker service: `racon-cli service status|start|stop|restart|uninstall`; logs in data dir.
- Approve/revoke nodes in `/admin` Workers tab or admin API
  `POST /api/v1/admin/workers/{node_id}/approve|revoke`.
- Invites: `/admin` Downloads/invites or `POST /api/v1/admin/invites`.
- Coordinator context size: compose uses `RACON_SERVER_CONTEXT_SIZE` (default 32768) so it
  does not inherit a desktop `.env` 262144 value that can crash llama-server on small hosts.
- Runtime: coordinator pins `RACON_RUNTIME=llama_cpp` unless `RACON_SERVER_RUNTIME=ollama`.

## 7. Web chat operations

- Service: `sudo systemctl restart racon-chat.service`; config `chat/chat.env` mode 600.
- Users: `cd /opt/racon/chat && .venv/bin/python manage_users.py list|show|revoke|delete`.
- Google OAuth optional; if configured, callback URI must match
  `https://racon.metademic.org/chat/api/auth/google/callback`.
- Chat DB tables are `web_chat_*`; profile keys are coordinator `api_keys` with `user_id`.
- SearXNG optional at `127.0.0.1:8888`; chat fails open without it.

## 8. Admin / DemicDB operations

- `/admin` and `/demicdb` use same `AUTH_TOKEN`; token stored only in browser tab
  sessionStorage; lock clears it.
- DemicDB can CRUD any non-system PostgreSQL table. Prefer row editor for small fixes;
  respect FKs/application invariants; use backups before bulk edits.
- World map geolocation caches results in-process; disable with `RACON_GEOIP_DISABLED=1`;
  raw IPs/names are never returned by `/api/v1/admin/world-map`.

## 9. Incident/response

- Revoke compromised inference key in `/chat/profile` (owner) or `/admin` API keys/revoke;
  creating a new profile key revokes previous active key.
- Revoke rogue worker in admin; rotate join code/auto-approval policy as needed.
- Rotate `AUTH_TOKEN`/`RACON_CLIENT_TOKEN`/`POSTGRES_PASSWORD`/OAuth/tunnel credentials if
  suspected leaked; restart affected services.
- Disable Cloudflare ingress quickly by stopping `cloudflared.service` (or edit config).
- Never paste tokens into chat/docs/screenshots; rotate after exposure.


## 11. CI/CD and automatic deployment

See [`CI_CD.md`](CI_CD.md). Merges to `main` deploy via a self-hosted GitHub Actions runner using
`sudo /opt/racon/deploy/linux/deploy.sh --source "$GITHUB_WORKSPACE" --ref "$GITHUB_SHA"`. The
script backs up first, preserves runtime files, deploys changed components, verifies health, and
supports `--rollback`. Manual updates: `sudo bash deploy/linux/deploy.sh --source <checkout> --ref <sha>`.

## 10. Linux kit scripts (`deploy/linux/`)

`status.sh`, `verify.sh`, `update.sh`, `backup.sh`, `uninstall.sh`, `watchdog.sh`.
`uninstall.sh` keeps data by default; `--purge` deletes `/opt/racon` and volumes—use only on
explicit request. See [`LINUX_SERVER.md`](LINUX_SERVER.md).
