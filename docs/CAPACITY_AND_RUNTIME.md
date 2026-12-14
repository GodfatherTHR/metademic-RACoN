# Live capacity scoring and worker llama.cpp runtime

This document describes the capacity and runtime changes that keep the Together AI planner
honest about live worker load and keep every online worker able to serve inference.

## 1. One idle score for every scheduler path

`backend/racon/orchestration/capacity.py` is now the single definition of free capacity:

| Component | Formula | Source |
|---|---|---|
| CPU free | `100 - cpu_utilization_pct` | heartbeat |
| RAM free | `ram_available_mb / ram_total_mb * 100` | heartbeat plus enrollment capabilities |
| GPU free | average of `100 - gpu_util_pct` and `gpu_vram_free_mb / gpu_vram_total_mb * 100` | heartbeat |
| `idle_pct` | average of the components that were measured | derived |

Rules:

- Missing signals are excluded from the average, never treated as zero.
- A machine with no readable GPU telemetry is scored on CPU and RAM only.
- `idle_pct` is `null` when no component is available. The placement code then marks the
  load component as `unmeasured` and uses the previous CPU-only estimate.
- `active_tasks` remains a separate queue penalty. Idle hardware with a full queue is not
  treated as available.

The score is consumed by:

- `backend/racon/orchestration/selector.py` (jobs and orchestrated tasks)
- `backend/racon/agentic/selection.py` (Together planning and task placement)
- `backend/racon/network/gateway.py` (single-worker target ordering)
- `backend/racon/api/routes_admin.py` (admin node view)

`GET /api/v1/admin/nodes` now returns `idle_pct`, a `capacity` object, and live
`gpu.utilization_pct`, `gpu.vram_free_mb` and `gpu.free_pct` for every online worker.

## 2. Live GPU telemetry

`racon/hardware.py` samples GPU utilization and free VRAM through `nvidia-smi` and caches
the result. The cache interval is controlled by:

```bash
RACON_GPU_SAMPLE_SECONDS=15   # default 15s when a GPU is readable, 60s otherwise
```

`HeartbeatMessage` carries three optional fields:

```json
{
  "gpu_reported": true,
  "gpu_util_pct": 35.0,
  "gpu_vram_free_mb": 2048.0
}
```

`gpu_reported` follows the existing `models_reported` compatibility rule: only reported
samples enter the signed canonical payload. Agents without GPU visibility keep their
original heartbeat signature. A new GPU-capable agent should be rolled out after the
coordinator, exactly like the existing model-inventory field.

The coordinator stores the live values on `NodeRecord.gpu_util_pct` and
`NodeRecord.gpu_vram_free_mb`. Configuration-time `gpu_vram_mb` remains total VRAM.

GPU telemetry is currently available only where `nvidia-smi` works. Intel and AMD
integrated GPUs report no utilization, so they contribute no GPU component. This is a
measurement limitation, not a value of zero.

## 3. Together AI planning from live capacity

`build_environment()` now gives the Together model:

- per-worker `idle_pct`, `cpu_free_pct`, `ram_free_pct`, `gpu_free_pct`, `ram_total_mb`
- a top-level `capacity` summary: online, measured and unmeasured nodes, nodes at least
  60 percent idle, nodes under 25 percent idle, average idle, total free RAM, GPU nodes
- `idle_pct_definition` so the model cannot misread the number

Workers are ordered from most idle to least idle. The planning prompt now tells the model
to create one independent task per suitable idle worker when the request splits cleanly,
up to `RACON_AGENTIC_MAX_TASKS`, and to prefer workers with higher `idle_pct` and fewer
`active_tasks`. Every `list_workers` tool call refreshes the snapshot, so a multi-round plan
uses current readings. Tasks are still re-placed by the dispatcher using its own fresh live
snapshot, so the model's hint never overrides a dead or unsuitable node.

Relevant settings:

```bash
RACON_AGENTIC_MAX_TASKS=6       # hard cap on tasks in one plan (1-12)
RACON_AGENTIC_MAX_PARALLEL=4    # concurrent worker streams
RACON_AGENTIC_WORKER_MODEL=     # empty picks the best advertised model
```

## 4. Worker llama.cpp supervisor

`racon/agent/runtime_supervisor.py` runs inside every agent, including the desktop shell and
`python -m racon --headless`.

At agent start it:

1. Checks that the configured runtime is `llama_cpp` or `mistralrs`.
2. Finds `llama-server` in the bundled `llama/` folder, `PATH`, or the WinGet package.
3. If `llama-server` is missing and the configured fallback is mistral.rs, probes the
   installed SDK and warms through it instead.
4. Picks an explicit model if `RACON_WORKER_PRELOAD_MODEL` is set, otherwise the smallest
   installed local GGUF. Smallest is a fast warm start; the engine still swaps to any other
   installed model when a task asks for it.
5. Loads the model through `EngineService`, the single owner of the child process.

While the agent runs it polls every `RACON_WORKER_WATCH_SECONDS` (default 15). If the
server died, it reloads the same model with exponential backoff capped at 120 seconds.
Failures are recorded in agent status under `llama_runtime` and are never hidden.

Heartbeats advertise an installed GGUF only when llama.cpp is available or the mistral.rs
probe is compatible. Ollama tags are advertised only when the daemon answered. A worker with
no usable runtime reports an empty model list with an actionable warning instead of accepting
tasks that are guaranteed to fail. The mistral.rs adapter reads the installed Runner
signature and drops unsupported options such as `max_model_len`; release builds pin
`mistralrs>=0.9.5,<0.10`.

Settings:

```bash
RACON_WORKER_PRELOAD=1              # 0 disables warm start and watchdog
RACON_WORKER_PRELOAD_MODEL=         # explicit model id, empty = smallest installed
RACON_WORKER_WATCH_SECONDS=15       # watchdog interval
RACON_WORKER_STOP_RUNTIME=1         # unload llama-server when the agent stops
RACON_MODEL_INVENTORY_SECONDS=30    # cached heartbeat model list
```

If no GGUF is installed the state is `no_model`; if no binary exists the state is
`unavailable` with an actionable error. In both cases the worker still joins the
coordinator, but the health surface tells the operator exactly what is missing. The Qt
worker panel shows this state (`ready`, `loading`, `no_model`, `unavailable`, `error`) with
the model, PID and restart count.

The engine load path now uses a process lock rather than an `asyncio.Lock`. The agent calls
`asyncio.run` per task, while the supervisor owns a persistent loop, so a loop-bound lock
would fail when the two paths met. The process lock preserves the original guarantee: two
concurrent requests cannot spawn two llama-server processes for one model.

## 5. Bundling llama.cpp

Windows builds now treat llama.cpp as part of the product:

- `RACoN.spec`, `RACoN_Desktop.spec` and `RACoN_Lab.spec` copy `llama-server`, the RPC
  server, `llama-cli`, and all DLLs into the `llama/` folder.
- Builds fail with `winget install ggml.llamacpp` if llama.cpp is missing, instead of
  shipping an app that cannot infer.
- Current Windows WinGet releases ship `ggml-rpc-server.exe`, while older releases and
  Ubuntu builds use `rpc-server`. `find_llama_tool()` accepts both names, and the specs
  bundle either one.

Linux builds already collected the whole llama directory in `RACoN_Linux.spec`. The Docker
coordinator downloads a pinned release and exports `RACON_LLAMA_DIR`.

## 6. Verification performed on this machine

Commands and measured results:

```text
find_llama_tool("llama-server")
  -> C:\Users\<you>\ggml.llamacpp_*\llama-server.EXE

find_llama_tool("rpc-server")
  -> C:\Users\<you>\ggml.llamacpp_*\ggml-rpc-server.EXE

LlamaRuntimeSupervisor().warm_start_once_sync()
  -> state=ready, model=Gemma-3-1B-...Q4_k_m, pid=18984, load_ms=5078.0

get_engine().unload_model()
  -> {'unloaded': 'Gemma-3-1B-...Q4_k_m'}
```

The machine has an Intel UHD 630 with no readable utilization, so `gpu_free_pct` is absent
and `idle_pct` is computed from CPU and RAM only. This is the intended behaviour.

Test commands:

```powershell
$env:TOGETHER_ENABLED='false'
$env:RACON_AGENTIC_ENABLED='false'
.\.venv\Scripts\python.exe -m pytest tests\test_capacity.py tests\test_runtime_supervisor.py `
  tests\test_protocols.py tests\test_orchestration.py tests\test_network_gateway.py `
  tests\test_distributed_gguf.py -q
```

The focused suites passed (72 and 103 tests across two runs, including the new capacity,
protocol, supervisor, gateway and queue tests). The full suite produced 467 passed, 2
skipped and 3 failures in `test_model_manager.py`; all three are disk-space failures
(`247 MB free`, while the manager requires `1024 MB` headroom on this machine), not
functional regressions.

The local `.env` enables Together AI. `tests/conftest.py` now assigns
`TOGETHER_ENABLED=false` (instead of `setdefault`) so offline unit runs stay deterministic
even when the developer shell exports the flag. Without that, gateway tests made real
Together API calls and saw agent-mode answers where they expect deterministic worker
answers.

## 7. Reservation ledger and global cap

`racon/coordinator/leases.py` is the authoritative slot table.

- A scheduler reserves a slot on a node before it dispatches. A second task, in the same
  plan or a different job, cannot reserve the same slot.
- `RACON_NODE_TASK_SLOTS` is the default capacity per remote worker. A worker heartbeat can
  advertise its own `slots`, and the scheduler uses that value.
- `RACON_LOCAL_TASK_SLOTS` is the coordinator engine's capacity.
- A heartbeat renews every lease on that node. `/tasks/progress` renews the specific lease.
  A result, failure, timeout, or cancellation releases it immediately.
- A lease has a hard deadline of `task.timeout_s + RACON_CANCEL_TTL_S`, so a stuck task
  cannot hold a slot forever.
- `RACON_MAX_CONCURRENT_TASKS` caps every orchestration and agentic task in the process.

The ledger is process-local. A multi-coordinator deployment would need a shared table.

## 8. Warm models and local execution

- Workers report `loaded_models` on the heartbeat, not just installed models.
- The deterministic selector and the agentic score both add a warm-model component. A node
  that already has the requested model resident wins before an otherwise similar cold node.
- The coordinator's own engine is a first-class worker. It appears as `local` in the
  deterministic and agentic environments, uses `RACON_LOCAL_TASK_SLOTS`, and executes
  through `LocalDispatcher`. On a single PC, or when every remote slot is busy, work can run
  locally instead of failing.
- If no remote worker is online and a local model exists, simple chat is answered by the
  local engine. The router and Together call are skipped.

## 9. GPU vendors

`racon/hardware.py` probes NVIDIA with NVML (`nvidia-ml-py`) and falls back to
`nvidia-smi`. AMD uses `rocm-smi --showuse --showmeminfo vram --json`. Intel uses
`intel_gpu_top -J` on Linux plus the DRM sysfs VRAM counters when present. A missing tool,
parse failure, or permission error leaves the value `None`; it is never converted to zero.

## 10. Known limits and next steps

- The reservation ledger is local to one coordinator process.
- The supervisor keeps one model warm. A task for a different installed model still pays a
  model swap. Warm-model scoring reduces how often that happens.
- Text-completion cancellation is best effort because the blocking Ollama call has no abort
  handle. Chat streaming aborts on the next line.
- Live RPC tests require llama.cpp binaries and a model. They are marked `live_runtime` and
  `live_gpu` and excluded from the default suite.
