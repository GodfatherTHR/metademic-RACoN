# RACoN Agentic Scheduler (Together AI)

The agentic scheduler is an optional layer in front of the OpenAI-compatible surface.
MiniMax is the router, chat responder, planner, and merger; the existing signed RACoN worker
transport handles execution.

```
client
  │  POST /v1/chat/completions   model=racon | racon-agent
  ▼
MiniMax router (one word, reasoning disabled)
  ├─ chat ──► MiniMax answer/tool calls ──► streamed answer
  └─ task ──► live worker snapshot
               └─ MiniMax plans with tool calls and streams a plan update
                    └─ tasks dispatched in parallel to the fastest suitable workers
                         └─ only final worker output returns to the coordinator
                              └─ MiniMax merges + reviews with a bounded token budget
                                   └─ streamed final answer
```

Task mode emits a visible status line, MiniMax's plan summary, and per-task start/finish
updates, then `: keepalive` SSE comments while workers execute. The `racon` sidecar carries
structured progress; the final answer streams as ordinary `delta.content`.

## Enable

The layer is disabled unless both `TOGETHER_ENABLED` and `TOGETHER_API_KEY` are set. Docker
Compose passes the values from the gitignored `.env` into `racn-coordinator`; the key is
never baked into the image or the web client.

```ini
TOGETHER_ENABLED=true
TOGETHER_API_KEY=tgp_...
TOGETHER_BASE_URL=https://api.together.xyz/v1
TOGETHER_AGENT_MODEL=MiniMaxAI/MiniMax-M3.1-Flash
# 'none' disables hidden reasoning; required for fast, reliable normal chat.
TOGETHER_REASONING_EFFORT=none
TOGETHER_TIMEOUT_S=90
# One-word router budget.
TOGETHER_DECISION_MAX_TOKENS=16
# 8192 leaves room for a full write_file tool call. The model only emits what it needs.
TOGETHER_AGENT_MAX_TOKENS=8192
RACON_AGENTIC_MAX_TASKS=6
RACON_AGENTIC_MAX_PARALLEL=4
RACON_AGENTIC_MERGE_MAX_TOKENS=2048
# Optional: pin a worker model. Empty chooses the fastest advertised model per node.
RACON_AGENTIC_WORKER_MODEL=
# Answer simple chat with the coordinator model when no remote worker is online.
RACON_AGENTIC_LOCAL_FIRST=true
# Router decision cache.
RACON_DECISION_CACHE_TTL_S=300
RACON_DECISION_CACHE_SIZE=512
```

Then rebuild the coordinator:

```powershell
docker compose up -d --build racn-coordinator
docker compose logs -f racn-coordinator
```

## Which requests use it

| Request | Behaviour |
|---|---|
| `model: "racon"` | Uses the agentic layer when it is enabled. Falls back to the deterministic worker gateway if Together AI is disabled or unreachable. |
| `model: "racon-agent"` | Explicitly selects the layer. If the layer is disabled, it falls back to one worker. |
| `model: "racon-single"` / `racon-task` | Existing deterministic modes; unchanged. |
| Explicit worker model | Existing single-worker path; unchanged. |
| Request with `tools`, a `tool` role, or `tool_calls` | MiniMax continues the client's tool loop and streams tool calls back; it is not re-planned as a task. The `tools` array alone is enough: the client has not called a tool yet. |

## Fast chat path

The deterministic gate runs before the router. If the user text contains no build or
long-horizon signal, the request is chat. That is the same answer the router's `task` label
would be forced to anyway, so RACoN returns immediately without a model call. A client system
prompt that mentions "codebase", "implement", or "build" cannot turn a movie question into a
worker plan.

When the gate does see a build or long-horizon request, the router is asked once. Valid
router decisions are cached by the recent user turns for `RACON_DECISION_CACHE_TTL_S`; a
repeat of the same request reuses the decision for `RACON_DECISION_CACHE_SIZE` entries.
Heuristic and transport-error fallbacks are not cached.

The gate reads the latest user text, not client system prompts. It recognizes explicit
artifact requests such as `make a todo app using html css js`, treats `build it for me` as a
follow-up to the previous build request, and treats a pasted traceback plus `fix it` as build
work. Advice and example requests such as `how do I build a todo app` or `show me an example
todo app` stay chat.

`TOGETHER_REASONING_EFFORT=none` is important for latency: MiniMax otherwise spends the
entire output budget on hidden `reasoning_content` and returns no visible answer. With
reasoning disabled, a real router call is cheap and normal chat starts streaming almost
immediately.

## Local fallback and warm models

The coordinator's own engine is a first-class candidate with worker id `local`. It appears in
the planning environment after remote workers and is used when no remote node fits or every
remote slot is busy. If no remote worker is online and a local model exists, simple chat is
answered by that model instead of a Together round trip.

Worker heartbeats now report `loaded_models`, not just installed models. The planner sees
which nodes are warm and the score gives a warm match priority, so a plan avoids a model swap
when an equally suitable warm node exists.

Genuine build requests still enter task mode when the client sends no tools. Task mode emits
a visible status line, MiniMax's plan summary, and a start/finish update for each worker
task, then sends `: keepalive` SSE comments while workers run. If every worker task fails,
the agent model answers directly with a visible degraded notice instead of ending the
stream with only an error.

## Routing decision

MiniMax is asked for exactly one lowercase word, `chat` or `task`, with a 16-token budget.

- `chat` — greetings, suggestions, recommendations, explanations, definitions, single
  snippets, short advice, and client tool loops.
- `task` — only long-horizon build/implementation work, or a long research request with
  explicit deliverables.

If the router returns unusable output, the deterministic classifier in
`backend/racon/network/intent.py` decides, and the user-only gate forces chat when there is
no build signal. If Together AI is unreachable, the whole layer steps aside and the existing
gateway serves the request.

## Worker snapshot and selection

Only approved workers with a heartbeat inside 30 seconds, the `streaming_chat` feature, and
at least one advertised model are candidates. The agent sees this JSON:

```json
{
  "workers": [
    {
      "worker_id": "node-...",
      "models": ["Qwen2.5-0.5B-Instruct-Q4_K_M"],
      "active_tasks": 0,
      "cpu_pct": 4.0,
      "ram_available_mb": 6690,
      "ram_total_mb": 16384,
      "gpu": "NVIDIA GeForce RTX 3060",
      "gpu_vram_mb": 12288,
      "idle_pct": 87.4,
      "cpu_free_pct": 96.0,
      "ram_free_pct": 40.8,
      "gpu_free_pct": 92.0,
      "recent_latency_ms": 120.4,
      "tokens_per_second": 22.1,
      "score": 0.86,
      "unmeasured": []
    }
  ],
  "worker_count": 1,
  "preferred_model": null,
  "capacity": {
    "online_nodes": 1,
    "measured_nodes": 1,
    "unmeasured_nodes": 0,
    "nodes_at_least_60_idle": 1,
    "nodes_under_25_idle": 0,
    "average_idle_pct": 87.4,
    "total_free_ram_mb": 6690,
    "gpu_nodes": 1
  },
  "idle_pct_definition": "Average of measured CPU idle, RAM free and GPU free percentages; missing signals are excluded, never treated as zero."
}
```

`idle_pct` is the shared free-capacity score from
`backend/racon/orchestration/capacity.py`:

- `cpu_free_pct = 100 - cpu_util_pct`
- `ram_free_pct = ram_available_mb / ram_total_mb * 100`
- `gpu_free_pct` is the average of GPU utilization headroom and VRAM headroom when both are
  reported, otherwise whichever one is available
- `idle_pct` is the average of the measured components

An integrated GPU with no driver telemetry contributes nothing rather than a fabricated
zero. Workers are sorted from most idle to least idle, and the planning prompt uses the
`capacity` block to decide how many independent tasks to create.

The score is:

```
0.50 * speed + 0.25 * (1 - load) + 0.15 * ram_fit + 0.10 * model_fit
load = 1 - idle_pct/100, plus a small active-task penalty
```

`recent_latency_ms` is the measured time from creating a signed task envelope to the worker
claiming it (EMA); if no claim has been measured yet it falls back to time-to-first-token.
Until a signal exists the component uses a neutral prior and is listed in `unmeasured`.
Workers that already received a task in the plan are avoided when another candidate exists,
so independent work spreads across nodes.

## Planning with tool calls

The agent model receives the live environment and two tools:

- `list_workers` — returns the environment snapshot.
- `dispatch_task` — queues `{task_id, title, instruction, worker_id?, model?, depends_on?,
  max_tokens?}`.

`dispatch_task` validates worker ids and model names against the live snapshot. Unknown,
self, and cyclic dependencies are removed so execution cannot deadlock. The number of tasks
is capped by `RACON_AGENTIC_MAX_TASKS`. If the model cannot call tools, the request runs as
one task on the fastest suitable worker.

## Execution

`AgentTaskRunner` executes the DAG in dependency order:

- Independent tasks in a wave run concurrently, capped by `RACON_AGENTIC_MAX_PARALLEL`.
- Each task uses the existing `InProcessDispatcher.open_stream` transport, so the worker
  still receives a signed `chat_completion` envelope and reports through `/tasks/progress`
  and `/tasks/report`.
- Token deltas are consumed by the coordinator and are **not** sent to the API client. Only
  the final output of each task enters the merge stage.
- A failed dependency fails its dependants with the dependency named; it is never invented
  or silently skipped.

## Merge and review

The merge agent receives the original request plus every completed output (truncated and
bounded). It is instructed to use only those outputs, remove duplication, resolve or report
contradictions, and state anything that could not be completed. The merge pass is capped by
`RACON_AGENTIC_MERGE_MAX_TOKENS` (default 512), so review does not spend a second full
generation budget.

If the merge model is unreachable, the coordinator returns a deterministic concatenation of
the worker outputs and marks `racon.degraded = true`; it does not fabricate an answer. If no
worker produced output, the request fails honestly with `no_task_output`.

## SSE events

Every frame is a normal `chat.completion.chunk`. Progress frames have an empty
`delta.content` and a `racon` sidecar:

```json
{"racon":{"mode":"agent","event":"decision","decision":{"mode":"task","confidence":0.9,"source":"together"}}}
{"racon":{"mode":"agent","event":"agent_progress","stage":"planning","message":"Planning across 2 live worker node(s)."}}
{"racon":{"mode":"agent","event":"task_queued","task":{"task_id":"analysis","title":"Analyze A","worker_id":"node-a","model":"..."},"score":0.91}}
{"racon":{"mode":"agent","event":"task_started","task_id":"analysis","worker_id":"node-a","model":"...","title":"Analyze A"}}
{"racon":{"mode":"agent","event":"task_done","task_id":"analysis","status":"completed","duration_ms":1840.2,"ttft_ms":410.5,"claim_ms":120.4,"output_chars":812}}
```

The merged answer streams as ordinary `delta.content`. The final chunk carries usage and:

```json
{"racon":{"mode":"agent","event":"done","effective_mode":"task","decision":{"mode":"task"},
 "tasks":[{"task_id":"analysis","status":"completed","worker_id":"node-a"}],
 "merge_model":"MiniMaxAI/MiniMax-M3.1-Flash","degraded":false,"degraded_tasks":[]}}
```

A non-streaming request returns the same metadata under `racon` on the normal
`chat.completion` object.

## Fallbacks

| Condition | Result |
|---|---|
| Layer disabled or no key | Deterministic worker gateway. |
| Decision model transport/auth failure | Deterministic worker gateway. |
| Decision output unparseable | Local deterministic classifier. |
| No online worker with a model | Direct chat answer from the agent model; `racon.effective_mode = "chat"`. |
| Agent planning fails | One task executes the whole request on the fastest worker. |
| Merge model fails | Deterministic merge, `racon.degraded = true`. |
| All worker tasks fail | Error `no_task_output`; no invented answer. |
| Client disconnects | The request task is cancelled with the HTTP request. |

## Limits and caveats

- At most `RACON_AGENTIC_MAX_TASKS` (default 6) tasks and `RACON_AGENTIC_MAX_PARALLEL`
  (default 4) concurrent worker streams.
- The measured "fast node" signal includes worker polling and claim overhead, not a raw
  bandwidth test. It is a placement heuristic, not a network benchmark.
- Together AI sees the routing prompt, the planning conversation, and the merge inputs.
  Do not send credentials, personal data, or confidential material through a public
  deployment.
- The layer is in-process with the coordinator because worker state and SSE fan-out are
  in-memory. It is not a separate container.

## Tests

```powershell
.\.venv\Scripts\python.exe -m pytest tests\test_agentic.py -q
```

The suite injects a fake Together client and dispatcher; it never makes a live provider call.
