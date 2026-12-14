# RACoN web chat

The public chat at `https://racon.metademic.org/chat`. It is a separate service from the
coordinator so that a public, unauthenticated surface never shares a process with the
worker ingress or the admin API.

## How an answer is routed

1. The chat asks the coordinator `GET /api/v1/network/availability`. That route reads the
   coordinator's in-process node registry and reports which worker nodes are **active**
   (approved, heartbeat inside 30s, advertises `streaming_chat`) and **free** (running
   fewer tasks than slots, and serving at least one chat model).
2. If a free node exists, the chat streams the answer from it through
   `POST /api/v1/network/node-chat`. If that node fails before its first token, the chat
   falls back to the server model.
3. If no node is free, the chat answers from Ollama on this server
   (`llama3.2:1b-instruct-q4_K_M`).

The availability check has a short timeout and a one-second cache, so the fallback
decision is fast.

## Access

- Three prompts without an account. The allowance is counted server-side per session.
- Sign up or sign in to continue. Pre-login chats are carried into the account.
- Passwords are PBKDF2-HMAC-SHA256 (210,000 iterations). Session tokens are random and
  stored as SHA-256 digests.

## Storage

Separate tables in the same PostgreSQL database as the coordinator, prefixed
`web_chat_`: `web_chat_users`, `web_chat_sessions`, `web_chat_conversations`,
`web_chat_messages`. The chat never writes to any other table.

PostgreSQL publishes no host port, so the chat resolves the `racn-postgres` container
address with `docker inspect` at startup and re-resolves it if a connection fails.

## Running it

```bash
sudo systemctl enable --now racon-chat.service
sudo systemctl status racon-chat.service
sudo journalctl -u racon-chat.service -f
```

Configuration lives in `chat.env` (mode 600) and is read at startup. The service binds
`172.17.0.1:8080` - the Docker bridge address - so the website container can proxy to it
through `host.docker.internal` while the LAN cannot reach it directly.

## Files

| Path | Purpose |
|---|---|
| `app.py` | HTTP routes, sessions, the free-prompt gate, SSE streaming |
| `engine.py` | Node availability, node streaming, Ollama fallback |
| `db.py` | `web_chat_*` models and the PostgreSQL connection |
| `security.py` | Password hashing and session tokens |
| `config.py` | Settings and the `chat.env` loader |
| `static/` | The chat page (no CDN, no inline script or style, to satisfy the site CSP) |

## Coordinator routes it depends on

Both live in `backend/racon/api/routes_webchat.py` and are protected by the normal
`/api/v1` token middleware:

- `GET /api/v1/network/availability`
- `POST /api/v1/network/node-chat`
