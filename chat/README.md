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

## Semantic response cache

Before routing a prompt to a node or the server model, the chat checks the PostgreSQL cache
in two layers:

1. **Exact match** on the normalised prompt (case/whitespace/punctuation-insensitive).
2. **Semantic match** using a real local sentence-embedding model —
   `BAAI/bge-small-en-v1.5` (384-dim, ONNX via `fastembed`, running offline from
   `models/fastembed`). Cosine similarity must exceed
   `RACON_CHAT_SEMANTIC_CACHE_THRESHOLD` (default `0.88`, or
   `RACON_CHAT_SEMANTIC_CACHE_GENERATIVE_THRESHOLD` `0.94` for code/creative/generative
   prompts). Entries decay in confidence with age relative to TTL
   (`RACON_CHAT_SEMANTIC_CACHE_TTL_DECAY`, default `0.04`).
3. **Guardrails** reject high-similarity but meaning-changing matches: negation flips,
   different numbers/quantities, opposite intents (increase/decrease, enable/disable,
   ascending/descending), entity swaps (France/Germany, Apple/Google), and currency or
   language swaps. Ambiguous/context-dependent prompts such as "tell me more",
   "this article" or "how does it work" are never cached or matched.

Cached answers stream in small chunks with a short delay so they still feel live, and
display the normal RACoN badge. Error/poisoned responses are never stored; TTL defaults to
`7` days (`RACON_CHAT_SEMANTIC_CACHE_TTL_DAYS`). Existing rows are migrated to the active
embedding model on startup. If the local embedding model is unavailable the service falls
back to a dependency-free hashed lexical embedding so chat never fails. Disable the cache
with `RACON_CHAT_SEMANTIC_CACHE_ENABLED=false`.

## Web search (SearXNG)

The chat can ground answers with live web results using a **self-hosted SearXNG** JSON API
(`127.0.0.1:8888`) — no external API key and no page crawler. Small models do not need
reliable tool-calling: the composer has a **Web: Auto / On / Off** toggle.

- `Off`: never search.
- `On`: always search for the current message.
- `Auto`: search when the prompt is self-contained and looks time-sensitive or
  informational; skip code/creative/greeting/follow-up prompts. Cached semantic answers
  are checked first.

Top results (titles, URLs, engine snippets) are packed into a bounded context block and
injected into the system prompt with instructions to cite `[1]`, `[2]`. Sources are sent
in the SSE `meta` frame, saved with the assistant message (`web_chat_messages.sources`),
and rendered as a **Sources** list in the chat UI. Search failures fail open to a normal
answer. Results are cached in `web_chat_web_cache` for
`RACON_CHAT_WEB_SEARCH_CACHE_TTL_MINUTES` (default 60); web-grounded answers are not put in
the long-lived semantic cache.

Configuration: `RACON_CHAT_WEB_SEARCH_ENABLED`, `RACON_CHAT_SEARXNG_URL`,
`RACON_CHAT_WEB_SEARCH_MAX_RESULTS`, `RACON_CHAT_WEB_SEARCH_TIMEOUT`,
`RACON_CHAT_WEB_SEARCH_CONTEXT_CHARS`, `RACON_CHAT_WEB_SEARCH_SNIPPET_CHARS`,
`RACON_CHAT_WEB_SEARCH_CACHE_TTL_MINUTES`.

## Persistent per-user memory

Signed-in users get durable memory stored in `web_chat_user_memory` (guest sessions do
not persist memory). Memories are captured from explicit phrasing such as
"remember that …", "my name is …", "I prefer …", "I use …", or managed manually in the
**Memory** panel in the composer. Memories are injected into the system prompt for that
user's chats, survive logout/login and server restarts, and are scoped strictly by
`user_id`. Users can view, add, delete, or clear their own memories via
`/chat/api/memory`.

Personalized requests (users with memories) bypass the shared semantic cache and are
never written to it, so one user's personalized answer is never served to another. If a
user has no memories, normal shared semantic caching still applies. Configuration:
`RACON_CHAT_MEMORY_ENABLED`, `RACON_CHAT_MEMORY_MAX_ITEMS` (default 100),
`RACON_CHAT_MEMORY_CONTEXT_CHARS` (default 3000).

## Storage

Separate tables in the same PostgreSQL database as the coordinator, prefixed
`web_chat_`: `web_chat_users`, `web_chat_sessions`, `web_chat_conversations`,
`web_chat_messages`, `web_chat_semantic_cache`, `web_chat_web_cache`,
`web_chat_user_memory`. The chat never writes to any other table.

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
| `semantic_cache.py` | Prompt embeddings, PostgreSQL lookup/store, cache CLI |
| `web_search.py` | SearXNG JSON search, trigger rules, snippet context, web cache |
| `memory.py` | Per-user persistent memory extraction, storage and context formatting |
| `db.py` | `web_chat_*` models and the PostgreSQL connection |
| `security.py` | Password hashing and session tokens |
| `config.py` | Settings and the `chat.env` loader |
| `static/` | The chat page (no CDN, no inline script or style, to satisfy the site CSP) |

## Coordinator routes it depends on

Both live in `backend/racon/api/routes_webchat.py` and are protected by the normal
`/api/v1` token middleware:

- `GET /api/v1/network/availability`
- `POST /api/v1/network/node-chat`
