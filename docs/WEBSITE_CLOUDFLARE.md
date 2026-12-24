# Website and Cloudflare Ingress (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.3

`https://racon.metademic.org` is published through a Cloudflare Tunnel from the Linux
server. Origins bind behind the tunnel; no external CDN is required by the website/chat.

> Tunnel UUID/credentials live only on the server (e.g., `/etc/cloudflared/`) and are
> excluded from git. `website/cloudflared/config.yml` is the sanitized route template.

## 1. Routing map

`cloudflared` routes configured paths to coordinator `http://127.0.0.1:8765` or website
`http://127.0.0.1:80`:

| Path | Origin | Notes |
|---|---|---|
| `^/v1/.*` | coordinator | OpenAI-compatible gateway (`rk_` keys/shared tokens) |
| `^/health$` | coordinator | liveness |
| `^/admin(/.*)?$` | coordinator | `/admin` UI, `/admin/world-geo.json`, admin APIs are under `/api/...` |
| `^/demicdb(/.*)?$` | coordinator | DemicDB UI + `/api/v1/admin/demicdb/*` |
| `^/api/.*` | coordinator | management/admin APIs; `/api/v1/admin/*` admin-only |
| `^/chat/completions/?$`, `^/models/?$` | coordinator | OpenAI base-URL aliases without `/v1` |
| `^/(enroll\|heartbeat\|discover\|worker/health)$` | coordinator | signed worker ingress |
| `^/tasks/(claim\|progress\|report)$` | coordinator | signed/session worker task endpoints |
| everything else | website `racon-site` nginx :80 | `/`, `/join`, `/serve`, `/assets/*`, `/downloads/*`, `/api.html`; nginx proxies `/chat` to host chat service |

Chat service (`racon-chat.service`) binds Docker bridge `172.17.0.1:8080`; website nginx
`location /chat` proxies with SSE buffering off. Website `/health` also proxies built-in
`racn-coordinator:8765` for direct LAN site checks.

### 1.1 Landing-page live world map

The landing page (`/`) shows a live **World map** section directly after the “Runs on your machines.” section. Browser JS (`/world-map.js`, styles `/world-map.css`) fetches SVG land geometry from `/admin/world-geo.json` and polls `GET /api/v1/public/world-map` every 4 seconds (no admin token; sanitized/trimmed payload; revoked/local/probe nodes excluded). The public landing map renders one status dot per country (no worker names/labels); green if any node in the country is online, black if all are offline, amber pending; counts and tooltips update automatically as workers heartbeat or go offline. The admin map still shows per-worker encrypted labels. Website nginx proxies `/api/` and `/admin/world-geo.json` to `racn-coordinator` for direct/LAN use; Cloudflare routes the same paths directly in production.

## 2. Website pages and assets (`website/`)

- `/` — product/landing page, install/download cards, CLI install snippet (1.8.2 tarball,
  login/setup commands), **Voice** section (`#voice`) with web-chat usage and the one-command
  portable-Python worker setup (`racon-cli voice setup`: packages + faster-whisper-small +
  NeuTTS Mini 1 + serving selection + worker restart), API/release links.
  Release table and landing copy track CLI 1.8.2.
- `/api.html` — API guide; points to `/chat/profile` for API keys (one active key per
  account, one device at a time).
- `/join` — phone join / browser worker landing + downloads.
- `/serve` — browser-node worker page using ONNX/transformers WASM (`serve.html`,
  `serve/engine.js`, `serve/serve.js`, `serve/worker.js`).
  - `serve/vendor/` (~71 MB wasm runtime files) is gitignored as a large binary and present
    on the deployed site/release; `serve/serve.js` and `worker.js` are tracked.
- Static assets: `assets/` fonts/images (`racon-avatar-256.webp`, `mesh-bg-1600.webp`,
  mark/banner/icons), `join.css`, `join.js`, `join.webmanifest`, `style.css`, `app.js`,
  `js-flag.js`.
- `downloads/` bind mount (server-side) contains CLI installers/tarballs and desktop
  installers. Public download URLs are `/downloads/<file>`.

`website/nginx.conf` includes security headers (nosniff, referrer policy, frame deny, CSP)
and `/chat` proxy; `/serve` has scoped CSP/COOP/COEP for WASM threads.

## 3. Cloudflare tunnel operations

```bash
sudo systemctl status cloudflared
sudo journalctl -u cloudflared -n 100 --no-pager
# after editing /etc/cloudflared/config.yml
sudo systemctl restart cloudflared
curl -fsS https://racon.metademic.org/health
curl -fsS https://racon.metademic.org/chat/api/health
```

- Ingress rules are evaluated in order; specific routes must precede catch-all website rule.
- Keep admin/DemicDB APIs behind admin token; worker ingress is app-authenticated by
  signatures/invites; never expose PostgreSQL port or tunnel credential files.
- When the server is restarting, brief 502/530 can occur until coordinator/tunnel recover.

## 4. Publishing updates

- Website container rebuild:
  `docker compose -f docker-compose.yml -f docker-compose.linux.yml up -d --build --no-deps racon-site`
- CLI tarball: `npm pack ./apps/cli --pack-destination downloads`, update Homebrew formula
  SHA-256 and website command/file links, verify install from fresh temp prefix.
- Coordinator/DemicDB/admin UI changes: rebuild `racn-coordinator` image (static UI and
  backend are baked into image).
- Chat static/backend changes: update `chat/static/` and restart `racon-chat.service`; bump
  asset query versions when JS/CSS/HTML change (current `chat.css/js?v=1.17`).

## 5. Credentials notice

No production tokens/credentials live in website assets, repo, or snapshots. Admin/DemicDB
logins ask for the server `AUTH_TOKEN`; profile API keys are per-user and stored hashed.
