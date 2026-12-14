"""Loaded-model reporting and warm-model scoring."""
from __future__ import annotations

import time
from types import SimpleNamespace

from backend.racon.orchestration.schemas import TaskRequirements, TaskSpec
from backend.racon.orchestration.selector import (
    SelectionWeights,
    WorkerTelemetry,
    select_worker,
)
from protocols import (
    EnrollmentRequest,
    HardwareCapabilities,
    HeartbeatMessage,
    NodeRole,
    PROTOCOL_VERSION,
    sign_message,
)
from protocols.crypto import generate_keypair, public_key_to_hex
from racon.coordinator.registry import NodeRegistry
from racon.services.engine_service import EngineService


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


def _enrolled(registry: NodeRegistry, private_key, public_hex: str) -> str:
    request = EnrollmentRequest(
        node_id="node-warm-test",
        public_key_hex=public_hex,
        invite_code="RCN-TEST-JOIN",
        role=NodeRole.CONTRIBUTOR,
        capabilities=_caps(),
        protocol_version=PROTOCOL_VERSION,
        timestamp=time.time(),
        models=["model-a"],
        features=["text_generation", "streaming_chat"],
        signature="0" * 128,
    )
    request.signature = sign_message(private_key, request.payload_bytes())
    response = registry.register_node(request, is_invite_valid=True, auto_approve=True)
    assert response.trust_state.value == "approved"
    return request.node_id


def test_heartbeat_records_loaded_models_slots_and_counters():
    private_key, public_key = generate_keypair()
    public_hex = public_key_to_hex(public_key)
    registry = NodeRegistry(coordinator_public_key_hex=public_hex)
    node_id = _enrolled(registry, private_key, public_hex)

    heartbeat = HeartbeatMessage(
        node_id=node_id,
        timestamp=time.time(),
        nonce="a" * 32,
        cpu_util_pct=10.0,
        ram_available_mb=4000.0,
        active_tasks=[],
        models=["model-a"],
        models_reported=True,
        runtime_reported=True,
        loaded_models=["model-a"],
        slots=2,
        supervisor_restarts=3,
        model_swaps=4,
        signature="0" * 128,
    )
    heartbeat.signature = sign_message(private_key, heartbeat.payload_bytes())
    ack = registry.record_heartbeat(heartbeat)
    assert ack.status == "ok"

    record = registry.get_node(node_id)
    assert record is not None
    assert record.loaded_models == ["model-a"]
    assert record.slots == 2
    assert record.supervisor_restarts == 3
    assert record.model_swaps == 4


def test_old_heartbeat_payload_still_verifies():
    private_key, public_key = generate_keypair()
    public_hex = public_key_to_hex(public_key)
    registry = NodeRegistry(coordinator_public_key_hex=public_hex)
    node_id = _enrolled(registry, private_key, public_hex)

    heartbeat = HeartbeatMessage(
        node_id=node_id,
        timestamp=time.time(),
        nonce="b" * 32,
        cpu_util_pct=20.0,
        ram_available_mb=3000.0,
        active_tasks=[],
        models_reported=False,
        gpu_reported=False,
        runtime_reported=False,
        signature="0" * 128,
    )
    heartbeat.signature = sign_message(private_key, heartbeat.payload_bytes())
    ack = registry.record_heartbeat(heartbeat)
    assert ack.status == "ok"
    record = registry.get_node(node_id)
    assert record is not None
    assert record.loaded_models == []


def test_selector_prefers_a_warm_worker():
    task = TaskSpec(
        task_id="a",
        title="A",
        instruction="do a",
        requirements=TaskRequirements(model="model-a"),
    )
    warm = WorkerTelemetry(
        worker_id="warm",
        status="available",
        capabilities=frozenset({"text_generation"}),
        models=frozenset({"model-a"}),
        loaded_models=frozenset({"model-a"}),
        workload_pct=30.0,
        ram_total_mb=8192.0,
        ram_available_mb=4096.0,
    )
    cold = WorkerTelemetry(
        worker_id="cold",
        status="available",
        capabilities=frozenset({"text_generation"}),
        models=frozenset({"model-a"}),
        loaded_models=frozenset(),
        workload_pct=10.0,
        ram_total_mb=8192.0,
        ram_available_mb=4096.0,
    )
    selected = select_worker(task, [cold, warm], SelectionWeights())
    assert selected is not None
    assert selected.worker_id == "warm"
    assert selected.components["warm_fit"] == 1.0


def test_engine_registers_external_runtime_and_counts_swaps():
    engine = EngineService(settings=SimpleNamespace(runtime="llama_cpp"))
    engine.register_runtime("cluster", object(), models=["cluster-model"], loaded=True)
    assert engine.registered_models() == ["cluster-model"]
    assert engine.resolve_runtime("cluster-model") == ("cluster", "cluster-model")
    assert engine.loaded_models() == ["cluster-model"]

    engine._mark_loaded("llama_cpp", "second-model", "cluster-model")
    assert engine.model_swaps == 1

    engine.unregister_runtime("cluster")
    assert engine.registered_models() == []
    assert engine.resolve_runtime("cluster-model")[0] == "llama_cpp"
