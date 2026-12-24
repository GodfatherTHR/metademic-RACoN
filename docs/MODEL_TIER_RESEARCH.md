# Open-Weight Local Model Ladder for RACoN (low / medium / high + browser WASM)

**Research date:** 2026-12-24 (all facts verified against primary sources on this date)
**Scope:** open-weight local LLM families that can cover a coherent low / medium / high
hardware ladder for RACoN workers (phones, old laptops, CPU-only boxes, gaming/workstation
GPUs) plus a mobile-browser WASM tier compatible with the `/serve` worker (transformers.js
q4 ONNX).
**Primary sources used:** Hugging Face model cards, `config.json` files and repo file
listings (Hub API), GGUF file headers read over HTTP range requests, llama.cpp `master`
(`src/llama-arch.cpp`, `common/arg.cpp`, `docs/speculative.md`), the npm registry entry for
`@huggingface/transformers`, and the Artificial Analysis open-weights leaderboard.

## 0. Verification method (what "verified" means here)

| Claim type | How it was checked |
|---|---|
| Model exists, sizes, license, dates | Hugging Face Hub API (`/api/models/{repo}`) + repo file listings with byte sizes |
| Params / active params / context / KV geometry | `config.json` (`text_config`) fetched from `raw/main` |
| Context, thinking toggles, tool calling, memory claims | Publisher model card text (`raw/main/README.md`) |
| GGUF actually loads in llama.cpp | `general.architecture` string read over an HTTP range request from sampled published GGUFs (`Qwen3.5-2B-Q4_K_M` → `qwen35`, `Qwen4-35B-A3B-Q2_K` → `qwen4exp`, `LFM3-1.7B-Q4_K_M` → `lfm3`, `gemma-4-12b-it-Q4_K_M` → `gemma4`), cross-checked against the arch name table in [`src/llama-arch.cpp`](https://github.com/ggml-org/llama.cpp/blob/master/src/llama-arch.cpp) |
| Speculative decoding / KV-cache / context flags | [`docs/speculative.md`](https://github.com/ggml-org/llama.cpp/blob/master/docs/speculative.md), [`common/arg.cpp`](https://github.com/ggml-org/llama.cpp/blob/master/common/arg.cpp) |
| ONNX / browser feasibility | onnx-community + publisher ONNX repo file sizes, [`@huggingface/transformers` 4.3.2 deps](https://registry.npmjs.org/@huggingface/transformers) |

Anything not verified from a primary source is marked **[unverified]** or **[computed]**.
RAM numbers are **[computed]** as `GGUF file size + KV cache at the stated context + ~0.5 GB
runtime overhead` — they are engineering estimates, not vendor figures.

---

## 1. TL;DR — recommended ladder

**Primary ladder: one family, Qwen3.5 (Apache-2.0, hybrid linear attention, 262,144-token
native context, MTP-trained, tool calling + thinking toggle on every size).**

| Tier | Hardware | Model | Quant | Weights | Est. RSS @ ctx |
|---|---|---|---|---|---|
| **Low A** | 2–3 GB usable, CPU | `Qwen3.5-0.8B` | Q4_K_M | 0.53 GB | ~0.9 GB @ 8k |
| **Low B** | 4 GB usable, CPU | `Qwen3.5-2B` | Q4_K_M (Q3_K_M if RAM-starved) | 1.28 GB (1.11 GB) | ~1.9 GB @ 8k |
| **Medium A** | 8 GB RAM / 4 GB VRAM | `Qwen3.5-4B` | Q4_K_M | 2.74 GB | ~3.6 GB @ 16k |
| **Medium B** | 16 GB RAM / 6–8 GB VRAM | `Qwen3.5-9B` | Q4_K_M | 5.68 GB | ~6.6 GB @ 16k |
| **High A** | 24 GB VRAM / 32 GB RAM | `Qwen3.5-35B-A3B` (3B active) | Q4_K_M (Q3_K_M on 16 GB) | 22.02 GB (16.36 GB) | ~23 GB @ 16k |
| **High B** | 24 GB VRAM, dense quality | `Qwen3.5-27B` | Q4_K_M | 16.74 GB | ~18 GB @ 16k |
| **Mobile browser** | `/serve` worker, WASM | `SmolLM2-360M-Instruct-ONNX` q4 (default) / `Qwen2.5-0.5B-Instruct-ONNX` q4 (best quality) | q4 ONNX | 386 MB / 786 MB | tab-managed |

**Why Qwen3.5 as the spine:** every size from 0.8B to 35B-A3B shares the same tokenizer
(248,320 vocab), the same hybrid attention layout (3 linear-attention layers per full-attention
layer), the same thinking/tool protocol, the same Apache-2.0 licence, and is shipped as GGUF
under the same repo pattern (`unsloth/Qwen3.5-<size>-GGUF`, plus `-MTP-GGUF` variants)
([Qwen3.5-9B card](https://huggingface.co/Qwen/Qwen3.5-9B),
[unsloth/Qwen3.5-9B-GGUF](https://huggingface.co/unsloth/Qwen3.5-9B-GGUF),
[unsloth/Qwen3.5-9B-MTP-GGUF](https://huggingface.co/unsloth/Qwen3.5-9B-MTP-GGUF)).

**Best alternative ladder: Gemma 4 (E2B → E4B → 12B → 26B-A4B → 31B)**, also Apache-2.0,
with publisher-supplied QAT q4_0 GGUFs and per-size **MTP drafters that llama.cpp can drive
directly** — see §5.2.

**Mobile-browser tier does not move.** Qwen3.5 / Gemma 4 / LFM3 ONNX exports are all ≥ 2 GB
and/or hit ORT-Web kernel gaps, so the `/serve` worker stays on SmolLM2-360M
(and optionally Qwen2.5-0.5B or LFM2.5-350M) — see §6.

---

## 2. What actually exists in December 2026 (family status)

Verified from the Hub API on 2026-12-24.

| Family | Current generation (dates) | Sizes available | Licence | Ladder fit |
|---|---|---|---|---|
| **Qwen** | Qwen3.5 (Feb 2026), Qwen3.6 (Apr 2026), Qwen3.8 (Aug 2026), **Qwen4 (3 Dec 2026)** | 0.8B, 2B, 4B, 9B, 27B, 35B-A3B, 122B-A10B, 397B-A17B (3.5); 27B, 35B-A3B (3.6); 27B, Flash-Next (3.8); 35B-A3B (Qwen4) | Apache-2.0 (Qwen3.8-Flash-Next and 2.4T are `other`) | **Full ladder** |
| **Google Gemma** | Gemma 4 (Mar–May 2026); Gemma 3 (2025) superseded | E2B, E4B, 12B, 26B-A4B, 31B | **Apache-2.0** (Gemma 4); Gemma 3 used Gemma Terms | **Full ladder** |
| **Liquid AI** | LFM3 (Oct–Dec 2026), LFM2.5 (2026) | 230M, 350M, 1.2B, 2.6B, 8B-A1B, 24B-A2B (2.5); 1.7B, VL-2B, Omni-2B, Audio-2B (LFM3) | **LFM Open License v1.0** (source-available, commercial threshold) | Full ladder, **licence caveat** |
| **HuggingFace SmolLM** | SmolLM3 (Jul 2025) is still current; **no SmolLM4 release** (only a stray community finetune) | 135M, 360M, 1.7B (SmolLM2); 3B (SmolLM3) | Apache-2.0 | Low tier + **browser tier only** |
| **Meta** | **No new Llama in 2026.** Llama 3.2 (Sep 2024) and Llama 4 (Apr 2025) are still the newest `meta-llama` repos. Meta's 2026 open weights live under **`meta-models`**: Muse Glimmer 30B (Aug 2026) and Muse Glimmer 1.5 30B (Dec 2026) | Llama 3.2 1B/3B, 3.1 8B; Muse Glimmer 30B only | Llama 3.2/3.1 Community Licence (gated, custom); Muse Glimmer Apache-2.0 | **Drops out of low/medium**; optional high-tier |
| **NVIDIA** | Nemotron 3.5 Bolt (Oct–Nov 2026), post-trained from Gemma-4-E4B/E2B | E2B-2GB, E4B-4GB, 74B-A9B-24GB | OpenMDW-1.1 | Optional low/medium speed alternates |
| **Newer small entrants** | Prism ML **Ternary-Bonsai-2** (Sep–Nov 2026, ternary weights on a Qwen3.5-4B backbone), Ornith-1.5 (Aug 2026, MIT), Spark-X2.6 (Oct 2026) | 2B/4B/9B/27B (Bonsai); 9B/35B-A3B/122B (Ornith); 1.7B/4B (Spark) | Apache-2.0 / MIT | Low-tier **quality-per-GB** winners, but niche runtimes |

Sources: [Qwen author list](https://huggingface.co/Qwen), [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B),
[google/gemma-4-E2B-it](https://huggingface.co/google/gemma-4-E2B-it),
[LiquidAI models](https://huggingface.co/LiquidAI), [HuggingFaceTB models](https://huggingface.co/HuggingFaceTB),
[meta-llama](https://huggingface.co/meta-llama) / [meta-models](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B),
[nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB),
[prism-ml/Ternary-Bonsai-2-4B-gguf](https://huggingface.co/prism-ml/Ternary-Bonsai-2-4B-gguf),
[ornith-ai/Ornith-1.5-9B](https://huggingface.co/ornith-ai/Ornith-1.5-9B).

**Consequence for RACoN:** the "Llama 3.x/current" leg of the ladder is dead weight. Meta's
only sub-8B models are the 2024 Llama 3.2 1B/3B (128k context, **BFCL V2 tool-use 25.7 for
1B and 67.0 for 3B**, no thinking mode, gated custom licence)
([Llama-3.2-1B-Instruct card](https://huggingface.co/meta-llama/Llama-3.2-1B-Instruct)).
The 2026 Meta family (Muse Glimmer 30B) is a single 29.6B dense checkpoint with a 1M-token
context and its own assistant/MTP model — a high tier only
([Muse-Glimmer-1.5-30B](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B)).

---

## 3. Comparison table (verified specs)

`ctx` = `max_position_embeddings` from `config.json`; `KV` = **[computed]** from config
(full-attention layers only × 2 × kv_heads × head_dim × 2 B f16) — see §4.1.
`GGUF arch` is the string read out of the published GGUF header and matched to
[`llama-arch.cpp`](https://github.com/ggml-org/llama.cpp/blob/master/src/llama-arch.cpp).

### 3.1 Low / medium candidates

| Model | Params | Licence | ctx | Thinking / tools | Q4_K_M | KV KiB/tok | GGUF arch | ONNX |
|---|---|---|---|---|---|---|---|---|
| [Qwen3.5-0.8B](https://huggingface.co/Qwen/Qwen3.5-0.8B) | 0.8B dense | Apache-2.0 | 262,144 | **non-thinking by default**; `enable_thinking` switch; tool calling; vision | 0.53 GB ([unsloth](https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF)) | 12 | `qwen35` | [q4 1.17 GB](https://huggingface.co/onnx-community/Qwen3.5-0.8B-ONNX) — **unusable in ORT Web** |
| [Qwen3.5-2B](https://huggingface.co/Qwen/Qwen3.5-2B) | 2B dense | Apache-2.0 | 262,144 | **non-thinking by default**; tools; vision | 1.28 GB (Q3_K_M 1.11 GB) | 12 | `qwen35` | [q4 ~1.2 GB](https://huggingface.co/onnx-community/Qwen3.5-2B-ONNX) |
| [Qwen3.5-4B](https://huggingface.co/Qwen/Qwen3.5-4B) | 4B dense | Apache-2.0 | 262,144 | **thinking by default**; tools; vision | 2.74 GB (Q3_K_M 2.29 GB) | 32 | `qwen35` | [ONNX exists](https://huggingface.co/onnx-community/Qwen3.5-4B-ONNX) |
| [Qwen3.5-9B](https://huggingface.co/Qwen/Qwen3.5-9B) | 9B dense | Apache-2.0 | 262,144 | thinking by default; tools; vision | 5.68 GB (Q3_K_M 4.67 GB) | 32 | `qwen35` | [Qwen3.5-9B-Onnx](https://huggingface.co/onnx-community/Qwen3.5-9B-Onnx) (niche) |
| [gemma-4-E2B-it](https://huggingface.co/google/gemma-4-E2B-it) | 2.3B effective (5.1B incl. PLE) | Apache-2.0 | 131,072 | `<|think|>` token; native function calling; text+image+audio | 3.11 GB (UD-Q2_K_XL 2.40 GB, UD-IQ2_M 2.29 GB) | 7 | `gemma4` | [ONNX](https://huggingface.co/onnx-community/gemma-4-E2B-it-ONNX) ~2.3 GB (q2f16 mobile) |
| [gemma-4-E4B-it](https://huggingface.co/google/gemma-4-E4B-it) | 4.5B effective (8B incl. PLE) | Apache-2.0 | 131,072 | same | 4.98 GB (Q3_K_M 4.06 GB) | 14 | `gemma4` | [ONNX](https://huggingface.co/onnx-community/gemma-4-E4B-it-ONNX) |
| [gemma-4-12B-it](https://huggingface.co/google/gemma-4-12B-it) | 11.95B dense ("Unified", encoder-free) | Apache-2.0 | 262,144 | same; 1024-token sliding window | 7.12 GB (publisher QAT q4_0 6.98 GB) | 64 | `gemma4` | — |
| [LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B) | 1.73B (13 conv + 5 SWA + 6 global layers) | LFM Open Licence v1.0 | 256K | thinking default (toggle unreliable); XML tool calls; **no thinking-hard guarantee** | 1.1 GB | 12 | `lfm3` | [2.18 GB](https://huggingface.co/onnx-community/LFM3-1.7B-ONNX) |
| [LFM2.5-1.2B-Instruct](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct) | 1.17B | LFM Open Licence v1.0 | card: 32,768 (config: 128,000) | tool use, **no thinking model** | see [LiquidAI GGUF](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-GGUF) | 12 | `lfm2` | [ONNX](https://huggingface.co/onnx-community/LFM2.5-350M-ONNX) only for 350M |
| [SmolLM3-3B](https://huggingface.co/HuggingFaceTB/SmolLM3-3B) | 3B dense | Apache-2.0 | 65,536 (128k YaRN) | `/think` `/no_think` + `enable_thinking`; tool calling | — | 72 | `smollm3` | [q4 2.84 GB](https://huggingface.co/HuggingFaceTB/SmolLM3-3B-ONNX) |
| [Llama-3.2-1B-Instruct](https://huggingface.co/meta-llama/Llama-3.2-1B-Instruct) | 1.23B | Llama 3.2 Community (gated) | 128k | **no thinking**; BFCL V2 25.7 | 0.81 GB ([bartowski mirror](https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF)) | 32 | `llama` | [q4 **1.69 GB** / q4f16 1.09 GB](https://huggingface.co/onnx-community/Llama-3.2-1B-Instruct-ONNX) — far too big for a tab |

### 3.2 High-tier candidates

| Model | Params | Licence | ctx | Q4_K_M file | KV KiB/tok | GGUF arch | Notes |
|---|---|---|---|---|---|---|---|
| [Qwen3.5-27B](https://huggingface.co/Qwen/Qwen3.5-27B) | 27B dense | Apache-2.0 | 262,144 | 16.74 GB ([unsloth](https://huggingface.co/unsloth/Qwen3.5-27B-GGUF)) | 64 | `qwen35` | dense quality, slowest decode |
| [Qwen3.5-35B-A3B](https://huggingface.co/Qwen/Qwen3.5-35B-A3B) | **35B total / 3B active** (256 experts, 8 routed + 1 shared) | Apache-2.0 | 262,144 | 22.02 GB (Q3_K_M 16.36 GB) | 20 | `qwen35moe` | **best speed/quality in 24 GB** |
| [Qwen3.6-35B-A3B](https://huggingface.co/Qwen/Qwen3.6-35B-A3B) | 35B/A3B | Apache-2.0 | 262,144 | same geometry as 3.5 | 20 | `qwen35moe` | agentic-coding refresh, Apr 2026 |
| [Qwen3.8-27B](https://huggingface.co/Qwen/Qwen3.8-27B) | 27B dense | Apache-2.0 | 262,144 | UD-Q4_K_M 16.56 GB ([unsloth](https://huggingface.co/unsloth/Qwen3.8-27B-GGUF)) | 64 | `qwen35` | adds `reasoning_effort` + `preserve_thinking` |
| [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B) | 35B/A3B **+ 20B n-gram embeddings + 2B MTP** | Apache-2.0 | 1,048,576 | **37.31 GB** (Q2_K 26.32 GB) ([bartowski](https://huggingface.co/bartowski/Qwen4-35B-A3B-GGUF)) | 20 | `qwen4exp` (per GGUF header) | newest (3 Dec 2026) but **file size kills consumer tiers** |
| [gemma-4-26B-A4B-it](https://huggingface.co/google/gemma-4-26B-A4B-it) | **25.2B total / 3.8B active** (128 experts, 8 active + 1 shared) | Apache-2.0 | 262,144 | 16.95 GB ([unsloth](https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF)) | 40 | `gemma4` | fast MoE alt, image input |
| [gemma-4-31B-it](https://huggingface.co/google/gemma-4-31B-it) | 30.7B dense | Apache-2.0 | 262,144 | Q8_0 26.86 GB | 160 | `gemma4` | KV-heavy: 5.4 GB @32k f16 |
| [LFM2.5-24B-A2B](https://huggingface.co/LiquidAI/LFM2.5-24B-A2B) | MoE (64 experts, 4 active) | LFM Open Licence v1.0 | 131,072 | 14.53 GB | 20 | `lfm2moe` | speed-first high tier |
| [Muse-Glimmer-1.5-30B](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B) | ~29.6B dense + perception encoder | Apache-2.0 | 1,048,576 | see [GGUF](https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF) | 13 | `muse-glimmer` | Meta's 2026 open model, has `-assistant` (MTP) |

### 3.3 Quality signals (primary benchmark pages, not secondary blogs)

* **Qwen3.5 family** — [Qwen3.5-9B card](https://huggingface.co/Qwen/Qwen3.5-9B): MMLU-Pro
  **82.5**, GPQA Diamond **81.7**, IFEval **91.5**, BFCL-V4 **66.1**, LiveCodeBench v6
  **65.6**; [Qwen3.5-4B card](https://huggingface.co/Qwen/Qwen3.5-4B) in the same table:
  MMLU-Pro 79.1, GPQA-D 76.2, IFEval 89.8, BFCL-V4 50.3, LCB v6 55.8. The 9B is within
  ~1 point of Qwen3-30B-A3B-Thinking-2507 on MMLU-Pro (82.5 vs 80.9).
* **Qwen3.5-0.8B / 2B** — [0.8B card](https://huggingface.co/Qwen/Qwen3.5-0.8B):
  MMLU-Pro 29.7 (non-thinking) / 42.3 (thinking), IFEval 52.1 / 44.0, **BFCL-V4 25.3** —
  tool calling is weak, do not route tool tasks here. 2B: MMLU-Pro 66.5, GPQA 51.6,
  IFEval 78.6, BFCL-V4 43.6 (card footnotes: "Scores of Qwen3.5 models are reported as
  Thinking / Non-thinking").
* **Gemma 4 family** — [gemma-4-12B-it card](https://huggingface.co/google/gemma-4-12B-it)
  benchmark table: AIME 2026 (no tools) 31B **89.2**, 26B-A4B **88.3**, 12B **77.5**,
  E4B **42.5**, E2B **37.5**, Gemma 3 27B (no think) 20.8; MRCR v2 8-needle 128k: 66.4 /
  44.1 / 43.4 / 25.4 / 19.1.
* **Q4-vs-BF16 and cross-family at the 4B tier** — the
  [Nemotron-3.5-Bolt-E4B-4GB card](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB)
  publishes BF16 **and** Q4_K_M columns for Gemma-4-E4B-it and Qwen3.5-4B: e.g. Tau2-Bench
  Q4_K_M Qwen3.5-4B **61.74** vs Gemma-4-E4B **38.72**; BFCL-v3 Q4_K_M 70.56 vs 65.03;
  IFBench Q4_K_M 66.67 vs 42.67; EQ-Bench v3 32.07 vs 39.77. Net: **Qwen3.5-4B wins tool
  calling, Gemma-4-E4B wins empathy/chat**.
* **Leaderboard level (Dec 2026)** — [Artificial Analysis open-weights
  leaderboard](https://artificialanalysis.ai/models/open-source) lists Qwen4 35B A3B (Xhigh)
  at Intelligence Index 24 with 3B active parameters and 984k context, i.e. the
  active-parameter-efficient end of the frontier is exactly the MoE shape RACoN's high tier
  should target.

---

## 4. Memory and context math

### 4.1 KV cache is much cheaper on these architectures **[computed]**

All current top families are hybrid: only every 4th (Qwen3.5/3.6/3.8/Qwen4), every 6th
(Gemma 4), or a fixed handful (LFM2/LFM3) of layers keep a full KV cache; the rest are
linear-attention / convolution / sliding-window states.

`KV bytes/token = full_attn_layers × 2 × kv_heads × head_dim × bytes_per_element`

| Model | full attn layers (of total) | KV KiB/tok (f16) | KV @32k (f16 → q8_0) |
|---|---|---|---|
| Qwen3.5-0.8B / 2B | 6 / 24 | 12 | 0.40 → 0.20 GB |
| Qwen3.5-4B / 9B | 8 / 32 | 32 | 1.07 → 0.54 GB |
| Qwen3.5-27B / 3.6-27B / 3.8-27B | 16 / 64 | 64 | 2.15 → 1.07 GB |
| Qwen3.5-35B-A3B / Qwen4-35B-A3B | 10 / 40 | 20 | 0.67 → 0.34 GB |
| gemma-4-E2B / E4B | 7 / 35, 7 / 42 | 7 / 14 | 0.23 → 0.12 / 0.47 → 0.23 GB |
| gemma-4-12B | 8 / 48 | 64 | 2.15 → 1.07 GB |
| gemma-4-26B-A4B | 5 / 30 | 40 | 1.34 → 0.67 GB |
| gemma-4-31B | 10 / 60 | 160 | 5.37 → 2.68 GB |
| LFM3-1.7B | 6 / 24 (plus 5 sliding-window, 13 conv) | 12 | 0.40 → 0.20 GB |
| LFM2.5-350M / 1.2B / 8B-A1B | 6 / 16, 6 / 16, 6 / 24 (rest are `conv`) | 12 | 0.40 → 0.20 GB |
| LFM2.5-24B-A2B | 10 / 40 | 20 | 0.67 → 0.34 GB |
| Muse-Glimmer-1.5-30B | 13 / 52 (sliding window 2048) | 13 | 0.43 → 0.21 GB |
| SmolLM3-3B | 36 / 36 | 72 | 2.42 → 1.21 GB |
| *dense equivalent* (32 layers, 4 kv, 256 head_dim, all full attention) | 32 / 32 | **128** | 4.29 → 2.15 GB |

For reference, the same 9B budget under a classic all-full-attention layout costs **4×** the
KV of Qwen3.5-9B. Gemma 4's card also notes its global layers use **unified K/V** and
Proportional RoPE, so its real KV is likely *below* the table value
([gemma-4-12B-it card](https://huggingface.co/google/gemma-4-12B-it)).
Inputs: configs at
[Qwen3.5-9B](https://huggingface.co/Qwen/Qwen3.5-9B/blob/main/config.json),
[gemma-4-12B-it](https://huggingface.co/google/gemma-4-12B-it/blob/main/config.json),
[LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B/blob/main/config.json),
[SmolLM3-3B](https://huggingface.co/HuggingFaceTB/SmolLM3-3B/blob/main/config.json).

### 4.2 Per-tier budgets **[computed]**

| Tier | Model + quant | Weights | KV @16k (f16 / q8_0) | Est. RSS | Verdict |
|---|---|---|---|---|---|
| 2 GB CPU | Qwen3.5-0.8B Q4_K_M | 0.53 | 0.20 / 0.10 | ~0.9 GB | ✅ runs on phones/2 GB containers |
| 3 GB CPU | Qwen3.5-0.8B Q5_K_M | 0.59 | 0.30 / 0.15 | ~1.1 GB | ✅ |
| 4 GB CPU | Qwen3.5-2B Q4_K_M | 1.28 | 0.20 / 0.10 | ~1.9 GB | ✅ leaves headroom for RACoN worker |
| 4 GB CPU (alt) | Ternary-Bonsai-2-4B PQ2_0 | 1.15 | 0.54 / 0.27 | ~1.8 GB | ✅ ≈ Qwen3.5-4B quality, needs PQ2_0 kernels |
| 8 GB RAM / 4 GB VRAM | Qwen3.5-4B Q4_K_M | 2.74 | 0.54 / 0.27 | ~3.6 GB | ✅ medium default |
| 16 GB RAM / 6–8 GB VRAM | Qwen3.5-9B Q4_K_M | 5.68 | 0.54 / 0.27 | ~6.6 GB | ✅ sweet spot |
| 24 GB VRAM / 32 GB RAM | Qwen3.5-35B-A3B Q4_K_M | 22.02 | 0.34 / 0.17 | ~23 GB | ✅ high default (MoE) |
| 24 GB VRAM (dense) | Qwen3.5-27B Q4_K_M | 16.74 | 1.07 / 0.54 | ~18.4 GB | ✅ slower, stronger per token |
| 32 GB RAM CPU-only, high | Qwen3.5-35B-A3B Q3_K_M | 16.36 | 0.34 | ~17.3 GB | ⚠️ fits only with ≥17.5 GB free RAM; on 16 GB hosts stay at Qwen3.5-4B/9B |
| 8 GB VRAM, "Gemma" alt | gemma-4-E4B-it Q4_K_M | 4.98 | 0.47 / 0.23 | ~5.8 GB | ✅ but 4B-class, paid for with 3 GB more than Qwen3.5-4B |
| 12 GB VRAM | gemma-4-12B-it QAT q4_0 | 6.98 | 2.15 / 1.07 | ~9 GB | ✅ official QAT artifact |

Gemma 4 E2B is the trap in the low tier: its "2.3B effective" is **5.1B including
per-layer-embedding tables**, so even the QAT q4_0 GGUF is **3.35 GB** and the smallest
sane quant (UD-IQ2_M) is 2.29 GB
([gemma-4-E2B-it-qat-q4_0-gguf](https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf),
[unsloth/gemma-4-E2B-it-GGUF](https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF)).
Qwen3.5-2B is **~2.6× smaller on disk** and needs the same KV.

---

## 5. Tier recommendations, in detail

### 5.1 Primary ladder — Qwen3.5 (recommended)

**Why one family:** identical tokenizer, chat template semantics (`enable_thinking`), tool
schema, sampling params (thinking: `temp=1.0, top_p=0.95, top_k=20`; non-thinking:
`temp=0.7, top_p=0.8, top_k=20`), and one GGUF repo layout per size
([Qwen3.5-9B card](https://huggingface.co/Qwen/Qwen3.5-9B)).
Prompt/eval tuning done on the 4B transfers verbatim to 9B and 35B-A3B.

| Tier | ID pattern | Quant choice | Context cap | Notes |
|---|---|---|---|---|
| Low A | `Qwen3.5-0.8B-Q4_K_M` | Q4_K_M (0.53 GB); Q3_K_M for <2 GB | 8,192 | non-thinking by default (card) → zero latency tax; **no tool routing** (BFCL-V4 25.3) |
| Low B | `Qwen3.5-2B-Q4_K_M` | Q4_K_M (1.28 GB); Q3_K_M (1.11 GB) | 8,192–16,384 | non-thinking by default; BFCL-V4 43.6 — light tool use OK |
| Medium A | `Qwen3.5-4B-Q4_K_M` | Q4_K_M (2.74 GB); UD-Q4_K_XL for quality | 16,384 | thinking **on** by default → must pass `enable_thinking:false` for latency turns |
| Medium B | `Qwen3.5-9B-Q4_K_M` | Q4_K_M (5.68 GB); Q3_K_M (4.67 GB) on 8 GB | 16,384–32,768 | planner/synthesis tier; add `-MTP-GGUF` file for speculative decode |
| High A | `Qwen3.5-35B-A3B-Q4_K_M` | Q4_K_M (22.02 GB); Q3_K_M (16.36 GB) | 32,768 | 3B active → decode speed of a 3–4B model |
| High B | `Qwen3.5-27B-Q4_K_M` | Q4_K_M (16.74 GB) | 32,768 | dense for hard reasoning/coding |
| Newer drop-ins | Qwen3.6-35B-A3B / Qwen3.8-27B | same shapes | same | 3.6 adds *thinking preservation*; 3.8 adds `reasoning_effort` (`low`/`off`) and `preserve_thinking` — better latency control than 3.5 |

**Do not put Qwen4-35B-A3B on the ladder yet:** the card states "35B with 3B activated,
plus **20B n-gram embedding** and 2B MTP"
([Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B)), and the GGUFs are
Q4_K_M **37.31 GB** / Q2_K **26.32 GB**
([bartowski/Qwen4-35B-A3B-GGUF](https://huggingface.co/bartowski/Qwen4-35B-A3B-GGUF))
against Qwen3.5-35B-A3B's 22.02 GB. Its GGUF header reports arch `qwen4exp`, which *is*
supported by current llama.cpp, so it will run — just not on typical hardware.

**Vision note:** every Qwen3.5 GGUF repo ships `mmproj-{F16,BF16,F32}.gguf` (0.20–0.93 GB
for 0.8B–27B). Text-only deployments must *not* pass `--mmproj` (saves 0.2–1.8 GB) and must
not rely on MTP at the same time (see §8.4).

### 5.2 Alternative ladder — Gemma 4

Use this if you want a single vendor with **publisher QAT q4_0 GGUFs** and **official MTP
drafters** at every size.

* `gemma-4-E2B-it` (3.11 GB Q4_K_M / 2.29 GB UD-IQ2_M) → `gemma-4-E4B-it` (4.98 GB Q4_K_M /
  Q3_K_M 4.06) → `gemma-4-12B-it` (publisher QAT q4_0 **6.98 GB**) → `gemma-4-26B-A4B-it`
  (16.95 GB Q4_K_M, 3.8B active) → `gemma-4-31B-it`.
* Thinking control is different: prepend `<|think|>` to the **system prompt** for thinking,
  remove it to disable. "For all models except E2B and E4B, if thinking is disabled, the
  model will still generate the tags but with an empty thought block"
  ([gemma-4-12B-it card](https://huggingface.co/google/gemma-4-12B-it)).
* Every size has an `-assistant` checkpoint = the MTP drafter ("significant decoding
  speedups (up to 3x) while guaranteeing the exact same quality")
  ([gemma-4-E2B-it-assistant](https://huggingface.co/google/gemma-4-E2B-it-assistant)),
  and unsloth packages them as `mtp-gemma-4-*.gguf` inside the GGUF repos
  (e.g. [mtp-gemma-4-26B-A4B-it-Q8_0.gguf, 0.46 GB](https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF)).
* Gemma 4 licence is **Apache-2.0** ([licence link on card](https://ai.google.dev/gemma/docs/gemma_4_license)).

### 5.3 Speed ladder — LFM (Liquid AI)

`LFM2.5-350M` → `LFM2.5-1.2B-Instruct` → `LFM3-1.7B` → `LFM2.5-8B-A1B` (1.5B active) →
`LFM2.5-24B-A2B`.

* The 1.2B card claims "239 tok/s decode on AMD CPU, 82 tok/s on mobile NPU. Runs under 1GB
  of memory" ([LFM2.5-1.2B-Instruct](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct)).
* LFM3-1.7B: "at 4-bit precision, it takes about 1 GB of memory", 256K context, agentic
  post-training with XML tool calls and deferred tool search
  ([LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B)); GGUF is `lfm3` arch
  ([LFM3-1.7B-GGUF](https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF), Q4_K_M 1.1 GB).
* LFM2.5-8B-A1B: 8.3B total / **1.5B active**, 128K context
  ([card](https://huggingface.co/LiquidAI/LFM2.5-8B-A1B)); Q4_K_M 5.16 GB
  ([GGUF](https://huggingface.co/LiquidAI/LFM2.5-8B-A1B-GGUF)).
* Speculative decoding is a first-class product: `LFM3-1.7B-DFlash2` drafts "a block of 15
  tokens with the 16 best candidates for each", verified in one forward pass
  ([LFM3-1.7B-DFlash2](https://huggingface.co/LiquidAI/LFM3-1.7B-DFlash2)); `-DSpark` is the
  Markov-head variant.
* **Licence caveat: not Apache/MIT.** `LFM Open License v1.0` defines "Threshold = annual
  revenue of 10 million United States dollars" and conditions Commercial Use on it
  ([LICENSE](https://huggingface.co/LiquidAI/LFM3-1.7B/blob/main/LICENSE)). Also shipped
  only as `license: other` on the Hub. For a redistributable kit, prefer Qwen/Gemma as
  defaults and treat LFM as an opt-in speed preset.

### 5.4 Low-tier quality-per-GB wildcards (verified, niche runtime)

* **Ternary-Bonsai-2-4B** (Prism ML, Apache-2.0): ternary weights on an *unchanged*
  Qwen3.5-4B backbone, "**~1.15 GB** language model (PQ2_0), down from ~8.4 GB at FP16",
  262K context inherited, vision via a separate mmproj, three packings PTQ1_0 0.95 GB /
  PQ2_0 1.15 GB / Q2_0 1.21 GB
  ([prism-ml/Ternary-Bonsai-2-4B-gguf](https://huggingface.co/prism-ml/Ternary-Bonsai-2-4B-gguf)).
  Best low-tier quality per GB found in this survey — **but** needs a llama.cpp build with
  PQ2_0/PTQ1_0 kernels (RACoN's catalog already warns about exactly this).
* **Ornith-1.5-9B** (MIT): 9B dense "developed on top of Qwen3.5 and Gemma4", with a
  quantized `-Mobile` variant ([ornith-ai/Ornith-1.5-9B](https://huggingface.co/ornith-ai/Ornith-1.5-9B)).
* **Nemotron-3.5-Bolt-E4B-4GB** (OpenMDW-1.1): post-trained from Gemma-4-E4B-it, "8B total
  (4B effective)", 64K in/out, `enable_thinking` + thinking budget, ships a **DFlash
  drafter** ([card](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB)).
* **Spark-X2.6-1.7B** (Apache-2.0, 1.77 GB Q4_K_M) — an existing RACoN catalog entry
  ([XHToken/Spark-X2.6-1.7B-GGUF](https://huggingface.co/XHToken/Spark-X2.6-1.7B-GGUF));
  kept as a curiosity, not a ladder tier.

### 5.5 What to drop

* Llama 3.2 1B/3B and Llama 3.1 8B: gated, no thinking mode, weak tool use at 1B
  (BFCL V2 25.7), superseded everywhere in this survey.
* Llama 4 Scout/Maverick: MoE models whose smallest member is still far larger than anything
  on this ladder — high-tier only, and superseded there by Qwen3.5/3.6-35B-A3B and
  gemma-4-26B-A4B at the same VRAM (benchmark head-to-head **[unverified]** in this pass).
* Qwen2.5-0.5B/1.5B: keep **only** as the browser/WASM ONNX path (small vocab, stable
  kernels); as a GGUF ladder it is strictly worse than Qwen3.5-0.8B/2B at similar size.

---

## 6. Mobile-browser WASM tier (`/serve` worker, transformers.js q4 ONNX)

**Current RACoN engine facts** (`website/serve/engine.js`): presets are
`onnx-community/SmolLM2-360M-Instruct-ONNX` (369 MB, default),
`onnx-community/SmolLM2-135M-ONNX` (182 MB) and
`onnx-community/Qwen2.5-0.5B-Instruct-ONNX` (750 MB); dtype is tried as `q4` then falls back
to `quantized`; WASM threads = `min(4, hardwareConcurrency)` when cross-origin isolated,
else 1. The file header records a hard-won finding: *"Qwen3.5-0.8B was tried first; its
block-quantized embedding kernels are not implemented in ORT Web 1.31."*

That finding still holds: `@huggingface/transformers` **4.3.2** (published 2026-10-27) pins
`onnxruntime-web@1.31.0-dev.20260914-8d85527a0`
([npm registry](https://registry.npmjs.org/@huggingface/transformers)).

Verified ONNX payload sizes (q4 / quantized data files):

| Candidate | q4 payload | Verdict for a browser tab |
|---|---|---|
| [SmolLM2-360M-Instruct-ONNX](https://huggingface.co/onnx-community/SmolLM2-360M-Instruct-ONNX) | model_q4 **386.5 MB** (q4f16 272 MB) | ✅ **keep as default** |
| [SmolLM2-135M-ONNX](https://huggingface.co/onnx-community/SmolLM2-135M-ONNX) | ~182 MB | ✅ lowest-end fallback |
| [Qwen2.5-0.5B-Instruct-ONNX](https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct-ONNX) | model_q4 **786.2 MB** (q4f16 483 MB) | ✅ best-quality option, already a preset |
| [LFM2.5-350M-ONNX](https://huggingface.co/onnx-community/LFM2.5-350M-ONNX) | model_q4 **293.6 MB** (q4f16 255 MB) | ⚠️ **new candidate** — smaller than SmolLM2-360M q4; LFM licence + custom `lfm2` ops |
| [Qwen3.5-0.8B-ONNX](https://huggingface.co/onnx-community/Qwen3.5-0.8B-ONNX) | `decoder_model_merged_quantized.onnx_data` **873 MB** + `embed_tokens_quantized.onnx_data` **294 MB** (+ vision 123 MB) | ❌ too big, and the block-quantised embedding kernels are the ORT gap |
| [LFM3-1.7B-ONNX](https://huggingface.co/onnx-community/LFM3-1.7B-ONNX) | 2.08 GB + 91 MB | ❌ |
| [gemma-4-E2B-it-ONNX](https://huggingface.co/onnx-community/gemma-4-E2B-it-ONNX) | ~3.0 GB (mobile q2f16 variant ~2.3 GB) | ❌ |
| [SmolLM3-3B-ONNX](https://huggingface.co/HuggingFaceTB/SmolLM3-3B-ONNX) | q4 2.84 GB | ❌ |

**Recommendation:** keep the browser preset list as-is (SmolLM2-360M default,
SmolLM2-135M minimum, Qwen2.5-0.5B for quality) and add **LFM2.5-350M-ONNX** only as an
*optional, feature-flagged* preset, because it is the only 2026-era sub-400 MB q4 export and
its config declares a 128k `max_position_embeddings`
([LFM2.5-350M config](https://huggingface.co/LiquidAI/LFM2.5-350M/blob/main/config.json)) —
but it drags the LFM Open Licence v1.0 and `lfm2` custom ops into the browser path.
Do **not** try to move the browser tier to Qwen3.5/Gemma 4 until `onnxruntime-web` gains the
block-quantised embedding kernels; the retry-with-`quantized` fallback in `engine.js` will
not save you — in `onnx-community/Qwen3.5-0.8B-ONNX` the only external-weight blobs present
are `*_quantized.onnx_data` (873 MB decoder + 294 MB embed_tokens + 123 MB vision), so both
branches of the retry loop fetch ~1.2 GB.

---

## 7. Speed-focused guidance

### 7.1 Prefer active parameters (MoE) on the high tier

| Model | Total / active | Where active params are documented |
|---|---|---|
| Qwen3.5-35B-A3B | 35B / **3B** (256 experts, 8 routed + 1 shared) | [card](https://huggingface.co/Qwen/Qwen3.5-35B-A3B) |
| gemma-4-26B-A4B-it | 25.2B / **3.8B** (128 experts, 8 active + 1 shared) | [card](https://huggingface.co/google/gemma-4-26B-A4B-it) |
| LFM2.5-8B-A1B | 8.3B / **1.5B** | [card](https://huggingface.co/LiquidAI/LFM2.5-8B-A1B) |
| LFM2.5-24B-A2B | 24B / ~2B | [config](https://huggingface.co/LiquidAI/LFM2.5-24B-A2B/blob/main/config.json) (64 experts, 4/token) |

Gemma's own card is explicit: 26B-A4B "runs much faster than its 26B total might suggest.
… it runs almost as fast as a 4B-parameter model"
([gemma-4-12B card, MoE section](https://huggingface.co/google/gemma-4-12B-it)).
**Rule for RACoN:** high tier = `Qwen3.5-35B-A3B` when TTFT/TPS matters, `Qwen3.5-27B`
only for hard reasoning where the extra 16 full-attention layers are worth the slowdown.

### 7.2 Speculative decoding (MTP / DFlash / EAGLE-3 / n-gram)

llama.cpp supports all of these as `--spec-type` values: `draft-simple`, `draft-eagle3`,
`draft-dflash`, `draft-dflash2`, `draft-dspark`, `draft-lilicorr`, **`draft-mtp`**,
`ngram-cache`, `ngram-simple`, `ngram-map-k`, `ngram-map-k4v`, `ngram-mod`
([docs/speculative.md](https://github.com/ggml-org/llama.cpp/blob/master/docs/speculative.md)).

* **Qwen3.5 MTP** — unsloth ships `-MTP-GGUF` repos per size and a working command:
  `llama-server -hf unsloth/Qwen3.5-9B-MTP-GGUF:UD-Q4_K_XL -ngl 99 -c 8192 -fa on -np 1
  --spec-type draft-mtp --spec-draft-n-max 6`. They claim "MTP speculative decoding for
  ~1.5-2x faster generation" and record that llama.cpp **merged MTP support on 16 May 2026**
  and renamed `--spec-type mtp` → `--spec-type draft-mtp`
  ([unsloth/Qwen3.5-9B-MTP-GGUF](https://huggingface.co/unsloth/Qwen3.5-9B-MTP-GGUF)).
  Repos exist for 0.8B, 2B, 4B, 9B and 35B-A3B.
* **Gemma 4 MTP** — official `-assistant` drafters ("up to 3x")
  ([card](https://huggingface.co/google/gemma-4-E2B-it-assistant)); GGUF drafts live beside
  the main weights (`mtp-gemma-4-E2B-it-Q8_0.gguf` 100 MB, `mtp-gemma-4-12b-it-Q8_0.gguf`
  470 MB, `mtp-gemma-4-26B-A4B-it-Q8_0.gguf` 460 MB).
* **EAGLE-3** — prebuilt speculators include
  `RedHatAI/gemma-4-31B-it-speculator.eagle3`, `RedHatAI/gemma-4-26B-A4B-it-speculator.eagle3`,
  plus `AngelSlim/Qwen3-{1.7B,4B,8B,14B,32B}_eagle3` and `Tengyunw/qwen3_8b_eagle3`
  (listed in [docs/speculative.md](https://github.com/ggml-org/llama.cpp/blob/master/docs/speculative.md)).
* **DFlash / DFlash2 / DSpark** — for LFM3 use the Liquid AI drafters
  (`LFM3-1.7B-DFlash2-GGUF`, `LFM3-1.7B-DSpark-GGUF`); `--spec-type draft-dflash2
  --spec-draft-n-max 7 -fa on --jinja`. Note the doc's constraint: "Currently only drafts
  with a Qwen3 backbone are supported" for DSpark proper.
* **n-gram self-speculation is free** — `ngram-mod` is "~16 MB, constant memory",
  recommended for "reasoning models (when they have to repeat their thinking in the final
  answer)" and summarization: `--spec-type ngram-mod --spec-ngram-mod-n-match 24
  --spec-ngram-mod-n-min 48 --spec-ngram-mod-n-max 64`; or `--spec-default` to enable it.
* **Cost warning:** speculative decoding spends extra compute on drafts. On CPU-only low-tier
  hosts it usually *loses*; enable it only for GPU tiers (or with the tiny 0.8B/2B drafts on
  the 4B/9B tiers) and measure with the existing `bench_latency.py` harness.

### 7.3 Context caps and KV quantisation

* Cap context at 8k (low) / 16k (medium) / 32k (high). RACoN already defaults
  `RACON_CONTEXT_SIZE=8192`, pins `RACON_SERVER_CONTEXT_SIZE=32768` in compose and
  quantises KV with `RACON_KV_CACHE_TYPE` (q8_0 default)
  ([CAPACITY_AND_RUNTIME.md](CAPACITY_AND_RUNTIME.md)). Keep that default: q8_0 KV halves the
  table in §4.1 (e.g. Qwen3.5-27B @32k: 2.15 GB → 1.07 GB).
* llama.cpp flags: `-ctk q8_0 -ctv q8_0` (allowed: `f32, f16, bf16, q8_0, q4_0, q4_1, iq4_nl,
  q5_0, q5_1`), `-fa on` (flash attention), `-c <N>`, `--no-context-shift` to stop silent
  context shifting, `-ctxcp N` for up to N context checkpoints per slot, `--slot-save-path`
  to persist a KV prefix ([common/arg.cpp](https://github.com/ggml-org/llama.cpp/blob/master/common/arg.cpp)).
* **Conflict to know about:** Qwen's card advises "maintaining a context length of at least
  128K tokens to preserve thinking capabilities" and warns that OOM on long context is normal
  ([Qwen3.5-9B card](https://huggingface.co/Qwen/Qwen3.5-9B)) — that guidance is for
  8-GPU servers, not a 16 GB laptop. Locally, cap context **and** run thinking off (or use
  Qwen4/Qwen3.8 `reasoning_effort=low`), because thinking on a truncated context is where the
  degenerate long chains come from.

### 7.4 Thinking mode: the single biggest latency lever

| Family | How to disable | Source |
|---|---|---|
| Qwen3.5 / Qwen3.6 | `chat_template_kwargs: {"enable_thinking": false}` — note "Qwen3.5 does **not** officially support the soft switch of Qwen3, i.e. `/think` and `/nothink`" | [Qwen3.5-9B](https://huggingface.co/Qwen/Qwen3.5-9B) |
| Qwen3.8 / Qwen4 | `enable_thinking=False` is equivalent to `reasoning_effort="off"`; levels `low/off` exist, `preserve_thinking` default on | [Qwen4-35B-A3B](https://huggingface.co/Qwen/Qwen4-35B-A3B) |
| Gemma 4 | remove the `<|think|>` token from the **system prompt** | [gemma-4-12B-it](https://huggingface.co/google/gemma-4-12B-it) |
| LFM3 | `enable_thinking=False`, but the card warns the behaviour "can be inconsistent" | [LFM3-1.7B](https://huggingface.co/LiquidAI/LFM3-1.7B) |
| SmolLM3 | `/no_think` in system prompt, or `enable_thinking=False` | [SmolLM3-3B](https://huggingface.co/HuggingFaceTB/SmolLM3-3B) |
| Llama 3.2 | no thinking mode at all | [card](https://huggingface.co/meta-llama/Llama-3.2-1B-Instruct) |

RACoN already defaults `RACON_REASONING=off` and passes `--reasoning <mode>` to llama-server
(`racon/runtime/llamacpp.py`), and already has explicit error paths for "the model produced
only reasoning content and no answer" — that failure mode is exactly what happens when a
thinking-by-default model (Qwen3.5-4B/9B/27B, Gemma 4) meets a capped context and a small
`max_tokens`. Keep `RACON_REASONING=off` for planner/synthesis and enable it per-request
only on the high tier.

**Low tier freebie:** Qwen3.5-0.8B and -2B "operate in non-thinking mode by default"
([0.8B](https://huggingface.co/Qwen/Qwen3.5-0.8B), [2B](https://huggingface.co/Qwen/Qwen3.5-2B)),
so the low tier needs no prompt surgery to be fast.

### 7.5 Keep-warm, prefix reuse, and routing

* **Keep one model resident per worker** and let the coordinator's warm affinity do the
  routing: RACoN already reports `loaded_models` in heartbeats and uses
  `RACON_WARM_FIRST_TOKEN_TIMEOUT` (30 s) vs `RACON_FIRST_TOKEN_TIMEOUT` (180 s)
  ([LATENCY.md](LATENCY.md), [CAPACITY_AND_RUNTIME.md](CAPACITY_AND_RUNTIME.md)).
  A model swap costs a full reload of 0.5–22 GB; a bad ladder design is three tiers on one
  16 GB box.
* **Startup preload**: `RACON_PRELOAD_MODEL=<id>` removes cold-start from the first request
  ([LATENCY.md](LATENCY.md)).
* **Prefix/KV reuse**: llama.cpp reuses the longest matching prefix per slot automatically;
  add `--cache-reuse <chunk>` ("min chunk size to attempt reusing from the cache via KV
  shifting, requires prompt caching") and `--slot-save-path <dir>` to persist a shared system
  prompt across restarts ([common/arg.cpp](https://github.com/ggml-org/llama.cpp/blob/master/common/arg.cpp)).
  Because RACoN's planner/synthesis prompts are long and stable, a persisted prefix is the
  cheapest latency win available.
* **Routing rule of thumb** (fits `backend/racon/orchestration/model_router.py`):
  * extract/classify/summarize → low tier (0.8B/2B), `decompose=false`, `max_tokens≤512`
  * planning + synthesis → medium tier (4B/9B), thinking **off**
  * code / multi-step reasoning / tool loops → high tier (35B-A3B or 27B), thinking on when
    the task category is `REASONING`/`CODE`
  * **never** route `TOOL_CALL` to sub-2B (BFCL-V4 25.3 for 0.8B, 43.6 for 2B)
  * Gemma-4 models should take "conversational/creative/audio" style work — on the same
    hardware Gemma-4-E4B-it trails Qwen3.5-4B by ~23 points on Tau2-Bench Q4_K_M
    ([NVIDIA comparison table](https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB))
    but leads on EQ-Bench v3 (39.77 vs 32.07).

---

## 8. RACoN implementation implications

### 8.1 Catalog (`racon/models/catalog.py`)

Existing tiers are `HARDWARE_TIERS = ("cpu", "low_gpu", "medium_gpu", "high_gpu")`.
Suggested mapping for the Qwen3.5 spine, with the entries that are **missing today** flagged:

| Tier | Catalog id to add | Tier value | `min_ram_mb` | `min_vram_mb` | Notes |
|---|---|---|---|---|---|
| cpu | `Qwen3.5-0.8B-Q4_K_M` ✅ exists | `cpu` | raise 1024 → **1536** | — | add `mmproj-F16.gguf` (0.20 GB) as a `role="mmproj"` file for vision |
| cpu | `Qwen3.5-2B-Q4_K_M` ✅ exists | `cpu` | raise 2048 → **2560** | — | 1.28 GB weights + 0.1 GB KV + runtime |
| low_gpu | **`Qwen3.5-4B-Q4_K_M` (missing)** | `low_gpu` | 4096 | 4096 | this is the 8 GB-RAM default |
| medium_gpu | **`Qwen3.5-9B-Q4_K_M` (missing — only a DavidAU finetune is listed)** | `medium_gpu` | 8192 | 7168 | use `unsloth/Qwen3.5-9B-GGUF` Q4_K_M (5.68 GB) |
| medium_gpu | **`Qwen3.5-9B-Q4_K_M-MTP` (missing)** | `medium_gpu` | 8192 | 8192 | `unsloth/Qwen3.5-9B-MTP-GGUF`; mark `text-only`, see §8.4 |
| high_gpu | **`Qwen3.5-35B-A3B-Q4_K_M` (missing)** | `high_gpu` | 24576 | 24576 | 22.02 GB; Q3_K_M variant for 16 GB |
| high_gpu | `Qwen3.8-27B-UD-Q4_K_M` ✅ exists (unsloth) | `high_gpu` | 22528 | 18432 | matches the file sizes |
| low_gpu | **`gemma-4-E4B-it-Q4_K_M` (missing)** | `low_gpu` | 6144 | 5120 | alternative ladder |
| medium_gpu | **`gemma-4-12B-it-QAT-Q4_0` (missing)** | `medium_gpu` | 10240 | 8192 | publisher QAT repo, 6.98 GB |
| high_gpu | **`gemma-4-26B-A4B-it-UD-Q4_K_M` (missing)** | `high_gpu` | 20480 | 18432 | 3.8B active |
| cpu | **`LFM3-1.7B-Q4_K_M` (missing)** | `cpu` | 1536 | — | 1.1 GB; mark licence `LFM Open License v1.0` |
| cpu | `Ternary-Bonsai-2-4B-PQ2_0` ✅ exists | `cpu` | raise 2048 → **2560** | — | keep the "needs PQ2_0 llama.cpp" note |

Two accuracy problems in the current catalog to fix while editing:

* `LFM3-VL-2B-BF16` is registered `low_gpu` with `min_vram_mb=4096`, but the BF16 GGUF is
  **3.47 GB** plus `mmproj-LFM3-VL-2B-BF16.gguf` 0.38 GB, i.e. ~3.9 GB of VRAM before any KV
  ([LiquidAI/LFM3-VL-2B-GGUF](https://huggingface.co/LiquidAI/LFM3-VL-2B-GGUF)). Either add
  the `Q4_K_M` (1.1 GB) variant as a separate entry or raise `min_vram_mb`.
* `Qwen3.5-9B-...-MTP-Q4_K_M` points at a third-party uncensored finetune
  (`DavidAU/...Heretic-NEO-IMATRIX-MAX-MTP-GGUF`), not the official Qwen weights. It is fine
  as an operator entry, but the default medium tier should be the official
  `Qwen/Qwen3.5-9B`-derived GGUF.

### 8.2 Router (`backend/racon/orchestration/model_router.py`)

* `infer_capabilities()` is substring-driven. Current hints miss the 2026 names, so these
  models silently lose capabilities:
  * `_TOOL_MODEL_HINTS` — add `qwen4`, `lfm3`, `lfm2.5`, `gemma-4`, `gemma4`, `smollm3`,
    `nemotron-3.5`, `muse-glimmer`. (`qwen3.6`/`qwen3.8` already match the existing `qwen3`
    substring, so they are covered by accident; `gemma-4`, LFM, SmolLM3 and Qwen4 are not
    covered by anything today.)
  * `_VISION_MODEL_HINTS` — add `gemma-4`, `gemma4`, `lfm3-vl`, and `qwen3.5`/`qwen3.6`/
    `qwen3.8`/`qwen4` (they are natively vision-language but their names rarely contain
    "vl"; only `qwen2-vl`/`qwen3-vl` are hinted today).
  * `_REASONING_MODEL_HINTS` — add `gemma-4`, `gemma4`, `lfm3`, `smollm3` (dual-mode
    thinking families) or, better, derive reasoning from catalog metadata rather than names.
* `ModelProfile.is_small` is `parameter_count_b < 10.0`. That keeps Qwen3.5-9B in "small"
  and puts 27B/35B-A3B in "big" — correct for RAM gating, but **wrong for cost**: 35B-A3B has
  3B active parameters. Prefer scoring off `min_ram_mb`/`min_vram_mb` and add an explicit
  `active_parameter_count_b` field to `ModelProfile` for MoE entries.
* Add a `thinking_default` flag per catalog entry (false for Qwen3.5-0.8B/2B and all
  Llama-3.2 entries; true for Qwen3.5-4B/9B/27B/35B-A3B, Gemma 4, LFM3) so the router can
  set `RACON_REASONING`/`enable_thinking` per request instead of globally.

### 8.3 Worker runtime (`racon/runtime/llamacpp.py`)

* Already passes `--jinja` (required for tool calling + `enable_thinking`), `--reasoning`,
  `-t`, KV dtype and context caps. Add:
  * `--spec-type draft-mtp --spec-draft-n-max 6` when the catalog entry is a `-MTP-` file and
    the tier is GPU-backed;
  * `-fa on` when a GPU is present (flash attention also shrinks KV allocations);
  * `-ncmoe N` (`--n-cpu-moe`) to keep the first N MoE layers on CPU when a 35B-A3B Q4
    (22 GB) must run on a 12–16 GB card — the flag is `"keep the Mixture of Experts (MoE)
    weights of the first N layers in the CPU"`
    ([common/arg.cpp](https://github.com/ggml-org/llama.cpp/blob/master/common/arg.cpp));
  * `--slot-save-path` + `--cache-reuse` for warm prefix reuse.
* The adapter's "model produced only reasoning content" error is already right; it will fire
  more often as thinking-by-default models (Qwen3.5-4B+, Gemma 4) enter the catalog, so make
  sure `max_tokens` defaults are large enough for thinking *or* thinking is off.
* KV-cache type: keep `q8_0` default. On Qwen3.5-27B at 32k that is 1.07 GB instead of
  2.15 GB (§4.1).

### 8.4 Vision (mmproj) × MTP conflict

All Qwen3.5 GGUF repos ship an `mmproj-*.gguf`, and Gemma 4 repos ship both `mmproj-*.gguf`
and `mtp-*.gguf`. RACoN already models this (`ModelFile.role="mmproj"`,
`is_mmproj_file()`). But unsloth's MTP guide states plainly: **"`-np > 1` and `--mmproj` are
not yet supported with MTP"**
([unsloth/Qwen3.5-9B-MTP-GGUF](https://huggingface.co/unsloth/Qwen3.5-9B-MTP-GGUF)).
So each model needs **two serving profiles**: `text+mtp` (fast, no vision, single slot) and
`vision` (mmproj, no MTP). The catalog should express that instead of a single flat file list.

### 8.5 Browser worker (`website/serve/engine.js`)

* Keep the three presets; the q4→`quantized` retry loop and the "strip `<think>` spans"
  prompt handling are already correct for SmolLM2/Qwen2.5.
* Do **not** add Qwen3.5/Gemma 4/LFM3 ONNX presets: payloads are 1.2–3.0 GB (§6) and
  Qwen3.5's block-quantised embeddings are unsupported in the ORT Web build that
  transformers.js 4.3.2 pins.
* Optional: add `onnx-community/LFM2.5-350M-ONNX` behind a flag (294 MB q4, smallest 2026
  export) with an explicit licence notice.
* Keep browser max context small (SmolLM2-360M's trained window is 8,192 —
  [config](https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct/blob/main/config.json)),
  and keep `worker.js` reporting `models`/`loaded_models` so the coordinator treats browser
  workers as low-tier CPU nodes.

---

## 9. Licensing summary (what ships in a redistributable kit)

| Family | Licence | Redistribution risk |
|---|---|---|
| Qwen3.5 / 3.6 / 3.8-27B / Qwen4-35B-A3B | **Apache-2.0** | none (except `Qwen3.8-Flash-Next` and `Qwen3.8-2.4T`, which are `other`) |
| Gemma 4 (all sizes, incl. `-assistant`, QAT) | **Apache-2.0** ([licence link](https://ai.google.dev/gemma/docs/gemma_4_license)) | none — this is a change from Gemma 3, which used the Gemma Terms of Use ([gemma-3-4b-it](https://huggingface.co/google/gemma-3-4b-it) is still `license: gemma`) |
| SmolLM2/SmolLM3 | Apache-2.0 | none |
| LFM2/LFM2.5/LFM3 (incl. DFlash2/DSpark drafters) | **LFM Open License v1.0** — commercial use conditioned on a **$10M annual revenue** threshold | **review before bundling** |
| Llama 3.x / 4 | Llama Community Licences, gated, "Built with Llama" attribution, 700M-MAU clause | attribution + acceptance flow |
| Muse Glimmer 1.5 (Meta) | Apache-2.0 | none |
| Nemotron-3.5-Bolt | OpenMDW-1.1 | attribution-style, check terms |
| Ternary-Bonsai-2 | Apache-2.0 (derived from Qwen3.5-4B) | none |

---

## 10. Open items / things I could not verify

* No live speed numbers were measured in this pass; all throughput claims are the
  publishers' (Liquid's 239 tok/s CPU, Gemma's "up to 3x" MTP, unsloth's "~1.5-2x" MTP).
  RACoN's own 18–33 tok/s CPU baseline on a Qwen2.5-0.5B Q4_K_M is in
  [LATENCY.md](LATENCY.md) — that is still the only first-party measurement on disk.
* Gemma 4's "unified K/V" on global layers is documented qualitatively but not quantified in
  the card, so §4.1's Gemma KV figures are upper bounds.
* `Qwen3.5-35B-A3B` GGUF header arch was not sampled in this pass (the 2B file was sampled and
  reported `qwen35`; the MoE variant's arch string is `qwen35moe` in
  [`llama-arch.cpp`](https://github.com/ggml-org/llama.cpp/blob/master/src/llama-arch.cpp)).
* `Qwen3.8-Flash-Next` (arch `qwen4exp`) is only passingly covered: it is a 512-expert MoE
  with `license: other` and no GGUF ladder position reasoned about here.
* Nemotron-3.5-Bolt-E4B-4GB's `config.json` was not retrievable at the expected path
  (`HTTP 404`); its specs are taken from the model card only.
* Whether `onnxruntime-web` > 1.31 adds the Qwen3.5 embedding kernels: not checked (only the
  version pinned by transformers.js 4.3.2 was verified).

---

## 11. Sources

**Qwen**
* https://huggingface.co/Qwen/Qwen3.5-0.8B · https://huggingface.co/Qwen/Qwen3.5-2B · https://huggingface.co/Qwen/Qwen3.5-4B · https://huggingface.co/Qwen/Qwen3.5-9B · https://huggingface.co/Qwen/Qwen3.5-27B · https://huggingface.co/Qwen/Qwen3.5-35B-A3B
* https://huggingface.co/Qwen/Qwen3.6-27B · https://huggingface.co/Qwen/Qwen3.6-35B-A3B · https://huggingface.co/Qwen/Qwen3.8-27B · https://huggingface.co/Qwen/Qwen3.8-Flash-Next · https://huggingface.co/Qwen/Qwen4-35B-A3B
* https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF · https://huggingface.co/unsloth/Qwen3.5-2B-GGUF · https://huggingface.co/unsloth/Qwen3.5-4B-GGUF · https://huggingface.co/unsloth/Qwen3.5-9B-GGUF · https://huggingface.co/unsloth/Qwen3.5-27B-GGUF · https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF · https://huggingface.co/unsloth/Qwen3.8-27B-GGUF
* https://huggingface.co/unsloth/Qwen3.5-9B-MTP-GGUF · https://huggingface.co/bartowski/Qwen4-35B-A3B-GGUF

**Gemma**
* https://huggingface.co/google/gemma-4-E2B-it · https://huggingface.co/google/gemma-4-E4B-it · https://huggingface.co/google/gemma-4-12B-it · https://huggingface.co/google/gemma-4-26B-A4B-it · https://huggingface.co/google/gemma-4-31B-it
* https://huggingface.co/google/gemma-4-E2B-it-assistant · https://huggingface.co/google/gemma-4-E2B-it-qat-q4_0-gguf · https://huggingface.co/google/gemma-4-12B-it-qat-q4_0-gguf
* https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF · https://huggingface.co/unsloth/gemma-4-E4B-it-GGUF · https://huggingface.co/unsloth/gemma-4-12b-it-GGUF · https://huggingface.co/unsloth/gemma-4-26B-A4B-it-GGUF
* https://ai.google.dev/gemma/docs/gemma_4_license · https://ai.google.dev/gemma/docs/mtp/mtp

**Liquid AI**
* https://huggingface.co/LiquidAI/LFM3-1.7B (+ /blob/main/LICENSE) · https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF · https://huggingface.co/LiquidAI/LFM3-1.7B-DFlash2 · https://huggingface.co/LiquidAI/LFM3-1.7B-DSpark · https://huggingface.co/LiquidAI/LFM3-VL-2B-GGUF
* https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct · https://huggingface.co/LiquidAI/LFM2.5-8B-A1B · https://huggingface.co/LiquidAI/LFM2.5-24B-A2B · https://huggingface.co/LiquidAI/LFM2.5-8B-A1B-GGUF · https://huggingface.co/LiquidAI/LFM2.5-24B-A2B-GGUF

**SmolLM / Meta / others**
* https://huggingface.co/HuggingFaceTB/SmolLM3-3B · https://huggingface.co/HuggingFaceTB/SmolLM3-3B-ONNX · https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct · https://huggingface.co/HuggingFaceTB/SmolLM2-1.7B-Instruct
* https://huggingface.co/meta-llama/Llama-3.2-1B-Instruct · https://huggingface.co/meta-llama/Llama-3.2-3B-Instruct · https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct · https://huggingface.co/meta-llama/Llama-4-Scout-17B-16E-Instruct
* https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B · https://huggingface.co/meta-models/Muse-Glimmer-30B
* https://huggingface.co/nvidia/NVIDIA-Nemotron-3.5-Bolt-E4B-4GB · https://huggingface.co/prism-ml/Ternary-Bonsai-2-4B-gguf · https://huggingface.co/ornith-ai/Ornith-1.5-9B · https://huggingface.co/XHToken/Spark-X2.6-1.7B-GGUF

**ONNX / browser**
* https://huggingface.co/onnx-community/SmolLM2-360M-Instruct-ONNX · https://huggingface.co/onnx-community/SmolLM2-135M-ONNX · https://huggingface.co/onnx-community/Qwen2.5-0.5B-Instruct-ONNX · https://huggingface.co/onnx-community/LFM2.5-350M-ONNX · https://huggingface.co/onnx-community/LFM3-1.7B-ONNX · https://huggingface.co/onnx-community/Qwen3.5-0.8B-ONNX · https://huggingface.co/onnx-community/gemma-4-E2B-it-ONNX
* https://registry.npmjs.org/@huggingface/transformers

**Runtimes / leaderboards**
* https://github.com/ggml-org/llama.cpp/blob/master/docs/speculative.md
* https://github.com/ggml-org/llama.cpp/blob/master/src/llama-arch.cpp
* https://github.com/ggml-org/llama.cpp/blob/master/common/arg.cpp
* https://artificialanalysis.ai/models/open-source

**RACoN (this repo)**
* `racon/models/catalog.py` · `racon/runtime/llamacpp.py` · `backend/racon/orchestration/model_router.py` · `website/serve/engine.js`
* `docs/MODEL_REGISTRY.md` · `docs/HUGGINGFACE_MODELS.md` · `docs/CAPACITY_AND_RUNTIME.md` · `docs/LATENCY.md`

---

## 12. Implementation status (applied 2026-12-24)

### 12.1 Catalog (`racon/models/catalog.py`)
- Official **Qwen3.5 ladder** added/preferred:
  - `Qwen3.5-0.8B-Q4_K_M` and `Qwen3.5-2B-Q4_K_M`: Apache-2.0, 262K context,
    `min_ram_mb` raised to 1536 / 2560, active-param + `thinking_default=False` metadata.
  - Added `Qwen3.5-4B-Q4_K_M` (low_gpu, 4096/4096), `Qwen3.5-9B-Q4_K_M` (medium_gpu,
    8192/7168), `Qwen3.5-27B-Q4_K_M` (high_gpu, 22528/18432) and
    `Qwen3.5-35B-A3B-Q4_K_M` (high_gpu, 24576/24576, 35B total / 3B active).
  - Removed the third-party uncensored `Qwen3.5-9B-The-Defiant...` entry from the
    built-in catalog; the official `Qwen3.5-9B` is now the medium-tier default.
  - All Qwen3.5 ladder entries carry `preferred=True`; `suggest_models()` uses that
    before file size so the primary ladder wins suggestions over alternatives.
- Added Apache-2.0 alternative ladder entries: `gemma-4-E4B-it-QAT-Q4_0`,
  `gemma-4-12B-it-QAT-Q4_0`, `gemma-4-26B-A4B-it-QAT-Q4_0`, and `LFM3-1.7B-Q4_K_M`
  (LFM Open License v1.0, opt-in speed edge option).
- Added user-requested high-tier entries:
  - **`Muse-Glimmer-1.5-30B-Q4_K`** — official Meta `INT4-Q4_K` GGUF (15.69 GB),
    Apache-2.0, 29.6B dense, 1M context, 24GB VRAM / 32GB RAM class.
  - **`Inkling-2-Mini-UD-Q4_K_M`** — Thinking Machines 26.4B looped MoE / 3.4B active
    (5.4B effective over 3 passes), 1M context, UD-Q4_K_M 16.61 GB, Apache-2.0,
    high_gpu (32GB+ VRAM recommended).
  - **Note on Inkling 2 Small:** the actual `thinkingmachines/Inkling-2-Small` is
    **594B total / 17B active** and requires a ~500GB+ aggregated-VRAM cluster
    (GGUF split into 7–9 shards across ~330–430 GB). It is intentionally not added as a
    normal high-tier workstation entry; Inkling 2 Mini is the practical high-tier Inkling.
- Corrected metadata: `LFM3-VL-2B-BF16` min VRAM 4096 → 6144; `Ternary-Bonsai-2-4B-PQ2_0`
  min RAM 2048 → 2560; `Qwen3.8-27B-UD-Q4_K_M` is Apache-2.0 / 262K context.

### 12.2 Router (`backend/racon/orchestration/model_router.py`)
- Added `active_parameter_count_b` and `thinking_default` to `ModelProfile` and catalog
  profiles (`to_dict`, `merge_profiles`, `profile_from_catalog`).
- Expanded capability hints for Qwen3.5/3.6/3.8/Qwen4, Gemma 4, LFM2.5/LFM3, SmolLM3,
  Nemotron 3.5, Muse Glimmer and Inkling.
- Catalog profiles derive `reasoning` from `thinking_default`; text-only catalog entries
  (`multimodal=False`) strip inferred `vision`/`multimodal` capabilities.

### 12.3 Runtime speed (`racon/runtime/llamacpp.py`, `apps/cli/worker.mjs`)
- GPU tiers now pass `-fa on` by default (`RACON_FLASH_ATTENTION=auto|on|off` for the
  Python runtime; `RACON_LLAMA_FLASH_ATTENTION` for the CLI worker).
- Optional prefix reuse via `--cache-reuse N` (`RACON_CACHE_REUSE` /
  `RACON_LLAMA_CACHE_REUSE`). KV cache quantization, context caps, `--jinja` and
  Qwen3.x thinking-off behavior remain unchanged.
