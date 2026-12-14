"""Run the layer-RPC head from the unified coordinator.

The bridge is the control-plane join between the two distribution planes:

* node discovery and liveness come from the same ``NodeRegistry`` the task scheduler uses;
* one ``ClusterSupervisor`` owns the llama.cpp head and its RPC worker set;
* the head model is registered in the normal engine catalog as the ``cluster`` runtime,
  so the gateway and both dispatchers serve it without new transport code;
* task decomposition still uses signed envelopes and the DAG planner.

The bridge is opt-in. A split can be slower than head-only on a slow link, so it does not
start unless ``RACON_CLUSTER_ENABLED`` is true.
"""
from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

from racon.cluster.config import (
    ClusterConfig,
    default_config_path,
    load_config,
)
from racon.cluster.discovery import discover_workers_from_registry
from racon.cluster.head import HeadServer
from racon.cluster.supervisor import ClusterSupervisor
from racon.runtime.cluster import ClusterRuntime

logger = logging.getLogger(__name__)

_TRUE = {"1", "true", "yes", "on"}


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in _TRUE


def _env_float(name: str, default: float) -> float:
    try:
        value = float(os.environ.get(name, ""))
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def _env_int(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


class ClusterBridge:
    def __init__(
        self,
        *,
        supervisor_factory: Callable[[ClusterConfig, HeadServer], ClusterSupervisor] = ClusterSupervisor,
        head_factory: Callable[..., HeadServer] = HeadServer,
        discover: Callable[..., list] = discover_workers_from_registry,
        engine_factory: Optional[Callable[[], Any]] = None,
        state_factory: Optional[Callable[[], Any]] = None,
    ) -> None:
        self._supervisor_factory = supervisor_factory
        self._head_factory = head_factory
        self._discover = discover
        self._engine_factory = engine_factory
        self._state_factory = state_factory
        self._lock = threading.RLock()
        self._task: Optional[asyncio.Task] = None
        self._stop = asyncio.Event()
        self._config: Optional[ClusterConfig] = None
        self._head: Optional[HeadServer] = None
        self._supervisor: Optional[ClusterSupervisor] = None
        self._runtime: Optional[ClusterRuntime] = None
        self._status: dict[str, Any] = {
            "enabled": _env_bool("RACON_CLUSTER_ENABLED", False),
            "state": "stopped",
            "error": None,
            "model_alias": None,
            "head": None,
            "runtime_registered": False,
            "workers": [],
            "plan": None,
            "last_reconcile": None,
        }

    # -- public ------------------------------------------------------------

    @property
    def enabled(self) -> bool:
        return bool(self._status.get("enabled"))

    def status(self) -> dict[str, Any]:
        with self._lock:
            payload = dict(self._status)
        payload["running"] = bool(self._task is not None and not self._task.done())
        return payload

    async def start(self) -> dict[str, Any]:
        if not self.enabled:
            self._update(state="disabled")
            return self.status()
        if self._task is not None and not self._task.done():
            return self.status()
        self._stop.clear()
        self._update(state="starting", error=None)
        self._task = asyncio.create_task(self._run(), name="racon-cluster-bridge")
        return self.status()

    async def stop(self) -> None:
        self._stop.set()
        task = self._task
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(task, timeout=20.0)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                task.cancel()
        self._task = None
        head = self._head
        if head is not None:
            try:
                await asyncio.to_thread(head.stop)
            except Exception as exc:
                logger.debug("Cluster head stop failed: %s", exc)
        self._unregister_runtime()
        self._update(state="stopped")

    async def reconcile_once(self) -> dict[str, Any]:
        try:
            await asyncio.to_thread(self._reconcile_once)
        except Exception as exc:
            self._update(state="error", error=f"{type(exc).__name__}: {exc}")
            logger.exception("Cluster reconcile failed")
        return self.status()

    # -- background loop ---------------------------------------------------

    async def _run(self) -> None:
        interval = _env_float("RACON_CLUSTER_RECONCILE_SECONDS", 15.0)
        while not self._stop.is_set():
            try:
                if self._head is None:
                    await self._start_head()
                else:
                    await asyncio.to_thread(self._reconcile_once)
            except Exception as exc:
                self._update(state="error", error=f"{type(exc).__name__}: {exc}")
                logger.exception("Cluster bridge pass failed")
            try:
                await asyncio.wait_for(self._stop.wait(), timeout=interval)
            except asyncio.TimeoutError:
                continue

    async def _start_head(self) -> None:
        config = await asyncio.to_thread(self._resolve_config)
        self._config = config
        head = await asyncio.to_thread(self._head_factory, config)
        supervisor = self._supervisor_factory(config, head)
        workers = await asyncio.to_thread(self._discover_registry)
        if workers:
            supervisor.update_workers(workers)
        plan = await asyncio.to_thread(supervisor.reconcile)
        self._head = head
        self._supervisor = supervisor
        self._register_runtime(head, config)
        self._record_plan(plan)
        self._update(
            state="running",
            error=None,
            model_alias=config.model_alias,
            head=head.base_url,
            runtime_registered=True,
        )
        logger.info(
            "Cluster bridge is running: head=%s alias=%s workers=%d",
            head.base_url,
            config.model_alias,
            len(getattr(head, "active_workers", []) or []),
        )

    def _reconcile_once(self) -> None:
        supervisor = self._supervisor
        head = self._head
        if supervisor is None or head is None:
            return
        workers = self._discover_registry()
        supervisor.update_workers(workers)
        plan = supervisor.reconcile()
        if plan is not None:
            self._record_plan(plan)
        if head.is_running() and self._runtime is None and self._config is not None:
            self._register_runtime(head, self._config)
        self._update(
            last_reconcile=time.time(),
            workers=[w.address for w in workers],
            head=head.base_url,
            state="running",
        )

    # -- configuration and wiring -----------------------------------------

    def _resolve_config(self) -> ClusterConfig:
        configured = os.environ.get("RACON_CLUSTER_CONFIG", "").strip()
        path = Path(configured) if configured else default_config_path()
        model_path = os.environ.get("RACON_CLUSTER_MODEL_PATH", "").strip()
        if path.exists():
            config = load_config(path)
        elif model_path:
            config = ClusterConfig(
                model_path=model_path,
                model_alias=os.environ.get(
                    "RACON_CLUSTER_MODEL_ALIAS", "racon-cluster"
                ),
            )
        else:
            raise FileNotFoundError(
                f"Cluster config not found at {path}. Set RACON_CLUSTER_MODEL_PATH "
                "or create cluster.json."
            )

        alias = os.environ.get("RACON_CLUSTER_MODEL_ALIAS", "").strip()
        if alias:
            config.model_alias = alias
        head_port = _env_int("RACON_CLUSTER_HEAD_PORT", 0)
        if head_port:
            config.head_port = head_port
        if _env_bool("RACON_CLUSTER_USE_IDLE_NODES", False):
            config.worker_layer_policy = "always"
        return config

    def _discover_registry(self) -> list[Any]:
        state = self._state_factory() if self._state_factory else self._default_state()
        registry = getattr(state, "registry", state)
        return self._discover(registry)

    @staticmethod
    def _default_state() -> Any:
        from backend.racon.api.coordinator_state import get_coordinator_state

        return get_coordinator_state()

    def _engine(self) -> Any:
        if self._engine_factory is not None:
            return self._engine_factory()
        from racon.services.engine_service import get_engine

        return get_engine()

    def _register_runtime(self, head: HeadServer, config: ClusterConfig) -> None:
        runtime = ClusterRuntime(head.base_url, head.internal_key, config.model_alias)
        engine = self._engine()
        engine.register_runtime(
            "cluster", runtime, models=[config.model_alias], loaded=True
        )
        self._runtime = runtime
        self._update(runtime_registered=True)

    def _unregister_runtime(self) -> None:
        if self._runtime is None:
            return
        try:
            self._engine().unregister_runtime("cluster")
        except Exception as exc:
            logger.debug("Could not unregister cluster runtime: %s", exc)
        self._runtime = None
        self._update(runtime_registered=False)

    def _record_plan(self, plan: Any) -> None:
        if plan is None:
            self._update(plan=None)
            return
        assignments = [
            {
                "device": assignment.device,
                "layers": [assignment.layer_start, assignment.layer_end],
                "count": assignment.count,
            }
            for assignment in plan.assignments
        ]
        self._update(
            plan={
                "assignments": assignments,
                "tensor_split": list(plan.tensor_split),
                "total_layers": plan.total_layers,
            },
            workers=[
                worker.address for worker in getattr(self._head, "active_workers", []) or []
            ],
        )

    def _update(self, **fields: Any) -> None:
        with self._lock:
            self._status.update(fields)


_BRIDGE: Optional[ClusterBridge] = None


def get_cluster_bridge() -> ClusterBridge:
    global _BRIDGE
    if _BRIDGE is None:
        _BRIDGE = ClusterBridge()
    return _BRIDGE


def reset_cluster_bridge() -> None:
    global _BRIDGE
    _BRIDGE = None
