# RACoN Agentic Scheduler (Current)

**Updated:** 2026-12-16 — app 1.5.3
**Code:** `backend/racon/agentic/` + gateway integration in `backend/racon/network/gateway.py`
**Optional:** disabled unless `TOGETHER_ENABLED=true` and `TOGETHER_API_KEY` are configured;
otherwise deterministic gateway handles requests.

## 1. Purpose

When enabled, the agentic layer sits in front of the deterministic gateway for network
aliases `racon` / `racon-agent`:

1. Decide whether a user request is ordinary chat or a build/task deliverable.
2. For chat: answer via the agent/chat model with optional client tool loop.
3. For tasks: plan with tool calls into tasks, dispatch to online RACoN workers (or local
   runtime when allowed), stream progress, merge results, and return final answer with
   honest degraded/partial notices if needed.

The deterministic gateway (`intent.py`, single/task paths) remains the fallback when the
agentic layer is unavailable or not enabled.

## 2. Modules

| File | Role |
|---|---|
| `service.py` | `AgenticService`: `prepare()`, `stream()`, `complete()`, chat/task flows, planning rounds, merge events |
| `client.py` | `TogetherClient` OpenAI-compatible client for Together AI (server-side key only) |
| `decision.py` | Heuristic + small-model chat-vs-task gate; artifact/advice/follow-up detection; transcript helpers |
| `selection.py` | Builds environment/worker telemetry and resolves task placement to nodes |
| `executor.py` | `AgentTaskRunner`: runs agent tasks on workers via signed task protocol/streaming |
| `merge.py` | Merges task outputs and chat response with bounded token budget; review/degraded notices |
| `prompts.py` | `PLANNING_TOOLS`, system prompts for planning/tool-use guidance |
| `schemas.py` | `AgentDecision`, `AgentTask`, `TaskOutcome`, usage merging |
| `decision_cache.py` | TTL/LRU cache of successful routing decisions |
| `errors.py` | AgenticUnavailable / AgenticRunError / TogetherError (retryability) |

## 3. Configuration (`.env`, server-side)

- `TOGETHER_ENABLED=true`, `TOGETHER_API_KEY`, optional `TOGETHER_BASE_URL`,
  `TOGETHER_AGENT_MODEL`, `TOGETHER_REASONING_EFFORT`, `TOGETHER_TIMEOUT_S`,
  `TOGETHER_DECISION_MAX_TOKENS`, `TOGETHER_AGENT_MAX_TOKENS`,
  `RACON_AGENTIC_MAX_TASKS`, `RACON_AGENTIC_MAX_PARALLEL`,
  `RACON_AGENTIC_MERGE_MAX_TOKENS`, `RACON_AGENTIC_WORKER_MODEL`,
  `RACON_AGENTIC_LOCAL_FIRST`, `RACON_DECISION_CACHE_TTL_S`,
  `RACON_DECISION_CACHE_SIZE`, `RACON_AGENTIC_ENABLED` (global toggle).
- No Together key in repo/snapshot; tests inject fake clients and disable live mode in
  `tests/conftest.py`.

## 4. Flow and guarantees

- **Decision:** heuristics handle obvious chat/artifact/advice/follow-up requests; small
  model decision has a low token budget and can be cached; valid decisions only cached.
- **Tools:** client tool calls are preserved as messages; tool loops are never decomposed
  (`intent.py` forces single).
- **Planning:** bounded planning rounds (`MAX_PLAN_ROUNDS=4`); tasks normalized (ids,
  dependencies, duplicate/cycle repair), bounded by max tasks/parallelism.
- **Execution:** worker telemetry/online selection, signed task envelopes, streaming
  progress; failures are explicit; all-tasks-failed can degrade to direct agent answer with
  `degraded` notice; no fabricated output.
- **Merge:** merges task outcomes/usage; bounded merge output tokens; emitted only merge
  output as assistant content; sidecar events expose progress/degraded state.
- **Availability failure:** `AgenticUnavailable` falls back to deterministic gateway;
  post-decision runtime failure is reported (or retryable fallback for `racon` when safe).

## 5. Relationship to deterministic scheduler

The agentic layer is a **request planning/execution strategy**, not the deterministic
multi-objective placement module in `backend/racon/scheduler/`. Actual node placement still
uses live capacity/telemetry/leases from `orchestration/` and coordinator registry. See
[`SCHEDULER.md`](SCHEDULER.md) and [`CAPACITY_AND_RUNTIME.md`](CAPACITY_AND_RUNTIME.md).

## 6. Tests

`tests/test_agentic.py`, `tests/test_decision_cache.py`, `tests/test_model_router.py`,
`tests/test_network_gateway.py` (helpers/fakes; no live Together key).
