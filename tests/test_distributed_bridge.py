"""Unified layer-RPC bridge, registry discovery and head runtime."""
from __future__ import annotations

import asyncio
import time
from types import SimpleNamespace

import httpx

from backend.racon.distributed.bridge import ClusterBridge
from protocols import TrustState
from racon.cluster.discovery import discover_workers_from_registry
from racon.runtime.cluster import ClusterRuntime
from racon.runtime.types import ChatMessage, GenerationOptions


class FakeHead:
    def __init__(self, config) -> None:
        self.config = config
        self.base_url = "http://127.0.0.1:18080"
        self.internal_key = "internal-key"
        self.active_workers = []
        self.stopped = False

    def is_running(self) -> bool:
        return not self.stopped

    def stop(self) -> None:
        self.stopped = True


class FakeSupervisor:
    def __init__(self, config, head) -> None:
        self.config = config
        self.head = head
        self.workers = []
        self.reconcile_calls = 0

    def update_workers(self, workers):
        self.workers = list(workers)
        return True

    def reconcile(self):
        self.reconcile_calls += 1
        return SimpleNamespace(
            assignments=[
                SimpleNamespace(
                    device="HEAD", layer_start=0, layer_end=3, count=4
                )
            ],
            tensor_split=[1.0],
            total_layers=4,
        )


class FakeEngine:
    def __init__(self) -> None:
        self.registered: list[tuple[str, list[str], bool]] = []
        self.unregistered: list[str] = []

    def register_runtime(self, name, runtime, *, models, loaded):
        self.registered.append((name, list(models), loaded))

    def unregister_runtime(self, name):
        self.unregistered.append(name)


class FakeState:
    registry = object()


async def _wait_for_state(bridge: ClusterBridge, state: str, timeout: float = 2.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if bridge.status()["state"] == state:
            return bridge.status()
        await asyncio.sleep(0.02)
    return bridge.status()


def _bridge(engine: FakeEngine, head_factory=FakeHead) -> ClusterBridge:
    return ClusterBridge(
        head_factory=head_factory,
        supervisor_factory=FakeSupervisor,
        discover=lambda registry: [
            SimpleNamespace(address="100.x.x.x:50052", name="worker-1")
        ],
        engine_factory=lambda: engine,
        state_factory=lambda: FakeState(),
    )


def test_bridge_registers_and_removes_the_cluster_runtime(tmp_path, monkeypatch):
    monkeypatch.setenv("RACON_CLUSTER_ENABLED", "true")
    monkeypatch.setenv("RACON_CLUSTER_CONFIG", str(tmp_path / "missing.json"))
    monkeypatch.setenv("RACON_CLUSTER_MODEL_PATH", str(tmp_path / "model.gguf"))
    monkeypatch.setenv("RACON_CLUSTER_RECONCILE_SECONDS", "0.1")
    engine = FakeEngine()
    bridge = _bridge(engine)

    async def run():
        await bridge.start()
        status = await _wait_for_state(bridge, "running")
        await bridge.stop()
        return status, bridge.status()

    status, final = asyncio.run(run())
    assert status["model_alias"] == "racon-cluster"
    assert status["runtime_registered"] is True
    assert engine.registered and engine.registered[0][0] == "cluster"
    assert engine.unregistered == ["cluster"]
    assert final["state"] == "stopped"


def test_head_failure_leaves_the_local_runtime_untouched(tmp_path, monkeypatch):
    monkeypatch.setenv("RACON_CLUSTER_ENABLED", "true")
    monkeypatch.setenv("RACON_CLUSTER_CONFIG", str(tmp_path / "missing.json"))
    monkeypatch.setenv("RACON_CLUSTER_MODEL_PATH", str(tmp_path / "model.gguf"))
    monkeypatch.setenv("RACON_CLUSTER_RECONCILE_SECONDS", "0.1")
    engine = FakeEngine()

    def broken_head(config):
        raise RuntimeError("llama-server missing")

    bridge = _bridge(engine, head_factory=broken_head)

    async def run():
        await bridge.start()
        status = await _wait_for_state(bridge, "error")
        await bridge.stop()
        return status

    status = asyncio.run(run())
    assert status["state"] in {"error", "stopped"}
    assert engine.registered == []


def test_registry_discovery_filters_offline_pending_and_local():
    now = time.time()
    approved = SimpleNamespace(
        node_id="node-1",
        trust_state=TrustState.APPROVED,
        last_heartbeat=now,
        capabilities=SimpleNamespace(rpc_endpoint="100.x.x.x:50052"),
    )
    pending = SimpleNamespace(
        node_id="node-2",
        trust_state=TrustState.PENDING,
        last_heartbeat=now,
        capabilities=SimpleNamespace(rpc_endpoint="100.x.x.x:50052"),
    )
    stale = SimpleNamespace(
        node_id="node-3",
        trust_state=TrustState.APPROVED,
        last_heartbeat=now - 120,
        capabilities=SimpleNamespace(rpc_endpoint="100.x.x.x:50052"),
    )
    local = SimpleNamespace(
        node_id="node-4",
        trust_state=TrustState.APPROVED,
        last_heartbeat=now,
        capabilities=SimpleNamespace(rpc_endpoint="127.0.0.1:50052"),
    )
    registry = SimpleNamespace(
        list_nodes=lambda: [approved, pending, stale, local]
    )

    workers = discover_workers_from_registry(registry, now=now)
    assert [worker.address for worker in workers] == ["100.x.x.x:50052"]


def test_cluster_runtime_parses_openai_sse():
    def handler(request: httpx.Request) -> httpx.Response:
        body = (
            'data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'
            'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n'
            'data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}],'
            '"usage":{"prompt_tokens":2,"completion_tokens":2}}\n\n'
            "data: [DONE]\n\n"
        )
        return httpx.Response(
            200,
            headers={"content-type": "text/event-stream"},
            content=body.encode("utf-8"),
        )

    runtime = ClusterRuntime("http://head.invalid", "key", "cluster-model")
    runtime._client = httpx.AsyncClient(
        base_url="http://head.invalid", transport=httpx.MockTransport(handler)
    )

    async def run():
        chunks = []
        async for chunk in runtime.chat_stream(
            [ChatMessage(role="user", content="hi")],
            GenerationOptions(model="cluster-model", max_tokens=8),
        ):
            chunks.append(chunk)
        await runtime.aclose()
        return chunks

    chunks = asyncio.run(run())
    text = "".join(chunk.delta for chunk in chunks)
    assert text == "hello world"
    assert chunks[-1].done is True
    assert chunks[-1].usage is not None
    assert chunks[-1].usage.completion_tokens == 2
