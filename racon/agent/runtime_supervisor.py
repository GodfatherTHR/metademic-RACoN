"""Keep the worker's llama.cpp runtime warm while the agent is running.

A provider node can be approved by the coordinator and still fail every task because its
local inference runtime was never started. Ollama may be absent, and the configured
llama.cpp adapter only starts ``llama-server`` on the first request. This supervisor closes
that gap:

* at agent start it finds the bundled ``llama-server`` and preloads a local GGUF
* while the agent runs it polls the runtime and restarts the same model if it died
* it never invents a model: if no GGUF is installed, the status says ``no_model``

The supervisor does not implement inference. It only drives
:class:`racon.services.engine_service.EngineService`, which remains the single owner of the
child process, model selection and history.
"""
from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)

_TRUE = {"1", "true", "yes", "on"}
_LLAMA_RUNTIMES = {"llama_cpp", "llamacpp", "llama.cpp"}
_WARM_RUNTIMES = _LLAMA_RUNTIMES | {"mistralrs", "mistral", "mistral.rs"}


def _enabled_from_env() -> bool:
    raw = os.environ.get("RACON_WORKER_PRELOAD")
    if raw is None or not raw.strip():
        return True
    return raw.strip().lower() in _TRUE


class LlamaRuntimeSupervisor:
    """Warm-start and watchdog one ``llama-server`` process for the worker agent."""

    def __init__(
        self,
        *,
        engine_factory: Optional[Callable[[], Any]] = None,
        binary_finder: Optional[Callable[[str], Optional[str]]] = None,
        settings_factory: Optional[Callable[[], Any]] = None,
        fallback_probe: Optional[Callable[[], dict[str, Any]]] = None,
    ) -> None:
        self._engine_factory = engine_factory
        self._binary_finder = binary_finder
        self._settings_factory = settings_factory
        self._fallback_probe = fallback_probe
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()
        self._model: Optional[str] = None
        self._failures = 0
        self._next_retry_at: Optional[float] = None
        self._status: dict[str, Any] = {
            "enabled": True,
            "state": "stopped",
            "runtime": "llama_cpp",
            "fallback": False,
            "binary": None,
            "model": None,
            "pid": None,
            "base_url": None,
            "load_ms": None,
            "last_error": None,
            "last_check": None,
            "restarts": 0,
        }

    # -- public ------------------------------------------------------------

    @property
    def running(self) -> bool:
        return self._thread is not None and self._thread.is_alive()

    def snapshot(self) -> dict[str, Any]:
        with self._lock:
            payload = dict(self._status)
        payload["running"] = self.running
        return payload

    def start(self) -> None:
        if self.running:
            return
        settings = self._settings()
        runtime = str(getattr(settings, "runtime", "llama_cpp") or "llama_cpp").lower()
        if runtime not in _WARM_RUNTIMES:
            self._update(
                enabled=False,
                state="disabled",
                runtime=runtime,
                last_error=(
                    f"Configured runtime is '{runtime}'; local runtime supervision is disabled."
                ),
            )
            return
        if not bool(getattr(settings, "worker_preload", _enabled_from_env())):
            self._update(enabled=False, state="disabled", runtime=runtime)
            return

        self._stop.clear()
        self._update(
            enabled=True,
            runtime=runtime,
            fallback=False,
            state="starting",
            last_error=None,
        )
        self._thread = threading.Thread(
            target=self._run,
            daemon=True,
            name="RACoNLlamaSupervisor",
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=8.0)
        # A slow model load can outlive the join timeout. Keep the reference until the
        # thread actually exits so a later start() cannot run a second supervisor.
        if thread is None or not thread.is_alive():
            self._thread = None
        self._update(state="stopped")

    def check_once_sync(self) -> dict[str, Any]:
        """Run one watchdog pass on a private loop. Used by tests and diagnostics."""
        return asyncio.run(self.check_once())

    def warm_start_once_sync(self) -> dict[str, Any]:
        return asyncio.run(self.warm_start_once())

    # -- async operations --------------------------------------------------

    async def warm_start_once(self) -> dict[str, Any]:
        settings = self._settings()
        runtime = str(getattr(settings, "runtime", "llama_cpp") or "llama_cpp").lower()
        if runtime not in _WARM_RUNTIMES:
            self._update(enabled=False, state="disabled", runtime=runtime)
            return self.snapshot()
        if not bool(getattr(settings, "worker_preload", _enabled_from_env())):
            self._update(enabled=False, state="disabled", runtime=runtime)
            return self.snapshot()

        engine = self._engine()
        model = self._select_model(engine, settings)
        if not model:
            self._update(
                enabled=True,
                state="no_model",
                model=None,
                last_check=time.time(),
                last_error=(
                    "No local GGUF model is installed, so the runtime has nothing to "
                    "load. Install a model from the Model Hub."
                ),
            )
            return self.snapshot()

        await self._load_target(engine, model, runtime=runtime, restarted=False)
        return self.snapshot()

    async def check_once(self) -> dict[str, Any]:
        if self._next_retry_at is not None and time.monotonic() < self._next_retry_at:
            return self.snapshot()

        engine = self._engine()
        if self._runtime_is_ready(engine):
            self._failures = 0
            runtime = engine.runtime()
            loaded = getattr(runtime, "loaded_model", None)
            self._update(
                state="ready",
                model=(
                    Path(str(loaded)).stem
                    if loaded
                    else self._model
                ),
                pid=getattr(runtime, "pid", None),
                base_url=getattr(runtime, "base_url", None),
                last_check=time.time(),
                last_error=None,
                next_retry_at=None,
            )
            return self.snapshot()

        settings = self._settings()
        configured = str(
            getattr(settings, "runtime", "llama_cpp") or "llama_cpp"
        ).lower()
        if not self._model:
            self._model = self._select_model(engine, settings)
        if not self._model:
            self._update(state="no_model", last_check=time.time())
            return self.snapshot()

        await self._load_target(
            engine,
            self._model,
            runtime=self._status.get("runtime") or configured,
            restarted=True,
        )
        return self.snapshot()

    def _runtime_is_ready(self, engine: Any) -> bool:
        runtime = engine.runtime()
        if bool(getattr(runtime, "is_running", False)):
            return True
        loader = getattr(engine, "loaded_models", None)
        if not callable(loader):
            return False
        try:
            loaded = {str(item).lower() for item in loader()}
        except Exception:
            return False
        wanted = str(self._model or "").lower()
        return bool(wanted and wanted in loaded)

    async def _load_target(
        self,
        engine: Any,
        model: str,
        *,
        runtime: str,
        restarted: bool,
    ) -> None:
        runtime = (runtime or "").lower()
        if runtime in _LLAMA_RUNTIMES:
            binary = self._find_binary("llama-server")
            if binary:
                await self._load(
                    engine,
                    model,
                    binary=binary,
                    runtime_name="llama_cpp",
                    fallback=False,
                    restarted=restarted,
                )
                return
            probe = self._probe_fallback()
            if probe.get("ok"):
                logger.info(
                    "llama-server is unavailable; warming the %s fallback",
                    probe.get("version") or "mistralrs",
                )
                await self._load(
                    engine,
                    model,
                    binary=None,
                    runtime_name="mistralrs",
                    fallback=True,
                    restarted=restarted,
                )
                return
            self._update(
                enabled=True,
                state="unavailable",
                runtime="llama_cpp",
                fallback=False,
                binary=None,
                last_check=time.time(),
                last_error=(
                    "llama-server was not found and the mistral.rs fallback is not "
                    "usable: "
                    + str(probe.get("error") or "mistral.rs probe failed")
                    + ". Reinstall RACoN or install llama.cpp "
                    "(winget install ggml.llamacpp on Windows)."
                ),
            )
            return

        probe = self._probe_fallback()
        if not probe.get("ok"):
            self._update(
                enabled=True,
                state="unavailable",
                runtime="mistralrs",
                fallback=True,
                last_check=time.time(),
                last_error=(
                    "The configured mistral.rs runtime is not usable: "
                    + str(probe.get("error") or "probe failed")
                ),
            )
            return
        await self._load(
            engine,
            model,
            binary=None,
            runtime_name="mistralrs",
            fallback=False,
            restarted=restarted,
        )

    def _probe_fallback(self) -> dict[str, Any]:
        if self._fallback_probe is not None:
            try:
                return self._fallback_probe() or {"ok": False, "error": "empty probe"}
            except Exception as exc:
                return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
        try:
            from racon.runtime.mistralrs import mistralrs_available, mistralrs_probe

            if not mistralrs_available():
                return {"ok": False, "error": "mistralrs is not installed"}
            return mistralrs_probe()
        except Exception as exc:
            return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}

    async def _load(
        self,
        engine: Any,
        model: str,
        *,
        binary: Optional[str],
        runtime_name: str,
        fallback: bool,
        restarted: bool,
    ) -> None:
        self._update(
            state="loading",
            model=model,
            runtime=runtime_name,
            fallback=fallback,
            binary=binary,
            last_check=time.time(),
            last_error=None,
        )
        try:
            result = await engine.load_model(model)
        except Exception as exc:
            self._failures += 1
            delay = min(120.0, 5.0 * (2 ** min(self._failures, 4)))
            self._next_retry_at = time.monotonic() + delay
            message = f"{type(exc).__name__}: {exc}"
            logger.error(
                "%s warm start failed for %s: %s", runtime_name, model, message
            )
            self._update(
                state="error",
                runtime=runtime_name,
                fallback=fallback,
                last_error=message,
                last_check=time.time(),
                next_retry_at=time.time() + delay,
            )
            return

        payload = (result or {}).get("model") or {}
        loaded_runtime = str(payload.get("runtime") or runtime_name)
        runtime = engine.runtime()
        is_llama = loaded_runtime in _LLAMA_RUNTIMES
        self._failures = 0
        self._next_retry_at = None
        self._model = model
        restarts = int(self._status.get("restarts") or 0) + (1 if restarted else 0)
        self._update(
            state="ready",
            model=model,
            runtime=loaded_runtime,
            fallback=fallback or loaded_runtime == "mistralrs" and runtime_name != "mistralrs",
            binary=binary,
            pid=getattr(runtime, "pid", None) if is_llama else None,
            base_url=getattr(runtime, "base_url", None) if is_llama else None,
            load_ms=(result or {}).get("load_ms"),
            restarts=restarts,
            last_check=time.time(),
            last_error=None,
            next_retry_at=None,
        )
        logger.info("%s runtime is ready for model %s", loaded_runtime, model)

    # -- background loop ---------------------------------------------------

    def _run(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(self.warm_start_once())
            while not self._stop.is_set():
                interval = self._watch_seconds()
                if self._stop.wait(interval):
                    break
                try:
                    loop.run_until_complete(self.check_once())
                except Exception as exc:  # a watchdog failure must not kill the agent
                    logger.error("llama.cpp watchdog pass failed: %s", exc)
        except Exception as exc:
            logger.exception("llama.cpp supervisor stopped unexpectedly")
            self._update(state="error", last_error=f"{type(exc).__name__}: {exc}")
        finally:
            try:
                if self._stop_runtime():
                    loop.run_until_complete(self._engine().unload_model())
            except Exception as exc:
                logger.debug("Could not unload llama.cpp on agent stop: %s", exc)
            try:
                loop.close()
            except Exception:
                pass

    # -- collaborators and helpers -----------------------------------------

    def _engine(self) -> Any:
        if self._engine_factory is not None:
            return self._engine_factory()
        from racon.services.engine_service import get_engine

        return get_engine()

    def _settings(self) -> Any:
        if self._settings_factory is not None:
            return self._settings_factory()
        from racon.settings import get_settings

        return get_settings()

    def _find_binary(self, name: str) -> Optional[str]:
        if self._binary_finder is not None:
            return self._binary_finder(name)
        from racon.runtime.distributed_gguf import find_llama_tool

        return find_llama_tool(name)

    def _watch_seconds(self) -> float:
        try:
            value = float(getattr(self._settings(), "worker_runtime_watch_seconds", 15.0))
        except Exception:
            value = 15.0
        return max(5.0, value)

    def _stop_runtime(self) -> bool:
        try:
            return bool(getattr(self._settings(), "worker_stop_runtime", True))
        except Exception:
            return True

    @staticmethod
    def _select_model(engine: Any, settings: Any) -> Optional[str]:
        explicit = str(getattr(settings, "worker_preload_model", "") or "").strip()
        if explicit:
            return explicit
        explicit = os.environ.get("RACON_WORKER_PRELOAD_MODEL", "").strip()
        if explicit:
            return explicit
        try:
            installed = list(engine.models.installed())
        except Exception as exc:
            logger.debug("Could not list installed models for warm start: %s", exc)
            return None
        usable = [
            model
            for model in installed
            if "embed" not in str(getattr(model, "id", "")).lower()
            and "rerank" not in str(getattr(model, "id", "")).lower()
            and "mmproj" not in str(getattr(model, "id", "")).lower()
        ]
        if not usable:
            usable = installed
        if not usable:
            return None
        # Load the smallest local model first: it becomes ready quickly, and the engine can
        # swap to a larger model when a task actually asks for one.
        chosen = sorted(
            usable,
            key=lambda model: (
                float(getattr(model, "size_bytes", 0) or 0),
                str(getattr(model, "id", "")),
            ),
        )[0]
        return str(getattr(chosen, "id", "") or "") or None

    def _update(self, **fields: Any) -> None:
        with self._lock:
            self._status.update(fields)
