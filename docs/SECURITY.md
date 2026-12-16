# RACoN Security Architecture & Guidelines (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.6.0
See root [`../SECURITY.md`](../SECURITY.md) for reporting policy, current auth surface table,
and operator hardening checklist. This page details the implementation boundaries.

## 1. Credential classes

| Secret | Owner | Storage/Handling |
|---|---|---|
| `AUTH_TOKEN` | operator admin | server-side `.env`; admin/DemicDB browser login stores in `sessionStorage`; never in client builds or web pages |
| `RACON_CLIENT_TOKEN` | limited desktop/client scope | server-side env / installer-generated `client.json`; 403 on admin routes/settings changes |
| `rk_…` API keys | inference holders / web chat users | plaintext shown once; SHA-256 digest in `api_keys`; scopes `inference`; rate limit; revocable |
| Web chat sessions | browser users | random token hash (SHA-256) in `web_chat_sessions`; HttpOnly cookie; PBKDF2-HMAC-SHA256 password hashes |
| Google OAuth | optional operator config | `RACON_CHAT_GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI` in `chat.env`; PKCE; no Google access token stored |
| Worker identity | worker node | Ed25519 keypair in worker data dir; signed enrollment/heartbeat/task/result envelopes; worker session tokens |
| Cloudflare tunnel | operator host | `/etc/cloudflared` (credentials/cert) on server only; never committed |
| PostgreSQL | operator host | `POSTGRES_PASSWORD` in `.env`/`chat.env`; host port not published |
| Optional providers | operator env | `TOGETHER_API_KEY`, `HF_TOKEN`, `SUPABASE_*`; server-side only |

The repository and research snapshots contain none of these. `.env.example` and
`chat/chat.env.example` are placeholders only. Tests inject synthetic values.

## 2. Request auth implementation (`backend/racon/api/app.py`)

1. Middleware protects `/api/v1/*` and `/v1/*` (normalizes aliases/trailing slashes).
2. Admin/client exact tokens resolved via scope helpers:
   - admin prefix `/api/v1/admin` (and `PUT /api/v1/settings`) reject non-admin with 403.
3. `rk_…` tokens:
   - only allowed on `/v1/*`; verify SHA-256 hash/scope/revocation;
   - sliding-window per-key rate limiter;
   - device lock via `X-RACoN-Device` on active request/stream; second device gets
     `409 key_in_use`; lock released when body iterator finishes/errors.
4. Missing/invalid credentials return 401 with clear error envelope.
5. `/health`, static pages, `/discover`, `/worker/health` remain public.

## 3. Admin / DemicDB / world map

- `/admin`, `/demicdb`, `/admin/demicdb` HTML pages are public shells with token login;
  all data endpoints are under `/api/v1/admin/*` (admin-only). DemicDB APIs are under
  `/api/v1/admin/demicdb/*`.
- DemicDB SQL safety:
  - schema/table existence validated via live catalog queries (`pg_class`/inspector);
  - columns validated against introspected columns for order/filter/write;
  - filter operators/directions whitelisted; limit/offset clamped;
  - values always bound parameters; PostgreSQL casts use catalog `format_type`;
  - row targeting validated `ctid` regex on PostgreSQL; `rowid` integer on SQLite fallback;
  - views read-only; no arbitrary SQL/DDL/SQL console; generated/read-only columns rejected.
- World map:
  - raw IP used server-side only; `geoip.py` filters non-global/private/loopback/link-local/
    multicast/reserved/invalid before contacting providers;
  - cached HTTPS city-level lookups; provider results sanitized; failures unlocated;
  - API exposes HMAC-SHA256 8-hex worker labels (`RACON_WORKER_LABEL_SECRET` or auth token)
    and never raw IP/hostname/name/node id; local/probe nodes excluded.

## 4. Web chat controls

- Guest allowance counted server-side; free prompt limit configurable.
- Session cookie HttpOnly; password hashing PBKDF2-HMAC-SHA256 (210k iterations); session
  token hashes only.
- Google OAuth uses state cookie + PKCE; verified email linking; no provider access tokens
  persisted; Google button hidden unless configured.
- Profile API keys tied to `user_id`; one active key per user via transaction rotation +
  partial unique index; plaintext shown once; revoke deletes active status immediately.
- Personalized users bypass shared semantic cache; web-grounded answers excluded from
  long-lived cache; cache guardrails reject meaning-changing near matches.
- Chat static pages are CSP-safe: no CDN, no inline script/style, no remote font/connect.
- Chat service binds Docker bridge `172.17.0.1:8080`, proxied by website nginx under `/chat`.
- User deletion via `manage_users.py delete --yes` cascades sessions, conversations,
  messages, memory, profile API keys.

## 5. Worker protocol security

- Enrollment requires valid invite or join code; Ed25519 signature verified; optional
  auto-approve controlled by `RACON_AUTO_APPROVE_WORKERS`; revocation rejects later claims.
- Heartbeats task claims/results use signed envelopes; result accepted only from node
  assigned to task; duplicate/out-of-order progress sequence rejected; payload limits.
- Task expiry enforced; cancellation signed and delivered via heartbeat/claim; leases
  prevent double-booking and release on timeout/result/failure/cancel.
- A worker with no runtime/model returns explicit failure; no placeholder/fabricated result.
- Worker agents may execute local model inference/tools only on their own machine; model
  output is untrusted input to downstream synthesis.

## 6. Secrets hygiene / deployment

- Compose requires `AUTH_TOKEN`; `.env`, `chat.env`, tunnel creds, DB dumps, keys, model
  binaries excluded by `.gitignore`.
- If a secret is ever exposed: rotate it immediately (deleting later commits does not undo
  exposure). Cloudflare tunnel credentials, OAuth client secret, database password, admin/
  client tokens, provider API keys, worker keys.
- Backups are sensitive: key hashes, user/chat data, routing history; encrypt and don't
  share publicly.
- Public ingress config routes only intended paths and keeps admin data token-gated.
- Current risk model and hardening checklist: [`../SECURITY.md`](../SECURITY.md) and
  [`THREAT_MODEL_PUBLIC.md`](THREAT_MODEL_PUBLIC.md).
