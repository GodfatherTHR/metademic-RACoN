"""The coordinator's own engine as a first-class scheduler worker.

A coordinator with no remote workers should still serve work with its local model. This
module exposes the local engine through the same `WorkerTelemetry` shape the remote
scheduler uses, so the deterministic planner and the agentic planner can place tasks on it
without a second code path.
"""
from __future__ import annotations

import logging
import threading
import time
from typing import Any, Optional

from backend.racon.orchestration.selector import LOCAL_ORIGIN, WorkerTelemetry
from racon.coordinator.leases import get_lease_ledger, local_task_slots

logger = logging.getLogger(__name__)

_MODEL_CACHE_LOCK = threading.Lock()
_MODEL_CACHE: tuple[float, list[str]] = (0.0, [])
_MODEL_CACHE_SECONDS = 5.0


def _engine() -> Any:
    from racon.services.engine_service import get_engine

    return get_engine()


def _advertisable(name: str) -> bool:
    lowered = name.strip().lower()
    return bool(lowered) and not any(
        marker in lowered for marker in ("embed", "rerank", "mmproj")
    )


def local_models(*, force: bool = False) -> list[str]:
    """Installed and registered models the local engine can serve."""
    global _MODEL_CACHE
    now = time.monotonic()
    with _MODEL_CACHE_LOCK:
        cached_at, cached = _MODEL_CACHE
        if not force and cached and (now - cached_at) < _MODEL_CACHE_SECONDS:
            return list(cached)

    models: list[str] = []
    try:
        engine = _engine()
        try:
            for model in engine.models.installed():
                name = str(getattr(model, "id", "") or "")
                if name and _advertisable(name) and name not in models:
                    models.append(name)
        except Exception as exc:
            logger.debug("Could not list local installed models: %s", exc)
        try:
            registered = engine.registered_models()
        except Exception:
            registered = []
        for name in registered:
            text = str(name or "")
            if text and _advertisable(text) and text not in models:
                models.append(text)
    except Exception as exc:
        logger.debug("Local engine inventory unavailable: %s", exc)
        return []

    with _MODEL_CACHE_LOCK:
        _MODEL_CACHE = (time.monotonic(), list(models))
    return models


def local_loaded_models() -> list[str]:
    try:
        engine = _engine()
        loaded = engine.loaded_models()
        return [str(item) for item in loaded if item]
    except Exception as exc:
        logger.debug("Could not read local loaded models: %s", exc)
        return []


def local_worker_telemetry(*, models: Optional[list[str]] = None) -> Optional[WorkerTelemetry]:
    """Return live local telemetry, or None when no local model is installed."""
    available = list(models) if models is not None else local_models()
    if not available:
        return None

    ram_total: Optional[float] = None
    ram_available: Optional[float] = None
    workload: Optional[float] = None
    try:
        import psutil

        memory = psutil.virtual_memory()
        ram_total = float(memory.total) / (1024 * 1024)
        ram_available = float(memory.available) / (1024 * 1024)
        workload = float(psutil.cpu_percent(interval=None))
    except Exception as exc:
        logger.debug("Local telemetry unavailable: %s", exc)

    gpu: dict[str, Any] = {}
    try:
        from racon.hardware import get_gpu_telemetry

        gpu = get_gpu_telemetry()
    except Exception as exc:
        logger.debug("Local GPU telemetry unavailable: %s", exc)

    active = get_lease_ledger().active_slots(LOCAL_ORIGIN)
    return WorkerTelemetry(
        worker_id=LOCAL_ORIGIN,
        origin=LOCAL_ORIGIN,
        status="available",
        capabilities=frozenset({"text_generation", "streaming_chat", "local"}),
        models=frozenset(available),
        ram_total_mb=ram_total,
        ram_available_mb=ram_available,
        gpu_vram_mb=gpu.get("vram_total_mb"),
        gpu_util_pct=gpu.get("utilization_pct"),
        gpu_vram_free_mb=gpu.get("vram_free_mb"),
        workload_pct=workload,
        active_tasks=active,
        loaded_models=frozenset(local_loaded_models()),
        slots=local_task_slots(),
    )


def local_warm_for(model: str, *, loaded: Optional[list[str]] = None) -> bool:
    wanted = (model or "").strip().lower()
    if not wanted:
        return False
    candidates = loaded if loaded is not None else local_loaded_models()
    return any(str(item).strip().lower() == wanted for item in candidates)
