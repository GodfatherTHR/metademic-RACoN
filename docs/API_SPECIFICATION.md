# API Specification (Current)

**Updated:** 2026-12-16 — app 1.5.3
**Coordinator base:** FastAPI app in `backend/racon/api/app.py` (`:8765` container).
**Chat base:** standalone `chat/app.py` mounted under `/chat` via website nginx.
**Website:** static site in `website/` served by nginx container.

## 1. Authentication

Credentials can be supplied via `X-RACON-TOKEN`, `X-API-Token`, `x-api-key`,
`Authorization: Bearer <token>`, or query `token`/`auth_token`.

| Credential | Scope |
|---|---|
| `AUTH_TOKEN` | `admin` — full `/api/v1/*`, including `/api/v1/admin/*` (admin, DemicDB, world map); never shipped to clients |
| `RACON_CLIENT_TOKEN` | `client` — `/api/v1/*` except admin-only paths/methods (returns 403 on `/api/v1/admin/*` and `PUT /api/v1/settings`) |
| `rk_…` inference key | `inference` — `/v1/*` only; SHA-256 hash stored, scope/rate limit, `X-RACoN-Device` single-device lock (409 `key_in_use`); 403 on `/api/v1/*` |
| Web chat session cookie | `/chat/api/*` account/chat/memory/profile keys |
| Worker Ed25519 envelopes + session token | `/enroll`, `/heartbeat`, `/tasks/*` |
| Google OAuth (optional) | `/chat/api/auth/google/*`; PKCE; verified email account linking |

Open public routes: `GET /health`, `GET /discover`, `GET /worker/health`, static website
pages, `/admin` and `/demicdb` HTML shells (login screens; data calls require admin token).
`/v1/*` errors use OpenAI envelope `{"error":{"message","type","param","code"}}`; `/api/*`
errors use `{"error":{"code","message","details"}}` or `{"detail": ...}`.

---

## 2. Coordinator system/status routes

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | public | liveness + version |
| GET | `/api/v1/status` | client/admin | hardware/engine/runtime/scheduler summary |
| GET | `/api/v1/logs?limit=&level=` | client/admin | in-memory logs + audit events (redacted) |
| GET/PUT | `/api/v1/settings` | admin (PUT) | persisted settings |
| GET | `/api/v1/nodes`, `/api/v1/nodes/{id}` | client/admin | node inventory / liveness |
| POST | `/api/v1/nodes/{id}/start`, `/stop` | client/admin | node state controls |
| GET | `/api/v1/admin/metrics` | admin | Prometheus-style metrics |
| GET | `/metrics` | loopback/admin | metrics scrape |

## 3. Models / engine

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/models`, `/v1/models/{id}` | OpenAI model list (racon aliases, worker/local models) |
| GET | `/api/v1/models` | runtime-reported/local models |
| GET | `/api/v1/models/catalog` | catalog + installed/pull status |
| POST | `/api/v1/models/refresh`, `/api/v1/models/pull` | rescan / download+verify or Ollama pull |
| GET | `/api/v1/models/pull/status?model_name=` | download progress |
| POST | `/api/v1/models/infer` | `{model_name, prompt}` via engine |
| GET | `/api/v1/models/suggestions`, `/recommendations` | hardware→model recommendation |
| GET | `/api/v1/models/hf/files?repo_id=&revision=` | list GGUF artifacts in HF repo |
| POST | `/api/v1/models/hf/install` | verified HF file install |
| GET | `/api/v1/models/hf/whoami` | HF token configured? never returns token |
| GET | `/api/v1/engine/status`, `/models`, `/models/{id}/estimate`, `/history`, `/events`, `/usage` | engine state/models/estimate/history/events/usage |
| POST | `/api/v1/engine/load`, `/unload`, `/cancel`, `/models/import` | engine operations |
| DELETE | `/api/v1/engine/models/{id}` | delete managed model |

## 4. OpenAI-compatible gateway

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/chat/completions` | Streaming (SSE when `stream=true`) or JSON completion; routing by `model` |
| GET | `/v1/models`, `/v1/models/{id}` | model inventory/aliases |

Routing aliases (`backend/racon/network/intent.py`):
- `racon` / `auto` / `mesh` — heuristic/classification: single vs task; agentic layer when
  enabled for `racon`/`racon-agent`;
- `racon-single`, `racon-single:<model>` — force single worker (optional explicit model);
- `racon-task`, `racon-task:<model>` — force planner DAG (optional explicit worker model);
- `racon-agent` — Together agentic layer if configured, else single;
- explicit model id — single target preferring workers serving it / local runtime;
- any tools/tool-role/tool_calls message → single worker (tool loop not decomposed).

Streaming events: standard OpenAI chunks with optional `racon` sidecar. Task path emits
racon events `plan`, `task_started`, `task_done`, `task_delta`, synthesis content, terminal
status/missing and `data: [DONE]`; keepalive comments during waits.

Inference keys CRUD (`/api/v1/admin/keys`):
`POST` `{name?, rate_limit_per_min?, scopes?}` → plaintext key once; `GET` list; `DELETE /{id}` revoke.
Web profile keys (`/chat/api/profile/keys`): GET list, POST create (rotates/revokes previous
active key), DELETE `/{id}`; scoped to signed-in user; one active key per user; one device at time.

## 5. Orchestration jobs

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/jobs?limit=&offset=&status=` | list jobs |
| POST | `/api/v1/jobs` | submit async job (202); `model_name`, `prompt`, `max_tokens`, `decompose`, `execution_mode` auto/local/distributed, `max_parallel_tasks` |
| GET | `/api/v1/jobs/{id}` | job + plan + tasks + totals |
| GET | `/api/v1/jobs/{id}/stream` | SSE job/task events + synthesis deltas + keepalive |
| GET | `/api/v1/jobs/{id}/events?after_id=&limit=` | persisted job events |
| POST | `/api/v1/jobs/{id}/cancel` | cancel job + workers/leases |

## 6. Scheduler

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/v1/scheduler/route` | preview smart model route/classification/candidates |
| GET/PUT | `/api/v1/scheduler/config` | scheduler mode/objective config |
| POST | `/api/v1/scheduler/preview` | deterministic/Laya scheduler preview over candidates |

## 7. Worker ingress

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/discover` | public | capability probe (join/auto-approve/gateway URL/coordinator key) |
| GET | `/worker/health` | public | ingress health/nodes |
| POST | `/enroll` | signed EnrollmentRequest (invite/join code) | register node; optional gateway key |
| POST | `/heartbeat` | signed HeartbeatMessage + session | telemetry, lease renewal, cancellation commands |
| POST | `/tasks/claim` | node + session | atomically claim one assigned task |
| POST | `/tasks/progress` | node + session | streamed delta batches with sequence numbers |
| POST | `/tasks/report` | signed TaskResultEnvelope | terminal result/failure/cancel payload |

Payload size limits enforced (`backend/racon/api/limits.py`). Result must be signed by the
assigned node key; late results for terminal tasks are acknowledged idempotently.

## 8. Admin API (`/api/v1/admin/*`, admin token only)

| Method | Path | Purpose |
|---|---|---|
| GET | `/overview` | server/db/node/job/routing summary |
| GET | `/users` | web chat users + guest stats (no password hashes) |
| GET | `/nodes` | merged live/persisted worker inventory |
| GET | `/world-map` | anonymized geo worker map data (labels + approximate coords only) |
| GET | `/model-suggestions` | worker hardware→model suggestions |
| GET | `/events?limit=&after_id=&event_type=&node=` | routing event log |
| GET | `/scheduler?limit=` | scheduler audit/preview data |
| GET | `/jobs/{job_id}` | orchestration job detail |
| POST | `/workers/{node_id}/approve`, `/revoke` | trust controls |
| POST | `/tasks/dispatch` | dispatch test task `{node_id, task_type, model_name, parameters}` |
| GET | `/tasks` | active tasks |
| POST | `/tasks/{task_id}/cancel` | cancel task |
| GET | `/downloads` | active model downloads |
| GET/POST | `/invites` | list/create invite codes |
| GET | `/diagnostics` | doctor-style check list |
| GET/POST/DELETE | `/keys` / `/keys/{id}` | admin inference key management |

### DemicDB API (`/api/v1/admin/demicdb/*`, admin token only)

| Method | Path | Purpose |
|---|---|---|
| GET | `/overview` | PostgreSQL database stats/vitals |
| GET | `/catalog` | full schema/catalog: tables/views, columns/types/defaults/PK/identity/generated, FKs, indexes, row counts/sizes, stats |
| GET | `/tables/{schema}/{table}/rows?limit=&offset=&order_by=&order_dir=&filter_col=&filter_op=&filter_value=` | paginated/sorted/filtered rows |
| POST | `/tables/{schema}/{table}/rows` | insert `{values:{...}}` |
| PATCH | `/tables/{schema}/{table}/rows` | update `{rowid:"(ctid)", values:{...}}` |
| DELETE | `/tables/{schema}/{table}/rows` | delete `{rowid:"(ctid)"}` |

Operators: `>=`, `<=`, `=`, `!=`, `contains`, `starts`, `ends`, `is_null`, `not_null`;
limit 1..500, offset ≥0; views read-only; identifiers validated against catalog; values
bound; errors 400/404/422 with detail.

### Admin UI/static pages

| Method | Path | Purpose |
|---|---|---|
| GET | `/admin`, `/admin/` | Admin dashboard HTML |
| GET | `/admin/world-geo.json` | Offline SVG world land geometry |
| GET | `/demicdb`, `/demicdb/`, `/admin/demicdb` | DemicDB HTML |

## 8b. Public landing map API

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/v1/public/world-map` | public GET (no token) | Sanitized live worker map for the landing page. Excludes local/probe/revoked nodes; fields per node: `worker_label`, `online`, `connected_before`, `trust_state`, `status`, `geo`, `geo_status`; includes `summary`, `generated_at`, `note`. Same HMAC labels + approximate city geolocation as admin map; no raw IP/name/id. |
| GET | `/admin/world-geo.json` | public static JSON | Offline equirectangular SVG land geometry used by the landing and admin maps. |

The landing page polls `/api/v1/public/world-map` every 4 seconds to update online/offline pins and counts. Admin `/api/v1/admin/world-map` remains admin-token gated and includes operator detail fields/revoked nodes.

## 9. Web chat bridge (coordinator-side)

`/api/v1/network/availability` (GET) and `/api/v1/network/node-chat` (POST) used by chat
service only; authenticated with coordinator token header.

## 10. Web chat API (`/chat/api/*`)

See [`WEB_CHAT.md`](WEB_CHAT.md): `/health`, `/network`, `/bootstrap`, `/auth/signup|login|
logout`, `/auth/google/start|callback`, `/profile/keys`, `/memory`, `/conversations`,
`/conversations/{id}/messages`, `/messages` (SSE).

## 11. Error conventions

- `/v1/*`: OpenAI error envelope.
- `/api/*`: `{"error":{"code","message","details"}}` or FastAPI `{"detail":...}`.
- Jobs/tasks provide explicit error/missing fields; no invented completions.
- Admin/DemicDB return 401 missing/invalid admin token, 403 non-admin token; DemicDB
  invalid identifiers 404/400, write/type errors 400 with DB error detail.
