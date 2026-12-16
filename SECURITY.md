# Security Policy — RACoN

## Reporting a vulnerability

Please **do not** open a public issue for security bugs. Email the maintainers privately
(see repository owner profile) with description/impact, reproduction steps or proof of
concept, and affected version/commit/surface (`/v1`, `/admin`, `/demicdb`, worker
enrollment, web chat, desktop, CLI).

We aim to acknowledge within 3 business days and ship a fix or mitigation before public
disclosure.

## Supported version

Only the latest `main` release is supported. Current snapshot: app **1.5.3**, CLI
**1.6.0** (2026-12-16).

---

## Credentials and the research snapshot

**The repository and research snapshot contain no credentials and require none for local
research/testing.** Excluded secrets include:

- `AUTH_TOKEN`, `RACON_CLIENT_TOKEN`, `RACON_JOIN_CODE` production values
- `POSTGRES_PASSWORD` and production database dumps
- Google OAuth client ID/secret, `chat.env`
- Cloudflare tunnel credential JSON / `cert.pem`
- `rk_…` inference keys and `cli-auth.json` / `client.json` / `gateway.json`
- `HF_TOKEN`, `TOGETHER_API_KEY`, `SUPABASE_*` keys
- GGUF model files, installer binaries, prebuilt images

Tests use `tests/conftest.py` deterministic test token and isolated temporary paths; local
sandboxes use `.env.example` / `chat/chat.env.example` placeholders. Never commit real
values or paste them into issues/docs/zip files.

---

## Current auth surfaces

| Surface | Audience | Authentication |
|---|---|---|
| Public website (`/`, `/join`, `/serve`, downloads) | anyone | none (static; no secrets embedded) |
| Public web chat (`/chat`, `/chat/api/*`) | browser users | session cookie; guest allowance; email/password (PBKDF2-HMAC-SHA256) or optional Google OAuth (PKCE) |
| Profile API keys (`/chat/profile`, `/chat/api/profile/keys`) | signed-in chat users | session cookie; creates/revokes own `rk_` inference keys |
| OpenAI-compatible `/v1/*` | API-key holders | `rk_…` key (SHA-256 at rest, inference scope, rate limit); one active key per user; one active device at a time (`X-RACoN-Device`, 409 `key_in_use`) |
| Coordinator `/api/v1/*` | desktop/admin clients | `AUTH_TOKEN` (admin) or `RACON_CLIENT_TOKEN` (limited client) via headers/query |
| Admin API `/api/v1/admin/*` | operator only | `AUTH_TOKEN` admin scope only; client token gets 403; inference keys get 403 |
| Admin UI `/admin` | operator | browser login → `AUTH_TOKEN` stored in sessionStorage; all data via admin APIs |
| DemicDB UI `/demicdb` (`/admin/demicdb`) | operator | same admin token login + `/api/v1/admin/demicdb/*` admin-protected |
| Worker ingress (`/enroll`, `/heartbeat`, `/tasks/claim|progress|report`) | workers | Ed25519 signatures + session token; invite/join code for enrollment; operator approval/revocation |
| `/enroll`, `/discover`, `/worker/health` | workers/public probes | signed envelope for enroll; discover/health are read-only public metadata |
| Web chat → coordinator bridge (`/api/v1/network/*`) | chat service | coordinator token header (server-side only) |

Notes:
- `AUTH_TOKEN` is effectively a root operator password. Treat it like one; rotate if
  exposed. It is never embedded in client builds or served to browsers except when entered
  in `/admin` or `/demicdb` login.
- `RACON_CLIENT_TOKEN` is limited scope and must never be the admin token or vendor secret.
- Google access tokens are never stored; only verified Google subject/profile metadata.
- Admin world-map API intentionally anonymizes worker identity: 8-char HMAC-SHA256 labels
  and approximate city geolocation; raw IPs, names, node IDs are server-side only.
- DemicDB identifiers validated against live catalog; values bound parameters; catalog type
  casts; `ctid` row targeting; views read-only; all requests admin-token gated.
- Device lock is held for the duration of an active `/v1` request/stream and released on
  completion/disconnect; late cancelled task results are acknowledged idempotently.

---

## Operator hardening checklist

1. **Generate fresh secrets per install.** Never reuse kit/example values (`AUTH_TOKEN`,
   `RACON_CLIENT_TOKEN`, `POSTGRES_PASSWORD`, OAuth client secret, tunnel credentials,
   `TOGETHER_API_KEY`, `HF_TOKEN`).
2. **Keep ingress scoped.** Public tunnel config (`website/cloudflared/config.yml`) routes
   only intended paths; `/admin`, `/demicdb`, `/api/*` remain admin-token gated. Worker
   ingress is signed; use a non-default join code and deliberate auto-approve setting for
   open deployments, or disable auto-join/auto-approve for stricter networks.
3. **Rotate/revoke keys.** Inference keys are SHA-256 hashed; creating a new key revokes the
   previous active key for that web user; revoke unused keys via profile/admin. Rotate
   `AUTH_TOKEN` if leaked.
4. **Keep CORS tight.** Prefer explicit `RACON_CORS_ORIGINS` over `*` on internet-facing
   installs.
5. **TLS everywhere.** Remote clients should use HTTPS (public tunnel/domain). Loopback
   desktop engine is local-only; `--allow-http` is for trusted private networks only.
6. **Database backups are secrets.** Dumps contain key hashes, chat data, routing history;
   encrypt and keep off public sources. `db/schema-postgres.sql` is DDL-only.
7. **Dependency/base-image patching.** Rebuild images via `deploy/linux/update.sh`; watch
   advisories for nginx/postgres/Python/Node/ONNX dependencies.
8. **Do not expose host internals** such as `/etc/cloudflared` credentials, `.env`,
   `chat.env`, `client.json`, `gateway.json`, `cli-auth.json` or model vendor files in
   repositories, zip archives, logs or screenshots.

## Threat model summary

- Public static site: integrity/defacement risk; no secrets; served read-only container.
- Public API: key guessing/abuse controlled by rate limits, hashed keys, scopes, device
  lock; model output untrusted; request size limits on ingress.
- Worker plane: malicious/compromised workers constrained by signed envelopes, assigned-node
  binding, expiry, result signature verification, trust approval/revocation, lease caps.
- Admin/DemicDB: full operator power; protected only by admin token and transport; never
  expose admin token to clients or untrusted users; no SQL console/arbitrary SQL injection
  surface.
- Web chat: account takeover/CSRF/XSS/spam; cookies HttpOnly; static pages CSP-compatible
  (no inline scripts/styles/CDN); guest allowance server-side; secrets server-side only.
- Supply chain/models: only HTTPS downloads with SHA-256 verification where catalog pins;
  downloaded models run locally; third-party model behavior is out of scope for platform
  security.

In scope: coordinator API/auth, admin/DemicDB/world-map, worker enrollment/leases,
web chat backend/defaults, CLI credential handling, install scripts, Dockerfiles/compose.
Out of scope: vulnerabilities in third-party models, Cloudflare/Tailscale account
misconfiguration, physical access to an unlocked server.
