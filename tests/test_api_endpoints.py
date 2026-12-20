"""Comprehensive test suite for RACoN FastAPI REST endpoints."""
import pytest
from fastapi.testclient import TestClient

from backend.racon.api.app import app


@pytest.fixture(scope="module")
def client():
    with TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"}) as c:
        yield c


def test_health_endpoint(client):
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json()["status"] == "ok"


def test_webchat_bridge_routes_are_registered(client):
    availability = client.get("/api/v1/network/availability")
    assert availability.status_code == 200, availability.text
    data = availability.json()
    assert "reachable" not in data
    assert "free_count" in data
    assert "online_count" in data
    assert "nodes" in data
    node_chat = client.post("/api/v1/network/node-chat", json={})
    assert node_chat.status_code != 404
    assert node_chat.status_code == 422


def test_status_endpoint(client):
    r = client.get("/api/v1/status")
    assert r.status_code == 200
    data = r.json()
    assert data["status"] == "online"
    assert "hardware" in data
    assert data["hardware"]["cpu_name"] != ""
    assert data["hardware"]["ram_total_mb"] > 0


def test_nodes_endpoint(client):
    r = client.get("/api/v1/nodes")
    assert r.status_code == 200
    nodes = r.json()
    assert isinstance(nodes, list)
    assert len(nodes) >= 1
    # Check local node exists
    local = next((n for n in nodes if n["is_local"]), None)
    assert local is not None
    assert local["cpu_cores"] > 0


def test_models_endpoint(client):
    r = client.get("/api/v1/models")
    assert r.status_code == 200
    models = r.json()
    assert isinstance(models, list)


def test_model_catalog_endpoint(client):
    r = client.get("/api/v1/models/catalog")
    assert r.status_code == 200
    data = r.json()
    assert "catalog" in data
    assert "installed_count" in data
    assert "total_available" in data
    assert len(data["catalog"]) >= 5
    # Verify Handy-style fields are populated
    first = data["catalog"][0]
    assert "accuracy_score" in first
    assert "speed_score" in first
    assert "size_display" in first
    assert "tags" in first


def test_network_tier_models_appear_in_the_catalog(client):
    r = client.get("/api/v1/models/catalog")
    data = r.json()
    by_id = {item["id"]: item for item in data["catalog"]}
    entry = by_id["Qwen3.5-9B-The-Defiant-Fable-Uncnr-Heretic-NEO-MAX-MTP-Q4_K_M"]
    assert entry["hardware_tier"] == "medium_gpu"
    assert entry["min_vram_mb"] == 8192.0
    assert entry["filename"].endswith(".gguf")
    assert entry["sha256"]
    assert entry["files"][0]["url"].startswith("https://huggingface.co/")


def test_model_suggestions_endpoint_uses_measured_hardware(client):
    r = client.get("/api/v1/models/suggestions?limit=3")
    assert r.status_code == 200
    data = r.json()
    assert data["hardware_tier"] in ("cpu", "low_gpu", "medium_gpu", "high_gpu")
    assert 0 < len(data["suggestions"]) <= 3
    for item in data["suggestions"]:
        assert item["hardware_tier"] in ("cpu", "low_gpu", "medium_gpu", "high_gpu")
        assert item["files"][0]["url"].startswith("https://huggingface.co/")


def test_engine_load_forwards_context_size(client, monkeypatch):
    from backend.racon.api import routes_engine

    calls = {}

    class FakeEngine:
        async def load_model(self, model, *, context_size=None):
            calls["model"] = model
            calls["context_size"] = context_size
            return {"model": {"id": model}, "load_ms": 0.0, "estimate": None}

    monkeypatch.setattr(routes_engine, "get_engine", lambda: FakeEngine())
    response = client.post(
        "/api/v1/engine/load", json={"model": "test-model", "context_size": 16384}
    )
    assert response.status_code == 200, response.text
    assert calls == {"model": "test-model", "context_size": 16384}


def test_model_pull_and_status_endpoint(client):
    r = client.post("/api/v1/models/pull", json={"model_name": "qwen2.5:0.5b"})
    assert r.status_code == 200
    data = r.json()
    assert data["status"] == "initiated"

    r_status = client.get("/api/v1/models/pull/status?model_name=qwen2.5:0.5b")
    assert r_status.status_code == 200
    status_data = r_status.json()
    assert "status" in status_data
    assert "percentage" in status_data


def test_scheduler_preview_endpoint(client):
    r = client.post(
        "/api/v1/scheduler/preview",
        json={
            "scenario_name": "Multiple Feasible Candidates",
            "objective": "balanced",
            "mode": "deterministic",
        },
    )
    assert r.status_code == 200
    data = r.json()
    assert data["success"] is True
    assert data["final_choice"] is not None
    assert len(data["evaluations"]) == 3


def test_scheduler_preview_infeasible(client):
    r = client.post(
        "/api/v1/scheduler/preview",
        json={
            "scenario_name": "No Feasible Solution",
            "objective": "balanced",
            "mode": "deterministic",
        },
    )
    assert r.status_code == 200
    data = r.json()
    assert data["success"] is False
    assert data["final_choice"] is None
    assert data["failure_reason"] is not None


def test_jobs_endpoint(client):
    r = client.get("/api/v1/jobs")
    assert r.status_code == 200
    assert isinstance(r.json(), list)


def test_benchmarks_endpoint(client):
    r = client.get("/api/v1/benchmarks")
    assert r.status_code == 200
    benches = r.json()
    assert isinstance(benches, list)
    # The preview scheduler test above recorded a benchmark
    assert len(benches) >= 1


def test_settings_get_and_put(client):
    r = client.put("/api/v1/settings", json={"key": "test_param", "value": "test_val"})
    assert r.status_code == 200

    r = client.get("/api/v1/settings")
    assert r.status_code == 200
    data = r.json()
    assert data.get("test_param") == "test_val"


def test_logs_endpoint(client):
    r = client.get("/api/v1/logs?limit=10")
    assert r.status_code == 200
    logs = r.json()
    assert isinstance(logs, list)
    assert len(logs) >= 1


def test_openai_compatibility_models(client):
    """Verify OpenAI-compatible /v1/models endpoint reports real catalog and installed models."""
    r = client.get("/v1/models")
    assert r.status_code == 200
    data = r.json()
    assert data["object"] == "list"
    assert len(data["data"]) >= 1
    model_ids = [m["id"] for m in data["data"]]
    assert "gemma-3-1b-racon" in model_ids
    # Every advertised entry states whether the bytes are actually present.
    assert all("installed" in m["racon"] for m in data["data"])


def test_network_models_advertise_the_configured_context_ceiling(client):
    from racon.settings import get_settings

    data = client.get("/v1/models").json()
    entry = next(model for model in data["data"] if model["id"] == "racon")
    assert entry["racon"]["context_length"] == get_settings().context_size


class _StubEngine:
    """Minimal engine double: proves the route wiring without a real model runtime."""

    runtime_name = "llama_cpp"

    def __init__(self, fail: bool = False) -> None:
        self.fail = fail

    async def chat(self, messages, **kwargs):
        if self.fail:
            from racon.runtime.types import RuntimeUnavailableError

            raise RuntimeUnavailableError("llama-server is not running", {"hint": "install llama.cpp"})
        from racon.runtime.types import ChatResult, ChatUsage

        return ChatResult(
            text="real answer from the runtime",
            model=kwargs.get("model", "test-model"),
            runtime="llama_cpp",
            usage=ChatUsage(prompt_tokens=7, completion_tokens=5),
            duration_ms=120.0,
            time_to_first_token_ms=30.0,
            finish_reason="stop",
        )

    async def chat_stream(self, messages, **kwargs):
        from racon.runtime.types import ChatChunk, ChatUsage

        for piece in ("real ", "streamed ", "answer"):
            yield ChatChunk(delta=piece)
        yield ChatChunk(done=True, finish_reason="stop", usage=ChatUsage(4, 3))


def _patch_engine(monkeypatch, engine):
    from backend.racon.api import routes_engine

    monkeypatch.setattr(routes_engine, "get_engine", lambda: engine)


def test_openai_compatibility_chat_completions(client, monkeypatch):
    """Verify /v1/chat/completions returns the runtime's real text and measured usage."""
    _patch_engine(monkeypatch, _StubEngine())
    r = client.post(
        "/v1/chat/completions",
        json={
            "model": "gemma-3-1b-racon",
            "messages": [{"role": "user", "content": "Hello RACoN!"}],
            "max_tokens": 16,
            "stream": False,
        },
    )
    assert r.status_code == 200
    data = r.json()
    assert data["object"] == "chat.completion"
    assert data["choices"][0]["message"]["content"] == "real answer from the runtime"
    assert data["usage"]["completion_tokens"] == 5
    assert data["racon"]["runtime"] == "llama_cpp"


def test_chat_completions_accepts_a_262k_max_tokens_budget(client, monkeypatch):
    _patch_engine(monkeypatch, _StubEngine())
    response = client.post(
        "/v1/chat/completions",
        json={
            "model": "gemma-3-1b-racon",
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 262_144,
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["choices"][0]["message"]["content"] == "real answer from the runtime"


def test_chat_completions_reports_runtime_failure_instead_of_faking_output(client, monkeypatch):
    """A missing runtime must surface as a structured 503, never a canned assistant reply."""
    _patch_engine(monkeypatch, _StubEngine(fail=True))
    r = client.post(
        "/v1/chat/completions",
        json={"model": "gemma-3-1b-racon", "messages": [{"role": "user", "content": "hi"}]},
    )
    assert r.status_code == 503
    body = r.json()
    assert body["error"]["code"] == "runtime_unavailable"
    assert "choices" not in body


def test_chat_completions_auto_uses_smart_router(client, monkeypatch):
    from backend.racon.api import routes_engine
    from backend.racon.orchestration.model_router import ModelProfile

    async def fake_profiles(_engine):
        return [
            ModelProfile(
                name="test-model",
                capabilities=frozenset(
                    {"text_generation", "chat", "info", "creative", "code"}
                ),
            )
        ]

    monkeypatch.setattr(routes_engine, "build_profiles_from_engine", fake_profiles)
    _patch_engine(monkeypatch, _StubEngine())

    response = client.post(
        "/v1/chat/completions",
        json={
            "model": "auto",
            "messages": [{"role": "user", "content": "write python code to sort a list"}],
            "max_tokens": 16,
        },
    )
    assert response.status_code == 200
    body = response.json()
    assert body["choices"][0]["message"]["content"] == "real answer from the runtime"
    router = body["racon"]["router"]
    assert router["selected_model"] == "test-model"
    assert router["classification"]["category"] == "code"


def test_scheduler_route_preview(client, monkeypatch):
    from backend.racon.api import routes_scheduler
    from backend.racon.orchestration.model_router import ModelProfile

    async def fake_profiles(_engine):
        return [
            ModelProfile(
                name="code-model",
                capabilities=frozenset({"text_generation", "chat", "code"}),
            )
        ]

    monkeypatch.setattr(routes_scheduler, "build_profiles_from_engine", fake_profiles)
    response = client.post(
        "/api/v1/scheduler/route",
        json={"prompt": "write a python function to reverse a list"},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["selected_model"] == "code-model"
    assert data["classification"]["category"] == "code"


def test_chat_completions_streams_sse(client, monkeypatch):
    """Streaming must emit real deltas and terminate with [DONE]."""
    _patch_engine(monkeypatch, _StubEngine())
    with client.stream(
        "POST",
        "/v1/chat/completions",
        json={
            "model": "gemma-3-1b-racon",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": True,
        },
    ) as response:
        assert response.status_code == 200
        body = "".join(response.iter_text())
    assert "real " in body
    assert "data: [DONE]" in body
    assert '"usage"' in body


def test_v1_surface_requires_authentication():
    """The OpenAI-compatible surface is authenticated, not open on the loopback port."""
    from fastapi.testclient import TestClient

    from backend.racon.api.app import app

    with TestClient(app) as anonymous:
        assert anonymous.get("/v1/models").status_code == 401


def test_openai_alias_and_trailing_slash_variants(client, monkeypatch):
    """A client base URL may omit /v1 or add a trailing slash without getting a 405."""
    _patch_engine(monkeypatch, _StubEngine())
    payload = {
        "model": "gemma-3-1b-racon",
        "messages": [{"role": "user", "content": "Hello RACoN!"}],
        "max_tokens": 16,
    }
    for path in (
        "/chat/completions",
        "/chat/completions/",
        "/v1/chat/completions/",
    ):
        response = client.post(path, json=payload)
        assert response.status_code == 200, (path, response.text)
        assert response.json()["choices"][0]["message"]["content"] == "real answer from the runtime"


def test_unknown_openai_endpoint_is_a_json_404(client):
    response = client.post("/v1/responses", json={"model": "racon", "input": "hi"})
    assert response.status_code == 404
    body = response.json()
    assert body["error"]["code"] == "unknown_endpoint"
    assert "chat/completions" in body["error"]["message"]


def test_wrong_method_on_chat_endpoint_is_a_json_404(client):
    """The SPA catch-all must not turn an unsupported method into a routing 405."""
    response = client.get("/v1/chat/completions")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "unknown_endpoint"


def test_unknown_api_endpoint_is_a_json_404(client):
    response = client.get("/api/v1/does-not-exist")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "not_found"

