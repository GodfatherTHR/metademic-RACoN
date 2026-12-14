"""Free-capacity scoring shared by every scheduler path.

``idle_pct`` is the average of the free percentages that are actually measurable:

* CPU idle = ``100 - cpu_utilization_pct``
* RAM free = ``ram_available_mb / ram_total_mb * 100``
* GPU free = the average of GPU utilization headroom and VRAM headroom when both are
  reported, otherwise whichever one is available

Missing measurements are ignored, never treated as zero. A node with only CPU and RAM
telemetry is scored on those two signals; a node with no telemetry has ``idle_pct=None``
and is listed in ``unmeasured``. This keeps every scheduler honest about what it knows.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Optional


def _number(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _pct(value: Optional[float]) -> Optional[float]:
    if value is None:
        return None
    return max(0.0, min(100.0, float(value)))


def _mean(values: list[float]) -> Optional[float]:
    if not values:
        return None
    return sum(values) / len(values)


@dataclass(frozen=True)
class CapacitySnapshot:
    """Measured free capacity for one node at one point in time."""

    idle_pct: Optional[float]
    cpu_free_pct: Optional[float]
    ram_free_pct: Optional[float]
    gpu_free_pct: Optional[float]
    unmeasured: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return {
            "idle_pct": round(self.idle_pct, 1) if self.idle_pct is not None else None,
            "cpu_free_pct": (
                round(self.cpu_free_pct, 1) if self.cpu_free_pct is not None else None
            ),
            "ram_free_pct": (
                round(self.ram_free_pct, 1) if self.ram_free_pct is not None else None
            ),
            "gpu_free_pct": (
                round(self.gpu_free_pct, 1) if self.gpu_free_pct is not None else None
            ),
            "unmeasured": list(self.unmeasured),
        }


def cpu_free_pct(utilization_pct: Optional[float]) -> Optional[float]:
    utilization = _pct(_number(utilization_pct))
    if utilization is None:
        return None
    return 100.0 - utilization


def ram_free_pct(
    available_mb: Optional[float], total_mb: Optional[float]
) -> Optional[float]:
    available = _number(available_mb)
    total = _number(total_mb)
    if available is None or total is None or total <= 0.0:
        return None
    return _pct((max(0.0, available) / total) * 100.0)


def gpu_free_pct(
    *,
    utilization_pct: Optional[float] = None,
    vram_free_mb: Optional[float] = None,
    vram_total_mb: Optional[float] = None,
    vram_used_mb: Optional[float] = None,
) -> Optional[float]:
    signals: list[float] = []

    utilization = _pct(_number(utilization_pct))
    if utilization is not None:
        signals.append(100.0 - utilization)

    free = _number(vram_free_mb)
    total = _number(vram_total_mb)
    used = _number(vram_used_mb)
    if free is None and total is not None and used is not None:
        free = max(0.0, total - used)
    if free is not None and total is not None and total > 0.0:
        signals.append(_pct((max(0.0, free) / total) * 100.0))

    return _mean(signals)


def capacity_snapshot(
    *,
    cpu_util_pct: Optional[float] = None,
    ram_available_mb: Optional[float] = None,
    ram_total_mb: Optional[float] = None,
    gpu_util_pct: Optional[float] = None,
    gpu_vram_free_mb: Optional[float] = None,
    gpu_vram_total_mb: Optional[float] = None,
    gpu_vram_used_mb: Optional[float] = None,
) -> CapacitySnapshot:
    """Compute the average free percentage from the signals that are present."""
    cpu = cpu_free_pct(cpu_util_pct)
    ram = ram_free_pct(ram_available_mb, ram_total_mb)
    gpu = gpu_free_pct(
        utilization_pct=gpu_util_pct,
        vram_free_mb=gpu_vram_free_mb,
        vram_total_mb=gpu_vram_total_mb,
        vram_used_mb=gpu_vram_used_mb,
    )

    components = (("cpu", cpu), ("ram", ram), ("gpu", gpu))
    available = [value for _, value in components if value is not None]
    unmeasured = tuple(name for name, value in components if value is None)
    idle = _mean(available)

    return CapacitySnapshot(
        idle_pct=round(idle, 2) if idle is not None else None,
        cpu_free_pct=round(cpu, 2) if cpu is not None else None,
        ram_free_pct=round(ram, 2) if ram is not None else None,
        gpu_free_pct=round(gpu, 2) if gpu is not None else None,
        unmeasured=unmeasured,
    )


def _get(source: Any, key: str, default: Any = None) -> Any:
    if source is None:
        return default
    if isinstance(source, Mapping):
        return source.get(key, default)
    return getattr(source, key, default)


def node_capacity(node: Any) -> CapacitySnapshot:
    """Build a snapshot from a coordinator ``NodeRecord``, admin dict, or test double."""
    caps = _get(node, "capabilities")
    ram_available = _number(_get(node, "ram_available_mb"))
    if ram_available is None:
        ram_available = _number(_get(caps, "ram_available_mb"))
    return capacity_snapshot(
        cpu_util_pct=_get(node, "cpu_util_pct"),
        ram_available_mb=ram_available,
        ram_total_mb=_get(caps, "ram_total_mb"),
        gpu_util_pct=_get(node, "gpu_util_pct"),
        gpu_vram_free_mb=_get(node, "gpu_vram_free_mb"),
        gpu_vram_total_mb=_get(caps, "gpu_vram_mb"),
    )


def telemetry_capacity(worker: Any) -> CapacitySnapshot:
    """Build a snapshot from an orchestration ``WorkerTelemetry``."""
    return capacity_snapshot(
        cpu_util_pct=_get(worker, "workload_pct"),
        ram_available_mb=_get(worker, "ram_available_mb"),
        ram_total_mb=_get(worker, "ram_total_mb"),
        gpu_util_pct=_get(worker, "gpu_util_pct"),
        gpu_vram_free_mb=_get(worker, "gpu_vram_free_mb"),
        gpu_vram_total_mb=_get(worker, "gpu_vram_mb"),
    )


def capacity_context(
    workers: list[Any],
    *,
    preferred_model: str = "",
    max_workers: int = 12,
) -> dict[str, Any]:
    """Compact live-capacity block handed to the deterministic planner.

    Only the first ``max_workers`` entries are included so the planner prompt stays
    bounded. Every value comes from the coordinator's own registry; none of it is model
    output.
    """
    wanted = (preferred_model or "").strip().lower()
    selected = list(workers)[: max(0, int(max_workers))]
    entries: list[dict[str, Any]] = []
    idle_values: list[float] = []
    free_ram: list[float] = []
    total_slots = 0
    warm_nodes = 0

    for worker in selected:
        capacity = telemetry_capacity(worker)
        models = [str(item) for item in (_get(worker, "models") or []) if item][:8]
        loaded = [
            str(item) for item in (_get(worker, "loaded_models") or []) if item
        ][:8]
        loaded_lower = {item.lower() for item in loaded}
        slots = max(1, int(_get(worker, "slots", 1) or 1))
        active = max(0, int(_get(worker, "active_tasks", 0) or 0))
        warm = bool(wanted and wanted in loaded_lower)
        if warm:
            warm_nodes += 1
        total_slots += slots
        if capacity.idle_pct is not None:
            idle_values.append(float(capacity.idle_pct))
        ram = _number(_get(worker, "ram_available_mb"))
        if ram is not None:
            free_ram.append(float(ram))
        entries.append(
            {
                "worker_id": str(_get(worker, "worker_id", "")),
                "origin": str(_get(worker, "origin", "")),
                "idle_pct": (
                    round(capacity.idle_pct, 1)
                    if capacity.idle_pct is not None
                    else None
                ),
                "active_tasks": active,
                "slots": slots,
                "models": models,
                "loaded_models": loaded,
                "warm": warm,
            }
        )

    total = len(list(workers))
    return {
        "online_nodes": total,
        "measured_nodes": len(idle_values),
        "unmeasured_nodes": max(0, total - len(idle_values)),
        "total_slots": total_slots,
        "average_idle_pct": (
            round(sum(idle_values) / len(idle_values), 1) if idle_values else None
        ),
        "total_free_ram_mb": round(sum(free_ram), 0) if free_ram else None,
        "warm_nodes": warm_nodes,
        "preferred_model": preferred_model or None,
        "workers": entries,
    }
