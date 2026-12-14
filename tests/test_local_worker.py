"""Coordinator engine as a first-class worker and the local-first chat path."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

from backend.racon.agentic import selection
from backend.racon.agentic.service import AgenticService
from backend.racon.orchestration.executor import (
    DispatchContext,
    HybridDispatcher,
    TaskExecution,
)
from backend.racon.orchestration.schemas import TaskSpec
from backend.racon.orchestration.selector import LOCAL_ORIGIN, WorkerTelemetry


class FakeDispatcher:
    def __init__(self, name: str, worker_id: str = "remote-1") -> None:
        self.name = name
        self.worker_id = worker_id
        self.calls: list[tuple[str, str]] = []
        self.cancelled: list[str] = []
        self.cancelled_jobs: list[str] = []

    async def list_workers(self):
        return [
            WorkerTelemetry(
                worker_id=self.worker_id,
                status="available",
                capabilities=frozenset({"text_generation", "streaming_chat"}),
                slots=2,
            )
        ]

    async def dispatch(self, task, context, dependency_outputs, worker_id):
        self.calls.append(("dispatch", worker_id or ""))
        return TaskExecution(
            task_id=task.task_id,
            status="completed",
            worker_id=worker_id,
            output=f"{self.name}:{task.task_id}",
        )

    async def open_stream(self, **kwargs):
        self.calls.append(("stream", str(kwargs.get("worker_id") or "")))
        yield {"event": "started", "task_id": f"{self.name}-task"}
        yield {"event": "done", "state": "completed", "result_data": {"response": "ok"}}

    async def cancel(self, task_id: str) -> None:
        self.cancelled.append(task_id)

    async def cancel_job(self, job_id: str) -> None:
        self.cancelled_jobs.append(job_id)


def _task() -> TaskSpec:
    return TaskSpec(task_id="a", title="A", instruction="do a")


def test_hybrid_dispatcher_routes_local_and_remote():
    local = FakeDispatcher("local", LOCAL_ORIGIN)
    remote = FakeDispatcher("remote")
    hybrid = HybridDispatcher(local=local, remote=remote)

    local_result = asyncio.run(
        hybrid.dispatch(_task(), DispatchContext("job", "m"), {}, LOCAL_ORIGIN)
    )
    remote_result = asyncio.run(
        hybrid.dispatch(_task(), DispatchContext("job", "m"), {}, "remote-1")
    )

    assert local_result.output == "local:a"
    assert remote_result.output == "remote:a"
    assert local.calls == [("dispatch", LOCAL_ORIGIN)]
    assert remote.calls == [("dispatch", "remote-1")]


def test_hybrid_stream_routes_by_worker_id():
    local = FakeDispatcher("local", LOCAL_ORIGIN)
    remote = FakeDispatcher("remote")
    hybrid = HybridDispatcher(local=local, remote=remote)

    async def collect(worker_id: str):
        events = []
        async for event in hybrid.open_stream(
            worker_id=worker_id,
            model_name="m",
            messages=[],
            options={},
        ):
            events.append(event)
        return events

    asyncio.run(collect(LOCAL_ORIGIN))
    asyncio.run(collect("remote-1"))
    assert local.calls == [("stream", LOCAL_ORIGIN)]
    assert remote.calls == [("stream", "remote-1")]


def test_build_environment_adds_local_candidate(monkeypatch):
    telemetry = WorkerTelemetry(
        worker_id=LOCAL_ORIGIN,
        status="available",
        capabilities=frozenset({"text_generation", "streaming_chat", "local"}),
        models=frozenset({"local-model"}),
        loaded_models=frozenset({"local-model"}),
        ram_total_mb=8192.0,
        ram_available_mb=4096.0,
        workload_pct=10.0,
        slots=2,
    )
    monkeypatch.setattr(selection, "online_workers", lambda: [])
    monkeypatch.setattr(selection, "local_worker_telemetry", lambda: telemetry)

    environment = selection.build_environment("local-model")
    assert environment["worker_count"] == 1
    assert environment["local_available"] is True
    assert environment["workers"][0]["worker_id"] == LOCAL_ORIGIN
    assert environment["workers"][0]["warm_model"] is True
    assert environment["capacity"]["total_slots"] == 2


class FakeSettings:
    TOGETHER_ENABLED = True
    TOGETHER_API_KEY = "test-key"
    TOGETHER_AGENT_MODEL = "agent"
    TOGETHER_TIMEOUT_S = 5.0
    TOGETHER_DECISION_MAX_TOKENS = 16
    TOGETHER_REASONING_EFFORT = "none"
    RACON_AGENTIC_LOCAL_FIRST = True


class NoCallClient:
    def __init__(self) -> None:
        self.calls = 0

    async def chat(self, *args, **kwargs):
        self.calls += 1
        raise AssertionError("the router must not be called for local-first chat")


def test_prepare_uses_local_first_without_router(monkeypatch):
    import backend.racon.orchestration.local_worker as local_worker

    client = NoCallClient()
    service = AgenticService(settings=FakeSettings(), client=client)
    monkeypatch.setattr(
        AgenticService, "_remote_workers_online", staticmethod(lambda: False)
    )
    monkeypatch.setattr(
        local_worker, "local_worker_telemetry", lambda: SimpleNamespace()
    )

    decision = asyncio.run(
        service.prepare([{"role": "user", "content": "hello there"}])
    )
    assert decision.mode == "chat"
    assert decision.source == "local-first"
    assert client.calls == 0
