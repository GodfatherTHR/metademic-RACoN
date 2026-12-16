# Scheduling Layers in RACoN (Current)

**Updated:** 2026-12-16 — app 1.5.3

RACoN has three separate scheduling concerns; do not conflate them when researching or
modifying code.

## 1. Deterministic scheduler (`backend/racon/scheduler/`)

- `deterministic.py`: hard constraints and multi-objective scoring over `WorkerCandidate`.
  - Hard constraints: not unavailable; not saturated (busy with workload ≥100%); RAM
    available ≥ required partition; compatible runtime/device when specified; sane RAM/
    partition bounds.
  - Objectives: `LOWEST_LATENCY`, `HIGHEST_THROUGHPUT`, `RESOURCE_EFFICIENCY`, `BALANCED`
    (30% latency, 30% throughput, 20% efficiency, 20% availability); scores expose
    components and rejection reasons.
- `engine.py`: `SchedulingEngine` coordinates modes:
  - `deterministic` — rules only;
  - `laya_shadow` — deterministic executes, Laya recommendation recorded in background;
  - `laya_assisted` — Laya typed choice adviser with deterministic validation/fallback.
  - persists decisions to `scheduler_decisions`; in-memory audit ring; config default
    objective/mode/fallback.
- `advisor.py`, `laya_adapter.py`, `models.py`: advisor interface/implementations, optional
  Laya package lazy init/timeout/status/fallback.
- APIs: `POST /api/v1/scheduler/route`, `GET/PUT /api/v1/scheduler/config`,
  `POST /api/v1/scheduler/preview`; admin diagnostics and scheduler views consume them.
- Legacy/desktop modules (`racon/scheduler/`) share deterministic/evaluation logic for the
  desktop lab/scheduler UI.

## 2. Orchestration placement (`backend/racon/orchestration/`)

Job-aware placement for real DAG execution:
- `selector.py`: `WorkerTelemetry` (status, capabilities, models, RAM/VRAM, load, latency,
  success rate, active tasks, `loaded_models`, `slots`) → `rank_workers`/`evaluate_worker`;
  hard capability/model/availability constraints + weighted score (capability, model,
  warmth/load, network, reliability); unmeasured components reported honestly.
- `capacity.py`: `node_capacity()`/`capacity_context()` builds live capacity summary for
  planner and gateway; slots/queue/idle/GPU free metrics.
- `local_worker.py`: advertises coordinator local runtime as a first-class `local` worker
  candidate.
- Lease ledger (`racon/coordinator/leases.py`): per-node slots + global
  `RACON_MAX_CONCURRENT_TASKS`; atomic reserves/release; heartbeat renewals; TTL/cancel
  windows; prevents double-booking across concurrent jobs.
- `timeouts.py`: warm vs cold first-token budgets (`RACON_WARM_FIRST_TOKEN_TIMEOUT`,
  `RACON_FIRST_TOKEN_TIMEOUT`).
- `executor.py`: local/dispatched/InProcess dispatchers with signed tasks, streaming,
  cancellation.
- Model selection for a request: deterministic `model_router.py` (category/complexity/
  capability filters/scoring; explicit models honored). Task path prefers compact capable
  worker models unless explicit.

## 3. Agentic scheduler (`backend/racon/agentic/`)

Optional Together-AI request strategy (chat-vs-task gate, tool planning, worker execution,
merge) — see [`AGENTIC_SCHEDULER.md`](AGENTIC_SCHEDULER.md). Disabled by default unless
`TOGETHER_ENABLED`/key configured; falls back to deterministic gateway.

## 4. Invariants

- Hard constraints and leases always apply; LLM/Laya advice cannot bypass them.
- No fabricated telemetry: missing measurements stay `None`/unmeasured and are reported.
- Deterministic fallback always exists for Laya and agentic paths.
- Placement decisions/events persist to DB for audit (`scheduler_decisions`,
  `routing_events`, orchestration events).
- Tests: `test_deterministic_scheduler.py`, `test_capacity*.py`, `test_leases.py`,
  `test_warm_affinity.py`, `test_warm_timeouts.py`, `test_model_router.py`,
  `test_agentic.py`, `test_laya_adapter.py`.
