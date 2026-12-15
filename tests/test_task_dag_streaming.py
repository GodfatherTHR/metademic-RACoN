"""Focused tests for /task DAG event streaming and task model selection."""
from __future__ import annotations

import asyncio
import functools
import json
from types import SimpleNamespace

from backend.racon.orchestration.executor import TaskDispatcher, TaskExecution
from backend.racon.orchestration.schemas import PlanRequest, PlanSpec, TaskSpec
from backend.racon.orchestration.selector import LOCAL_ORIGIN, WorkerTelemetry
from backend.racon.orchestration.service import OrchestrationConfig, OrchestrationService
from backend.racon.orchestration.synthesizer import SynthesisResult


def async_test(fn):
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        return asyncio.run(fn(*args, **kwargs))
    return wrapper


class StaticPlanner:
    def __init__(self, plan):
        self.plan_spec = plan

    async def plan(self, request):
        return self.plan_spec


class FastDispatcher(TaskDispatcher):
    async def list_workers(self):
        return [WorkerTelemetry(
            worker_id=LOCAL_ORIGIN,
            origin=LOCAL_ORIGIN,
            status="available",
            capabilities=frozenset({"text_generation"}),
            ram_total_mb=8192.0,
            ram_available_mb=4096.0,
            active_tasks=0,
        )]

    async def dispatch(self, task, context, dependency_outputs, worker_id):
        return TaskExecution(
            task_id=task.task_id,
            status="completed",
            worker_id=worker_id,
            output=f"out:{task.task_id}:{','.join(sorted(dependency_outputs))}",
            duration_ms=4.0,
        )


class StaticSynthesizer:
    async def synthesize(self, request, plan, executions, on_delta=None):
        return SynthesisResult(text="merged answer", synthesis_available=True, complete=True)


def _plan():
    return PlanSpec(
        objective="test",
        tasks=[
            TaskSpec(task_id="a", title="Task A", instruction="do a"),
            TaskSpec(task_id="b", title="Task B", instruction="do b", depends_on=["a"]),
        ],
        synthesis="combine",
    )


@async_test
async def test_orchestration_publishes_plan_and_task_lifecycle_events(isolated_db):
    service = OrchestrationService(
        planner=StaticPlanner(_plan()),
        local_dispatcher=FastDispatcher(),
        synthesizer=StaticSynthesizer(),
        database=isolated_db,
        config=OrchestrationConfig(coordinator_admin_url=""),
    )
    published = []
    original = service._publish_job
    service._publish_job = lambda job_id, payload: (published.append(dict(payload)), original(job_id, payload))[1]
    job = await service.submit(PlanRequest(prompt="plan and run", model="m", execution_mode="local"))
    deadline = asyncio.get_running_loop().time() + 5
    while asyncio.get_running_loop().time() < deadline:
        current = service.get_job(job["id"])
        if current and current["status"] in ("completed", "partial", "failed", "cancelled"):
            break
        await asyncio.sleep(0.02)
    current = service.get_job(job["id"])
    assert current["status"] == "completed", current
    kinds = [event.get("event") for event in published]
    assert "plan" in kinds
    assert kinds.count("task_started") == 2
    assert kinds.count("task_done") == 2
    plan_event = next(event for event in published if event.get("event") == "plan")
    assert [task["task_id"] for task in plan_event["tasks"]] == ["a", "b"]
    assert plan_event["tasks"][1]["depends_on"] == ["a"]
    done = [event for event in published if event.get("event") == "task_done"]
    assert all(event["status"] == "completed" for event in done)


@async_test
async def test_gateway_task_sse_forwards_dag_events():
    from backend.racon.network.gateway import NetworkGateway

    class StubService:
        async def cancel(self, job_id):
            return {"status": "unchanged", "job_id": job_id}

        def unsubscribe_job_stream(self, job_id, queue):
            return None

    queue = asyncio.Queue()
    replay = [
        {
            "event": "plan",
            "job_id": "job-x",
            "planner_mode": "llm",
            "tasks": [{"task_id": "a", "title": "Task A", "depends_on": []}],
        },
        {"event": "task_started", "job_id": "job-x", "task_id": "a", "title": "Task A", "worker_id": "w1", "model": "m"},
        {"event": "task_done", "job_id": "job-x", "task_id": "a", "title": "Task A", "status": "completed", "worker_id": "w1", "model": "m"},
        {"event": "job_done", "job_id": "job-x", "status": "completed", "result": "final answer", "missing": []},
    ]
    request = SimpleNamespace(stream=True, model="racon-task", max_tokens=512, tools=None)
    intent = SimpleNamespace(to_dict=lambda: {"mode": "task"})
    gateway = NetworkGateway()

    async def collect():
        chunks = []
        async for chunk in gateway._task_sse(request, "job-x", queue, replay, intent, None, StubService()):
            chunks.append(chunk.decode("utf-8"))
        return "".join(chunks)

    body = await collect()
    assert '"event":"plan"' in body
    assert '"event":"task_started"' in body
    assert '"event":"task_done"' in body
    assert "final answer" in body
    assert "data: [DONE]" in body


def test_select_task_model_prefers_fast_worker_model(monkeypatch):
    from backend.racon.network import gateway as gateway_module

    class Node:
        def __init__(self, models, active):
            self.node_id = "node-test"
            self.features = ["streaming_chat"]
            self.models = models
            self.active_tasks = [f"task-{i}" for i in range(active)]

    monkeypatch.setattr(gateway_module, "online_workers", lambda: [
        Node(["qwen3.5:4b-q4_K_M", "qwen2.5:0.5b", "smollm2:360m"], 1)
    ])
    gateway = gateway_module.NetworkGateway()
    selected = gateway._select_task_model([{"role": "user", "content": "Compare and contrast CPU and GPU inference."}])
    assert selected == "qwen2.5:0.5b"


def test_late_task_result_is_acknowledged(monkeypatch):
    from racon.coordinator.tasks import TaskManager
    from protocols import TaskResultEnvelope, TaskState, TaskType
    from protocols.crypto import generate_keypair, public_key_to_hex, canonicalize_json, sign_message

    coord_priv, _ = generate_keypair()
    worker_priv, _ = generate_keypair()
    manager = TaskManager(coord_priv)
    node_id = "node-test1"
    envelope = manager.create_task(
        node_id=node_id,
        task_type=TaskType.CHAT_COMPLETION,
        model_name="m",
        parameters={"messages": [{"role": "user", "content": "hi"}]},
    )
    manager.cancel_task(envelope.task_id, "cancelled by test")
    payload = {
        "task_id": envelope.task_id,
        "node_id": node_id,
        "status": TaskState.CANCELLED.value,
        "result_data": {},
        "execution_time_ms": 10.0,
        "error": "worker stopped",
    }
    result = TaskResultEnvelope(
        task_id=envelope.task_id,
        node_id=node_id,
        status=TaskState.CANCELLED,
        result_data={},
        execution_time_ms=10.0,
        error="worker stopped",
        worker_signature=sign_message(worker_priv, canonicalize_json(payload)),
    )
    assert manager.record_result(result, public_key_to_hex(worker_priv.public_key())) is True
