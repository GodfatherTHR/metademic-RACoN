# Model Registry, Catalog & Serving Selection (Current)

**Updated:** 2026-12-24 — app 1.5.3 / CLI 1.8.2
**Code:** `racon/models/`, `backend/racon/api/routes_models.py`, `apps/cli/models.mjs`

## Recommended tier ladder (2026)

Primary same-family ladder — **Qwen3.5** (Apache-2.0, 262K context, marked
`preferred=True` so suggestions choose it over alternatives):

| Tier | Catalog entries |
|---|---|
| Low (CPU) | `Qwen3.5-0.8B-Q4_K_M`, `Qwen3.5-2B-Q4_K_M` |
| Medium | `Qwen3.5-4B-Q4_K_M` (low_gpu), `Qwen3.5-9B-Q4_K_M` (medium_gpu) |
| High | `Qwen3.5-27B-Q4_K_M`, `Qwen3.5-35B-A3B-Q4_K_M`, `Qwen3.8-27B-UD-Q4_K_M`, `Muse-Glimmer-1.5-30B-Q4_K`, `Inkling-2-Mini-UD-Q4_K_M` |

Alternatives: Apache-2.0 Gemma 4 QAT (`gemma-4-E4B-it-QAT-Q4_0`,
`gemma-4-12B-it-QAT-Q4_0`, `gemma-4-26B-A4B-it-QAT-Q4_0`), LFM3 speed option
(`LFM3-1.7B-Q4_K_M`, LFM Open License v1.0), and existing LFM/Bonsai/Spark entries.
`active_parameter_count_b` and `thinking_default` metadata let the router reason about
MoE cost and reasoning defaults. Full research: [`MODEL_TIER_RESEARCH.md`](MODEL_TIER_RESEARCH.md).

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
