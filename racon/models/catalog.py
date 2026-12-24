"""Model catalog: what RACoN knows how to install and run.

A catalog entry is metadata only — it never contains executable payloads. Downloads are
HTTPS-only and every artifact may carry a SHA-256 that is verified before use.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

logger = logging.getLogger(__name__)

#: The GGUF that ships alongside the repository for local development and demos.
#: Centralised here so no UI module hardcodes a filename any more.
LOCAL_GEMMA_FILENAME = "Gemma-3-1B-it-GLM-4.7-Flash-Heretic-Uncensored-Thinking_Q4_k_m.gguf"


@dataclass(frozen=True)
class ModelFile:
    """One downloadable artifact belonging to a model."""

    filename: str
    url: Optional[str] = None
    sha256: Optional[str] = None
    size_bytes: Optional[int] = None
    #: ``model`` for the GGUF the runtime loads, ``mmproj`` for a vision projector.
    role: str = "model"

    def to_dict(self) -> dict[str, Any]:
        return {
            "filename": self.filename,
            "url": self.url,
            "sha256": self.sha256,
            "size_bytes": self.size_bytes,
            "role": self.role,
        }


#: Hardware classes used to match a model to a worker. ``cpu`` means the model is meant
#: to run on the CPU; the GPU tiers describe the VRAM needed for full offload.
HARDWARE_TIERS = ("cpu", "low_gpu", "medium_gpu", "high_gpu")


def is_mmproj_file(path_or_name: str | Path) -> bool:
    """True for a llama.cpp vision projector, which is not a loadable chat model."""
    name = Path(path_or_name).name.lower()
    return name.startswith("mmproj-") or name.endswith("-mmproj.gguf")


@dataclass
class CatalogEntry:
    """A model that can be installed into a local runtime."""

    id: str
    display_name: str
    runtime: str
    files: list[ModelFile] = field(default_factory=list)
    family: str = ""
    parameter_size: str = ""
    quantization: str = ""
    context_length: int = 4096
    min_ram_mb: Optional[float] = None
    min_vram_mb: Optional[float] = None
    hardware_tier: str = "cpu"
    multimodal: bool = False
    requires_auth: bool = False
    repo_id: Optional[str] = None
    revision: str = "main"
    license: str = ""
    description: str = ""
    source: str = "builtin"
    ollama_tag: Optional[str] = None
    active_parameter_count_b: Optional[float] = None
    thinking_default: Optional[bool] = None
    preferred: bool = False

    @property
    def download_url(self) -> Optional[str]:
        for item in self.files:
            if item.url:
                return item.url
        return None

    @property
    def total_size_bytes(self) -> Optional[int]:
        sizes = [f.size_bytes for f in self.files if f.size_bytes]
        return sum(sizes) if sizes else None

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "display_name": self.display_name,
            "runtime": self.runtime,
            "files": [f.to_dict() for f in self.files],
            "family": self.family,
            "parameter_size": self.parameter_size,
            "quantization": self.quantization,
            "context_length": self.context_length,
            "min_ram_mb": self.min_ram_mb,
            "min_vram_mb": self.min_vram_mb,
            "hardware_tier": self.hardware_tier,
            "multimodal": self.multimodal,
            "requires_auth": self.requires_auth,
            "repo_id": self.repo_id,
            "revision": self.revision,
            "license": self.license,
            "description": self.description,
            "source": self.source,
            "ollama_tag": self.ollama_tag,
            "active_parameter_count_b": self.active_parameter_count_b,
            "thinking_default": self.thinking_default,
            "preferred": self.preferred,
            "total_size_bytes": self.total_size_bytes,
        }


BUILTIN_MODELS: list[CatalogEntry] = [
    CatalogEntry(
        id="gemma-3-1b-racon",
        display_name="Gemma 3 1B (RACoN build)",
        runtime="llama_cpp",
        files=[ModelFile(filename=LOCAL_GEMMA_FILENAME)],
        family="gemma3",
        parameter_size="1B",
        quantization="Q4_K_M",
        context_length=32768,
        min_ram_mb=1100.0,
        license="Gemma Terms of Use",
        description=(
            "Small quantised instruct model bundled with the repository. "
            "Serves as the CPU-only baseline for local inference."
        ),
        source="builtin",
    ),
    CatalogEntry(
        id="SmolLM2-360M-Instruct-Q4_K_M",
        display_name="SmolLM2 360M Instruct (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="SmolLM2-360M-Instruct-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/bartowski/SmolLM2-360M-Instruct-GGUF/"
                    "resolve/main/SmolLM2-360M-Instruct-Q4_K_M.gguf"
                ),
                sha256="2fa3f013dcdd7b99f9b237717fa0b12d75bbb89984cc1274be1471a465bac9c2",
                size_bytes=270590880,
            )
        ],
        family="smollm2",
        parameter_size="360M",
        quantization="Q4_K_M",
        context_length=4096,
        min_ram_mb=768.0,
        license="Apache-2.0",
        description="Smallest Hugging Face option. Runs on low-memory laptops and CPUs.",
        source="huggingface",
        ollama_tag="smollm2:360m",
    ),
    CatalogEntry(
        id="Qwen2.5-0.5B-Instruct-Q4_K_M",
        display_name="Qwen 2.5 0.5B Instruct (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen2.5-0.5B-Instruct-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF/"
                    "resolve/main/Qwen2.5-0.5B-Instruct-Q4_K_M.gguf"
                ),
                sha256="6eb923e7d26e9cea28811e1a8e852009b21242fb157b26149d3b188f3a8c8653",
                size_bytes=397808192,
            )
        ],
        family="qwen2",
        parameter_size="0.5B",
        quantization="Q4_K_M",
        context_length=8192,
        min_ram_mb=1024.0,
        license="See the model card on Hugging Face",
        description="Balanced small model for CPU inference with good instruction following.",
        source="huggingface",
        ollama_tag="qwen2.5:0.5b",
    ),
    CatalogEntry(
        id="Llama-3.2-1B-Instruct-Q4_K_M",
        display_name="Llama 3.2 1B Instruct (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Llama-3.2-1B-Instruct-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF/"
                    "resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf"
                ),
                sha256="6f85a640a97cf2bf5b8e764087b1e83da0fdb51d7c9fab7d0fece9385611df83",
                size_bytes=807694464,
            )
        ],
        family="llama",
        parameter_size="1B",
        quantization="Q4_K_M",
        context_length=8192,
        min_ram_mb=1536.0,
        license="Llama 3.2 Community License",
        description="Higher-quality small model for machines with at least 2 GB free RAM.",
        source="huggingface",
        ollama_tag="llama3.2:1b",
    ),
    # ------------------------------------------------------------------
    # GPU tiers requested for the public network. SHA-256 and byte sizes were read
    # from the Hugging Face LFS metadata; a live link check is in
    # ``scripts/verify_model_links.py``.
    # ------------------------------------------------------------------
    CatalogEntry(
        id="Qwen3.8-27B-UD-Q4_K_M",
        display_name="Qwen3.8 27B (UD-Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3.8-27B-UD-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Qwen3.8-27B-GGUF/"
                    "resolve/main/Qwen3.8-27B-UD-Q4_K_M.gguf"
                ),
                sha256="322e194ff79741c7baa497c240f677f54b201b0efab44ca8e50f122b39123482",
                size_bytes=16464440224,
            )
        ],
        family="qwen3.8",
        parameter_size="27B",
        quantization="UD-Q4_K_M",
        context_length=262144,
        min_ram_mb=22528.0,
        min_vram_mb=18432.0,
        hardware_tier="high_gpu",
        repo_id="unsloth/Qwen3.8-27B-GGUF",
        license="Apache-2.0",
        description=(
            "27B high-quality model for high GPU workers. Needs about 18 GB of VRAM "
            "for full offload; a 24 GB card leaves useful KV-cache headroom."
        ),
        active_parameter_count_b=27.78,
        thinking_default=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="Ornith-1.5-35B-Q4_K_M",
        display_name="Ornith 1.5 35B-A3B (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Ornith-1.5-35B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/ornith-ai/Ornith-1.5-35B-A3B-GGUF/"
                    "resolve/main/Ornith-1.5-35B-Q4_K_M.gguf"
                ),
                sha256="42739874cc2ccfdb8523b23fbe52e29b2a7555c8176737ca9ca0b5d59859d41f",
                size_bytes=21713463040,
            )
        ],
        family="ornith",
        parameter_size="35B (3B active)",
        quantization="Q4_K_M",
        context_length=32768,
        min_ram_mb=28672.0,
        min_vram_mb=24576.0,
        hardware_tier="high_gpu",
        repo_id="ornith-ai/Ornith-1.5-35B-A3B-GGUF",
        license="See the model card on Hugging Face",
        description=(
            "35B mixture-of-experts model with 3B active parameters. The weights need "
            "about 24 GB of VRAM or 28 GB of system RAM for CPU inference."
        ),
        source="huggingface",
    ),
    CatalogEntry(
        id="LFM3-VL-2B-BF16",
        display_name="LFM3-VL 2B (BF16, vision)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="LFM3-VL-2B-BF16.gguf",
                url=(
                    "https://huggingface.co/LiquidAI/LFM3-VL-2B-GGUF/"
                    "resolve/main/LFM3-VL-2B-BF16.gguf"
                ),
                sha256="a7a514bd201faba4d329ec6d252253272904652576f0557ee84a106544d90298",
                size_bytes=3466626336,
            ),
            ModelFile(
                filename="mmproj-LFM3-VL-2B-F16.gguf",
                url=(
                    "https://huggingface.co/LiquidAI/LFM3-VL-2B-GGUF/"
                    "resolve/main/mmproj-LFM3-VL-2B-F16.gguf"
                ),
                sha256="1d8e6e58eefc093e09d6332f081516e1ddbd5b35cfca7f35463fb270db230b1e",
                size_bytes=378996032,
                role="mmproj",
            ),
        ],
        family="lfm3",
        parameter_size="2B",
        quantization="BF16",
        context_length=262144,
        min_ram_mb=6144.0,
        min_vram_mb=6144.0,
        hardware_tier="low_gpu",
        multimodal=True,
        repo_id="LiquidAI/LFM3-VL-2B-GGUF",
        license="LFM Open License v1.0",
        description=(
            "2B vision-language model for low GPU workers. The F16 vision projector is "
            "downloaded automatically and passed to llama.cpp as --mmproj."
        ),
        active_parameter_count_b=2.0,
        thinking_default=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="OrcaCyber-Nano-1.0-AI-Defense-DFlash2-Q8_0",
        display_name="OrcaCyber Nano 1.0 AI Defense (Q8_0, vision, gated)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="OrcaCyber-Nano-1.0-AI-Defense-DFlash2-Q8_0.gguf",
                url=(
                    "https://huggingface.co/orcarouter/OrcaCyber-Nano-1.0/"
                    "resolve/main/OrcaCyber-Nano-1.0-AI-Defense-DFlash2-Q8_0.gguf"
                ),
                size_bytes=2056414112,
            ),
            ModelFile(
                filename="mmproj-OrcaCyber-Nano-1.0-AI-Defense-F16.gguf",
                url=(
                    "https://huggingface.co/orcarouter/OrcaCyber-Nano-1.0/"
                    "resolve/main/mmproj-OrcaCyber-Nano-1.0-AI-Defense-F16.gguf"
                ),
                size_bytes=927606848,
                role="mmproj",
            ),
        ],
        family="orcacyber",
        parameter_size="1B",
        quantization="Q8_0",
        context_length=8192,
        min_ram_mb=6144.0,
        min_vram_mb=4096.0,
        hardware_tier="low_gpu",
        multimodal=True,
        requires_auth=True,
        repo_id="orcarouter/OrcaCyber-Nano-1.0",
        license="Gated; see the model card on Hugging Face",
        description=(
            "Gated cybersecurity vision model for low GPU workers. Accept the license on "
            "Hugging Face and set HF_TOKEN; the downloader resolves the LFS SHA-256 with "
            "your token before installing."
        ),
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen3.5-2B-Q4_K_M",
        display_name="Qwen3.5 2B (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3.5-2B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/"
                    "resolve/main/Qwen3.5-2B-Q4_K_M.gguf"
                ),
                sha256="aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
                size_bytes=1280835840,
            )
        ],
        family="qwen3.5",
        parameter_size="2B",
        quantization="Q4_K_M",
        context_length=262144,
        min_ram_mb=2560.0,
        hardware_tier="cpu",
        repo_id="unsloth/Qwen3.5-2B-GGUF",
        license="Apache-2.0",
        description="2B CPU baseline with strong instruction following at a small memory cost.",
        active_parameter_count_b=2.27,
        thinking_default=False,
        preferred=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="Spark-X2.6-1.7B-Q4_K_M",
        display_name="Spark X2.6 1.7B (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Spark-X2.6-1.7B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/XHToken/Spark-X2.6-1.7B-GGUF/"
                    "resolve/main/Spark-X2.6-1.7B-Q4_K_M.gguf"
                ),
                sha256="7abd9859c10924be3c583945456fa9b25d0569484876105a7b7376f7938fffb7",
                size_bytes=1768720512,
            )
        ],
        family="spark",
        parameter_size="1.7B",
        quantization="Q4_K_M",
        context_length=8192,
        min_ram_mb=2560.0,
        hardware_tier="cpu",
        repo_id="XHToken/Spark-X2.6-1.7B-GGUF",
        license="See the model card on Hugging Face",
        description="1.7B CPU model for low-memory laptops.",
        source="huggingface",
    ),
    CatalogEntry(
        id="Ternary-Bonsai-2-4B-PQ2_0",
        display_name="Ternary Bonsai 2 4B (PQ2_0)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Ternary-Bonsai-2-4B-PQ2_0.gguf",
                url=(
                    "https://huggingface.co/prism-ml/Ternary-Bonsai-2-4B-gguf/"
                    "resolve/main/Ternary-Bonsai-2-4B-PQ2_0.gguf"
                ),
                sha256="d406b1e912c0d2a4c124ad10bf38a76ae662fdc4d24b176451403dc7b7f30409",
                size_bytes=1146465120,
            )
        ],
        family="bonsai",
        parameter_size="4B",
        quantization="PQ2_0",
        context_length=4096,
        min_ram_mb=2560.0,
        hardware_tier="cpu",
        repo_id="prism-ml/Ternary-Bonsai-2-4B-gguf",
        license="See the model card on Hugging Face",
        description=(
            "Ternary-quantised 4B model for CPU workers. Requires a llama.cpp build that "
            "understands the PQ2_0 quantisation; otherwise llama-server reports the failure."
        ),
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen3.5-0.8B-Q4_K_M",
        display_name="Qwen3.5 0.8B (Q4_K_M, vision)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3.5-0.8B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/"
                    "resolve/main/Qwen3.5-0.8B-Q4_K_M.gguf"
                ),
                sha256="bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517",
                size_bytes=532517120,
            ),
            ModelFile(
                filename="mmproj-F16.gguf",
                url=(
                    "https://huggingface.co/unsloth/Qwen3.5-0.8B-GGUF/"
                    "resolve/main/mmproj-F16.gguf"
                ),
                sha256="56e4c6cfe73b0c82e3e82bc518d7591997e61d81f723fc41a586f4fa69ea2453",
                size_bytes=204987232,
                role="mmproj",
            ),
        ],
        family="qwen3.5",
        parameter_size="0.8B",
        quantization="Q4_K_M",
        context_length=262144,
        min_ram_mb=1536.0,
        hardware_tier="cpu",
        multimodal=True,
        repo_id="unsloth/Qwen3.5-0.8B-GGUF",
        license="Apache-2.0",
        description=(
            "Smallest CPU/vision option. The F16 vision projector is downloaded with the "
            "model and passed to llama.cpp as --mmproj."
        ),
        active_parameter_count_b=0.87,
        thinking_default=False,
        preferred=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen3.5-4B-Q4_K_M",
        display_name="Qwen3.5 4B (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3.5-4B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf"
                ),
                sha256="00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4",
                size_bytes=2740937888,
            )
        ],
        family="qwen3.5",
        parameter_size="4B",
        quantization="Q4_K_M",
        context_length=262144,
        min_ram_mb=4096.0,
        min_vram_mb=4096.0,
        hardware_tier="low_gpu",
        repo_id="unsloth/Qwen3.5-4B-GGUF",
        license="Apache-2.0",
        description=(
            "Medium-A tier default: 8 GB RAM / 4 GB VRAM. Hybrid Gated DeltaNet + gated attention, 262K context, tools; thinking by default so workers disable it for chat."
        ),
        active_parameter_count_b=4.66,
        thinking_default=True,
        preferred=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen3.5-9B-Q4_K_M",
        display_name="Qwen3.5 9B (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3.5-9B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/main/Qwen3.5-9B-Q4_K_M.gguf"
                ),
                sha256="03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
                size_bytes=5680522464,
            )
        ],
        family="qwen3.5",
        parameter_size="9B",
        quantization="Q4_K_M",
        context_length=262144,
        min_ram_mb=8192.0,
        min_vram_mb=7168.0,
        hardware_tier="medium_gpu",
        repo_id="unsloth/Qwen3.5-9B-GGUF",
        license="Apache-2.0",
        description=(
            "Medium-B tier default: 16 GB RAM / 8 GB VRAM. Official Qwen3.5 GGUF, 262K context, tools; thinking by default so disable for low-latency chat."
        ),
        active_parameter_count_b=9.65,
        thinking_default=True,
        preferred=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen3.5-27B-Q4_K_M",
        display_name="Qwen3.5 27B (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3.5-27B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Qwen3.5-27B-GGUF/resolve/main/Qwen3.5-27B-Q4_K_M.gguf"
                ),
                sha256="84b5f7f112156d63836a01a69dc3f11a6ba63b10a23b8ca7a7efaf52d5a2d806",
                size_bytes=16740812704,
            )
        ],
        family="qwen3.5",
        parameter_size="27B",
        quantization="Q4_K_M",
        context_length=262144,
        min_ram_mb=22528.0,
        min_vram_mb=18432.0,
        hardware_tier="high_gpu",
        repo_id="unsloth/Qwen3.5-27B-GGUF",
        license="Apache-2.0",
        description=(
            "High-B dense quality tier: 24 GB VRAM / 32 GB RAM. Same Qwen3.5 family/template; strong reasoning and coding, slower than 35B-A3B for chat."
        ),
        active_parameter_count_b=27.78,
        thinking_default=True,
        preferred=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen3.5-35B-A3B-Q4_K_M",
        display_name="Qwen3.5 35B-A3B (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3.5-35B-A3B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Qwen3.5-35B-A3B-GGUF/resolve/main/Qwen3.5-35B-A3B-Q4_K_M.gguf"
                ),
                sha256="3b46d1066bc91cc2d613e3bc22ce691dd77e6f0d33c9060690d24ce6de494375",
                size_bytes=22016023168,
            )
        ],
        family="qwen3.5",
        parameter_size="35B (3B active)",
        quantization="Q4_K_M",
        context_length=262144,
        min_ram_mb=24576.0,
        min_vram_mb=24576.0,
        hardware_tier="high_gpu",
        repo_id="unsloth/Qwen3.5-35B-A3B-GGUF",
        license="Apache-2.0",
        description=(
            "High-A speed/quality tier: 35B MoE with 3B active parameters (256 experts, 8 routed + 1 shared). Best high-tier throughput; needs 24 GB VRAM / 32 GB RAM."
        ),
        active_parameter_count_b=3.0,
        thinking_default=True,
        preferred=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="gemma-4-E4B-it-QAT-Q4_0",
        display_name="Gemma 4 E4B IT (QAT Q4_0, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="gemma-4-E4B_q4_0-it.gguf",
                url=(
                    "https://huggingface.co/google/gemma-4-E4B-it-qat-q4_0-gguf/resolve/main/gemma-4-E4B_q4_0-it.gguf"
                ),
                sha256="676c35070db6dbe52f93e9c864ee0fba4eddea94b9c875d9cb10daff453fbaee",
                size_bytes=5154941280,
            )
        ],
        family="gemma4",
        parameter_size="4.5B",
        quantization="QAT-Q4_0",
        context_length=131072,
        min_ram_mb=6144.0,
        min_vram_mb=5120.0,
        hardware_tier="low_gpu",
        repo_id="google/gemma-4-E4B-it-qat-q4_0-gguf",
        license="Apache-2.0",
        description=(
            "Alternative laptop tier (Apache-2.0, configurable thinking, native function calling). Total weights are 8B with per-layer embeddings; text-only QAT GGUF; requires recent llama.cpp Gemma 4 support."
        ),
        active_parameter_count_b=4.5,
        thinking_default=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="gemma-4-12B-it-QAT-Q4_0",
        display_name="Gemma 4 12B IT (QAT Q4_0, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="gemma-4-12b-it-qat-q4_0.gguf",
                url=(
                    "https://huggingface.co/google/gemma-4-12B-it-qat-q4_0-gguf/resolve/main/gemma-4-12b-it-qat-q4_0.gguf"
                ),
                sha256="93567e57a8fe10b23569b9d9ec38cd005deedf71e29477c421a4b83f418a538b",
                size_bytes=6975879296,
            )
        ],
        family="gemma4",
        parameter_size="12B",
        quantization="QAT-Q4_0",
        context_length=262144,
        min_ram_mb=10240.0,
        min_vram_mb=8192.0,
        hardware_tier="medium_gpu",
        repo_id="google/gemma-4-12B-it-qat-q4_0-gguf",
        license="Apache-2.0",
        description=(
            "Alternative medium tier (Apache-2.0, 256K context, configurable thinking, native tool calling). QAT q4_0 official text-only GGUF; requires recent llama.cpp Gemma 4 support."
        ),
        active_parameter_count_b=11.95,
        thinking_default=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="gemma-4-26B-A4B-it-QAT-Q4_0",
        display_name="Gemma 4 26B-A4B IT (QAT Q4_0, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="gemma-4-26B_q4_0-it.gguf",
                url=(
                    "https://huggingface.co/google/gemma-4-26B-A4B-it-qat-q4_0-gguf/resolve/main/gemma-4-26B_q4_0-it.gguf"
                ),
                sha256="3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d",
                size_bytes=14439363584,
            )
        ],
        family="gemma4",
        parameter_size="25.2B (3.8B active)",
        quantization="QAT-Q4_0",
        context_length=262144,
        min_ram_mb=20480.0,
        min_vram_mb=18432.0,
        hardware_tier="high_gpu",
        repo_id="google/gemma-4-26B-A4B-it-qat-q4_0-gguf",
        license="Apache-2.0",
        description=(
            "Alternative high-tier MoE (25.2B total / 3.8B active, 128 experts) with Apache-2.0 and configurable thinking; faster than its total size suggests. Requires recent llama.cpp Gemma 4 support."
        ),
        active_parameter_count_b=3.8,
        thinking_default=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="LFM3-1.7B-Q4_K_M",
        display_name="LFM3 1.7B (Q4_K_M, edge/agentic)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="LFM3-1.7B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/LiquidAI/LFM3-1.7B-GGUF/resolve/main/LFM3-1.7B-Q4_K_M.gguf"
                ),
                sha256="3793e1e6e2266919d6e015287221b41100175a98eddaba92e111aed3b05c93c4",
                size_bytes=1099627808,
            )
        ],
        family="lfm3",
        parameter_size="1.7B",
        quantization="Q4_K_M",
        context_length=262144,
        min_ram_mb=1536.0,
        min_vram_mb=0.0,
        hardware_tier="cpu",
        repo_id="LiquidAI/LFM3-1.7B-GGUF",
        license="LFM Open License v1.0",
        description=(
            "Speed-first edge/agentic option: tri-hybrid architecture, 256K context, about 1 GB at 4-bit. Opt-in license (LFM Open License v1.0); not for knowledge-heavy tasks without RAG."
        ),
        active_parameter_count_b=1.73,
        thinking_default=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="Muse-Glimmer-1.5-30B-Q4_K",
        display_name="Muse Glimmer 1.5 30B (INT4-Q4_K, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf",
                url=(
                    "https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B-GGUF/resolve/main/Muse-Glimmer-1.5-30B-INT4-Q4_K.gguf"
                ),
                sha256="ded20b3bb3e98b9872a53e6e4c59b4b2e4c77d793c9559ac5c534d415addeb91",
                size_bytes=15686273440,
            )
        ],
        family="muse-glimmer",
        parameter_size="30B",
        quantization="INT4-Q4_K",
        context_length=1048576,
        min_ram_mb=24576.0,
        min_vram_mb=18432.0,
        hardware_tier="high_gpu",
        repo_id="meta-models/Muse-Glimmer-1.5-30B-GGUF",
        license="Apache-2.0",
        description=(
            "High-tier dense model (29.6B) from Meta 2026: 1M+ context, agentic/coding focus, tool use; text-only Q4_K GGUF (vision projector is a separate mmproj file). Requires a recent llama.cpp build with muse-glimmer support."
        ),
        active_parameter_count_b=29.6,
        thinking_default=True,
        source="huggingface",
    ),
    CatalogEntry(
        id="Inkling-2-Mini-UD-Q4_K_M",
        display_name="Inkling 2 Mini (UD-Q4_K_M, high-tier)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Inkling-2-Mini-UD-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Inkling-2-Mini-GGUF/resolve/main/Inkling-2-Mini-UD-Q4_K_M.gguf"
                ),
                sha256="78fcedcf93c5d1bfe83e225513b71392bb52259be0eaa5f8899c856a2e5834ae",
                size_bytes=16610544608,
            )
        ],
        family="inkling2",
        parameter_size="26.4B (3.4B active)",
        quantization="UD-Q4_K_M",
        context_length=1048576,
        min_ram_mb=24576.0,
        min_vram_mb=24576.0,
        hardware_tier="high_gpu",
        repo_id="unsloth/Inkling-2-Mini-GGUF",
        license="Apache-2.0",
        description=(
            "High-tier practical Inkling 2: 26.4B looped MoE, 3.4B active (5.4B effective over 3 passes), 1M context, strong agentic/coding benchmarks. 32GB+ VRAM recommended; reasoning cannot be fully disabled, so cap output tokens. Text-only GGUF; requires a recent llama.cpp build with Inkling 2 support."
        ),
        active_parameter_count_b=5.4,
        thinking_default=True,
        source="huggingface",
    ),
    # ------------------------------------------------------------------
    # Tiered worker catalog (verified against the Hugging Face API:
    # file sizes + LFS SHA-256 read from repo metadata, links checked by
    # ``scripts/verify_model_links.py``). Official publisher repos preferred;
    # bartowski/unsloth mirrors used only where the official GGUF is gated
    # or split-sharded. Tiers: cpu = tiny/low-RAM, low_gpu = small laptop,
    # medium_gpu = 16 GB / modest GPU, high_gpu = 32 GB+ / strong GPU.
    # ------------------------------------------------------------------
    CatalogEntry(
        id="Qwen2.5-0.5B-Instruct-q4_k_m",
        display_name="Qwen 2.5 0.5B Instruct (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="qwen2.5-0.5b-instruct-q4_k_m.gguf",
                url=(
                    "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/"
                    "resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf"
                ),
                sha256="74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
                size_bytes=491400032,
            )
        ],
        family="qwen2",
        parameter_size="0.5B",
        quantization="Q4_K_M",
        context_length=8192,
        min_ram_mb=1024.0,
        hardware_tier="cpu",
        repo_id="Qwen/Qwen2.5-0.5B-Instruct-GGUF",
        license="Apache-2.0",
        description="Official Qwen GGUF, tiny CPU tier (~2 GB RAM). Fastest installs.",
        source="huggingface",
        ollama_tag="qwen2.5:0.5b",
    ),
    CatalogEntry(
        id="Qwen2.5-1.5B-Instruct-q4_k_m",
        display_name="Qwen 2.5 1.5B Instruct (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="qwen2.5-1.5b-instruct-q4_k_m.gguf",
                url=(
                    "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/"
                    "resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf"
                ),
                sha256="6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e",
                size_bytes=1117320736,
            )
        ],
        family="qwen2",
        parameter_size="1.5B",
        quantization="Q4_K_M",
        context_length=32768,
        min_ram_mb=2048.0,
        hardware_tier="cpu",
        repo_id="Qwen/Qwen2.5-1.5B-Instruct-GGUF",
        license="Apache-2.0",
        description="Official Qwen GGUF, small CPU tier (~4 GB RAM). Best quality per GB.",
        source="huggingface",
        ollama_tag="qwen2.5:1.5b",
    ),
    CatalogEntry(
        id="SmolLM2-1.7B-Instruct-q4_k_m",
        display_name="SmolLM2 1.7B Instruct (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="smollm2-1.7b-instruct-q4_k_m.gguf",
                url=(
                    "https://huggingface.co/HuggingFaceTB/SmolLM2-1.7B-Instruct-GGUF/"
                    "resolve/main/smollm2-1.7b-instruct-q4_k_m.gguf"
                ),
                sha256="decd2598bc2c8ed08c19adc3c8fdd461ee19ed5708679d1c54ef54a5a30d4f33",
                size_bytes=1055609536,
            )
        ],
        family="smollm2",
        parameter_size="1.7B",
        quantization="Q4_K_M",
        context_length=8192,
        min_ram_mb=2048.0,
        hardware_tier="cpu",
        repo_id="HuggingFaceTB/SmolLM2-1.7B-Instruct-GGUF",
        license="Apache-2.0",
        description="Official Hugging Face SmolLM2 GGUF, tiny CPU tier.",
        source="huggingface",
        ollama_tag="smollm2:1.7b",
    ),
    CatalogEntry(
        id="Llama-3.2-3B-Instruct-Q4_K_M",
        display_name="Llama 3.2 3B Instruct (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Llama-3.2-3B-Instruct-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/bartowski/Llama-3.2-3B-Instruct-GGUF/"
                    "resolve/main/Llama-3.2-3B-Instruct-Q4_K_M.gguf"
                ),
                sha256="6c1a2b41161032677be168d354123594c0e6e67d2b9227c84f296ad037c728ff",
                size_bytes=2019377696,
            )
        ],
        family="llama",
        parameter_size="3B",
        quantization="Q4_K_M",
        context_length=131072,
        min_ram_mb=4096.0,
        hardware_tier="low_gpu",
        repo_id="bartowski/Llama-3.2-3B-Instruct-GGUF",
        license="Llama 3.2 Community License",
        description=(
            "Small-laptop tier (~4-8 GB RAM). Official Meta GGUF repo is gated, so "
            "this verified bartowski mirror is used; Llama license terms still apply."
        ),
        source="huggingface",
        ollama_tag="llama3.2:3b",
    ),
    CatalogEntry(
        id="Qwen2.5-7B-Instruct-Q4_K_M",
        display_name="Qwen 2.5 7B Instruct (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen2.5-7B-Instruct-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/bartowski/Qwen2.5-7B-Instruct-GGUF/"
                    "resolve/main/Qwen2.5-7B-Instruct-Q4_K_M.gguf"
                ),
                sha256="65b8fcd92af6b4fefa935c625d1ac27ea29dcb6ee14589c55a8f115ceaaa1423",
                size_bytes=4683074240,
            )
        ],
        family="qwen2",
        parameter_size="7B",
        quantization="Q4_K_M",
        context_length=32768,
        min_ram_mb=6144.0,
        min_vram_mb=6000.0,
        hardware_tier="medium_gpu",
        repo_id="bartowski/Qwen2.5-7B-Instruct-GGUF",
        license="Apache-2.0",
        description=(
            "Mid tier default (~16 GB RAM / 6-8 GB VRAM). Single-file mirror; the "
            "official Qwen GGUF is split into shards."
        ),
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen3-8B-Q4_K_M",
        display_name="Qwen3 8B (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3-8B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/Qwen/Qwen3-8B-GGUF/"
                    "resolve/main/Qwen3-8B-Q4_K_M.gguf"
                ),
                sha256="d98cdcbd03e17ce47681435b5150e34c1417f50b5c0019dd560e4882c5745785",
                size_bytes=5027783488,
            )
        ],
        family="qwen3",
        parameter_size="8B",
        quantization="Q4_K_M",
        context_length=40960,
        min_ram_mb=7168.0,
        min_vram_mb=8000.0,
        hardware_tier="medium_gpu",
        repo_id="Qwen/Qwen3-8B-GGUF",
        license="Apache-2.0",
        description="Mid tier, official Qwen3 GGUF. Hybrid thinking model; workers run it non-thinking.",
        source="huggingface",
    ),
    CatalogEntry(
        id="Llama-3.1-8B-Instruct-Q4_K_M",
        display_name="Llama 3.1 8B Instruct (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Llama-3.1-8B-Instruct-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/unsloth/Llama-3.1-8B-Instruct-GGUF/"
                    "resolve/main/Llama-3.1-8B-Instruct-Q4_K_M.gguf"
                ),
                sha256="b3bdbf23b47d7e6bb791c99b206deb169cd5a96362a9e3399028df2faacdc506",
                size_bytes=4920739200,
            )
        ],
        family="llama",
        parameter_size="8B",
        quantization="Q4_K_M",
        context_length=131072,
        min_ram_mb=7168.0,
        min_vram_mb=8000.0,
        hardware_tier="medium_gpu",
        repo_id="unsloth/Llama-3.1-8B-Instruct-GGUF",
        license="Llama 3.1 Community License",
        description=(
            "Mid tier (~16 GB RAM / 8 GB VRAM). Official Meta GGUF repo is gated, so "
            "this verified unsloth mirror is used; Llama license terms still apply."
        ),
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen2.5-14B-Instruct-Q4_K_M",
        display_name="Qwen 2.5 14B Instruct (Q4_K_M)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen2.5-14B-Instruct-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/bartowski/Qwen2.5-14B-Instruct-GGUF/"
                    "resolve/main/Qwen2.5-14B-Instruct-Q4_K_M.gguf"
                ),
                sha256="e47ad95dad6ff848b431053b375adb5d39321290ea2c638682577dafca87c008",
                size_bytes=8988110976,
            )
        ],
        family="qwen2",
        parameter_size="14B",
        quantization="Q4_K_M",
        context_length=32768,
        min_ram_mb=12288.0,
        min_vram_mb=12000.0,
        hardware_tier="high_gpu",
        repo_id="bartowski/Qwen2.5-14B-Instruct-GGUF",
        license="Apache-2.0",
        description="Large tier (~32 GB RAM / 12 GB+ VRAM). Single-file mirror of the official weights.",
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen3-32B-Q4_K_M",
        display_name="Qwen3 32B (Q4_K_M, official)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen3-32B-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/Qwen/Qwen3-32B-GGUF/"
                    "resolve/main/Qwen3-32B-Q4_K_M.gguf"
                ),
                sha256="efd971561896866f0e910cce52761ca77b1b138090c7f15fe284676d57d1f689",
                size_bytes=19762149024,
            )
        ],
        family="qwen3",
        parameter_size="32B",
        quantization="Q4_K_M",
        context_length=40960,
        min_ram_mb=24576.0,
        min_vram_mb=24000.0,
        hardware_tier="high_gpu",
        repo_id="Qwen/Qwen3-32B-GGUF",
        license="Apache-2.0",
        description="High tier, official Qwen3 GGUF. Needs ~24 GB VRAM for full offload; CPU-only is impractical.",
        source="huggingface",
    ),
    CatalogEntry(
        id="Qwen2.5-VL-7B-Instruct-Q4_K_M",
        display_name="Qwen 2.5 VL 7B Instruct (Q4_K_M + vision projector)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/ggml-org/Qwen2.5-VL-7B-Instruct-GGUF/"
                    "resolve/main/Qwen2.5-VL-7B-Instruct-Q4_K_M.gguf"
                ),
                sha256="9258bf05b12686d097ff3b6b18d968ab393649780aa2b3cd67fec43d50554392",
                size_bytes=4683072032,
            ),
            ModelFile(
                filename="mmproj-Qwen2.5-VL-7B-Instruct-Q8_0.gguf",
                url=(
                    "https://huggingface.co/ggml-org/Qwen2.5-VL-7B-Instruct-GGUF/"
                    "resolve/main/mmproj-Qwen2.5-VL-7B-Instruct-Q8_0.gguf"
                ),
                sha256="2ddb555391bae966e412deab9e07b58afa18bcc06930ba0f1c78a3695ab9e506",
                size_bytes=853119712,
                role="mmproj",
            ),
        ],
        family="qwen2vl",
        parameter_size="7B",
        quantization="Q4_K_M",
        context_length=32768,
        min_ram_mb=8192.0,
        min_vram_mb=8000.0,
        hardware_tier="medium_gpu",
        multimodal=True,
        repo_id="ggml-org/Qwen2.5-VL-7B-Instruct-GGUF",
        license="Apache-2.0",
        description=(
            "Vision-language mid tier. The Q8_0 projector downloads with the model. "
            "Requires a recent llama.cpp build with multimodal (mtmd) support."
        ),
        source="huggingface",
    ),
    CatalogEntry(
        id="nomic-embed-text-v1.5-Q4_K_M",
        display_name="Nomic Embed Text v1.5 (Q4_K_M, embeddings)",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="nomic-embed-text-v1.5.Q4_K_M.gguf",
                url=(
                    "https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/"
                    "resolve/main/nomic-embed-text-v1.5.Q4_K_M.gguf"
                ),
                sha256="d4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac",
                size_bytes=84106624,
            )
        ],
        family="nomic-bert",
        parameter_size="0.14B",
        quantization="Q4_K_M",
        context_length=2048,
        min_ram_mb=512.0,
        hardware_tier="cpu",
        repo_id="nomic-ai/nomic-embed-text-v1.5-GGUF",
        license="Apache-2.0",
        description="Embedding model (not chat). Tiny CPU tier; requires llama.cpp --embedding mode.",
        source="huggingface",
    ),
    CatalogEntry(
        id="faster-whisper-small",
        display_name="Faster-Whisper Small (STT)",
        runtime="faster_whisper",
        files=[
            ModelFile(
                filename="model.bin",
                url="https://huggingface.co/Systran/faster-whisper-small/resolve/main/model.bin",
                sha256="3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671",
                size_bytes=483546902,
                role="model",
            ),
            ModelFile(
                filename="config.json",
                url="https://huggingface.co/Systran/faster-whisper-small/resolve/main/config.json",
                sha256="b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828",
                size_bytes=2370,
                role="config",
            ),
            ModelFile(
                filename="tokenizer.json",
                url="https://huggingface.co/Systran/faster-whisper-small/resolve/main/tokenizer.json",
                sha256="fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab",
                size_bytes=2203239,
                role="tokenizer",
            ),
            ModelFile(
                filename="vocabulary.txt",
                url="https://huggingface.co/Systran/faster-whisper-small/resolve/main/vocabulary.txt",
                sha256="34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913",
                size_bytes=459861,
                role="vocab",
            ),
        ],
        family="whisper",
        parameter_size="244M",
        quantization="int8",
        context_length=0,
        min_ram_mb=1024.0,
        hardware_tier="cpu",
        repo_id="Systran/faster-whisper-small",
        license="MIT",
        description="Speech-to-text model for RACoN voice chat (CTranslate2 CPU int8).",
        source="huggingface",
    ),
    CatalogEntry(
        id="neutts-mini-1",
        display_name="NeuTTS Mini 1 (TTS)",
        runtime="neutts",
        files=[
            ModelFile(
                filename="neutts-backbone-q8_0.gguf",
                url="https://huggingface.co/neuphonic/neutts-mini-1/resolve/main/neutts-backbone-q8_0.gguf",
                size_bytes=54083840,
                role="model",
            ),
            ModelFile(
                filename="neutts-decoder-q8_0.gguf",
                url="https://huggingface.co/neuphonic/neutts-mini-1/resolve/main/neutts-decoder-q8_0.gguf",
                size_bytes=24452704,
                role="model",
            ),
            ModelFile(
                filename="config.json",
                url="https://huggingface.co/neuphonic/neutts-mini-1/resolve/main/config.json",
                size_bytes=209,
                role="config",
            ),
        ],
        family="neutts",
        parameter_size="37M",
        quantization="Q8_0",
        context_length=0,
        min_ram_mb=512.0,
        hardware_tier="cpu",
        requires_auth=True,
        repo_id="neuphonic/neutts-mini-1",
        license="NeuTTS Open License 1.1",
        description=(
            "On-device text-to-speech model for RACoN voice chat. Gated on Hugging Face: "
            "accept the license and set HF_TOKEN before downloading."
        ),
        source="huggingface",
    ),
]

#: Ollama models the model hub can pull. Tags are the published Ollama names, which the
#: daemon resolves itself — RACoN never downloads a blob directly for these.
BUILTIN_OLLAMA_TAGS: list[tuple[str, str]] = [
    ("qwen2.5:0.5b", "Qwen 2.5 0.5B"),
    ("qwen2.5:1.5b", "Qwen 2.5 1.5B"),
    ("llama3.2:1b", "Llama 3.2 1B"),
    ("smollm2:360m", "SmolLM2 360M"),
]


def ollama_entries() -> list[CatalogEntry]:
    """Catalog entries backed by an Ollama pull."""
    entries: list[CatalogEntry] = []
    for tag, name in BUILTIN_OLLAMA_TAGS:
        entries.append(
            CatalogEntry(
                id=f"ollama:{tag}",
                display_name=name,
                runtime="ollama",
                family="",
                parameter_size="",
                quantization="",
                description=f"Pull '{tag}' through the local Ollama daemon.",
                source="ollama",
                ollama_tag=tag,
            )
        )
    return entries


def load_operator_catalog(path: Path) -> list[CatalogEntry]:
    """Load an operator-supplied JSON catalog.

    Format is a JSON array of entries with the same field names as :class:`CatalogEntry`.
    Invalid entries are skipped with a warning; a broken file never blocks start-up.
    """
    if not path.exists():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning("Ignoring invalid model catalog %s: %s", path, exc)
        return []

    if isinstance(raw, dict):
        raw = raw.get("models", [])

    entries: list[CatalogEntry] = []
    for item in raw or []:
        if not isinstance(item, dict) or not item.get("id") or not item.get("runtime"):
            logger.warning("Skipping malformed catalog entry: %r", item)
            continue
        files = [
            ModelFile(
                filename=str(f.get("filename", "")),
                url=f.get("url"),
                sha256=f.get("sha256"),
                size_bytes=f.get("size_bytes"),
                role=str(f.get("role", "model")),
            )
            for f in item.get("files", [])
            if isinstance(f, dict) and f.get("filename")
        ]
        tier = str(item.get("hardware_tier", "cpu"))
        entries.append(
            CatalogEntry(
                id=str(item["id"]),
                display_name=str(item.get("display_name") or item["id"]),
                runtime=str(item["runtime"]),
                files=files,
                family=str(item.get("family", "")),
                parameter_size=str(item.get("parameter_size", "")),
                quantization=str(item.get("quantization", "")),
                context_length=int(item.get("context_length", 4096) or 4096),
                min_ram_mb=item.get("min_ram_mb"),
                min_vram_mb=item.get("min_vram_mb"),
                hardware_tier=tier if tier in HARDWARE_TIERS else "cpu",
                multimodal=bool(item.get("multimodal", False)),
                requires_auth=bool(item.get("requires_auth", False)),
                repo_id=item.get("repo_id"),
                revision=str(item.get("revision", "main") or "main"),
                license=str(item.get("license", "")),
                description=str(item.get("description", "")),
                source="operator",
                ollama_tag=item.get("ollama_tag"),
            )
        )
    return entries


def build_catalog(operator_path: Optional[Path] = None) -> list[CatalogEntry]:
    """Return the merged catalog: built-ins, Ollama tags, then operator additions."""
    entries = list(BUILTIN_MODELS) + ollama_entries()
    if operator_path is not None:
        entries.extend(load_operator_catalog(operator_path))
    return entries


def find_entry(entries: list[CatalogEntry], model_id: str) -> Optional[CatalogEntry]:
    """Look an entry up by id, or by Ollama tag as a convenience.

    A tag lookup prefers the entry that is actually pulled through Ollama: GGUF catalog
    entries carry the equivalent tag only so the runtime can translate a filename, and
    returning one of those here would make ``/models/pull`` download a GGUF instead of
    pulling the tag.
    """
    for entry in entries:
        if entry.id == model_id:
            return entry
    for entry in entries:
        if entry.ollama_tag == model_id and entry.runtime == "ollama":
            return entry
    for entry in entries:
        if entry.ollama_tag == model_id:
            return entry
    return None


def ollama_tag_for(model_id: str) -> Optional[str]:
    """Return the Ollama tag equivalent to a GGUF/catalog model id, if one is known.

    RACoN model ids come from GGUF filenames (``Qwen2.5-0.5B-Instruct-Q4_K_M``) while
    Ollama only accepts published tags (``qwen2.5:0.5b``). Passing the filename straight
    through produced honest but confusing ``404 model_not_found`` errors, so callers that
    are about to talk to Ollama translate known ids first.
    """
    text = (model_id or "").strip()
    if not text:
        return None
    prefix = "ollama:"
    if text.lower().startswith(prefix):
        return text[len(prefix):]
    lowered = text.lower()
    for entry in BUILTIN_MODELS:
        if not entry.ollama_tag:
            continue
        candidates = {entry.id.lower()}
        candidates.update(item.filename.lower() for item in entry.files)
        candidates.update(
            item.filename.rsplit(".", 1)[0].lower() for item in entry.files
        )
        if lowered in candidates:
            return entry.ollama_tag
    return None
