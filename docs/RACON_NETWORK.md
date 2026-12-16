# RACoN Network Gateway (Current)

**Updated:** 2026-12-16 — app 1.5.3
**Code:** `backend/racon/network/` + `backend/racon/orchestration/` + `backend/racon/agentic/`

The public product surface is an OpenAI-compatible endpoint authenticated by a RACoN
inference key (`rk_…`) or shared credentials as configured.

## 1. Request path

```
Client (OpenAI SDK / agent / racon-cli)
  │ Authorization: Bearer rk_…  (+ X-RACoN-Device)
  ▼
auth middleware:
  • verify SHA-256 hash, scope=inference, revocation
  • rate limit per key
  • active-device lock (second device during active request/stream → 409 key_in_use)
  ▼
gateway.handle_chat()
  ├─ optional agentic layer (racon/racon-agent; Together if enabled/available)
  │     └─ fallback to deterministic gateway when unavailable
  └─ choose_intent(model, messages, tools)
        ├─ single → _handle_single → target selection → worker stream / local runtime
        └─ task   → _handle_task → OrchestrationService DAG → synthesis stream
```

## 2. Model aliases and routing

| Requested model | Behavior |
|---|---|
| `racon` / `auto` / `mesh` | Deterministic classification: quick/chat → single; task-score ≥2 → DAG; agentic layer when enabled for `racon` |
| `racon-single` / `racon-single:<model>` | Force single worker (optional explicit model) |
| `racon-task` / `racon-task:<model>` | Force planner DAG (optional explicit task model; fast capable worker model chosen otherwise) |
| `racon-agent` | Choose agentic layer when configured; otherwise single |
| explicit model id | Single path pinned to that model if served by worker/local runtime |
| any `tools` / tool-role / `tool_calls` message | Always single (tool loops are never split across workers) |

`choose_intent()` (`intent.py`) is deterministic and reuses `model_router.py`
classification signals: task score increases with deep complexity, research/compare/
report/build/plan/structured/long signals; tool calls short-circuit to single.

## 3. Model router (`orchestration/model_router.py`)

- Deterministic, no model call: classifies category (code/reasoning/chat/tool_call/
  creative/info/image), complexity (quick/moderate/deep), tools/media flags.
- Infers model capabilities from names/catalog metadata; hard-filters capability
  requirements; scores candidates (capability fit, loaded/warm, size/complexity, RAM fit).
- Explicit model requests always honored; `model="auto"` decision returned as
  `racon.router`, exposed at `/api/v1/scheduler/route`, persisted in job plan.
- For implicit `racon-task`, gateway prefers compact capable worker models on least-loaded
  nodes (avoids slow 4B+ models for short DAG nodes).

## 4. Single-worker streaming

Workers only connect outbound. `chat_completion` tasks tell the worker to stream its local
runtime and post deltas to `/tasks/progress` with session auth; coordinator rejects
duplicate/out-of-order sequence numbers, stores bounded replay, publishes via in-process
broker. Terminal `/tasks/report` is Ed25519-signed and authoritative. Workers must advertise
`streaming_chat`. Before first token, gateway retries another target; after first token,
failure is reported as terminal stream error (no silent replacement).

## 5. Task path streaming

Gateway submits a `PlanRequest` to `OrchestrationService` and streams SSE:
- racon events: `plan`, `task_started`, `task_done`, `task_delta`, synthesis content,
  terminal status/missing;
- keepalive comment frames every 10s while waiting;
- if no synthesis deltas were emitted, terminal `job_done` result is emitted as content;
- failed/cancelled jobs return explicit error frame + `[DONE]`.

## 6. API keys

- `rk_…` tokens SHA-256 hashed in PostgreSQL `api_keys`; admin CRUD at
  `/api/v1/admin/keys`; profile CRUD at `/chat/api/profile/keys` with `user_id` ownership.
- Scopes include `inference`; per-key rate limits (`rate_limit_per_min`, default 60);
  revocation immediate.
- Web profile policy: **one active key per user** (new key revokes previous; partial unique
  index), **one active device at a time** (`X-RACoN-Device`; coordinator device lock with
  409 `key_in_use` for concurrent different device; same-device concurrent requests allowed;
  released when stream/body finishes).
- Keys accepted only on `/v1/*`; forbidden on `/api/v1/*` (403).

## 7. Config & errors

Error envelope `/v1`: `{"error":{"message","type","param","code"}}`; examples:
401 `invalid_api_key`, 409 `key_in_use`, 429 `rate_limit_exceeded`, 404 model not found,
503 no model/runtime. Request size/rate limits enforced; unknown `/v1` paths return JSON 404.
