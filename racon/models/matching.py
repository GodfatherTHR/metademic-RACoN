"""Match catalog models to measured worker hardware.

The tiers are deliberately coarse. They describe the VRAM needed for a useful GPU
offload; a model can still run on CPU when its RAM requirement fits. Nothing here
invents a measurement: missing telemetry yields ``fits: null`` or a documented fallback.
"""
from __future__ import annotations

from typing import Any, Iterable, Optional

from racon.models.catalog import CatalogEntry, HARDWARE_TIERS

_TIER_RANK = {name: rank for rank, name in enumerate(HARDWARE_TIERS)}


def tier_for_hardware(
    ram_available_mb: Optional[float],
    vram_total_mb: Optional[float],
) -> str:
    """Classify a worker from its measured VRAM.

    RAM is not used to pick a tier; it is used by :func:`entry_fit` to check whether a
    model can run at all. A machine without a measured GPU is a CPU worker.
    """
    vram = float(vram_total_mb or 0.0)
    if vram >= 24000.0:
        return "high_gpu"
    if vram >= 8000.0:
        return "medium_gpu"
    if vram >= 4000.0:
        return "low_gpu"
    return "cpu"


def recommended_tier(
    ram_available_mb: Optional[float],
    vram_total_mb: Optional[float],
) -> str:
    """Worker-facing tier: VRAM decides GPU tiers, RAM decides CPU suitability.

    ``tier_for_hardware`` stays VRAM-only (scheduler placement semantics).
    For telling a worker owner which catalog tier to install, a big-RAM CPU
    machine should be offered low/medium models by RAM size even without a
    measured GPU, while a small-RAM GPU machine must not be offered models
    its RAM cannot hold.
    """
    gpu_tier = tier_for_hardware(ram_available_mb, vram_total_mb)
    gpu_rank = _TIER_RANK[gpu_tier]
    ram = float(ram_available_mb or 0.0)
    if gpu_tier == "cpu":
        if ram >= 24576.0:
            return "medium_gpu"
        if ram >= 8192.0:
            return "low_gpu"
        return "cpu"
    # GPU present: never recommend a tier needing more RAM than measured.
    if gpu_tier == "high_gpu" and ram and ram < 16384.0:
        return "medium_gpu"
    if gpu_tier == "medium_gpu" and ram and ram < 8192.0:
        return "low_gpu"
    if gpu_tier == "low_gpu" and ram and ram < 4096.0:
        return "cpu"
    return gpu_tier


def entry_fit(
    entry: CatalogEntry,
    ram_available_mb: Optional[float],
    vram_total_mb: Optional[float],
    *,
    headroom: float = 0.9,
) -> dict[str, Any]:
    """Return whether one model fits a worker and why.

    ``fits`` is ``False`` only when a measured resource is below the declared need.
    ``None`` means a required measurement is unavailable. ``gpu_accelerated`` reports
    whether full GPU offload fits within the measured VRAM; ``None`` when VRAM is unknown.
    """
    reasons: list[str] = []
    fits: Optional[bool] = True
    gpu_accelerated: Optional[bool] = None

    if entry.min_vram_mb is not None:
        if vram_total_mb is None:
            reasons.append("GPU VRAM not reported")
        else:
            budget = float(vram_total_mb) * headroom
            gpu_accelerated = budget >= entry.min_vram_mb
            if gpu_accelerated:
                reasons.append(
                    f"full GPU offload: {entry.min_vram_mb:.0f} MB VRAM needed, "
                    f"{float(vram_total_mb):.0f} MB measured"
                )
            else:
                reasons.append(
                    f"no full GPU offload: {entry.min_vram_mb:.0f} MB VRAM needed, "
                    f"{float(vram_total_mb):.0f} MB measured; CPU/RAM path required"
                )

    if entry.min_ram_mb is not None:
        if ram_available_mb is None:
            fits = None
            reasons.append("available RAM not measured")
        else:
            budget = float(ram_available_mb) * headroom
            if budget < entry.min_ram_mb:
                fits = False
                reasons.append(
                    f"needs {entry.min_ram_mb:.0f} MB RAM, "
                    f"{float(ram_available_mb):.0f} MB available"
                )
            else:
                reasons.append(
                    f"fits RAM: {entry.min_ram_mb:.0f} MB needed, "
                    f"{float(ram_available_mb):.0f} MB available"
                )

    return {
        "fits": fits,
        "gpu_accelerated": gpu_accelerated,
        "reason": "; ".join(reasons) if reasons else "no declared hardware requirement",
    }


def _tier_affinity(entry_tier: str, hardware_tier: str) -> int:
    """Prefer the model tier designed for this hardware, then smaller fallbacks."""
    entry_rank = _TIER_RANK.get(entry_tier, 0)
    hardware_rank = _TIER_RANK.get(hardware_tier, 0)
    if hardware_tier == "cpu":
        return entry_rank
    if entry_rank > hardware_rank:
        return (entry_rank - hardware_rank) * 2
    return hardware_rank - entry_rank


def suggest_models(
    entries: Iterable[CatalogEntry],
    ram_available_mb: Optional[float],
    vram_total_mb: Optional[float],
    *,
    limit: int = 5,
    headroom: float = 0.9,
) -> list[dict[str, Any]]:
    """Return the best downloadable models for one worker, best first."""
    hardware_tier = recommended_tier(ram_available_mb, vram_total_mb)
    candidates: list[dict[str, Any]] = []

    for entry in entries:
        if entry.runtime not in ("llama_cpp", "ollama"):
            continue
        if not entry.download_url:
            continue
        if entry.hardware_tier not in _TIER_RANK:
            continue
        fit = entry_fit(entry, ram_available_mb, vram_total_mb, headroom=headroom)
        if fit["fits"] is False:
            continue
        candidates.append(
            {
                **entry.to_dict(),
                "hardware_tier": entry.hardware_tier,
                "fit": fit,
                "_affinity": _tier_affinity(entry.hardware_tier, hardware_tier),
            }
        )

    candidates.sort(
        key=lambda item: (
            item["fit"]["fits"] is not True,
            item["_affinity"],
            item["fit"]["gpu_accelerated"] is not True,
            not bool(item.get("preferred")),
            -(item.get("total_size_bytes") or 0),
        )
    )
    for item in candidates:
        item.pop("_affinity", None)
    return candidates[: max(0, int(limit))]
