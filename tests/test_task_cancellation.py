"""Cancellation delivery and worker-side abort."""
from __future__ import annotations

import asyncio
import json
import time

import pytest
from fastapi.testclient import TestClient

from backend.racon.orchestration.executor import TaskDispatcher
from backend.racon.orchestration.service import OrchestrationConfig, OrchestrationService
from protocols import (
    MAX_HEARTBEAT_BYTES,
    EnrollmentRequest,
    HardwareCapabilities,
    HeartbeatMessage,
    NodeRole,
    PROTOCOL_VERSION,
    TaskCancelMessage,
    TaskType,
    TrustState,
    sign_message,
    verify_signature,
    load_public_key_from_hex,
)
from protocols.crypto import generate_keypair, public_key_to_hex
from racon.agent.worker import RaconAgent, _TaskCancelled
from racon.coordinator.invites import InviteManager
from racon.coordinator.registry import NodeRegistry
from racon.coordinator.server import create_worker_api
from racon.coordinator.tasks import TaskManager


def _caps() -> HardwareCapabilities:
    return HardwareCapabilities(
        cpu_name="Test CPU",
        cpu_cores=4,
        ram_total_mb=8192.0,
        ram_available_mb=4096.0,
        gpu_name=None,
        gpu_vram_mb=None,
        runtimes=["local"],
        os_name="Test OS",
    )


def test_task_manager_cancel_job_queues_signed_messages():
    private_key, public_key = generate_keypair()
    manager = TaskManager(coordinator_private_key=private_key)
    first = manager.create_task(
        "node-aaaa", TaskType.CHAT_COMPLETION, "m", {"job_id": "job-1"}
    )
    second = manager.create_task(
        "node-aaaa", TaskType.CHAT_COMPLETION, "m", {"job_id": "job-1"}
    )
    other = manager.create_task(
        "node-bbbb", TaskType.CHAT_COMPLETION, "m", {"job_id": "job-2"}
    )

    assert manager.cancel_job("job-1", "test cancel") == 2
    pending = manager.pending_cancellations("node-aaaa")
    assert {message.task_id for message in pending} == {first.task_id, second.task_id}
    assert manager.pending_cancellations("node-bbbb") == []

    message = pending[0]
    public = load_public_key_from_hex(public_key_to_hex(public_key))
    assert verify_signature(public, message.payload_bytes(), message.coordinator_signature)
    assert manager.get_task(first.task_id)["state"] == "cancelled"
    assert manager.get_task(other.task_id)["state"] == "assigned"


def test_claim_route_delivers_a_signed_cancellation():
    coordinator_private, coordinator_public = generate_keypair()
    public_hex = public_key_to_hex(coordinator_public)
    registry = NodeRegistry(coordinator_public_key_hex=public_hex)
    tasks = TaskManager(coordinator_private_key=coordinator_private)
    app = create_worker_api(
        registry=registry,
        invites=InviteManager(store_path=None),
        tasks=tasks,
        auto_approve=True,
        auto_join_code="RCN-CANCEL",
        gateway_keys_path=None,
    )

    worker_private, worker_public = generate_keypair()
    enrollment = EnrollmentRequest(
        node_id="node-cancel-test",
        public_key_hex=public_key_to_hex(worker_public),
        invite_code="RCN-CANCEL",
        role=NodeRole.CONTRIBUTOR,
        capabilities=_caps(),
        protocol_version=PROTOCOL_VERSION,
        timestamp=time.time(),
        signature="0" * 128,
    )
    enrollment.signature = sign_message(worker_private, enrollment.payload_bytes())

    with TestClient(app) as client:
        response = client.post("/enroll", json=enrollment.model_dump(mode="json"))
        assert response.status_code == 200
        body = response.json()
        assert body["trust_state"] == TrustState.APPROVED.value
        token = body["session_token"]

        envelope = tasks.create_task(
            "node-cancel-test",
            TaskType.CHAT_COMPLETION,
            "m",
            {"job_id": "job-cancel"},
        )
        tasks.cancel_task(envelope.task_id, "operator stop")

        claim = client.post(
            "/tasks/claim",
            json={"node_id": "node-cancel-test", "session_token": token},
        )
        assert claim.status_code == 200
        payload = claim.json()
        assert payload["has_task"] is False
        assert payload["cancellations"][0]["task_id"] == envelope.task_id

        message = TaskCancelMessage.model_validate(payload["cancellations"][0])
        coordinator_key = load_public_key_from_hex(public_hex)
        assert verify_signature(
            coordinator_key, message.payload_bytes(), message.coordinator_signature
        )


def test_worker_applies_a_verified_cancellation():
    agent = RaconAgent(node_id_override="node-worker-cancel")
    agent._coordinator_public_key_hex = agent._public_key_hex
    message = TaskCancelMessage(
        task_id="task-cancel-1",
        node_id=agent.node_id,
        reason="stop now",
        timestamp=time.time(),
        coordinator_signature="0" * 128,
    )
    message.coordinator_signature = sign_message(
        agent._private_key, message.payload_bytes()
    )

    agent._process_cancellations([message.model_dump()])
    event = agent._cancel_events["task-cancel-1"]
    assert event.is_set()
    with pytest.raises(_TaskCancelled):
        agent._raise_if_cancelled(event)


def test_heartbeat_signing_trims_to_the_protocol_limit():
    agent = RaconAgent(node_id_override="node-heartbeat-size")
    message = HeartbeatMessage(
        node_id=agent.node_id,
        timestamp=time.time(),
        nonce="c" * 32,
        cpu_util_pct=1.0,
        ram_available_mb=1.0,
        active_tasks=[],
        models=["m" * 100 for _ in range(64)],
        models_reported=True,
        runtime_reported=True,
        loaded_models=["warm-model"],
        slots=1,
        signature="0" * 128,
    )
    signed = agent._sign_heartbeat(message)
    encoded = json.dumps(signed.model_dump(), separators=(",", ":")).encode("utf-8")
    assert len(encoded) <= MAX_HEARTBEAT_BYTES
    public = load_public_key_from_hex(agent._public_key_hex)
    assert verify_signature(public, signed.payload_bytes(), signed.signature)


class FakeCancelDispatcher(TaskDispatcher):
    def __init__(self) -> None:
        self.cancelled_jobs: list[str] = []

    async def list_workers(self):
        return []

    async def dispatch(self, task, context, dependency_outputs, worker_id):
        raise AssertionError("dispatch should not run")

    async def cancel_job(self, job_id: str) -> None:
        self.cancelled_jobs.append(job_id)


def test_orchestration_cancel_reaches_the_dispatcher(isolated_db):
    dispatcher = FakeCancelDispatcher()
    service = OrchestrationService(
        coordinator_dispatcher=dispatcher,
        config=OrchestrationConfig(),
    )
    job_id = "job-cancel-path"
    service.db.create_orchestration_job(
        {
            "id": job_id,
            "name": "cancel test",
            "prompt": "do work",
            "model_name": "m",
            "status": "running",
        }
    )

    result = asyncio.run(service.cancel(job_id))
    assert result["status"] == "cancelled"
    assert dispatcher.cancelled_jobs == [job_id]
    assert service.get_job(job_id)["status"] == "cancelled"
