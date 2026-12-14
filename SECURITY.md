# Security policy — RACoN

## Reporting a vulnerability

Please **do not** open a public issue for security bugs. Email the maintainers
privately (see the repository owner profile) with:

- a description and impact,
- reproduction steps or a proof of concept,
- affected version/commit and surface (`/v1`, `/admin`, worker enrolment, desktop).

We aim to acknowledge within 3 business days and to ship a fix or mitigation
before public disclosure. Coordinated disclosure is appreciated.

## Supported versions

Only the latest release on `main` is supported. Older tags will not receive
backports unless a critical vulnerability is announced.

## Threat model (what this repo is/isn't)

RACoN is designed to be self-hosted. The coordinator exposes:

| Surface | Audience | Auth |
|---|---|---|
| Public website (`/`, downloads) | anyone | none (static) |
| OpenAI-compatible API (`/v1/*`, `/chat/completions`, `/models`) | API-key holders | `rk_…` API key (hashed at rest, scoped, revocable) |
| Admin (`/admin`, `/api/v1/admin/*`) | operator only | `AUTH_TOKEN` (admin token) |
| Desktop/web client | operator's users | `RACON_CLIENT_TOKEN` (limited scope, never admin) |
| Worker enrolment (`/enroll`, `/heartbeat`, `/tasks/*`) | tailnet/LAN only — **never public tunnel** | join code + node identity |

**The token is the password.** There is no username/password account or MFA in
this release. Treat `AUTH_TOKEN` like a root password: long, random, unique per
install, stored only in `.env` (mode 600) / `CREDENTIALS.txt`, never committed.

## Operator hardening checklist (read before exposing a server)

Publishing source code does not by itself give anyone access to your server —
access requires your live tokens/keys. But a public repo tells attackers your
endpoints and defaults. Before exposing any install beyond your tailnet:

1. **Generate fresh secrets per install.** Never reuse the values in any kit
   `.env` (`AUTH_TOKEN`, `RACON_CLIENT_TOKEN`, `POSTGRES_PASSWORD`,
   `SUPABASE_SECRET_KEY`, `TOGETHER_API_KEY`, Tailscale key, Cloudflare tunnel
   credentials). `install.sh` regenerates the PostgreSQL password and warns on
   placeholder tokens — heed it.
2. **Put only the website + `/v1` behind the public tunnel.** Keep `/enroll`,
   `/heartbeat`, `/tasks/*` on tailnet/LAN (the shipped
   `deploy/linux/cloudflared-config.yml` already does this — do not widen it).
3. **Revoke unused API keys.** Keys are SHA-256-hashed at rest; a leaked dump
   lets existing `rk_` keys keep working, so rotate by revoking, not by hoping.
4. **Worker network is open-by-invite-code.** Anyone holding the join code can
   enrol a worker. Use a long random join code (not a public string), keep
   `RACON_AUTO_APPROVE_WORKERS` a deliberate choice, and revoke rogue nodes from
   the admin UI. Treat worker-supplied model output as untrusted.
5. **Scope CORS.** Prefer explicit origins (`RACON_CORS_ORIGINS=http://localhost:1420,…`)
   over `*` on any internet-facing install.
6. **TLS everywhere, least-privilege tokens.** Desktop/web clients must only
   ever receive the limited client token — never the admin token or vendor
   secret keys (`SUPABASE_SECRET_KEY`, `TOGETHER_API_KEY` are server-side only).
7. **Patch promptly.** Watch GitHub security advisories for base images and
   dependencies; rebuild with `deploy/linux/update.sh`.
8. **Backups are secrets.** DB dumps contain key hashes and history. Encrypt
   them, keep them off public repos/drive shares, and rotate keys after any
   suspected exposure.

## What must never be committed

`.env` (anything except `.env.example` with placeholders), Cloudflare
`cert.pem`/tunnel credential JSON, `CREDENTIALS.txt`, production DB dumps,
GGUF models and installer binaries. The repo `.gitignore` enforces this —
if you suspect a secret was ever committed, **rotate it immediately**;
deleting the file in a later commit does not undo exposure.

## Scope

In scope: coordinator API/auth, admin surface, worker enrolment/leases,
desktop client token handling, install scripts, Dockerfiles/compose.
Out of scope: vulnerabilities in third-party models you download, your
Cloudflare/Tailscale account misconfiguration, and issues requiring physical
access to an unlocked server.
