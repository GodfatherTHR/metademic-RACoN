# RACoN Public Ingress Threat Model (Current)

**Updated:** 2026-12-16 — app 1.5.3

This covers the public Cloudflare Tunnel surface for `https://racon.metademic.org` and the
coordinator behind it. Current auth/surface details are in [`../SECURITY.md`](../SECURITY.md)
and [`SECURITY.md`](SECURITY.md).

## Assets

- Admin capabilities (`AUTH_TOKEN`, `/api/v1/admin/*`, `/admin`, `/demicdb`).
- Inference keys (`rk_…`, hashed at rest) and API access/quotas.
- Web chat user accounts/sessions, conversations, memory, OAuth identities.
- Worker identities/trust, task envelopes/results, model availability.
- Database contents/config, OAuth credentials, tunnel credentials, model provider keys.
- Server host resources (CPU/RAM/GPU/disk) and model files.

## Public ingress paths (current)

| Path | Exposure | Auth |
|---|---|---|
| `/`, `/join`, `/serve`, `/assets/*`, `/downloads/*` | static website/downloads | public; no secrets; read-only nginx container |
| `/chat`, `/chat/api/*` | public chat service via website proxy | session cookie / guest allowance; rate limits; Google OAuth optional |
| `/chat/completions`, `/models` | OpenAI aliases | `rk_…` key (or admin/client token as configured) |
| `/v1/*` | OpenAI gateway | `rk_…` key: SHA-256 verify, inference scope, rate limit, device lock |
| `/api/*` | coordinator APIs | admin/client scopes; `/api/v1/admin/*` admin only |
| `/admin`, `/demicdb`, `/admin/*` | admin/DemicDB pages | page shell public; all data via admin-only APIs, token login |
| `/enroll`, `/heartbeat`, `/discover`, `/worker/health`, `/tasks/*` | worker ingress | signed Ed25519 envelopes/session; invite/join code; approval/revocation |

## Threats & mitigations

1. **Admin token compromise** → root access. Mitigations: long random server-only token,
   no client embedding, login UI doesn't leak token, rotate on exposure, restrict ingress,
   DemicDB/DemicDB APIs admin-only. Residual: no MFA in current admin login; operator must
   protect token and host.
2. **Inference key abuse/sharing** → quota/GPU exhaustion, key sharing. Mitigations:
   hashed storage, inference-only scope, per-key rate limit, revocation, one active key per
   web user, one active device per key (`X-RACoN-Device` → 409), request/body limits.
3. **Web chat abuse** → spam/prompt flooding, cross-user data leakage. Mitigations: guest
   allowance server-side, account sessions digest-only HttpOnly cookies, per-user memory/
   conversation scoping, shared cache bypass for personalized users, cache guardrails,
   provider web-search bounded/fail-open.
4. **XSS/CSRF** → session/key theft. Mitigations: chat/website CSP-safe static pages (no
   inline script/style/CDN), escaping, same-origin cookies; admin/DemicDB standalone pages
   use escaped rendering of DB values; admin token not in cookies—it is sent in explicit
   custom headers from sessionStorage.
5. **Worker impersonation/malicious worker** → fake results, resource abuse. Mitigations:
   Ed25519 node identity, signed envelopes, assigned-node binding, expiry, payload caps,
   trust approval/revocation, lease slots/global caps, explicit failure/no fabrication.
6. **Worker key/malicious result injection** → bad synthesis. Mitigations: validate result
   signatures/status/empty output, task assigned binding, max output bounds, synthesis
   marks missing/failed; model output treated as untrusted.
7. **DemicDB SQL injection/destructive errors** → data loss/leak. Mitigations: admin-only,
   identifiers validated against catalog, operator/column/order whitelists, parameter
   binding, catalog casts, `ctid` regex, views read-only, row editor confirmation; no
   arbitrary SQL console.
8. **World map privacy leak** → raw worker IPs/names exposure. Mitigations: server-side-only
   IP usage, public-IP filter, cached provider results, response exposes only 8-hex HMAC
   labels + approximate city/geo and status; local/probe nodes excluded.
9. **Tunnel/credential leakage** → unauthorized ingress. Mitigations: tunnel creds on host
   only (`/etc/cloudflared`), repo config sanitized, `.gitignore` excludes credentials,
   least-privilege paths, operator rotation.
10. **DoS/resource exhaustion** → slow/streaming requests, big payloads, task fan-out.
    Mitigations: body size limits on worker ingress (`MAX_HEARTBEAT_BYTES`, etc.),
    rate limits, task/parallel/token bounds, job timeout/recovery, lease caps, per-node
    slots, streaming disconnect cancellation.
11. **Supply-chain/model downloads** → tampered artifacts. Mitigations: HTTPS-only downloads,
    SHA-256 verification when catalog pins, disk guards, atomic writes; OAuth/provider keys
    server-side only.

## Out of scope / accepted boundaries

- Third-party model behavior/content, provider account misconfiguration, physical access to
  unlocked host, browser security outside app CSP/escaping, availability of external
  optional services (Together AI/Google/SearXNG/Hugging Face) when not configured.
- Local research sandboxes using placeholder/test credentials are not production security
  boundaries; never point them at live data/credentials.
