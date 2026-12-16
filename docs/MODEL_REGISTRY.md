# Model Registry, Catalog & Serving Selection (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.1
**Code:** `racon/models/`, `backend/racon/api/routes_models.py`, `apps/cli/models.mjs`

## Catalog

- `racon/models/catalog.py` defines built-in entries (Hugging Face verified GGUFs and
  Ollama tags) with file URL, size, SHA-256 (where pinned), family/runtime/tier metadata,
  plus worker-facing tiered catalog entries (cpu / low_gpu / medium_gpu / high_gpu).
- `racon/models/matching.py`/`estimate.py`: hardware tier recommendation (VRAM for GPU
  tiers, measured RAM, GGUF geometry estimates); unmeasured values stay `None`/unknown.
- `racon/models/manager.py`: installed model discovery/import, HTTPS-only download with
  SHA-256 verification, disk guards, interrupted-download handling, atomic writes.
- `racon/models/huggingface.py`: repo validation, LFS SHA extraction, dynamic repo file
  discovery, gated error handling (token server-side only, never returned).
- Engine APIs: `/api/v1/models/*` (catalog, refresh, pull, status, infer, suggestions,
  recommendations, hf files/install/whoami), `/api/v1/engine/*` (status/load/unload/cancel/
  models/import/estimate/delete/history/events/usage).
- Web chat semantic cache uses local ONNX embedding model `BAAI/bge-small-en-v1.5`
  (fastembed cache dir, offline option) with lexical fallback.

## CLI local serving

`racon-cli models`:
- `catalog` (installed/serving markers; falls back to built-in catalog when inference-only
  key cannot access admin model API);
- `pull <id>` downloads/verifies and selects model (GGUF or Ollama tag), sets
  `serving_models` in `worker-config.json`, restarts installed worker service;
- `serving` shows data/model dirs, serving filter, local GGUFs, Ollama tags, llama-server
  discovery;
- `serve <id>` / `serve --all` choose advertised models / clear filter;
- `list-local`, `import <path.gguf>`, `remove <id>`;
- `setup` picks existing/downloads catalog model (or Ollama), selects serving, installs
  startup service; warns if neither llama.cpp nor Ollama reachable.

## Model role split

- Planner/synthesis may use coordinator-local model (`planner_model`/`synthesis_model`)
  separate from task worker model.
- Smart router (`orchestration/model_router.py`) selects models for `auto`/task requests
  based on category/complexity/capabilities/warmth/RAM; explicit model requests honored.
- Worker inventory filters `serving_models`; workers only advertise models a runtime can
  serve.

## Model files / repository guardrail

GGUF/weights and large binaries are gitignored; only catalog metadata/code/docs tracked.
Do not commit model files or installer binaries. Hugging Face token if used is server-side
env `HF_TOKEN`, never exposed.
