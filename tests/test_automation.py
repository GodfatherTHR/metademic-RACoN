"""Zero-config automation: persistent invites, auto-join, gateway keys, discovery, auto-connect."""
import json
import time

import httpx
from fastapi.testclient import TestClient

from protocols import (
    PROTOCOL_VERSION,
    EnrollmentRequest,
    HardwareCapabilities,
    NodeRole,
    generate_keypair,
    public_key_to_hex,
    sign_message,
)
from protocols.crypto import canonicalize_json
from racon.agent.crypto_store import AgentKeyStore
from racon.agent.worker import RaconAgent
from racon.cluster import discovery
from racon.cluster.auth import ApiKeyStore
from racon.cluster.config import WorkerEndpoint
from racon.coordinator.invites import InviteManager
from racon.coordinator.registry import NodeRegistry
from racon.coordinator.server import create_worker_api
from racon.coordinator.tasks import TaskManager


def test_worker_re_enrolls_when_session_expires(monkeypatch):
    """HTTP 401 from /tasks/claim must refresh the session instead of failing forever."""
    agent = RaconAgent(coordinator_url="http://127.0.0.1:8765")
    agent._session_token = "expired"
    agent._join_code = "join-code"
    enrollments = []
    monkeypatch.setattr(agent, "enroll", lambda code: enrollments.append(code) or True)

    class _Response:
        status_code = 401

    class _Client:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def post(self, *args, **kwargs):
            return _Response()

    monkeypatch.setattr("racon.agent.worker.httpx.Client", _Client)

    assert agent.check_and_execute_task() is False
    assert enrollments == ["join-code"]


def test_tool_unsupported_model_returns_clear_error(tmp_path, monkeypatch):
    """Ollama's "does not support tools" must not become a misleading engine error."""
    agent = RaconAgent(
        coordinator_url="http://coordinator",
        key_store=AgentKeyStore(key_path=tmp_path / "agent.key"),
        node_id_override="worker-tools",
    )

    class _StreamResponse:
        status_code = 400

        def read(self):
            return (
                b'{"error":"registry.ollama.ai/library/phi3.5:latest does not support tools"}'
            )

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    class _ProgressResponse:
        status_code = 200

    class _Client:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def close(self):
            return None

        def stream(self, *args, **kwargs):
            return _StreamResponse()

        def post(self, *args, **kwargs):
            return _ProgressResponse()

    monkeypatch.setattr("racon.agent.worker.httpx.Client", _Client)

    result, error = agent._execute_task_workload(
        "chat_completion",
        "phi3.5:latest",
        {
            "messages": [{"role": "user", "content": "write a file"}],
            "options": {"tools": [{"type": "function", "function": {"name": "write"}}]},
        },
        task_id="task-tools-1",
    )

    assert result == {}
    assert error is not None
    assert "does not support tool calling" in error
    assert "ModelStorageError" not in error


def test_invites_persist_across_restart(tmp_path):
    store = tmp_path / "invites.json"
    first = InviteManager(store_path=store)
    code = first.create_invite(max_uses=2)

    second = InviteManager(store_path=store)
    assert second.validate_and_consume(code) is True
    assert second.validate_and_consume(code) is True
    assert second.validate_and_consume(code) is False


def _enrollment(code, node_id="node-autotest"):
    priv, pub = generate_keypair()
    pub_hex = public_key_to_hex(pub)
    caps = HardwareCapabilities(
        cpu_name="Test CPU", cpu_cores=4, ram_total_mb=8000.0, ram_available_mb=4000.0,
        runtimes=[], os_name="Windows 11", rpc_endpoint="100.x.x.x:50052",
    )
    now = time.time()
    payload = canonicalize_json({
        "node_id": node_id, "public_key_hex": pub_hex, "invite_code": code,
        "role": NodeRole.CONTRIBUTOR.value, "capabilities": caps.model_dump(),
        "protocol_version": PROTOCOL_VERSION, "timestamp": now,
    })
    return EnrollmentRequest(
        node_id=node_id, public_key_hex=pub_hex, invite_code=code,
        role=NodeRole.CONTRIBUTOR, capabilities=caps,
        protocol_version=PROTOCOL_VERSION, timestamp=now,
        signature=sign_message(priv, payload),
    ), priv, pub_hex


def _coordinator(tmp_path, auto_join="RCN-TEST-JOIN"):
    priv, _pub = generate_keypair()
    registry = NodeRegistry(coordinator_public_key_hex="0" * 64)
    app = create_worker_api(
        registry=registry,
        invites=InviteManager(store_path=tmp_path / "invites.json"),
        tasks=TaskManager(coordinator_private_key=priv),
        auto_approve=True,
        auto_join_code=auto_join,
        gateway_keys_path=tmp_path / "api_keys.json",
    )
    return app, registry


def test_auto_join_enrolls_and_issues_gateway_key(tmp_path):
    app, registry = _coordinator(tmp_path)
    req, _priv, _pub = _enrollment("RCN-TEST-JOIN")
    with TestClient(app) as client:
        resp = client.post("/enroll", json=req.model_dump(mode="json"))
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "approved"
    assert body["trust_state"] == "approved"
    assert body["gateway_key"].startswith("rk_")

    store = ApiKeyStore(tmp_path / "api_keys.json")
    assert store.verify(body["gateway_key"]) is True
    assert len(registry.list_nodes()) == 1


def test_wrong_join_code_is_rejected(tmp_path):
    app, _ = _coordinator(tmp_path)
    req, _priv, _pub = _enrollment("RCN-WRONG-CODE")
    with TestClient(app) as client:
        resp = client.post("/enroll", json=req.model_dump(mode="json"))
    body = resp.json()
    assert body["status"] == "rejected"
    assert body.get("gateway_key") is None


def test_discover_reports_auto_join(tmp_path):
    app, _ = _coordinator(tmp_path)
    with TestClient(app) as client:
        body = client.get("/discover").json()
    assert body["service"] == "racon-worker-ingress"
    assert body["auto_join"] is True
    assert body["gateway_url"].startswith("https://")


def test_discovery_returns_only_approved_rpc_workers(monkeypatch):
    nodes = [
        {"node_id": "n1", "trust_state": "approved",
         "capabilities": {"rpc_endpoint": "100.x.x.x:50052"}},
        {"node_id": "n2", "trust_state": "pending",
         "capabilities": {"rpc_endpoint": "100.x.x.x:50052"}},
        {"node_id": "n3", "trust_state": "approved",
         "capabilities": {"rpc_endpoint": "127.0.0.1:50052"}},
        {"node_id": "n4", "trust_state": "approved", "capabilities": {}},
    ]

    class Resp:
        status_code = 200

        def json(self):
            return nodes

    monkeypatch.setattr(discovery.httpx, "get", lambda *a, **k: Resp())
    workers = discovery.discover_workers()
    assert workers == [WorkerEndpoint(name="n1", host="100.x.x.x", port=50052)]


def test_discovery_returns_empty_when_admin_down(monkeypatch):
    def boom(*args, **kwargs):
        raise httpx.ConnectError("down")

    monkeypatch.setattr(discovery.httpx, "get", boom)
    assert discovery.discover_workers() == []


def test_auto_connect_binds_tailscale_and_starts_rpc(monkeypatch):
    agent = RaconAgent(node_id_override="node-autoconnect")
    started = {}

    monkeypatch.setattr(agent, "detect_bind_ip", staticmethod(lambda: "100.x.x.x"))

    def fake_enroll(code):
        started["code"] = code
        return True

    def fake_start(host="127.0.0.1", port=50052, threads=4):
        started["host"] = host
        started["port"] = port
        agent.rpc_endpoint = f"{host}:{port}"
        return True

    monkeypatch.setattr(agent, "enroll", fake_enroll)
    monkeypatch.setattr(agent, "start_rpc_worker", fake_start)

    ok, message = agent.auto_connect(join_code="RCN-JOIN")
    assert ok is True
    assert started["code"] == "RCN-JOIN"
    assert started["host"] == "100.x.x.x"
    assert agent.status.coordinator_url.startswith(("http://", "https://"))
    assert "RPC listening on 100.x.x.x" in message


def test_auto_connect_never_binds_all_interfaces(monkeypatch):
    agent = RaconAgent(node_id_override="node-wildcard")
    seen = {}

    monkeypatch.setattr(agent, "enroll", lambda code: True)

    def fake_start(host="127.0.0.1", port=50052, threads=4):
        seen["host"] = host
        agent.rpc_endpoint = f"{host}:{port}"
        return True

    monkeypatch.setattr(agent, "start_rpc_worker", fake_start)
    ok, _ = agent.auto_connect(rpc_bind="0.0.0.0")
    assert ok is True
    assert seen["host"] == "127.0.0.1"


def test_advertised_models_are_cached_between_heartbeats(monkeypatch):
    """The 5s heartbeat must not probe Ollama and rescan the model directory every beat."""
    from racon.agent import worker as worker_module

    calls = {"http": 0}

    class FakeResponse:
        status_code = 200

        def json(self):
            return {"models": [{"name": "qwen2.5:0.5b"}]}

    def fake_get(*args, **kwargs):
        calls["http"] += 1
        return FakeResponse()

    class FakeManager:
        def __init__(self, *args, **kwargs):
            pass

        def installed(self):
            return []

    monkeypatch.setattr(worker_module.httpx, "get", fake_get)
    monkeypatch.setattr("racon.models.manager.ModelManager", FakeManager)

    agent = RaconAgent(node_id_override="node-inventory-cache")
    first = agent._advertised_models()
    second = agent._advertised_models()

    assert first == second == ["qwen2.5:0.5b"]
    assert calls["http"] == 1

    forced = agent._advertised_models(force=True)
    assert forced == ["qwen2.5:0.5b"]
    assert calls["http"] == 2


def test_advertised_models_require_a_usable_runtime(monkeypatch):
    from racon.agent import worker as worker_module
    import racon.runtime.mistralrs as mistralrs_module

    class FakeManager:
        def __init__(self, *args, **kwargs):
            pass

        def installed(self):
            return [FakeModel("installed-model")]

    class FakeModel:
        def __init__(self, model_id):
            self.id = model_id

    def offline(*args, **kwargs):
        raise ConnectionError("no Ollama daemon")

    monkeypatch.setattr(worker_module.httpx, "get", offline)
    monkeypatch.setattr("racon.models.manager.ModelManager", FakeManager)
    monkeypatch.setattr(
        "racon.runtime.distributed_gguf.find_llama_tool", lambda name: None
    )
    monkeypatch.setattr(mistralrs_module, "mistralrs_available", lambda: False)

    agent = RaconAgent(node_id_override="node-runtime-gate")
    assert agent._advertised_models(force=True) == []
    assert agent._runtime_state["runtime_ready"] is False

    monkeypatch.setattr(
        "racon.runtime.distributed_gguf.find_llama_tool",
        lambda name: r"C:\llama\llama-server.exe",
    )
    assert agent._advertised_models(force=True) == ["installed-model"]
    assert agent._runtime_state["runtime_ready"] is True

    monkeypatch.setattr(
        "racon.runtime.distributed_gguf.find_llama_tool", lambda name: None
    )
    monkeypatch.setattr(mistralrs_module, "mistralrs_available", lambda: True)
    monkeypatch.setattr(
        mistralrs_module, "mistralrs_probe", lambda **kwargs: {"ok": True}
    )
    assert agent._advertised_models(force=True) == ["installed-model"]
    assert "mistralrs" in agent._runtime_state["runtime_name"]
