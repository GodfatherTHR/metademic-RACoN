# RACoN Architecture

**Status:** Current as of 2026-12-16 (application 1.5.3, CLI 1.6.0).
**New to the codebase?** Read [`AGENTS.md`](AGENTS.md) first; it is the compact system map
for research agents. This document goes deeper into ownership, flows, storage and failure
behavior. Historical design records live in [`docs/adr/`](docs/adr/) and
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

---

## 1. System Purpose

RACoN is a local-first, self-hosted distributed AI inference network with three cooperating
products in one repository:

1. **Public web chat + gateway** — browser chat and OpenAI-compatible `/v1` API backed by a
   coordinator that routes to worker nodes or a local runtime.
2. **Distributed worker plane** — cross-platform workers (primarily `racon-cli worker`,
   plus legacy desktop/provider agent) that enroll with Ed25519 identity, heartbeat
   hardware/model telemetry, claim signed tasks, stream progress and return signed results.
3. **Operator + desktop surfaces** — admin console with world map, DemicDB live PostgreSQL
   explorer/CRUD, `racon-cli` terminal coding agent, desktop app/runtime manager.

Optional research accelerators: Together-AI agentic scheduler, Laya advisory scheduling,
cluster layer-RPC, Supabase read-only registry, SearXNG web search, Google OAuth.

---

## 2. Deployed Topology

```
                          HTTPS racon.metademic.org
                                     │
                         cloudflared (outbound tunnel)
      ┌───────────────────────────────┼───────────────────────────────┐
      │                               │                               │
  /admin, /demicdb               /api/*, /v1/*,                  website paths
  /admin/*, /admin/world-geo     worker ingress                 /, /join, /serve,
      │                          /chat/completions, /models       downloads, /chat
      ▼                               ▼                               ▼
┌─────────────────────────────────────────────┐          ┌────────────────────┐
│ racn-coordinator (FastAPI, port 8765)       │          │ racon-site nginx   │
│  • auth middleware (admin/client/rk keys)   │          │  /chat proxy ──┐   │
│  • OpenAI gateway + intent router           │          └────────────────┘   │
│  • orchestration jobs + agentic scheduler   │                               ▼
│  • deterministic scheduler APIs             │                    racon-chat.service
│  • worker ingress (/enroll,/heartbeat,/tasks│                    (host FastAPI :8080)
│  • admin API + /admin + /demicdb            │                       │
│  • model routes + engine routes             │◄──────────────────────┘
└───────┬───────────────────┬─────────────────┘       /api/v1/network/*
        │                   │
        ▼                   ▼
  racn-postgres        racn-llama / racn-model-registry
  (PostgreSQL 16)      (model proxy / registry volumes)
```

- Coordinator and PostgreSQL run in Docker Compose; the website (`racon-site`) is added by
  `docker-compose.linux.yml`. `racn-webapp` is a legacy web shell service.
- Web chat is a separate host systemd service (`chat/racon-chat.service`) bound to
  `172.17.0.1:8080`, proxied by website nginx under `/chat`.
- SearXNG is self-hosted (`127.0.0.1:8888`) for web chat search.
- Worker nodes connect outbound to the public coordinator over signed HTTPS envelopes.

---

## 3. Component Ownership

| Concern | Canonical location | Notes |
|---|---|---|
| Coordinator FastAPI app + middleware | `backend/racon/api/app.py` | Auth scopes, CORS, route registration, admin/DemicDB page serving |
| API route modules | `backend/racon/api/routes_*.py` | admin, demicdb, keys, jobs, models, nodes, scheduler, engine, worker, webchat, metrics, logs, settings, cloud, benchmarks, distributed |
| OpenAI network gateway | `backend/racon/network/gateway.py` | Agentic/single/DAG dispatch, SSE streaming, target selection |
| Intent + model routing | `backend/racon/network/intent.py`, `orchestration/model_router.py` | Deterministic classifiers and capability filtering/scoring |
| API keys + rate limits + GeoIP + broker | `backend/racon/network/{api_keys,ratelimit,geoip,broker,catalog}.py` | SHA-256 key hashes, per-key rate limits, device lock, cached geolocation, pub/sub deltas |
| Orchestration DAG | `backend/racon/orchestration/` | `schemas`, `planner`, `dag`, `selector`, `capacity`, `executor`, `timeouts`, `local_worker`, `synthesizer`, `service` |
| Agentic layer | `backend/racon/agentic/` | Together client, decision gate, planning tools, task runner, selection, merge, decision cache |
| Deterministic scheduler | `backend/racon/scheduler/` | Multi-objective rules, Laya shadow/assisted advisors, persistence |
| Worker protocol/state | `racon/coordinator/` | `registry`, `tasks`, `invites`, `leases`, `ingress`, legacy standalone `server` |
| Wire protocol/crypto | `protocols/` | Pydantic v2 envelopes, canonical JSON, Ed25519 signing/verification |
| Storage | `backend/racon/storage/`, `chat/db.py`, `racon/storage/` | PostgreSQL models/engine; chat PostgreSQL models; desktop SQLite |
| Web chat service | `chat/` | `app.py`, `engine.py`, `apikeys.py`, `google_auth.py`, `memory.py`, `semantic_cache.py`, `web_search.py`, `security.py`, `static/` |
| Admin + world map | `backend/racon/admin_ui/index.html`, `api/routes_admin.py`, `network/geoip.py`, `admin_ui/world-geo.json` | Self-contained UI; IP geolocation; HMAC labels; SVG geometry |
| DemicDB | `backend/racon/admin_ui/demicdb.html`, `api/routes_demicdb.py` | Admin-only catalog + live row CRUD for PostgreSQL |
| CLI | `apps/cli/` | pi agent runtime, TUI, tools, client, models, worker, service, tests |
| Desktop app | `apps/desktop/`, `racon/desktop.py`, `racon/ui/` | React/Vite UI, pywebview/Tauri shell, local engine |
| Runtime adapters | `racon/runtime/`, `racon/services/engine_service.py` | llama.cpp, Ollama, mistral.rs, RPC cluster, tool-call parser |
| Model catalog/manager | `racon/models/` | Verified catalog, HTTPS download, SHA-256, GGUF estimates, HF resolution |
| Website / tunnel | `website/`, `website/cloudflared/config.yml` | Static pages, nginx proxy, downloads, join/serve browser node, Cloudflare ingress |
| Deployment | `docker-compose*.yml`, `docker/`, `deploy/linux/`, `packaging/` | Compose services, Dockerfiles, Linux scripts/systemd, CLI packaging |

---

## 4. Request Flows

### 4.1 OpenAI-compatible gateway (`/v1/chat/completions`)

1. `token_auth_middleware` normalizes aliases (`/chat/completions` → `/v1/chat/completions`),
   resolves token:
   - exact admin/client tokens (`AUTH_TOKEN`, `RACON_CLIENT_TOKEN`) via scopes;
   - `rk_` inference keys: verified hash, scope `inference`, rate limit, device lock.
2. `gateway.handle_chat()` optionally sends `racon`/`racon-agent` through the agentic layer
   when enabled and available; otherwise `choose_intent()` selects:
   - `single` for explicit model, tool-call turns, or low task scores;
   - `task` for `racon-task` or task-shaped prompts (deep complexity, research/report/
     compare/build signals, long/structured prompts).
3. Single path `_handle_single()`:
   - selects target model from explicit request or model router (local/worker models);
   - ranks workers for the chosen model (load/warm awareness), verifies online streaming
     capability, local runtime fallback when allowed;
   - streams SSE `chat.completion.chunk` deltas; runtime errors return explicit error frames
     or JSON errors, never fabricated completions.
4. Task path `_handle_task()`:
   - chooses fast capable task model (compact worker models preferred unless explicit);
   - builds `PlanRequest` with local planner model and live worker capacity;
   - submits to `OrchestrationService` and streams SSE with racon task events (see §4.3).
5. Response includes `racon` sidecar metadata (intent, model, usage, task jobs) and
   `data: [DONE]`.

### 4.2 Web chat

`chat/engine.py` routes prompts to a free coordinator worker through
`GET /api/v1/network/availability` + `POST /api/v1/network/node-chat`, with per-node FIFO
queues and slot awareness; if no free node or early failure, falls back to server Ollama.
`chat/app.py` handles accounts/sessions/guest allowance/Google OAuth/profile keys/memory/
conversations/messages SSE. Before inference it consults semantic cache and optional
SearXNG search, injects per-user memory, then persists messages/sources. See
[`docs/WEB_CHAT.md`](docs/WEB_CHAT.md) and [`chat/README.md`](chat/README.md).

### 4.3 Orchestration DAG execution

1. **Plan**: `Planner` calls local/configured model to produce JSON `PlanSpec`; bounded
   timeout/retries/repair/fallback to a single task. `validate_plan` repairs/removes cycles
   and rejects unknown/duplicate/self dependencies (when unresolvable).
2. **Persist**: `orchestration_jobs`, `orchestration_tasks`, `orchestration_events`.
3. **Resolve workers/capacity**: `_resolve_workers` collects local and distributed
   telemetry; `capacity_context` feeds the planner; task model pinned unless explicit.
4. **Execute**: `_execute_plan` runs waves of ready tasks up to `max_parallel_tasks`;
   `_execute_task` reserves a worker slot via lease ledger (`racon/coordinator/leases.py`),
   dispatches via `LocalDispatcher` / `CoordinatorDispatcher`, streams deltas into broker
   channel, retries on failure with worker exclusion, marks dependents failed when a
   dependency fails, writes task events.
5. **Event stream**: `service` publishes `plan`, `task_started`, `task_done`, `task_delta`
   and synthesis deltas; gateway converts to SSE frames with keepalives every 10s while
   waiting; terminal result fallback emits content if no synthesis deltas were produced.
6. **Synthesize**: `Synthesizer` merges completed outputs and reports missing/failed tasks;
   single task output can be reused without duplicate generation (product service enables).
7. **Cancel/recovery**: cancellation marks job/tasks cancelled, signs cancel messages for
   workers, releases leases; startup marks interrupted non-terminal jobs failed. Late task
   reports for terminal tasks are acknowledged idempotently.

### 4.4 Worker protocol

1. Enrollment: signed `EnrollmentRequest` with invite code or built-in join code; node
   public key verified by `NodeRegistry`; trust state pending/approved/revoked; optional
   auto-approve; gateway key may be issued.
2. Heartbeat: signed telemetry (`cpu`, RAM, GPU, active tasks, loaded models, slots,
   supervisor restarts, model swaps); lease renewal; coordinator may attach cancellation
   commands.
3. Task: admin/orchestration creates signed `TaskEnvelope` bound to node; worker claims
   atomically once; progress deltas POSTed with session token (`/tasks/progress`); final
   result signed by worker (`/tasks/report`) and verified against assigned node key;
   result/status persisted; lease released; broker publishes completion.
4. Security: expiry enforcement, payload size limits (`limits.py`), invite consumption,
   revocation rejection, signed cancellations, assigned-node binding.

### 4.5 CLI execution

`racon-cli` resolves credentials (`cli-auth.json` → `client.json` → `gateway.json` → env),
attaches stable `X-RACoN-Device` header, and runs either:
- interactive/one-shot agent via pi runtime (`agent.mjs`) with workspace-scoped tools,
  approval prompts and streaming transcript; or
- `models` commands (catalog, pull with SHA-256, serving selection persisted in
  `worker-config.json`, local import/remove); or
- `worker` loop implementing enrollment/heartbeat/claim/stream/report with local Ollama/
  llama.cpp engine resolution; or
- `service` install/start/stop/restart/status/uninstall for per-user startup daemon; or
- `setup` which selects/downloads a model and installs+starts the worker service.

---

## 5. Data Storage

PostgreSQL 16 database `racon` currently holds 22 user tables:

- **Coordinator**: `nodes`, `node_capabilities`, `worker_sessions`, `api_keys`, `models`,
  `inference_tasks`, `task_transitions`, `scheduler_decisions`, `benchmark_runs`,
  `settings`, `audit_events`, `routing_events`, `orchestration_jobs`,
  `orchestration_tasks`, `orchestration_events`.
- **Web chat**: `web_chat_users`, `web_chat_sessions`, `web_chat_conversations`,
  `web_chat_messages`, `web_chat_semantic_cache`, `web_chat_web_cache`,
  `web_chat_user_memory`.

Notable constraints: `api_keys.user_id` FK to `web_chat_users(id)` with cascade; partial
unique index `uq_api_keys_user_active` for one active key per user; orchestrator task PK
`(job_id, task_id)`; web chat messages carry JSON `sources`.

Desktop/local `racon` uses SQLite with migrations for offline/local engine settings,
installed model metadata and inference history. Supabase adapter is optional/read-only.

---

## 6. Auth & Trust Boundaries

- **Admin token (`AUTH_TOKEN`)**: full operator scope; `/api/v1/admin/*` including DemicDB
  and world-map data; admin/DemicDB login; secrets only server-side.
- **Client token (`RACON_CLIENT_TOKEN`)**: limited scope; `/api/v1` allowed but admin routes
  403; never admin token or vendor secrets.
- **Inference API keys (`rk_…`)**: inference scope only, SHA-256 hashed, rate limited,
  accepted only on `/v1/*`; one active key per web user; device lock (`X-RACoN-Device`)
  rejects concurrent second device with `409 key_in_use` for the active request/stream.
- **Web sessions**: random session token stored as SHA-256 digest in cookie;
  PBKDF2-HMAC-SHA256 password hashes; Google OAuth PKCE, no access tokens persisted.
- **Workers**: Ed25519 node identity, signed heartbeats/tasks/results, invite/join code,
  approval/revocation.
- **Public ingress**: Cloudflare Tunnel routes only configured paths; admin/DemicDB require
  token through API; worker ingress remains authenticated by signatures/invites.
- **No credentials in repo/zip**: tests use deterministic local test token and temp DB;
  `.env.example`/`chat.env.example` contain placeholders only.

---

## 7. Failure Behavior & Invariants

| Condition | Behavior |
|---|---|
| No runtime/model for request | Structured 503/404 JSON error or explicit task failure; no fake output |
| Planner unavailable/invalid JSON | Bounded fallback single-task plan with reason recorded |
| DAG cycle/bad dependency | Repaired where safe; otherwise rejected before dispatch |
| No feasible worker / all slots busy | Task waits within timeout then fails explicitly; leases prevent double-booking |
| Worker stream/result failure | Retry with exclusion, terminal failure after retries; dependency blocks report partial/failed |
| Client disconnect/cancel | Signed cancellation/lease release; job/tasks cancelled; no overwrite by late results |
| Web chat node failure before first token | Fallback to server model; if both fail, explicit error |
| Cache/embedding model unavailable | Exact cache still works / dependency-free lexical fallback; chat continues |
| DemicDB invalid type/identifier | Clean 400/404; values parameterized; identities validated against catalog |
| Public IP geolocation failure | Node stays visible as unlocated; no invented coordinates |

Key invariants: no fabricated metrics/completions; explicit models honored; tool loops stay
on one worker; plans bounded; one active key per user; one device per active request;
admin boundary enforced by middleware; no raw IP/name/id exposed in world-map payload.

---

## 8. Optional/Advanced Subsystems

- **Agentic Together scheduler** (`backend/racon/agentic/`): enabled only when
  `TOGETHER_ENABLED=true` and key configured; heuristic + small-model decision gate;
  planning with tools; distributed task runner; merge; decision cache; local-first option;
  falls back to deterministic gateway when unavailable.
- **Laya advisory** (`racon/scheduler/laya_adapter.py`, `backend/racon/scheduler/`):
  optional neural typed-decision adviser; deterministic fallback always active; live Laya
  tests are opt-in (`live_laya` marker).
- **Cluster layer-RPC** (`racon/cluster/`, `backend/racon/distributed/bridge.py`):
  opt-in (`RACON_CLUSTER_ENABLED=false`); splits model layers over llama.cpp RPC; measured
  round-trip bound and not required for normal distributed hosting.
- **Browser node** (`website/serve/`): ONNX/transformers WASM worker on phone/browser;
  large vendor wasm bundle excluded from git and present in deployed site/release.
- **ResearchMesh** (`researchmesh/`): separate sibling research compute-sharing service
  (Docker task execution, credits, artifacts, own SQLite/API); reuses RACoN hardware/protocol
  helpers and remains independent.

---

## 9. Evolution / Historical Notes

Current architecture supersedes the older pre-cluster design in historical
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and individual ADRs in
[`docs/adr/`](docs/adr/). Key durable decisions remain: hub-and-spoke coordinator with
outbound workers, dual admin/worker surfaces, invite/approval enrollment, signed task
envelopes, deterministic validation before LLM proposals, no fabricated telemetry, and
credentials outside the repository.

For operations, testing, API details and agent-specific maps, see:
[`AGENTS.md`](AGENTS.md), [`docs/API_SPECIFICATION.md`](docs/API_SPECIFICATION.md),
[`docs/OPERATIONS.md`](docs/OPERATIONS.md), [`docs/TESTING.md`](docs/TESTING.md),
[`docs/SECURITY.md`](docs/SECURITY.md).
