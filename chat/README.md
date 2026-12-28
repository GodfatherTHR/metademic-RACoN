# RACoN web chat (Current)

**Updated:** 2026-12-24 — app 1.5.3 / chat assets `v=1.21`
For research agents: [`../AGENTS.md`](../AGENTS.md), [`../COLLABORATOR.md`](../COLLABORATOR.md),
and [`../docs/WEB_CHAT.md`](../docs/WEB_CHAT.md). No credentials are included in the repo;
local research can use placeholder `chat.env` values and email/password login (Google OAuth
is optional).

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

## Sign in with Google

The auth modal offers **Continue with Google** alongside email/password. It uses Google
OAuth 2.0 Authorization Code flow with PKCE. Set these in `chat.env` to enable it:

```dotenv
RACON_CHAT_GOOGLE_CLIENT_ID=...
RACON_CHAT_GOOGLE_CLIENT_SECRET=...
RACON_CHAT_GOOGLE_REDIRECT_URI=https://racon.metademic.org/chat/api/auth/google/callback
```

In Google Cloud Console create an **OAuth 2.0 Client ID** of type **Web application**:

- Authorized JavaScript origin: `https://racon.metademic.org`
- Authorized redirect URI: `https://racon.metademic.org/chat/api/auth/google/callback`
- Scopes: `openid`, `email`, `profile`

The first Google sign-in creates an account automatically. If a password account already
exists with the same verified Google email, the two are linked. Google-only accounts store
`google_sub` and `avatar_url`; Google access tokens are never stored. Existing email/password
login stays available, and pre-login guest chats are carried into the account.

The Google button only appears when both client ID and secret are configured. Routes:
`/chat/api/auth/google/start` and `/chat/api/auth/google/callback`.

### Desktop app sign-in (Google device authorization)

RACoN Desktop reuses the same Google OAuth web client — no extra Google Cloud redirect URI
is needed. The app calls `POST /chat/api/auth/device/start` with its device name/platform,
then opens the returned `https://racon.metademic.org/chat/device?code=...` page in the system
browser. That page uses the existing Google flow (with a validated same-origin `next` path)
and asks the signed-in user to approve the computer. The app polls
`POST /chat/api/auth/device/poll` with the secret `device_code`; on approval the server issues
a new `rk_...` API key (replacing any active key on the account), records a desktop device,
and the app saves `cli-auth.json` + `desktop-auth.json`. `POST /chat/api/auth/device/revoke`
(authenticated by that API key) revokes it on sign-out.

PostgreSQL adds `web_chat_device_auth` (hashed device codes, user codes, status, expiry,
approval/consume timestamps, device metadata) and `web_chat_desktop_devices` (account-linked
installs). Workers include the saved `rk_` key as `account_token` during enrollment; the
coordinator verifies it against `api_keys` + `web_chat_users` and stores verified owner
identity on `nodes` (`owner_user_id`, `owner_email`, `owner_display_name`, `owner_avatar_url`,
`owner_provider`, `owner_linked_at`). Admin APIs show the owner on workers and the admin
world map; public world-map payloads strip it.

Routes: `POST /chat/api/auth/device/start`, `GET /chat/api/auth/device/info`,
`POST /chat/api/auth/device/approve`, `POST /chat/api/auth/device/poll`,
`POST /chat/api/auth/device/revoke`, and page `GET /chat/device`.

## Profile API keys (`/chat/profile`)

Signed-in users manage `racon-cli` inference keys at `/chat/profile` (also linked from the
chat sidebar account menu). Keys are stored as SHA-256 hashes in the coordinator's
`api_keys` table in the same PostgreSQL database, with `user_id` linked to
`web_chat_users(id)` and scoped to `inference`, so the coordinator validates them without
any extra token exchange.

Policy enforced by the chat API and coordinator:

- **One active key per account:** `POST /chat/api/profile/keys` revokes the previous active
  key in the same transaction; a partial unique index enforces it in Postgres.
- **One device at a time:** `racon-cli` sends a stable `X-RACoN-Device` header (per-install
  `device-id` file). The coordinator holds a per-key active-device lock for the duration of
  a request/stream and rejects a second device with `409 key_in_use`.
- The plaintext `rk_...` token is returned exactly once at creation. Revoking a key takes
  effect immediately; deleting a web chat user cascades to their keys.
- The profile page polls `/chat/api/profile/keys` every 5 seconds so `last_used_at` and
  active/revoked state stay current.

Routes: `GET/POST /chat/api/profile/keys`, `DELETE /chat/api/profile/keys/{id}`. Management
CLI `racon-cli login` pastes and validates a key; `racon-cli logout` removes it locally.

### Managing accounts

Users live in `web_chat_users` (linked Google accounts have `google_sub` set). Use the
small management CLI in this directory:

```bash
cd /opt/racon/chat
.venv/bin/python manage_users.py list
.venv/bin/python manage_users.py show someone@example.com
.venv/bin/python manage_users.py revoke someone@example.com   # sign out everywhere, keep chats
.venv/bin/python manage_users.py delete someone@example.com --yes  # delete user + chats + memory
```

`revoke` rotates session token hashes without deleting chat history. `delete` removes the
user, which cascades to sessions, conversations, messages, memories and profile API keys.
Deleting a user does not delete their Google account; manage the OAuth client, consent
screen and branding in Google Cloud Console (APIs & Services → OAuth consent screen /
Credentials).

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
reliable tool-calling: the composer has a **Web: Off / On** toggle, defaulting to **Off**
and enabling only when clicked.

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

## Private per-user RAG (PDF knowledge base)

Each signed-in user has an isolated RAG workspace at `/chat/rag` (also linked from the chat
topbar, sidebar account links, and composer). Upload PDFs there or with the **Upload PDF**
button in the chat composer; **Docs** defaults to **Off** and toggles **Off / On** when clicked to control whether `/chat`
answers use your documents.

- PDFs are parsed with `pypdf` into page-numbered overlapping chunks, embedded locally with the
  same fastembed model as the semantic cache, and stored per user in
  `web_chat_rag_documents` / `web_chat_rag_chunks` (original files are not stored).
- Retrieval always filters by the authenticated `user_id`, so documents and answers are private
  to each account. Guest users must sign in.
- `/chat/rag` lists documents with page/chunk counts, supports deleting documents, and streams
  document-grounded Q&A with page citations. In `/chat`, answers that used documents get a
  **docs** badge and a Sources list (title, filename, page, snippet).
- Defaults: 15 MB PDF limit, 200 pages, 1200 chunks/document, 5 passages retrieved, embedding
  similarity threshold 0.30. Scanned/image-only PDFs need OCR and are rejected with a clear
  message. nginx allows 20 MB bodies on `/chat`.
- RAG-grounded chat answers bypass the shared semantic cache and web search so personal
  document context is never leaked or cached globally.
- API: `GET /chat/api/rag/status`, `GET/POST /chat/api/rag/documents`,
  `DELETE /chat/api/rag/documents/{id}`, `POST /chat/api/rag/query` (SSE).
- Configuration in `chat.env`: `RACON_CHAT_RAG_ENABLED`, `RACON_CHAT_RAG_MAX_UPLOAD_MB`,
  `RACON_CHAT_RAG_MAX_PAGES`, `RACON_CHAT_RAG_MAX_CHUNKS_PER_DOCUMENT`,
  `RACON_CHAT_RAG_CHUNK_CHARS`, `RACON_CHAT_RAG_CHUNK_OVERLAP_CHARS`, `RACON_CHAT_RAG_TOP_K`,
  `RACON_CHAT_RAG_MIN_SCORE`, `RACON_CHAT_RAG_CONTEXT_CHARS`.

## Voice chat (STT + TTS)

The chat composer has a microphone button for voice input and a **Speak: On / Off**
toggle that always starts **Off** on page load (plus a manual **Speak** button on assistant
messages).

- **STT:** browser records an audio clip and posts it to `/chat/api/voice/transcribe`;
  the composer shows a clear voice stage (listening with timer, Stop & send / Cancel,
  transcribing, then thinking), fills the composer, and sends as the next chat message.
- **Mic replies auto-speak:** any message sent from the microphone automatically plays
  the assistant reply aloud, even when **Speak: On / Off** is Off. The toggle still starts
  Off and only enables auto-speak for typed replies when pressed.
- **TTS:** `/chat/api/voice/speak` returns WAV audio for the assistant reply, played in
  the browser. Generated audio is cached twice: server memory+disk LRU
  (`RACON_CHAT_VOICE_CACHE_DIR`) keyed by normalized text/voice/language/model, and
  browser-side per answer. Replaying an answer never re-runs speech synthesis; the
  message button becomes **Replay**, and concurrent identical requests are deduplicated.
  Responses include `X-RACoN-Voice-Cache: hit|miss` and `Cache-Control: private, max-age=86400`.
- **Voice UI:** the thinking indicator includes motion and the mobile voice stage has
  larger touch controls and animated waveform/sheen states (reduced-motion respected).
- **Worker-first routing:** the chat calls the coordinator voice bridge
  (`/api/v1/network/voice/transcribe` and `/speak`). Coordinator picks an active, free
  worker advertising `voice_stt` + `faster-whisper-small` or `voice_tts` +
  `neutts-mini-1`, dispatches a signed task, exchanges short-lived audio artifacts over
  worker-session-authenticated `/api/v1/network/voice/worker/artifact` routes, and returns
  text or WAV.
- **Server fallback:** if no matching worker is active/free, or a worker task fails, the
  chat service runs the same models locally with `faster-whisper` and `neutts` from
  `RACON_CHAT_VOICE_MODEL_DIR` (default `/opt/racon/chat/models/voice`). Set up with:
  ```bash
  python chat/voice_setup.py --model stt
  HF_TOKEN=hf_... python chat/voice_setup.py --model tts   # gated NeuTTS license + token
  ```
  `faster-whisper-small` is public; NeuTTS Mini 1 is gated on Hugging Face (accept the
  license first) and its Intel/AMD runtime requires AVX2. If server TTS is unavailable
  and `RACON_CHAT_VOICE_BROWSER_FALLBACK=true`, the browser uses its built-in
  speechSynthesis voice as a last resort.
- Endpoints: `GET /chat/api/voice/status`, `POST /chat/api/voice/transcribe` (multipart
  `audio`), `POST /chat/api/voice/speak` (`{"text": ...}`).
- Configuration: `RACON_CHAT_VOICE_ENABLED`, `RACON_CHAT_VOICE_STT_MODEL`,
  `RACON_CHAT_VOICE_TTS_MODEL`, `RACON_CHAT_VOICE_MODEL_DIR`,
  `RACON_CHAT_VOICE_CACHE_DIR`, `RACON_CHAT_VOICE_MAX_AUDIO_MB`,
  `RACON_CHAT_VOICE_MAX_TEXT_CHARS`, `RACON_CHAT_VOICE_TTS_VOICE`,
  `RACON_CHAT_VOICE_TTS_LANGUAGE`, `RACON_CHAT_VOICE_WORKER_TIMEOUT`,
  `RACON_CHAT_VOICE_BROWSER_FALLBACK`.
- CLI workers can install everything with one command: `racon-cli voice setup` downloads
  portable Python (no system Python needed), packages, and both voice models, selects them
  for serving, and restarts the worker. After accepting the NeuTTS license, provide a read
  token when prompted or set `HF_TOKEN`. `racon-cli voice status` verifies it.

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
`web_chat_user_memory`, `web_chat_rag_documents`, `web_chat_rag_chunks`. The chat never writes
to any other table.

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
| `rag.py` | Per-user PDF extraction, chunking, local embeddings, private retrieval and citations |
| `voice.py`, `voice_setup.py` | Server STT/TTS fallback (faster-whisper-small + NeuTTS Mini 1) and model downloader |
| `static/rag.html`, `rag.css`, `rag.js` | Private knowledge-base page (`/chat/rag`) |
| `db.py` | `web_chat_*` models and the PostgreSQL connection |
| `security.py` | Password hashing and session tokens |
| `config.py` | Settings and the `chat.env` loader |
| `static/` | The chat page (no CDN, no inline script or style, to satisfy the site CSP) |

## Coordinator routes it depends on

Both live in `backend/racon/api/routes_webchat.py` and are protected by the normal
`/api/v1` token middleware:

- `GET /api/v1/network/availability`
- `POST /api/v1/network/node-chat`
