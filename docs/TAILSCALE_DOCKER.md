# Tailscale + Docker Deployment Notes (Current)

**Updated:** 2026-12-16 — app 1.5.3

Current public production ingress is Cloudflare Tunnel for `racon.metademic.org` (see
[`WEBSITE_CLOUDFLARE.md`](WEBSITE_CLOUDFLARE.md)). Tailscale remains supported as an
optional private mesh/private ingress for operators who prefer not to expose admin/worker
paths publicly.

## Compose stack

- `docker-compose.yml`: `racn-postgres`, `racn-coordinator` (:8765),
  `racn-model-registry` (:8001), `racn-llama` (:8080), legacy `racn-webapp` (:3000).
- `docker-compose.linux.yml`: adds `racon-site` website on host :80 with downloads mount.
- Named volumes: `racon_racon-data`, `racon_racon-models`, `racon_racon-postgres-data`.
- Coordinator and PostgreSQL are the core; models volume shared by llama/registry.

## Tailscale usage

- Run Tailscale on the host (not a sidecar container). Remote workers can use
  `RACON_COORDINATOR_URL=http://<tailscale-ip>:8765` and join code; alternatively use the
  public domain (which routes signed worker ingress through Cloudflare Tunnel).
- Admin/API can be reached over tailnet if desired; `/admin` and `/demicdb` remain token
  gated. Do not expose PostgreSQL port.
- Keep `/etc/cloudflared` or any tailnet keys out of repo/snapshots; rotate if exposed.

## Operational checks

```bash
docker compose -f docker-compose.yml -f docker-compose.linux.yml ps
curl -fsS http://127.0.0.1:8765/health
curl -fsS http://127.0.0.1/health
tailscale status
```

See [`SERVER_DEPLOYMENT.md`](SERVER_DEPLOYMENT.md), [`OPERATIONS.md`](OPERATIONS.md), and
[`LINUX_SERVER.md`](LINUX_SERVER.md) for current deployment/runbook details.
