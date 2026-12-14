# Model Registry

**Status:** local catalog implemented; hosted remote index not yet implemented
**Code:** `racon/models/catalog.py`, `manager.py`, `estimate.py`

---

## 1. Catalog entry format

```json
{
  "id": "gemma-3-1b-racon",
  "display_name": "Gemma 3 1B (RACoN build)",
  "runtime": "llama_cpp",
  "files": [
    {
      "filename": "model.gguf",
      "url": "https://example.com/model.gguf",
      "sha256": "<64 hex>",
      "size_bytes": 805000000,
      "role": "model"
    }
  ],
  "family": "gemma3",
  "parameter_size": "1B",
  "quantization": "Q4_K_M",
  "context_length": 32768,
  "min_ram_mb": 1100.0,
  "min_vram_mb": null,
  "hardware_tier": "cpu",
  "multimodal": false,
  "requires_auth": false,
  "repo_id": "owner/repo",
  "revision": "main",
  "license": "Gemma Terms of Use",
  "description": "",
  "source": "builtin",
  "ollama_tag": null
}
```

`files[0]` is the model the runtime loads. Additional files with `role: "mmproj"` are
vision projectors; both are downloaded and verified, and a `<model>.gguf.racon.json`
sidecar lets the llama.cpp adapter pass `--mmproj` automatically. `hardware_tier` is one of
`cpu`, `low_gpu`, `medium_gpu`, `high_gpu`; `min_vram_mb` is the VRAM needed for full GPU
offload (CPU/RAM inference can still work when it does not fit).

## 2. Built-in entries

| Id | Runtime | Source | Notes |
|---|---|---|---|
| `gemma-3-1b-racon` | `llama_cpp` | local-only | The GGUF shipped in the repository root. Has no URL/SHA, so it cannot be downloaded through the manager. |
| `SmolLM2-360M-Instruct-Q4_K_M` | `llama_cpp` | Hugging Face | 270 MB, Apache-2.0, verified LFS SHA-256. |
| `Qwen2.5-0.5B-Instruct-Q4_K_M` | `llama_cpp` | Hugging Face | 398 MB, verified LFS SHA-256. |
| `Llama-3.2-1B-Instruct-Q4_K_M` | `llama_cpp` | Hugging Face | 808 MB, verified LFS SHA-256. |
| `ollama:qwen2.5:0.5b` | `ollama` | Ollama | Pulled by tag through the local Ollama daemon. |
| `ollama:qwen2.5:1.5b` | `ollama` | Ollama | |
| `ollama:llama3.2:1b` | `ollama` | Ollama | |
| `ollama:smollm2:360m` | `ollama` | Ollama | |

### Network tiers (1.3.0)

| Id | Tier | Size | Notes |
|---|---|---|---|
| `Qwen3.5-9B-The-Defiant-Fable-Uncnr-Heretic-NEO-MAX-MTP-Q4_K_M` | `medium_gpu` | 6.98 GB | 8–16 GB VRAM; verified LFS SHA-256. |
| `Qwen3.8-27B-UD-Q4_K_M` | `high_gpu` | 16.46 GB | ~18 GB VRAM for full offload. |
| `Ornith-1.5-35B-Q4_K_M` | `high_gpu` | 21.71 GB | 35B MoE (3B active); ~24 GB VRAM. |
| `LFM3-VL-2B-BF16` | `low_gpu` | 3.85 GB | Vision; includes the F16 `mmproj`. |
| `OrcaCyber-Nano-1.0-AI-Defense-DFlash2-Q8_0` | `low_gpu` | 2.98 GB | Gated vision model; requires an accepted license and `HF_TOKEN`. Includes `mmproj`. |
| `Qwen3.5-2B-Q4_K_M` | `cpu` | 1.28 GB | CPU baseline. |
| `Spark-X2.6-1.7B-Q4_K_M` | `cpu` | 1.77 GB | Low-memory laptop CPU. |
| `Ternary-Bonsai-2-4B-PQ2_0` | `cpu` | 1.15 GB | Needs a llama.cpp build with PQ2_0 support. |
| `Qwen3.5-0.8B-Q4_K_M` | `cpu` | 0.74 GB | Smallest option; includes the F16 `mmproj`. |

Exact URLs and SHA-256 values live in `racon/models/catalog.py`. Run
`python scripts/verify_model_links.py` to HEAD-check every catalog URL without downloading
weights. The OrcaCyber repository is gated; the checker reports it as `gated` unless
`HF_TOKEN` is present.

Hugging Face entries are described in [`HUGGINGFACE_MODELS.md`](HUGGINGFACE_MODELS.md).
The UI catalog merges these entries with the Ollama list; entries without a URL are never
presented as downloadable.

An operator catalog can be merged in through `ModelManager(catalog_path=...)`; no
environment variable or HTTP catalog is wired into the product yet.

## 3. Install guarantees

`ModelManager.download()` enforces:

1. HTTPS only — plain HTTP raises `untrusted_model_source`
2. SHA-256 is mandatory unless `allow_unverified=True`
3. free space ≥ total size + 1,024 MB headroom (all files are checked before writing)
4. resumable `.part` download with `Range`; server ignoring the range restarts cleanly
5. hash verified **before** the `.part` file is renamed into place
6. GGUF header validated after rename; invalid files are deleted
7. an existing different file with the same name is never overwritten
8. multi-file entries install the model and its `mmproj` together; the sidecar is written
   only after every file verifies
9. gated entries without a public digest require `HF_TOKEN`; the Hub API resolves the LFS
   SHA-256 with that token, and the download itself carries the bearer header. The token is
   never written to the catalog or the sidecar.

`install_from_path()` imports a local file (used by the Model Manager UI), validates the
GGUF header, and refuses non-GGUF or missing paths.

## 4. Memory estimate

`estimate_memory(path, context_size, kv_cache_type)` returns:

- `weights_mb` — actual file size
- `kv_cache_mb` — computed from real GGUF geometry (`block_count`, `embedding_length`,
  `attention.head_count`, `attention.head_count_kv`, optional key/value lengths)
- `overhead_mb` — 8 % of weights, explicitly labelled a heuristic
- `confident` and `basis` strings

When geometry is missing, `kv_cache_mb` is `None` and `confident` is `False`. No estimate is
invented.

`estimate_fits(...)` and the tier matcher in `racon/models/matching.py` feed three
production surfaces:

- `GET /api/v1/models/suggestions` — ranked models for this machine's measured RAM/VRAM.
- `GET /api/v1/admin/model-suggestions` — per-worker suggestions built from live node
  telemetry, with `recommended_model` for each online worker.
- `backend/racon/network/catalog.py` + `model_router.py` — the `racon` gateway only routes
  to models a worker actually advertises, and prefers the classified size tier.

The llama.cpp adapter enables full GPU offload (`-ngl 99`) only when hardware discovery
reports enough VRAM for the exact GGUF file; otherwise it stays on CPU. Set
`RACON_AUTO_GPU_LAYERS=0` to disable that heuristic, or `RACON_N_GPU_LAYERS` for a fixed
layer count.

## 5. Shard manifest

Stage-2 layer splitting uses a separate manifest format
(`models/shards/gemma-3-1b/shards_manifest.json`), parsed by `GgufShardManifest` in
`racon/runtime/distributed_gguf.py`:

```json
{
  "model_name": "...", "architecture": "...",
  "total_layers": 26, "total_tensors": 0,
  "original_file_size": 0, "original_sha256": "...",
  "split_strategy": "layer", "hf_repo_id": "...", "created_at": "...",
  "shards": [
    {
      "shard_index": 0, "total_shards": 2,
      "filename": "...", "file_path": "...", "download_url": "...",
      "file_size_bytes": 0, "sha256": "...", "tensor_count": 0,
      "layer_start": 0, "layer_end": 12, "min_ram_mb": 900
    }
  ]
}
```

`select_optimal_shard()` chooses the first shard that fits the measured available RAM;
`ensure_worker_shard()` downloads and verifies it. The shard path is a separate stage-2
mechanism from the per-catalog hardware-tier matcher described above.

## 6. Planned work

1. Signed, versioned remote catalog (operator JSON over HTTPS) with rollback.
2. Optional Supabase registry synchronization. The client exists
   (`racon/cloud/supabase.py`) and reads `models`/`model_endpoints`; the shared registry has
   no `model_versions` rows yet, so remote entries are metadata-only and marked
   `installable: false`.
