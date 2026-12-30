# Capacity, Leases, Timeouts & Runtime Selection (Current)

**Updated:** 2026-12-16 — app 1.5.3

## 1. Capacity and slots

- Workers advertise `slots`, active tasks, loaded models, models/runtimes/features.
- Coordinator exposes its own runtime as a first-class `local` worker candidate.
- `backend/racon/orchestration/capacity.py` builds node capacity (`idle_pct`, GPU free %,
  queue/active metrics) and `capacity_context` for planner/gateway.
- `RACON_MAX_CONCURRENT_TASKS` global cap applies across orchestration/agentic tasks.
- Per-worker slots enforced by reservation ledger (`racon/coordinator/leases.py`);
  reserve/release atomic, heartbeat renews leases, lease/cancel TTL configurable
  (`RACON_LEASE_TTL_S`, `RACON_CANCEL_TTL_S`). Releases happen on result/failure/timeout/
  cancellation; prevents two jobs double-booking one node.

## 2. Warm-model affinity and timeouts

- Heartbeats report `loaded_models`; selector/scheduler prefer nodes already hosting the
  requested model; workers report model swaps/supervisor restarts.
- Warm vs cold first-token budgets (`orchestration/timeouts.py`):
  `RACON_WARM_FIRST_TOKEN_TIMEOUT` (default 30s) vs `RACON_FIRST_TOKEN_TIMEOUT` (default
  180s); planner/synthesis budget `RACON_TARGET_BUDGET`; task timeout default 600s (max 900).
- Coordinator container context: `RACON_SERVER_CONTEXT_SIZE` default 32768 (compose) so
  desktop `.env` 262144 doesn't crash llama-server; model adapter also caps to trained GGUF
  context and KV cache quantization (`RACON_KV_CACHE_TYPE`, q8_0 default).

## 3. Runtime adapters (`racon/runtime/`, `racon/services/engine_service.py`)

Single `InferenceRuntime` contract:
- `llamacpp.py`: supervises llama-server process (loopback ephemeral port, log file, auto
  GPU layers from measured VRAM, context capping, reasoning off/on/auto, KV cache type,
  tool-aware chat streaming, clean process shutdown/health).
- `ollama.py`: HTTP client to local Ollama daemon (models/chat/stream/pull; tool-call
  normalization; hidden-thinking suppression for thinking models when needed).
- `mistralrs.py`: in-process fallback when llama.cpp/Ollama unavailable; inspects SDK
  signature to drop unsupported options; reports actual runtime.
- `cluster.py`/`distributed_gguf.py`/`rpc_worker.py`: optional llama.cpp RPC layer split
  (opt-in `RACON_CLUSTER_ENABLED=false`), GGUF metadata probe, tool discovery.
- `types.py`/`tool_calls.py`: uniform messages/chunks/results/usage, tool-call parsing.
- `EngineService`: binds runtime + model manager + storage; resolves requested model to
  runtime/model id (Ollama tags map to installed GGUF identity when available); records
  usage/failures; no est. when backend doesn't report (`ChatUsage.reported=False`).

## 4. Worker runtime discovery

Workers advertise models only when a runtime can actually serve them (Ollama reachable,
llama.cpp binary found, or mistral.rs probe ready). No-runtime worker enrolls with empty
models and returns explicit failure for tasks rather than fake output. `worker-config.json`
`serving_models` filters advertised models; `RACON_WORKER_MODELS` overrides for one run.

## 5. Runtime-related environment variables

`RACON_RUNTIME`/`RACON_SERVER_RUNTIME` (llama_cpp default; compose pins llama_cpp),
`RACON_FALLBACK_RUNTIME` (mistralrs optional), `OLLAMA_URL`, `RACON_CONTEXT_SIZE`,
`RACON_SERVER_CONTEXT_SIZE`, `RACON_KV_CACHE_TYPE`, `RACON_REASONING`,
`RACON_FLASH_ATTENTION` (`auto|on|off`, default `auto`: on for GPU tiers),
`RACON_CACHE_REUSE` (optional chunk size for llama.cpp `--cache-reuse`),
`RACON_LLAMA_FLASH_ATTENTION` / `RACON_LLAMA_CACHE_REUSE` (CLI worker equivalents),
`RACON_CACHE_DISK` / `RACON_CACHE_DISK_MAX_MB` (llama.cpp persistent prompt/KV cache on
disk, enabled automatically when `llama-server` supports `--cache-disk`),
`RACON_AUTO_GPU_LAYERS`, `RACON_WORKER_PRELOAD*`, `RACON_WORKER_WATCH_SECONDS`,
`RACON_MODEL_INVENTORY_SECONDS`, `RACON_GPU_SAMPLE_SECONDS`, `RACON_LLAMA_DIR`,
`RACON_MODEL_DIR`, `RACON_SERVER_RUNTIME`, runtime cluster flags.

See [`RUNTIME_CONFIGURATION.md`](RUNTIME_CONFIGURATION.md) and
[`OPERATIONS.md`](OPERATIONS.md).
