"""Worker snapshot and fastest-node selection for the agentic scheduler.

Only signals that are actually measured are scored. Until a worker has served a task, the
latency component uses a neutral prior and is listed as unmeasured; missing telemetry is
never turned into a fabricated number.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field
from typing import Any, Iterable, Optional

from backend.racon.network.catalog import is_advertisable_model, online_workers
from backend.racon.orchestration.capacity import (
    CapacitySnapshot,
    capacity_snapshot,
    telemetry_capacity,
)
from backend.racon.orchestration.local_worker import local_worker_telemetry
from backend.racon.orchestration.model_router import parse_parameter_count
from backend.racon.orchestration.selector import LOCAL_ORIGIN

#: Exponential moving average weight for new latency samples.
_ALPHA = 0.3


def _number(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


_STRONG_FAMILIES = (
    "qwen",
    "llama",
    "phi",
    "gemma",
    "mistral",
    "deepseek",
    "granite",
    "minimax",
)


def _model_rank(name: str) -> tuple[int, int, float, int, str]:
    """Prefer a capable small chat model, not the tiniest model on the node.

    A 135M completion model is faster but produces the kind of hallucinated report the
    merge stage then has to reject. Models below 0.5B are ranked last unless the node has
    nothing else; known instruction-tuned families win ties.
    """
    low = name.lower()
    try:
        count = parse_parameter_count(name)
    except Exception:
        count = None
    tiny = 1 if (count is not None and float(count) < 0.5) else 0
    known = 0 if any(family in low for family in _STRONG_FAMILIES) else 1
    charge = 999.0 if count is None else float(count)
    chat_bonus = 0 if ("instruct" in low or "chat" in low) else 1
    return (tiny, known, charge, chat_bonus, low)


def worker_models(node: Any) -> list[str]:
    models: list[str] = []
    for raw in getattr(node, "models", None) or []:
        name = str(raw).strip()
        if name and is_advertisable_model(name) and name not in models:
            models.append(name)
    return sorted(models, key=_model_rank)


class WorkerTelemetryStore:
    """Process-local EMA of observed latency and throughput per worker."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._claim_ms: dict[str, float] = {}
        self._ttft_ms: dict[str, float] = {}
        self._tps: dict[str, float] = {}

    def _update(self, table: dict[str, float], worker_id: str, value: float) -> None:
        if not worker_id or value <= 0:
            return
        with self._lock:
            previous = table.get(worker_id)
            table[worker_id] = value if previous is None else (
                (_ALPHA * value) + ((1.0 - _ALPHA) * previous)
            )

    def record_claim(self, worker_id: str, milliseconds: float) -> None:
        self._update(self._claim_ms, worker_id, float(milliseconds))

    def record_ttft(self, worker_id: str, milliseconds: float) -> None:
        self._update(self._ttft_ms, worker_id, float(milliseconds))

    def record_throughput(self, worker_id: str, tokens_per_second: float) -> None:
        self._update(self._tps, worker_id, float(tokens_per_second))

    def claim_ms(self, worker_id: str) -> Optional[float]:
        with self._lock:
            return self._claim_ms.get(worker_id)

    def ttft_ms(self, worker_id: str) -> Optional[float]:
        with self._lock:
            return self._ttft_ms.get(worker_id)

    def tokens_per_second(self, worker_id: str) -> Optional[float]:
        with self._lock:
            return self._tps.get(worker_id)

    def latency_ms(self, worker_id: str) -> Optional[float]:
        """Claim latency is the best available network signal; TTFT is the fallback."""
        claim = self.claim_ms(worker_id)
        if claim is not None:
            return claim
        return self.ttft_ms(worker_id)

    def reset(self) -> None:
        with self._lock:
            self._claim_ms.clear()
            self._ttft_ms.clear()
            self._tps.clear()


_TELEMETRY = WorkerTelemetryStore()


def get_worker_telemetry() -> WorkerTelemetryStore:
    return _TELEMETRY


@dataclass
class WorkerCandidate:
    node_id: str
    models: list[str]
    active_tasks: int
    cpu_pct: float
    ram_available_mb: Optional[float]
    ram_total_mb: Optional[float]
    gpu_name: Optional[str]
    gpu_vram_mb: Optional[float]
    latency_ms: Optional[float]
    tokens_per_second: Optional[float]
    score: float
    capacity: Optional[CapacitySnapshot] = None
    unmeasured: tuple[str, ...] = field(default_factory=tuple)
    node: Any = None
    loaded_models: list[str] = field(default_factory=list)
    warm_model: bool = False
    slots: int = 1

    def to_dict(self) -> dict[str, Any]:
        capacity = self.capacity.to_dict() if self.capacity is not None else {}
        return {
            "worker_id": self.node_id,
            "models": self.models,
            "loaded_models": self.loaded_models,
            "warm_model": self.warm_model,
            "slots": self.slots,
            "active_tasks": self.active_tasks,
            "cpu_pct": round(self.cpu_pct, 1),
            "ram_available_mb": (
                round(self.ram_available_mb, 0) if self.ram_available_mb is not None else None
            ),
            "ram_total_mb": (
                round(self.ram_total_mb, 0) if self.ram_total_mb is not None else None
            ),
            "gpu": self.gpu_name,
            "gpu_vram_mb": self.gpu_vram_mb,
            "idle_pct": capacity.get("idle_pct"),
            "cpu_free_pct": capacity.get("cpu_free_pct"),
            "ram_free_pct": capacity.get("ram_free_pct"),
            "gpu_free_pct": capacity.get("gpu_free_pct"),
            "recent_latency_ms": (
                round(self.latency_ms, 1) if self.latency_ms is not None else None
            ),
            "tokens_per_second": (
                round(self.tokens_per_second, 1)
                if self.tokens_per_second is not None
                else None
            ),
            "score": round(self.score, 3),
            "unmeasured": list(self.unmeasured),
        }


def _score(
    node: Any,
    models: list[str],
    capacity: CapacitySnapshot,
    preferred_model: str = "",
) -> tuple[float, tuple[str, ...]]:
    worker_id = str(
        getattr(node, "node_id", None) or getattr(node, "worker_id", "") or ""
    )
    latency = _TELEMETRY.latency_ms(worker_id)
    unmeasured: list[str] = []
    if latency is None:
        speed = 0.5
        unmeasured.append("latency")
    else:
        speed = 1.0 / (1.0 + max(0.0, latency) / 1000.0)

    active_raw = getattr(node, "active_tasks", 0) or 0
    active = (
        len(active_raw)
        if isinstance(active_raw, (list, tuple, set))
        else max(0, int(active_raw))
    )
    if capacity.idle_pct is None:
        # No CPU/RAM/GPU reading: keep the old CPU-only estimate and say it is unmeasured.
        cpu = float(
            getattr(node, "cpu_util_pct", None)
            or getattr(node, "workload_pct", 0.0)
            or 0.0
        )
        load = min(1.0, active * 0.30 + (min(100.0, max(0.0, cpu)) / 100.0) * 0.30)
        unmeasured.append("load")
    else:
        # The shared score is the average free percentage. Active tasks remain a separate
        # penalty because a node can report idle hardware while its queue is full.
        load = max(0.0, min(1.0, 1.0 - (capacity.idle_pct / 100.0)))
        load = min(1.0, load + min(0.45, active * 0.15))

    ram = _number(getattr(node, "ram_available_mb", None))
    if ram is None:
        caps = getattr(node, "capabilities", None)
        ram = _number(getattr(caps, "ram_available_mb", None))
    if ram is None:
        ram_fit = 0.5
        unmeasured.append("ram")
    else:
        ram_fit = min(1.0, max(0.0, ram) / 8192.0)

    loaded = [
        str(item) for item in (getattr(node, "loaded_models", None) or []) if item
    ]
    wanted = (preferred_model or "").strip().lower()
    loaded_lower = {item.lower() for item in loaded}
    if wanted and wanted in loaded_lower:
        warm_fit = 1.0
    elif loaded:
        warm_fit = 0.4
    else:
        warm_fit = 0.0

    model_fit = 1.0 if models else 0.0
    score = (
        0.45 * speed
        + 0.25 * (1.0 - load)
        + 0.15 * ram_fit
        + 0.05 * model_fit
        + 0.10 * warm_fit
    )
    return score, tuple(unmeasured)


def _candidate(
    node: Any, models: list[str], preferred_model: str = ""
) -> WorkerCandidate:
    """Build one candidate from a live node record, including its measured idle score."""
    caps = getattr(node, "capabilities", None)
    ram_available = _number(getattr(node, "ram_available_mb", None))
    if ram_available is None:
        ram_available = _number(getattr(caps, "ram_available_mb", None))
    ram_total = _number(getattr(caps, "ram_total_mb", None))
    capacity = capacity_snapshot(
        cpu_util_pct=getattr(node, "cpu_util_pct", None),
        ram_available_mb=ram_available,
        ram_total_mb=ram_total,
        gpu_util_pct=getattr(node, "gpu_util_pct", None),
        gpu_vram_free_mb=getattr(node, "gpu_vram_free_mb", None),
        gpu_vram_total_mb=_number(getattr(caps, "gpu_vram_mb", None))
        if caps is not None
        else None,
    )
    score, unmeasured = _score(node, models, capacity, preferred_model)
    loaded = [
        str(item) for item in (getattr(node, "loaded_models", None) or []) if item
    ]
    warmed = bool(
        preferred_model
        and preferred_model.strip().lower()
        in {item.strip().lower() for item in loaded}
    )
    return WorkerCandidate(
        node_id=str(getattr(node, "node_id", "")),
        models=models,
        active_tasks=len(getattr(node, "active_tasks", None) or []),
        cpu_pct=float(getattr(node, "cpu_util_pct", 0.0) or 0.0),
        ram_available_mb=ram_available,
        ram_total_mb=ram_total,
        gpu_name=getattr(caps, "gpu_name", None) if caps is not None else None,
        gpu_vram_mb=_number(getattr(caps, "gpu_vram_mb", None))
        if caps is not None
        else None,
        latency_ms=_TELEMETRY.latency_ms(str(getattr(node, "node_id", ""))),
        tokens_per_second=_TELEMETRY.tokens_per_second(str(getattr(node, "node_id", ""))),
        score=score,
        capacity=capacity,
        unmeasured=unmeasured,
        node=node,
        loaded_models=loaded,
        warm_model=warmed,
        slots=max(1, int(getattr(node, "slots", 1) or 1)),
    )


def _capacity_summary(candidates: list[WorkerCandidate]) -> dict[str, Any]:
    """Aggregate the live free-capacity readings shown to the planning agent."""
    idle_values = [
        item.capacity.idle_pct
        for item in candidates
        if item.capacity is not None and item.capacity.idle_pct is not None
    ]
    free_ram = [
        item.ram_available_mb
        for item in candidates
        if item.ram_available_mb is not None
    ]
    return {
        "online_nodes": len(candidates),
        "measured_nodes": len(idle_values),
        "unmeasured_nodes": len(candidates) - len(idle_values),
        "nodes_at_least_60_idle": sum(1 for value in idle_values if value >= 60.0),
        "nodes_under_25_idle": sum(1 for value in idle_values if value < 25.0),
        "average_idle_pct": (
            round(sum(idle_values) / len(idle_values), 1) if idle_values else None
        ),
        "total_free_ram_mb": round(sum(free_ram), 0) if free_ram else None,
        "total_slots": sum(max(1, int(item.slots or 1)) for item in candidates),
        "warm_nodes": sum(1 for item in candidates if item.warm_model),
        "gpu_nodes": sum(1 for item in candidates if item.gpu_name),
    }


def _local_candidate(preferred_model: str = "") -> Optional[WorkerCandidate]:
    telemetry = local_worker_telemetry()
    if telemetry is None:
        return None
    models = [str(item) for item in telemetry.models]
    capacity = telemetry_capacity(telemetry)
    score, unmeasured = _score(telemetry, models, capacity, preferred_model)
    loaded = [str(item) for item in telemetry.loaded_models]
    warmed = bool(
        preferred_model
        and preferred_model.strip().lower()
        in {item.strip().lower() for item in loaded}
    )
    return WorkerCandidate(
        node_id=LOCAL_ORIGIN,
        models=models,
        active_tasks=int(telemetry.active_tasks or 0),
        cpu_pct=float(telemetry.workload_pct or 0.0),
        ram_available_mb=telemetry.ram_available_mb,
        ram_total_mb=telemetry.ram_total_mb,
        gpu_name=None,
        gpu_vram_mb=telemetry.gpu_vram_mb,
        latency_ms=_TELEMETRY.latency_ms(LOCAL_ORIGIN),
        tokens_per_second=_TELEMETRY.tokens_per_second(LOCAL_ORIGIN),
        score=score,
        capacity=capacity,
        unmeasured=unmeasured,
        node=telemetry,
        loaded_models=loaded,
        warm_model=warmed,
        slots=max(1, int(telemetry.slots or 1)),
    )


def build_environment(preferred_model: str = "") -> dict[str, Any]:
    """Return the live worker view handed to the planning agent.

    Remote workers come first, the coordinator's own engine is the fallback. The agent
    model decides how many tasks to create; this snapshot is the live evidence it uses.
    """
    candidates: list[WorkerCandidate] = []
    for node in online_workers():
        if "streaming_chat" not in (getattr(node, "features", None) or []):
            continue
        models = worker_models(node)
        if not models:
            continue
        candidates.append(_candidate(node, models, preferred_model))

    local = _local_candidate(preferred_model)
    if local is not None:
        candidates.append(local)

    candidates.sort(
        key=lambda item: (
            item.node_id == LOCAL_ORIGIN,
            item.capacity is None or item.capacity.idle_pct is None,
            -(item.capacity.idle_pct if item.capacity and item.capacity.idle_pct else 0.0),
            -item.score,
            item.node_id,
        )
    )
    return {
        "workers": [item.to_dict() for item in candidates],
        "worker_count": len(candidates),
        "remote_worker_count": sum(
            1 for item in candidates if item.node_id != LOCAL_ORIGIN
        ),
        "local_available": local is not None,
        "preferred_model": preferred_model or None,
        "capacity": _capacity_summary(candidates),
        "idle_pct_definition": (
            "Average of measured CPU idle, RAM free and GPU free percentages; "
            "missing signals are excluded, never treated as zero."
        ),
    }


def pick_model(
    node: Any,
    *,
    requested: Optional[str] = None,
    preferred: str = "",
) -> Optional[str]:
    models = worker_models(node)
    if not models:
        return None
    loaded = {
        str(item).strip().lower()
        for item in (getattr(node, "loaded_models", None) or [])
        if str(item).strip()
    }
    if requested:
        wanted = requested.strip().lower()
        for name in models:
            if name.lower() == wanted:
                return name
        return None
    if preferred:
        wanted = preferred.strip().lower()
        for name in models:
            if name.lower() == wanted:
                return name
    for name in models:
        if name.lower() in loaded:
            return name
    return models[0]


def resolve_placement(
    *,
    requested_worker: Optional[str],
    requested_model: Optional[str],
    preferred_model: str = "",
    exclude: Optional[Iterable[str]] = None,
) -> tuple[Optional[WorkerCandidate], Optional[str], Optional[str]]:
    """Pick a worker and an installed model for one task.

    Returns ``(candidate, model, error)``. The caller reports the error to the agent instead
    of fabricating a placement.
    """
    excluded = {item for item in (exclude or []) if item}
    candidates: list[WorkerCandidate] = []
    for node in online_workers():
        if "streaming_chat" not in (getattr(node, "features", None) or []):
            continue
        node_id = str(getattr(node, "node_id", ""))
        if requested_worker and node_id != requested_worker:
            continue
        models = worker_models(node)
        if not models:
            continue
        model = pick_model(node, requested=requested_model, preferred=preferred_model)
        if model is None:
            continue
        candidates.append(_candidate(node, models, preferred_model))

    if requested_worker in (None, LOCAL_ORIGIN) and LOCAL_ORIGIN not in excluded:
        local = _local_candidate(preferred_model)
        if local is not None:
            local_model = pick_model(
                local.node, requested=requested_model, preferred=preferred_model
            )
            if local_model is not None:
                candidates.append(local)

    if requested_worker:
        if not candidates:
            return None, None, f"worker '{requested_worker}' is offline or cannot serve the task"
        candidate = candidates[0]
        model = pick_model(candidate.node, requested=requested_model, preferred=preferred_model)
        return candidate, model, None

    if requested_model:
        if not candidates:
            return None, None, f"model '{requested_model}' is not advertised by an online worker"
    else:
        # Prefer an idle remote worker; the score already rewards low load and low latency.
        filtered = [item for item in candidates if item.node_id not in excluded]
        if filtered:
            candidates = filtered
        if not candidates:
            return None, None, "no online worker or local model can execute this task"

    candidates.sort(
        key=lambda item: (
            item.node_id == LOCAL_ORIGIN,
            item.capacity is None or item.capacity.idle_pct is None,
            -(item.capacity.idle_pct if item.capacity and item.capacity.idle_pct else 0.0),
            -item.score,
            item.node_id,
        )
    )
    candidate = candidates[0]
    model = pick_model(candidate.node, requested=requested_model, preferred=preferred_model)
    if model is None:
        return None, None, "the selected worker has no servable model"
    return candidate, model, None
