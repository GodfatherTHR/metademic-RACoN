# Runtime Configuration: llama.cpp vs Ollama (Current)

**Updated:** 2026-12-16 — app 1.5.3

## Selection order (`racon/services/engine_service.py`)

1. Explicit requested model:
   - `ollama:<tag>` → Ollama tag (or installed GGUF with matching catalog identity if
     available);
   - tags containing `:` try matching installed GGUF catalog identity first, else Ollama;
   - `.gguf` or installed model id → llama.cpp;
   - installed model finder → llama.cpp; otherwise configured runtime.
2. Default runtime: `RACON_RUNTIME` (`llama_cpp` default). Compose coordinator pins
   `RACON_RUNTIME=llama_cpp` (image ships llama-server) unless `RACON_SERVER_RUNTIME=ollama`.
3. Fallback: optional `RACON_FALLBACK_RUNTIME=mistralrs` when llama.cpp/Ollama unavailable.
4. Adapter caps requested context at model trained GGUF context; KV cache q8_0 configured.

## Common environment variables

| Variable | Default/purpose |
|---|---|
| `RACON_RUNTIME` / `RACON_SERVER_RUNTIME` | runtime selection (`llama_cpp`/`ollama`) |
| `OLLAMA_URL` / `RACON_CHAT_OLLAMA_URL` | Ollama endpoint (default `http://127.0.0.1:11434`) |
| `RACON_LLAMA_DIR` | directory containing llama-server build/libs |
| `RACON_MODEL_DIR` | managed GGUF directory |
| `RACON_CONTEXT_SIZE` | desktop/local context ceiling (adapter caps to model max) |
| `RACON_SERVER_CONTEXT_SIZE` | coordinator container ceiling; compose default 32768 |
| `RACON_KV_CACHE_TYPE` | KV cache type (`q8_0` default) |
| `RACON_REASONING` | `off` (default) / `on` / `auto` reasoning output |
| `RACON_AUTO_GPU_LAYERS` | full GPU offload when model fits measured VRAM |
| `RACON_WORKER_PRELOAD`, `RACON_WORKER_PRELOAD_MODEL`, `RACON_WORKER_WATCH_SECONDS` | worker runtime warm-start/supervision |
| `RACON_FALLBACK_RUNTIME`, `RACON_MISTRALRS_*` | optional in-process fallback |
| `RACON_CLUSTER_ENABLED`, `RACON_CLUSTER_*` | optional layer-RPC cluster (default off) |

## CLI model/serving configuration

`racon-cli` manages local serving:
- `models catalog`, `models pull <id>` (HTTPS SHA-256 verified GGUF or Ollama pull),
  `models serving`, `models serve <id>`, `models list-local/import/remove`;
- selection persisted in `worker-config.json` (`serving_models`); empty = all discovered;
- `RACON_WORKER_MODELS=a,b` overrides advertised models for one run;
- `setup` downloads/selects a model and installs startup worker service.

Desktop/local mode: `python -m racon.desktop`, engine on `127.0.0.1:1420` (stable preferred
port, random fallback), loopback token, SQLite local storage. See [`CLI.md`](CLI.md) for
CLI-specific environment variables and connection resolution.
