"""Capacity context passed to the deterministic planner."""
from __future__ import annotations

import asyncio

from backend.racon.orchestration.capacity import capacity_context
from backend.racon.orchestration.executor import TaskDispatcher, TaskExecution
from backend.racon.orchestration.planner import _request_text
from backend.racon.orchestration.schemas import PlanRequest, TaskSpec, single_task_plan
from backend.racon.orchestration.selector import LOCAL_ORIGIN, WorkerTelemetry
from backend.racon.orchestration.service import OrchestrationConfig, OrchestrationService


def _worker(worker_id: str, *, idle: float, slots: int, loaded: bool = False):
    return WorkerTelemetry(
        worker_id=worker_id,
        status="available",
        capabilities=frozenset({"text_generation", "streaming_chat"}),
        models=frozenset({"model-a"}),
        loaded_models=frozenset({"model-a"} if loaded else ()),
        workload_pct=100.0 - idle,
        ram_total_mb=8192.0,
        ram_available_mb=4096.0,
        slots=slots,
    )


def test_capacity_context_summarizes_workers_and_warmth():
    context = capacity_context(
        [
            _worker("a", idle=80.0, slots=2, loaded=True),
            _worker("b", idle=40.0, slots=1),
        ],
        preferred_model="model-a",
    )
    assert context["online_nodes"] == 2
    assert context["total_slots"] == 3
    assert context["warm_nodes"] == 1
    assert context["average_idle_pct"] == 55.0
    assert context["workers"][0]["warm"] is True


def test_request_text_renders_capacity_and_stays_bounded():
    request = PlanRequest(
        prompt="Do the work.",
        model="model-a",
        capacity={
            "total_slots": 3,
            "workers": [{"worker_id": "a", "padding": "x" * 5000}],
        },
    )
    text = _request_text(request)
    assert "Live capacity:" in text
    assert '"total_slots":3' in text
    assert len(text) < 6000


class RecordingPlanner:
    def __init__(self) -> None:
        self.request: PlanRequest | None = None

    async def plan(self, request: PlanRequest):
        self.request = request
        return single_task_plan("Do the work.", max_tokens=64)


class LocalOnlyDispatcher(TaskDispatcher):
    def __init__(self) -> None:
        self.calls = 0

    async def list_workers(self):
        return [_worker(LOCAL_ORIGIN, idle=90.0, slots=2, loaded=True)]

    async def dispatch(self, task: TaskSpec, context, dependency_outputs, worker_id):
        self.calls += 1
        return TaskExecution(
            task_id=task.task_id,
            status="completed",
            worker_id=worker_id,
            output="done",
            duration_ms=5.0,
        )


class NoSynthesis:
    supports_streaming = False

    async def synthesize(self, *args, **kwargs):
        raise AssertionError("single-task reuse should skip synthesis")


def test_service_resolves_workers_before_planning(isolated_db):
    planner = RecordingPlanner()
    dispatcher = LocalOnlyDispatcher()
    service = OrchestrationService(
        planner=planner,
        local_dispatcher=dispatcher,
        synthesizer=NoSynthesis(),
        config=OrchestrationConfig(reuse_single_task_output=True),
    )

    async def run():
        job = await service.submit(
            PlanRequest(
                prompt="Do the work.",
                model="model-a",
                execution_mode="local",
                max_parallel_tasks=1,
            )
        )
        for _ in range(150):
            current = service.get_job(job["id"])
            if current and current["status"] in ("completed", "partial", "failed"):
                return current
            await asyncio.sleep(0.02)
        return service.get_job(job["id"])

    job = asyncio.run(run())
    assert planner.request is not None
    assert planner.request.capacity["total_slots"] == 2
    assert planner.request.capacity["warm_nodes"] == 1
    assert dispatcher.calls == 1
    assert job is not None
    assert job["status"] == "completed"
