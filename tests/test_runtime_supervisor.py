"""Tests for the worker's llama.cpp warm-start supervisor."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from racon.agent.runtime_supervisor import LlamaRuntimeSupervisor


class FakeModel:
    def __init__(self, model_id: str, size_bytes: int) -> None:
        self.id = model_id
        self.size_bytes = size_bytes


class FakeModels:
    def __init__(self, models):
        self._models = list(models)

    def installed(self):
        return list(self._models)


class FakeRuntime:
    name = "llama_cpp"

    def __init__(self) -> None:
        self.is_running = False
        self.loaded_model = None
        self.base_url = "http://127.0.0.1:9999"
        self.pid = None


class FakeEngine:
    def __init__(self, models, runtime=None) -> None:
        self.models = FakeModels(models)
        self._runtime = runtime or FakeRuntime()
        self.loaded: list[str] = []
        self.unloaded = 0

    def runtime(self):
        return self._runtime

    async def load_model(self, model_id):
        self.loaded.append(model_id)
        self._runtime.is_running = True
        self._runtime.loaded_model = f"/models/{model_id}.gguf"
        self._runtime.pid = 4242
        return {"model": {"id": model_id}, "load_ms": 12.5}

    async def unload_model(self):
        self.unloaded += 1
        self._runtime.is_running = False
        return {"unloaded": None}


def _settings(**overrides):
    values = {
        "runtime": "llama_cpp",
        "worker_preload": True,
        "worker_preload_model": "",
        "worker_runtime_watch_seconds": 5.0,
        "worker_stop_runtime": False,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_warm_start_loads_the_smallest_installed_model():
    engine = FakeEngine(
        [
            FakeModel("large-model", 8_000_000),
            FakeModel("small-model", 500_000),
        ]
    )
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: r"C:\racon\llama\llama-server.exe",
        settings_factory=lambda: _settings(),
    )

    status = supervisor.warm_start_once_sync()

    assert engine.loaded == ["small-model"]
    assert status["state"] == "ready"
    assert status["model"] == "small-model"
    assert status["pid"] == 4242
    assert status["binary"].endswith("llama-server.exe")


def test_explicit_preload_model_wins():
    engine = FakeEngine([FakeModel("small-model", 500_000)])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: "llama-server",
        settings_factory=lambda: _settings(worker_preload_model="chosen-model"),
    )

    status = supervisor.warm_start_once_sync()

    assert engine.loaded == ["chosen-model"]
    assert status["model"] == "chosen-model"


def test_missing_binary_is_reported_not_faked():
    engine = FakeEngine([FakeModel("model", 1000)])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: None,
        settings_factory=lambda: _settings(),
        fallback_probe=lambda: {"ok": False, "error": "mistral.rs unavailable"},
    )

    status = supervisor.warm_start_once_sync()

    assert status["state"] == "unavailable"
    assert "llama-server was not found" in status["last_error"]
    assert engine.loaded == []


def test_missing_binary_warms_the_mistralrs_fallback():
    engine = FakeEngine([FakeModel("model", 1000)])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: None,
        settings_factory=lambda: _settings(),
        fallback_probe=lambda: {"ok": True, "version": "0.9.5", "kwargs": ["max_seqs"]},
    )

    status = supervisor.warm_start_once_sync()

    assert engine.loaded == ["model"]
    assert status["state"] == "ready"
    assert status["runtime"] == "mistralrs"
    assert status["fallback"] is True


def test_configured_mistralrs_is_warmed_directly():
    engine = FakeEngine([FakeModel("model", 1000)])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: None,
        settings_factory=lambda: _settings(runtime="mistralrs"),
        fallback_probe=lambda: {"ok": True, "version": "0.9.5"},
    )

    status = supervisor.warm_start_once_sync()

    assert engine.loaded == ["model"]
    assert status["state"] == "ready"
    assert status["runtime"] == "mistralrs"
    assert status["fallback"] is False


def test_failed_fallback_is_reported_not_faked():
    class FailingEngine(FakeEngine):
        async def load_model(self, model_id):
            raise RuntimeError("Runner rejected max_model_len")

    engine = FailingEngine([FakeModel("model", 1000)])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: None,
        settings_factory=lambda: _settings(),
        fallback_probe=lambda: {"ok": True, "version": "0.9.5"},
    )

    status = supervisor.warm_start_once_sync()

    assert status["state"] == "error"
    assert "Runner rejected max_model_len" in status["last_error"]


def test_no_installed_model_is_reported_not_faked():
    engine = FakeEngine([])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: "llama-server",
        settings_factory=lambda: _settings(),
    )

    status = supervisor.warm_start_once_sync()

    assert status["state"] == "no_model"
    assert engine.loaded == []


def test_watchdog_restarts_a_dead_runtime():
    engine = FakeEngine([FakeModel("model", 1000)])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: "llama-server",
        settings_factory=lambda: _settings(),
    )

    first = supervisor.warm_start_once_sync()
    assert first["state"] == "ready"
    assert engine.loaded == ["model"]

    engine.runtime().is_running = False
    engine.runtime().loaded_model = None
    second = supervisor.check_once_sync()

    assert engine.loaded == ["model", "model"]
    assert second["state"] == "ready"
    assert second["restarts"] == 1


def test_non_llama_runtime_is_left_alone():
    engine = FakeEngine([FakeModel("model", 1000)])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: "llama-server",
        settings_factory=lambda: _settings(runtime="ollama"),
    )

    status = supervisor.warm_start_once_sync()

    assert status["state"] == "disabled"
    assert status["enabled"] is False
    assert engine.loaded == []


def test_load_failure_is_reported_with_backoff():
    class FailingEngine(FakeEngine):
        async def load_model(self, model_id):
            raise RuntimeError("boom")

    engine = FailingEngine([FakeModel("model", 1000)])
    supervisor = LlamaRuntimeSupervisor(
        engine_factory=lambda: engine,
        binary_finder=lambda name: "llama-server",
        settings_factory=lambda: _settings(),
    )

    status = supervisor.warm_start_once_sync()

    assert status["state"] == "error"
    assert "RuntimeError: boom" in status["last_error"]
    assert status["next_retry_at"] is not None
