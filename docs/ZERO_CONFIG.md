# Zero-Config Join & Worker Setup (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.1

## Coordinator defaults (`racon/netdefaults.py`)

- Public coordinator default: `https://racon.metademic.org` (Cloudflare Tunnel fronts the
  coordinator).
- Explicit `RACON_COORDINATOR_URL` always overrides.
- Loopback `http://127.0.0.1:8765` is used only when `RACON_WORKER_LOCAL=1` (or true/yes/on)
  and reachable — prevents accidental enrollment into an unrelated local service.
- Default join code: `RCN-PUBLIC-JOIN` (override with `RACON_JOIN_CODE`). Auto-approval
  controlled by `RACON_AUTO_APPROVE_WORKERS`.
- `client.json` (`racon/client_config.py`) can carry `api_base`, `auth_token`,
  `coordinator_url`; installers seed it. CLI credential resolution:
  `cli-auth.json` (from `racon-cli login`) → `client.json` → `gateway.json` → env.

## Worker onboarding

```bash
racon-cli login        # paste profile API key for inference (optional for serving)
racon-cli setup        # choose/download serving model + install/start startup service
racon-cli service status
racon-cli worker       # foreground mode
```

- `setup` reuses local/Ollama models when available, otherwise downloads a fast CPU-friendly
  catalog model; sets serving selection; installs per-user startup service (Windows Startup,
  systemd user unit, launch agent, Termux wake-lock).
- Global npm install runs postinstall service install (skip via `RACON_NO_AUTO_SERVICE=1`);
  installers run `racon-cli setup --yes`.
- Models advertised filter: `worker-config.json` `serving_models` or `RACON_WORKER_MODELS`
  for one run; empty = all discovered.
- Worker signs enrollment/heartbeats/results with Ed25519; approval/revocation via admin.

## Discovery

`GET /discover` returns protocol version, auto-join/auto-approve, gateway URL, coordinator
public key; `GET /worker/health` health/nodes. Public domain routes worker ingress paths
(`/enroll`, `/heartbeat`, `/discover`, `/worker/health`, `/tasks/*`) to coordinator; signed
envelopes/invites/approval protect it. No production credentials are required for code
research/tests; local sandbox uses placeholder env values.
