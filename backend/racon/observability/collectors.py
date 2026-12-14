"""Scrape-time gauges built from live coordinator state."""
from __future__ import annotations

import logging

from backend.racon.orchestration.capacity import node_capacity
from racon.coordinator.leases import (
    get_global_task_limiter,
    get_lease_ledger,
    local_task_slots,
)

from .metrics import (
    GLOBAL_TASK_LIMIT,
    GLOBAL_TASKS_IN_FLIGHT,
    JOBS_RUNNING,
    LEASES_ACTIVE,
    WORKER_ACTIVE_TASKS,
    WORKER_IDLE_PCT,
    WORKER_LOADED_MODEL,
    WORKER_MODEL_SWAPS,
    WORKER_QUEUE_DEPTH,
    WORKER_SLOTS,
    WORKER_SUPERVISOR_RESTARTS,
    reset_worker_gauges,
)

logger = logging.getLogger(__name__)


def collect_runtime_metrics() -> None:
    """Rebuild per-worker gauges from the registry, task manager, and ledger."""
    from backend.racon.api.coordinator_state import get_coordinator_state

    state = get_coordinator_state()
    nodes = state.registry.list_nodes()
    tasks = state.tasks.list_tasks()

    reset_worker_gauges()

    active: dict[str, int] = {}
    queued: dict[str, int] = {}
    for task in tasks:
        node_id = str(task.get("node_id") or "")
        if not node_id:
            continue
        state_name = str(task.get("state") or "")
        if state_name in ("assigned", "running"):
            active[node_id] = active.get(node_id, 0) + 1
        if state_name == "assigned":
            queued[node_id] = queued.get(node_id, 0) + 1

    for node in nodes:
        node_id = str(node.node_id)
        capacity = node_capacity(node)
        if capacity.idle_pct is not None:
            WORKER_IDLE_PCT.set(capacity.idle_pct, node_id=node_id)
        WORKER_ACTIVE_TASKS.set(active.get(node_id, 0), node_id=node_id)
        WORKER_QUEUE_DEPTH.set(queued.get(node_id, 0), node_id=node_id)
        WORKER_SLOTS.set(int(getattr(node, "slots", 1) or 1), node_id=node_id)
        WORKER_SUPERVISOR_RESTARTS.set(
            int(getattr(node, "supervisor_restarts", 0) or 0), node_id=node_id
        )
        WORKER_MODEL_SWAPS.set(
            int(getattr(node, "model_swaps", 0) or 0), node_id=node_id
        )
        for model in getattr(node, "loaded_models", None) or []:
            WORKER_LOADED_MODEL.set(1.0, node_id=node_id, model=str(model))

    for node_id, slots in get_lease_ledger().snapshot().items():
        LEASES_ACTIVE.set(slots, node_id=node_id)

    try:
        from racon.services.engine_service import get_engine

        engine = get_engine()
        WORKER_MODEL_SWAPS.set(int(engine.model_swaps or 0), node_id="local")
        WORKER_SLOTS.set(local_task_slots(), node_id="local")
        for model in engine.loaded_models():
            WORKER_LOADED_MODEL.set(1.0, node_id="local", model=str(model))
    except Exception as exc:
        logger.debug("Local engine metrics unavailable: %s", exc)

    limiter = get_global_task_limiter()
    GLOBAL_TASKS_IN_FLIGHT.set(limiter.in_flight)
    GLOBAL_TASK_LIMIT.set(limiter.limit)

    try:
        from backend.racon.orchestration import service as orchestration_service

        service = getattr(orchestration_service, "_GLOBAL_SERVICE", None)
        JOBS_RUNNING.set(len(service._running) if service is not None else 0)
    except Exception as exc:  # metrics must not fail because a module is unavailable
        logger.debug("Could not read running jobs for metrics: %s", exc)
