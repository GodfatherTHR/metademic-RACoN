# RACoN Detailed Architecture (Current)

**Status:** Current as of 2026-12-16 — app 1.5.3 / CLI 1.6.0.
For a compact agent-oriented map see [`../AGENTS.md`](../AGENTS.md); for product overview
see [`../README.md`](../README.md). Historical ADR context is in [`adr/`](adr/).

## 1. Layers

```
Clients ── web browser, OpenAI SDK/agent harness, racon-cli, desktop app, admin browser
  │
  ▼
Public ingress (website nginx + Cloudflare Tunnel)
  ├─ /chat → racon-chat.service (host FastAPI, 172.17.0.1:8080)
  ├─ /admin,/demicdb,/api/*,/v1/*,worker ingress → coordinator (FastAPI :8765)
  └─ /,/join,/serve,/downloads → racon-site (nginx :80)
  │
  ▼
Coordinator (backend/racon/api/app.py)
  ├─ auth middleware (admin/client/rk scopes; device lock; API-key hash/rate-limit)
  ├─ OpenAI gateway (network/gateway.py + intent.py + model_router.py)
  ├─ orchestration DAG service (orchestration/) + broker + leases
  ├─ optional agentic Together layer (agentic/)
  ├─ deterministic/Laya scheduler (scheduler/)
  ├─ worker ingress (routes_worker.py + racon/coordinator/)
  ├─ admin API/UI, world map, DemicDB (routes_admin.py, routes_demicdb.py, admin_ui/)
  └─ model/engine/status/jobs/settings/logs routes
  │
  ├─ PostgreSQL 16 (racn-postgres): 15 control/orchestration + 7 web_chat_* tables
  └─ Worker nodes (outbound signed protocol) / local runtime (llama.cpp, Ollama, mistral.rs)
```

## 2. Web chat boundary

`chat/` is deliberately a separate service/process so the public unauthenticated chat surface
never shares memory/process with worker ingress/admin APIs. It talks to coordinator only via
`/api/v1/network/availability` and `/api/v1/network/node-chat` using a server-side token, and
writes chat tables (`web_chat_*`) plus profile `api_keys` rows in the same PostgreSQL DB.

Request path: static UI → session/guest gate → optional semantic cache check → optional
SearXNG search → memory injection → node availability/queue → worker stream or Ollama
fallback → SSE chunks/meta → message/source persistence. See [`WEB_CHAT.md`](WEB_CHAT.md).

## 3. Gateway routing

`choose_intent()` in `network/intent.py` is deterministic:
- explicit model → single target with that model;
- `racon-single[:model]` → force single; `racon-task[:model]` → force DAG;
- `racon-agent` → agentic layer if enabled, else single;
- `racon` / `auto` / `mesh` → task when task score ≥2 (deep classification + research/
  compare/build/plan/structured/long signals), else single;
- any tool list or tool-role/tool-call message → always single (tool loop integrity).

`gateway.py` selects targets via `network/catalog.py` and online worker telemetry, applies
model-aware scoring, streams SSE, and ensures failures after first token are terminal
errors rather than silent re-generation. Task path publishes DAG `plan`, `task_started`,
`task_done`, `task_delta`, synthesis deltas and keepalives.

## 4. Orchestration DAG

Modules in `backend/racon/orchestration/`:
- `schemas.py`: bounded `TaskRequirements`/`TaskSpec`/`PlanSpec`/`PlanRequest`; timeout
  default 600s (≤900), retries 0–3, max tokens bounds, plan capacity block.
- `planner.py`: LLM planning with timeout/repair/single-task honest fallback.
- `dag.py`: validation, topological order, ready tasks, blocked_by, plan cycle repair.
- `capacity.py`, `selector.py`, `local_worker.py`: worker slots/load/warm-model telemetry,
  hard constraints (status, model, RAM/VRAM, capabilities), weighted scoring, reservation
  lease integration.
- `executor.py`: `LocalDispatcher`, `CoordinatorDispatcher`, `InProcessDispatcher`;
  streaming `open_stream` via coordinator task broker.
- `timeouts.py`: warm/cold first-token budgets.
- `service.py`: durable job/task/event lifecycle, parallel waves, retry exclusion, dependency
  failure, cancellation, synthesis reuse, interrupted-job recovery, broker publishing.
- `synthesizer.py`: bounded merge of completed outputs; names missing/failed tasks; honest
  partial/failed outcomes.
- `model_router.py`: deterministic request classification, model capability inference,
  hard filtering/scoring for `model="auto"` and task model selection.

State machine: job `queued → planning → running → synthesizing → completed|partial|failed|
cancelled`; task `pending → ready → assigned → running → completed|failed|cancelled`.
All state changes persist to `orchestration_*` and append-only `orchestration_events`.

## 5. Scheduler layers

1. **Deterministic scheduler** (`backend/racon/scheduler/`): hard constraints (unavailable,
   saturation, RAM, runtime compatibility, sanity) + objectives `lowest_latency`,
   `highest_throughput`, `resource_efficiency`, `balanced`; modes deterministic,
   `laya_shadow`, `laya_assisted`; Laya advisory cannot bypass deterministic validation;
   results persisted in `scheduler_decisions`; routes `/api/v1/scheduler/{route,config,preview}`.
2. **Orchestration placement** (`orchestration/selector.py`, `capacity.py`, leases): live
   job-aware selection with warm-model affinity, queue penalty and lease reservation.
3. **Agentic scheduler** (`backend/racon/agentic/`): optional Together AI router/planner/
   task-runner/merge for `racon`/`racon-agent`; decision gate uses heuristics + small model;
   planning tools; local-first option; decision cache; disabled unless `TOGETHER_ENABLED`.

## 6. Worker protocol and security

- `protocols/` defines signed enrollment/heartbeat/task envelopes and results using
  canonical JSON + Ed25519.
- `racon/coordinator/registry.py`: nodes, trust states, sessions, live telemetry, liveness.
- `racon/coordinator/tasks.py`: signed task creation, atomic claim, expiry, streamed progress
  sequence validation, result signature/assigned-node verification, terminal result
  acknowledgement, signed cancellation queue.
- `racon/coordinator/invites.py`, `leases.py`: invites and per-node/global lease ledger.
- `backend/racon/api/routes_worker.py`: ingress routes `/discover`, `/worker/health`,
  `/enroll`, `/heartbeat`, `/tasks/claim|progress|report`; mirror nodes to DB; limits.
- Workers: `racon-cli worker` (Node.js) + legacy `racon/agent/worker.py`; advertise models,
  slots, loaded models, features (`streaming_chat`, runtimes), supervisor state.

## 7. Storage

PostgreSQL `racon` (production): 22 user tables — see [`../AGENTS.md`](../AGENTS.md) §5.
Key joins: `api_keys.user_id → web_chat_users.id` (cascade, one active key unique partial
index); orchestration tasks keyed by `(job_id, task_id)`; routing/audit tables append-only.
Desktop/local mode uses SQLite with versioned migrations (`racon/storage/`). Supabase adapter
is optional read-only registry metadata.

## 8. Admin / World map / DemicDB

See [`ADMIN_DEMICDB_WORLDMAP.md`](ADMIN_DEMICDB_WORLDMAP.md). Salient points: admin token
gate covers `/api/v1/admin/*`; world map returns HMAC worker labels + approximate geo,
never raw IP/name/id, with cached public-IP-only geolocation; DemicDB validates identifiers
via catalog and binds values, targets rows with `ctid`, read-only views, admin-only.

## 9. Deployment / operations

Docker Compose: `racn-postgres`, `racn-coordinator`, `racn-model-registry`, `racn-llama`,
legacy `racn-webapp`, Linux-overlay `racon-site`. Host services: `racon-chat.service`,
`cloudflared.service`, optional SearXNG. Public route map in
[`WEBSITE_CLOUDFLARE.md`](WEBSITE_CLOUDFLARE.md); deployment in
[`SERVER_DEPLOYMENT.md`](SERVER_DEPLOYMENT.md) / [`LINUX_SERVER.md`](LINUX_SERVER.md);
runbook in [`OPERATIONS.md`](OPERATIONS.md).

## 10. Non-negotiables

- No fabricated metrics or completions; unmeasured stays unmeasured.
- Bounded schemas + deterministic validation surround every LLM planner/adviser.
- Credentials never ship in repo/zips; tests use deterministic local test tokens.
- Explicit models honored; tool loops never decomposed.
- Real workers selected by telemetry/slots; leases prevent double-booking.
- Admin/DemicDB boundaries enforced in middleware; DemicDB SQL identifiers validated.
