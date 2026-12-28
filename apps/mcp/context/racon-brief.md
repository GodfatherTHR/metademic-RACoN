# RACoN shared project brief

RACoN (Resource-Aware Collaborative Network) is a self-hosted distributed AI inference
network. Edge clients call an OpenAI-compatible HTTP API and receive streamed output
without holding a model, a GPU, or a paid provider account. A coordinator routes work to
enrolled volunteer workers running open GGUF models, on one worker or through a validated
task DAG that runs tasks in parallel and merges results. A free web chat, browser worker,
CLI agent, and operator console share the same core.

Source root: `publish-metademic-RACoN`. Canonical maps: `docs/AGENTS.md`,
`ARCHITECTURE.md`, and `apps/mcp/skills/racon-architecture/SKILL.md`. Versions:
`racon/version.py` and `apps/cli/package.json`.

## Components

- **Coordinator**: `backend/racon/api/app.py` (FastAPI): auth middleware, OpenAI gateway,
  jobs, scheduler, worker ingress, admin API, operator pages; routes in `api/routes_*.py`.
- **Gateway**: `backend/racon/network/gateway.py`, `intent.py`,
  `orchestration/model_router.py`, `api_keys.py`, `ratelimit.py`, `broker.py`, `geoip.py`.
  Surface: `/v1/chat/completions`, `/v1/models`. Aliases: `racon` (auto), `racon-single`,
  `racon-task`, `racon-agent`, `mesh`; explicit models honored. Tool requests stay single.
- **Orchestration**: `backend/racon/orchestration/{schemas,planner,dag,selector,capacity,executor,timeouts,local_worker,synthesizer,service}.py`.
  Local model proposes JSON; deterministic code validates, repairs, rejects. Limits: 12
  tasks, 6000-char instructions, slug ids, 600 s timeout (max 900), retries 0-3, parallel
  default 3. Leases (`racon/coordinator/leases.py`) prevent double-booking. Single-task
  plans reuse the task output instead of repeating synthesis.
- **Schedulers**: `backend/racon/scheduler/` deterministic multi-objective (lowest
  latency, highest throughput, resource efficiency, balanced 30/30/20/20; optional Laya
  adviser with deterministic fallback). `backend/racon/agentic/` optional, degrades to the
  deterministic gateway.
- **Workers**: `protocols/` (Pydantic envelopes, Ed25519, canonical JSON),
  `racon/coordinator/{registry,invites,tasks,leases,ingress}.py`, `api/routes_worker.py`.
  Outbound enrollment; signed heartbeats with hardware/model/loaded-model/slot/active-task
  telemetry; atomic claims; sequence-checked progress; signed results; allow-listed task
  types; signed cancellation; payload caps.
- **Runtimes and models**: `racon/runtime/` (llama.cpp, Ollama, mistral.rs, cluster/RPC,
  distributed GGUF, tool-call parsing), `racon/services/engine_service.py`, `racon/models/`.
  Workers advertise only models a runtime can serve; catalog tiers carry memory guidance.
- **Web chat**: `chat/` FastAPI app and static UI. `engine.py` queues per node with slots,
  then falls back to a small server model. `semantic_cache.py`: local embeddings,
  thresholds 0.88 general and 0.94 generative/code/creative, aging decay, conflict
  guardrails; personalized users and web/RAG answers bypass shared cache. `web_search.py`
  uses self-hosted SearXNG. Private PDF RAG, memory, voice are worker-first with server
  fallback.
- **CLI**: `apps/cli/` Node.js 22.19+ package `@metademic/racon` (`racon-cli`): pi-agent
  coder, TUI, guarded tools, models, worker, startup service, voice, streaming client.
- **Desktop, website, tools**: `apps/desktop/` (React/Vite/Tauri; legacy PySide6 in
  `racon/desktop.py`, `racon/ui/`); `website/` static pages, nginx, downloads, `/serve`
  browser worker (ONNX/WASM: SmolLM2-360M, SmolLM2-135M, Qwen2.5-0.5B); operator pages in
  `backend/racon/admin_ui/`, `routes_admin.py`, `routes_demicdb.py`, `network/geoip.py`.
  Map labels are HMAC pseudonyms; raw IPs, hostnames, node ids are not exposed; public map
  aggregates by country.
- **Storage / ResearchMesh**: PostgreSQL 16 via `backend/racon/storage/models.py` and
  explicit migrations; SQLite desktop/tests; web chat tables `web_chat_*`. `researchmesh/`
  is a separate compute-sharing service (container jobs, leases, artifacts, credits).

## Defaults to remember

- Intent score: deep complexity +2; research/compare/report/build/plan phrases +1; prompt
  >900 chars +1; >6 messages +1; structured list >400 chars +1; score >= 2 selects task.
- Job states: `queued -> planning -> running -> synthesizing -> completed | partial |
  failed | cancelled`. Retries exclude failed nodes; failed deps mark dependents failed;
  cancel signs worker messages and releases leases; restart fails in-flight jobs; late
  terminal reports are idempotent.
- Placement score: capability 0.30, model 0.20, availability 0.20, reliability 0.15,
  network 0.10, warm model 0.10, minus load 0.12 and queue penalty
  `min(0.6, 0.3 * active_tasks)`. Hard constraints first; unmeasured stays unmeasured.
- Timeouts: 30 s warm / 180 s cold first token; 240 s target budget; 120 s queue wait;
  600 s default task timeout (max 900); global task cap 8.

## Invariants

1. No fabricated output, metrics, or success. Empty output fails; failures are explicit.
2. Planner proposes, validators decide. Plans are bounded; cycles/unknown deps repaired or
   rejected; fallback recorded.
3. Explicit models honored; tool loops stay on one worker; `racon-task` never splits tool
   calls.
4. Atomic reservations: one active key per web user, one device per key, lease per task;
   release on result, failure, timeout, cancel.
5. Never expose credentials, tokens, keys, tunnel material, or `.env` content.
6. `/api/v1/admin/*` (DemicDB, world-map detail) is admin-only; client tokens get 403;
   inference keys stay on `/v1`.
7. Results signed by the assigned worker; expiry and atomic claims hold; revoked nodes
   rejected; cancellation signed.
8. Per-user chat data; personalized users bypass shared cache; web/RAG answers not
   long-cached.
9. Static pages CSP-safe (no inline script/style or CDN); admin/DemicDB self-contained;
   small local assets; preserve existing UI.
10. Empty worker output fails; missing tasks reported; interrupted jobs fail on restart.

## Working rules

- Read files before proposing changes. Cite exact paths (and lines when useful). Do not
  guess modules, endpoints, flags, or numbers.
- Keep changes small and consistent. State what you would test.
- If a task is outside your role, say so briefly and name the right role. Hand off
  decisions, constraints, open questions, affected files.
- Write plainly. No em dashes, filler, or marketing language. Never print secrets.
