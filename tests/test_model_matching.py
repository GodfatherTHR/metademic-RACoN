"""Hardware-tier matching for model suggestions and worker placement."""
from __future__ import annotations

from racon.models.catalog import CatalogEntry, ModelFile, build_catalog
from racon.models.matching import entry_fit, recommended_tier, suggest_models, tier_for_hardware


def test_tier_boundaries_use_measured_vram_only():
    assert tier_for_hardware(32768, None) == "cpu"
    assert tier_for_hardware(32768, 0) == "cpu"
    assert tier_for_hardware(32768, 3999) == "cpu"
    assert tier_for_hardware(32768, 4000) == "low_gpu"
    assert tier_for_hardware(32768, 7999) == "low_gpu"
    assert tier_for_hardware(32768, 8000) == "medium_gpu"
    assert tier_for_hardware(32768, 23999) == "medium_gpu"
    assert tier_for_hardware(65536, 24000) == "high_gpu"


def test_entry_fit_reports_missing_measurements_instead_of_guessing():
    entry = CatalogEntry(
        id="x",
        display_name="X",
        runtime="llama_cpp",
        files=[ModelFile(filename="x.gguf", url="https://example.com/x.gguf")],
        min_ram_mb=8192,
        min_vram_mb=8192,
    )
    unknown = entry_fit(entry, None, None)
    assert unknown["fits"] is None
    assert unknown["gpu_accelerated"] is None
    assert "not measured" in unknown["reason"]

    too_small = entry_fit(entry, 4096, 4096)
    assert too_small["fits"] is False
    assert too_small["gpu_accelerated"] is False

    fits = entry_fit(entry, 16384, 16384)
    assert fits["fits"] is True
    assert fits["gpu_accelerated"] is True


def test_recommended_tier_uses_ram_for_cpu_workers():
    # tier_for_hardware stays VRAM-only (scheduler placement), while
    # recommended_tier tells a CPU worker owner which catalog tier fits.
    assert tier_for_hardware(32768, None) == "cpu"
    assert recommended_tier(32768, None) == "medium_gpu"
    assert recommended_tier(16384, None) == "low_gpu"
    assert recommended_tier(4096, None) == "cpu"
    # A GPU machine with little RAM must not be offered RAM-hungry tiers.
    assert recommended_tier(4096, 16384) == "low_gpu"
    assert recommended_tier(4096, 6000) == "low_gpu"
    assert recommended_tier(32768, 12288) == "medium_gpu"
    assert recommended_tier(65536, 32768) == "high_gpu"


def test_suggestions_prefer_the_tier_for_the_measured_hardware():
    entries = build_catalog()

    # 32 GB RAM, no measured GPU: RAM-aware suggestions may offer up to the
    # medium tier (CPU offload still runs), never high_gpu monsters first.
    cpu = suggest_models(entries, 32768, None, limit=4)
    assert cpu
    assert all(item["hardware_tier"] in ("cpu", "low_gpu", "medium_gpu") for item in cpu)
    assert cpu[0]["hardware_tier"] in ("medium_gpu", "low_gpu", "cpu")

    # Small RAM, no GPU: strictly cpu tier.
    tiny = suggest_models(entries, 4096, None, limit=4)
    assert tiny
    assert all(item["hardware_tier"] == "cpu" for item in tiny)

    medium = suggest_models(entries, 32768, 12288, limit=2)
    assert medium[0]["id"] == "Qwen3.5-9B-Q4_K_M"
    assert medium[0]["fit"]["gpu_accelerated"] is True

    high = suggest_models(entries, 65536, 32768, limit=2)
    assert high[0]["id"] == "Qwen3.5-35B-A3B-Q4_K_M"
    assert high[0]["hardware_tier"] == "high_gpu"

    low = suggest_models(entries, 16384, 6144, limit=2)
    assert low[0]["hardware_tier"] == "low_gpu"
    assert low[0]["hardware_tier"] == "low_gpu"
    assert low[0]["id"] in ("Qwen3.5-4B-Q4_K_M", "gemma-4-E4B-it-QAT-Q4_0", "LFM3-VL-2B-BF16")


def test_models_that_exceed_available_ram_are_not_suggested():
    entries = build_catalog()
    suggestions = suggest_models(entries, 2048, None, limit=20)
    ids = {item["id"] for item in suggestions}
    assert "Qwen3.8-27B-UD-Q4_K_M" not in ids
    assert "Qwen3.5-9B-Q4_K_M" not in ids
    assert "Qwen3.5-0.8B-Q4_K_M" in ids
