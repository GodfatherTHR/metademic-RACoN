# RACoN Web Chat — Current Guide

**Service:** `chat/` (standalone FastAPI app + static UI), deployed as host systemd unit
`racon-chat.service` bound to `172.17.0.1:8080`, proxied by website nginx at `/chat`.
**Canonical code:** `chat/app.py`, `chat/engine.py`, `chat/static/`.

## Pages and routes

| Route | Purpose |
|---|---|
| `GET /chat`, `/chat/` | Chat UI (`chat.html`, `chat.css`, `chat.js`; asset version `v=1.21`) |
| `GET /chat/profile` | Profile page: account + API keys + CLI instructions (`profile.html/css/js`) |
| `GET /chat/rag` | Per-user RAG knowledge base: PDF upload, document list, document Q&A (`rag.html/css/js`) |
| `GET /chat/api/health` | Chat service liveness + configured server model |
| `GET /chat/api/network` | Coordinator reachability / free + online worker summary (rendered together in the chat sidebar) |
| `GET /chat/api/bootstrap` | Auth state, feature flags (Google enabled), allowance |
| `POST /chat/api/auth/signup`, `/login`, `/logout` | Email/password accounts and sessions |
| `GET /chat/api/auth/google/start`, `/callback` | Google OAuth 2.0 Authorization Code + PKCE |
| `GET/POST /chat/api/profile/keys`, `DELETE /chat/api/profile/keys/{id}` | Per-user inference API keys |
| `GET/POST/DELETE /chat/api/memory` | Per-user persistent memory |
| `GET /chat/api/rag/status` | Private RAG status: embedding model, limits, document/chunk counts |
| `GET/POST /chat/api/rag/documents`, `DELETE /chat/api/rag/documents/{id}` | Per-user PDF upload, listing, deletion |
| `POST /chat/api/rag/query` | Streaming RAG answer over the signed-in user's PDFs with page citations (SSE) |
| `GET /chat/api/voice/status` | Voice feature status: models, server fallback availability, active voice workers |
| `POST /chat/api/voice/transcribe` | Voice input: multipart audio → text (worker faster-whisper-small first, then server fallback) |
| `POST /chat/api/voice/speak` | Voice output: text → WAV audio (worker NeuTTS Mini 1 first, then server fallback) |
| `GET/POST /chat/api/conversations`, `GET/DELETE /conversations/{id}`, `GET /conversations/{id}/messages` | Conversation history |
| `POST /chat/api/messages` | Chat completion streaming (SSE) with cache/search/memory/RAG injection |

All browser API requests use same-origin session cookies; static chat pages have no CDN and no
inline script/style (CSP-compatible). Login screen shows “Continue with Google” only when
Google client ID + secret are configured in `chat.env`; email/password remains available.

## Accounts and auth

- Passwords: PBKDF2-HMAC-SHA256 (210,000 iterations).
- Session tokens: random, stored only as SHA-256 digests (`web_chat_sessions`), HttpOnly
  cookie; guest allowance (`RACON_CHAT_FREE_PROMPTS`, default 3) counted server-side.
- Google OAuth: verified-email profile fetch; existing email account is linked; new account
  created automatically; only `google_sub`/`avatar_url` stored; Google access tokens never
  persisted.
- Guest conversations created before login can be carried into the account after sign-in.
- User management CLI: `chat/manage_users.py list|show|revoke|delete <email> [--yes]`.
  `delete` cascades sessions/conversations/messages/memories/profile API keys.

**No production credentials are in the repo.** `chat/chat.env.example` shows placeholders;
Google login can simply be left unconfigured for local research.

Admin overview worker counts (`workers`) exclude the local coordinator node; chat shows
both `free_count` and `online_count` so an active-but-busy/no-model worker cannot look like
zero free nodes without context.

## Answer routing (`chat/engine.py`)

1. Query coordinator `GET /api/v1/network/availability` (1s cache).
2. Prefer an active free worker (`streaming_chat`, heartbeat ≤30s, free slot); prompts queue
   per node FIFO for slot fairness and local in-flight tracking avoids all prompts picking
   the same node before the next heartbeat.
3. **Sticky conversation affinity:** follow-up turns stay on the conversation's current
   worker (`web_chat_conversations.preferred_node_id`, plus a bounded in-memory LRU) so
   llama.cpp can reuse its prompt/KV cache instead of reprocessing the long prefix.
4. Stream chosen node through `POST /api/v1/network/node-chat` (includes `conversation_id`
   in routing logs).
5. Fallback to server Ollama (`RACON_CHAT_SERVER_MODEL`) when no node is free or node fails
   before the first token; if both fail, return an explicit error (no fabricated answer).

## Model/node selection

Explicit Thinking-style models are deprioritized for public chat when a faster model/node is
free; timed-out nodes cool down briefly. Cancelled web-chat task ids reported in worker
heartbeats are ignored once the coordinator task ledger marks them terminal, so a stale
heartbeat cannot keep a free node marked busy.

## Prompt/KV cache

- Workers and the Python fallback runtime start `llama-server` with `cache_prompt: true`.
- On llama.cpp builds that support it (`--cache-disk`, e.g. b13723), RACoN enables the
  persistent disk prompt/KV cache at `<RACoN data dir>/llama-cache` with a default 4096 MiB
  cap (`RACON_CACHE_DISK`, `RACON_CACHE_DISK_MAX_MB`). Long-context conversations reuse
  matching prefix checkpoints across RAM eviction and server restarts.
- Optional `--cache-reuse` is controlled by `RACON_LLAMA_CACHE_REUSE` (CLI worker) /
  `RACON_CACHE_REUSE` (Python runtime).
- Sticky routing keeps a conversation on the same worker so its cache hits; if that worker
  is unavailable, chat falls back to another eligible node and updates affinity.

## Semantic cache

- Exact normalized prompt match + semantic similarity over a real local ONNX embedding
  model `BAAI/bge-small-en-v1.5` (`fastembed`, cached under `chat/models/fastembed`).
- Thresholds default `0.88` (`0.94` generative/code/creative), TTL decay relative to 7-day
  TTL. Guardrails reject negation flips, number/entity/intent/language/currency changes and
  ambiguous follow-ups (“tell me more”, etc.). Dependency-free hashed lexical fallback if
  embedding model unavailable.
- Personalized users (with memory) bypass shared cache; web-grounded answers are not put in
  long-lived semantic cache; cached answers stream in chunks for live feel.
- Stored in PostgreSQL `web_chat_semantic_cache`; config via `RACON_CHAT_SEMANTIC_*`.

## Web search (self-hosted SearXNG)

- `chat/web_search.py` calls SearXNG JSON API (`127.0.0.1:8888`) — no external API key/crawler.
- Composer toggle: **Web: Off / On**, defaulting to **Off** on every page load and enabling
  only when pressed; On always searches the web for that turn (no localStorage persistence).
  The backend API still accepts `auto` for non-UI clients; `self-contained prompts; skips
  code/creative/greeting/follow-up; cache first` applies when auto mode is used.
- Bounded snippets injected with citation instructions `[1]`, `[2]`; sources sent in SSE
  `meta`, saved in `web_chat_messages.sources`, rendered in UI. Search failures fail open.
- Results cached in `web_chat_web_cache` (`RACON_CHAT_WEB_SEARCH_CACHE_TTL_MINUTES`).

## Persistent per-user memory

- Signed-in users only (`web_chat_user_memory`); explicit capture patterns or Memory panel;
  per-`user_id` isolation; survives restarts; injected into system prompt bounded by
  `RACON_CHAT_MEMORY_CONTEXT_CHARS` / `MAX_ITEMS`.
- Users can view/add/delete/clear own memory via `/chat/api/memory`.

## Private per-user RAG / PDF knowledge base

- Separate page `/chat/rag` plus composer controls in `/chat`: **Docs: Off / On** (defaults to
  **Off**, enables only when pressed) and
  **Upload PDF**.
- Signed-in users only. Documents live in `web_chat_rag_documents`; embedded chunks live in
  `web_chat_rag_chunks`, both keyed by `user_id` with cascade delete. Every retrieval joins
  and filters on the authenticated `user_id`, so users cannot search another user's PDFs.
- Upload endpoint `POST /chat/api/rag/documents` accepts multipart `file` (`.pdf`) and optional
  `title`. PDFs are parsed with `pypdf`, split into page-numbered overlapping chunks
  (default 1200 chars / 150 overlap), embedded locally with the same fastembed model as the
  semantic cache, and stored in PostgreSQL. The original binary is not stored.
- Limits: default max upload 15 MB, max 200 pages, max 1200 chunks/document; scanned/image-only
  PDFs without text are rejected (OCR not supported). nginx allows 20 MB for `/chat`.
- Chat integration: signed-in `/chat/api/messages` requests may include `rag_mode`
  (`auto` default, `on`, `off`). Auto retrieves when similarity passes `RACON_CHAT_RAG_MIN_SCORE`;
  `on` always retrieves top passages; `off` skips RAG. RAG-grounded answers bypass the shared
  semantic cache and web search, cite `[1]`, `[2]` in the prompt, and return `rag_used` /
  `rag_sources` in the SSE `meta` frame. Sources are saved in `web_chat_messages.rag_sources`
  and rendered in the chat UI as a **docs** badge and Sources list (title + filename + page).
- `/chat/rag` streams document-grounded answers via `/chat/api/rag/query`; thread history is
  kept client-side for context, and citations show document title/filename/page/snippet.
- Documents are deleted by the owner via `/chat/api/rag/documents/{id}` or cascade when the
  web-chat user is deleted.
- Configuration: `RACON_CHAT_RAG_ENABLED`, `RACON_CHAT_RAG_MAX_UPLOAD_MB`,
  `RACON_CHAT_RAG_MAX_PAGES`, `RACON_CHAT_RAG_MAX_CHUNKS_PER_DOCUMENT`,
  `RACON_CHAT_RAG_CHUNK_CHARS`, `RACON_CHAT_RAG_CHUNK_OVERLAP_CHARS`, `RACON_CHAT_RAG_TOP_K`,
  `RACON_CHAT_RAG_MIN_SCORE`, `RACON_CHAT_RAG_CONTEXT_CHARS`.

## Voice chat (STT + TTS)

- Composer microphone records via `MediaRecorder` and posts multipart audio to
  `/chat/api/voice/transcribe`; transcript fills the composer and sends automatically.
  The composer voice stage shows **Listening** (animated waveform, timer, Stop & send,
  Cancel), **Transcribing**, **Thinking** (with animated thinking indicator / mobile
  motion), then **Speaking reply**. Microphone-originated turns always speak the reply
  automatically, even when **Speak: On / Off** is Off; the toggle still always starts
  **Off** on page load and only enables auto-speak for typed replies when pressed.
- **Voice output caching:** `/chat/api/voice/speak` caches generated audio in a server
  memory LRU + disk cache at `RACON_CHAT_VOICE_CACHE_DIR` (default
  `chat/models/tts-cache`), keyed by normalized text + voice + language + TTS model.
  Identical concurrent requests are deduplicated with a per-key lock. Responses include
  `X-RACoN-Voice-Cache: hit|miss`, `X-RACoN-Voice-Source`, and
  `Cache-Control: private, max-age=86400`. The browser also caches audio blobs per answer
  and reuses them for auto-speak and the per-message **Speak / Replay** button, so
  replaying a generated answer never re-runs speech synthesis.
- Models: STT `faster-whisper-small` (Systran/faster-whisper-small), TTS `neutts-mini-1`
  (neuphonic/neutts-mini-1).
- **Worker-first routing:** chat calls coordinator `/api/v1/network/voice/transcribe`
  and `/api/v1/network/voice/speak`. Coordinator selects an approved, online, free
  worker advertising `voice_stt`/`voice_tts` + the matching model, creates a signed
  `audio_transcription` / `speech_synthesis` task, and exchanges short-lived audio via
  `/api/v1/network/voice/worker/artifact` (worker session-token auth, exempt from API
  token middleware, 16 MB max, TTL-pruned). Worker STT returns text in task result;
  worker TTS uploads WAV artifact and returns its ID.
- **Server fallback:** if no matching worker is active/free or the worker task fails,
  chat serves the same models locally from `RACON_CHAT_VOICE_MODEL_DIR` (default
  `/opt/racon/chat/models/voice`) with `chat/voice.py`. Download models with
  `python chat/voice_setup.py --model stt` (public) and
  `HF_TOKEN=... python chat/voice_setup.py --model tts` (NeuTTS is HF-gated; accept its
  license; Intel/AMD AVX2 required). If server TTS is unavailable and
  `RACON_CHAT_VOICE_BROWSER_FALLBACK=true`, the browser speechSynthesis API is the
  last-resort voice and shows a notice.
- CLI workers install everything with one command: `racon-cli voice setup` installs a
  portable Python environment (no system Python required), packages, downloads both voice
  models, adds them to the worker serving selection, and restarts the worker. NeuTTS Mini 1
  is HF-gated: accept its license, then paste a read token when prompted or set `HF_TOKEN`.
  `racon-cli voice status` shows runtime/models. Worker enrollment advertises `voice_stt` /
  `voice_tts` features plus model IDs; voice models are excluded from chat/OpenAI model lists.
- Configuration: `RACON_CHAT_VOICE_ENABLED`, `RACON_CHAT_VOICE_STT_MODEL`,
  `RACON_CHAT_VOICE_TTS_MODEL`, `RACON_CHAT_VOICE_MODEL_DIR`,
  `RACON_CHAT_VOICE_CACHE_DIR`, `RACON_CHAT_VOICE_MAX_AUDIO_MB`,
  `RACON_CHAT_VOICE_MAX_TEXT_CHARS`, `RACON_CHAT_VOICE_TTS_VOICE`,
  `RACON_CHAT_VOICE_TTS_LANGUAGE`, `RACON_CHAT_VOICE_WORKER_TIMEOUT`,
  `RACON_CHAT_VOICE_BROWSER_FALLBACK`.

## Profile API keys

- Keys live in coordinator PostgreSQL table `api_keys` with `user_id` FK to
  `web_chat_users`, SHA-256 hash at rest, scope `inference`, default 60 req/min.
- **One active key per account:** creating a new key revokes the prior active key in one
  transaction; partial unique index `uq_api_keys_user_active` enforces it.
- **One device at a time:** `racon-cli` sends stable `X-RACoN-Device`; coordinator holds
  per-key active-device lock for duration of request/stream and returns `409 key_in_use`
  for a different device. Lock releases at end/disconnect.
- Plaintext `rk_…` shown once at creation; revoke immediately disconnects CLI.
- Profile page polls `/chat/api/profile/keys` every 5 seconds for last-used/active state.
- CLI: `racon-cli login` (hidden paste, verifies key), `racon-cli logout`.

## Storage

Same PostgreSQL database as coordinator; chat writes only `web_chat_*` tables plus
`api_keys` for profile key management. Tables: `web_chat_users`, `web_chat_sessions`,
`web_chat_conversations`, `web_chat_messages` (`rag_sources` JSON), `web_chat_semantic_cache`,
`web_chat_web_cache`, `web_chat_user_memory`, `web_chat_rag_documents`, `web_chat_rag_chunks`.

Host resolution: PostgreSQL has no published host port; chat resolves `racn-postgres`
container address via Docker inspect at startup and re-resolves on connection failure.

## Configuration (`chat/chat.env`, mode 600)

`RACON_CHAT_COORDINATOR_URL`, `RACON_CHAT_COORDINATOR_TOKEN` (server-side only),
`RACON_CHAT_OLLAMA_URL`, `RACON_CHAT_SERVER_MODEL`, `RACON_CHAT_HOST/PORT`,
`RACON_CHAT_FREE_PROMPTS`, `RACON_CHAT_SEMANTIC_*`, `RACON_CHAT_WEB_SEARCH_*`,
`RACON_CHAT_MEMORY_*`, `RACON_CHAT_RAG_*`, `RACON_CHAT_VOICE_*`, optional
`RACON_CHAT_GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI`, `POSTGRES_USER/PASSWORD/DB`.
Chat dependencies include `pypdf`/`python-multipart` for PDF uploads and
`faster-whisper`/`neutts`/`soundfile` for the server voice fallback (see
`chat/requirements.txt`).

## Testing

Run from repo root (see [`docs/TESTING.md`](TESTING.md)):
Python tests include `tests/test_chat_*.py` (auth/Google resolution, streaming fallback,
panel, memory, semantic cache, web search, RAG PDF helpers/API wiring, voice helpers/API
fallback, coordinator voice bridge) plus `tests/test_voice_bridge.py`. No real credentials
or production Google tokens are needed; tests inject local test config.
