# Task Execution Protocol (Current)

**Updated:** 2026-12-16 — app 1.5.3
**Code:** `backend/racon/orchestration/`, `backend/racon/network/gateway.py`,
`racon/coordinator/tasks.py`, `racon/agent/worker.py`, `apps/cli/worker.mjs`

## 1. Plan contract (`orchestration/schemas.py`)

- `PlanRequest`: prompt, model, planner/synthesis model, max_tokens, decompose,
  execution_mode (`auto|local|distributed`), max_parallel_tasks, stream, context,
  `capacity` (live worker/capacity block; never accepted from model response), router.
- `PlanSpec` / `TaskSpec`: bounded task count/instruction/dependencies; each task has
  id/title/instruction/depends_on/requirements(capabilities/model/min RAM)/max_tokens/
  timeout_s (default **600s**, ≤900s)/retries (default 1, ≤3).
- Planner output is untrusted: validate/repair ids, duplicates/dependency refs/cycles;
  unresolvable invalid plans/repeated failures fall back to one honest task
  (`planner_mode="fallback_single"`); bounded timeout (≤120s planning budget config).

## 2. Job lifecycle

Job states: `queued → planning → running → synthesizing → completed | partial | failed |
cancelled`. Task states: `pending → ready → assigned → running → completed | failed |
cancelled`. Persisted in `orchestration_jobs/tasks/events`; non-terminal jobs on process
start are marked failed (interrupted by restart) — no silent resume.

Execution:
1. Resolve workers/execution mode (auto prefers approved distributed workers when
   available; local fallback; distributed mode fails explicitly if no worker).
2. Build/persist plan, tasks, capacity context; publish `plan` event to broker.
3. Wave loop: run ready tasks up to `max_parallel_tasks` with per-task semaphore; each task
   reserves worker/slots via lease ledger, dispatches via dispatcher, streams deltas into
   job broker channel; success persists output; failure retries with worker exclusion up to
   retries then fails; dependent tasks on failed deps marked failed with explicit error
   (`dependency did not complete: ...`).
4. Publish `task_started`/`task_done` events (including failures, blocked deps,
   cancellations) alongside persisted job events.
5. Synthesis: single-task output may be reused directly when product service enables
   single-task reuse (avoids duplicate model pass); otherwise streaming synthesizer merges
   outputs and records missing/failed tasks. Synthesis failure keeps structured task outputs
   with `partial`/`failed` honest status.
6. Cancellation marks job/tasks cancelled, sends signed cancellations to workers via
   heartbeat/claim, releases leases; late reports for cancelled/terminal tasks are
   acknowledged idempotently (no 400 storm).

## 3. Streaming protocol

Gateway `/v1/chat/completions` task path converts service/broker events to SSE:
- `racon` sidecar events: `plan` (tasks/deps/planner mode/note), `task_started`
  (task_id/title/worker/model/attempt), `task_done` (status/worker/model/duration/error),
  `task_delta` (streamed worker deltas/tool calls), synthesis content chunks;
- keepalive comments `: keepalive` every 10s while waiting;
- terminal `job_done` event with status/missing/intent/key metadata; if no synthesis
  content was emitted, terminal `result` is emitted as assistant content; failed/cancelled
  without result emits explicit error frame + `[DONE]`.
- Job events API (`GET /api/v1/jobs/{id}/events` and `/stream`) exposes persisted/streamed
  job lifecycle; client disconnect triggers cancellation cleanup.

## 4. Failure semantics

- Every task/job terminal state carries explicit error/missing information.
- Empty worker result/stream ended without result = failure (no fake output).
- Retry budget bounded; no unbounded loops.
- Lease/slot reservation prevents concurrent double-booking; release on completion,
  failure, timeout, cancellation.
- Tool calls are never decomposed; gateway keeps them single-worker.
- Timeout budget: task timeout + dispatch grace; warm vs cold first-token budgets in
  `orchestration/timeouts.py`; default task timeout 600s, max 900s.

## 5. Durable records

`orchestration_jobs` (plan_json, mode/model/status/result/error/task counts/timing),
`orchestration_tasks` (state/worker/attempts/output/error/timing/limits),
`orchestration_events` (append-only event stream), plus `routing_events` audit entries and
`task_transitions`/`inference_tasks` legacy tables where applicable.
