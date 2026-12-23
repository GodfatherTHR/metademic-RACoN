"""Tests for the coordinator voice routing/artifact bridge."""
from __future__ import annotations

from fastapi.testclient import TestClient

from backend.racon.api.app import app
from backend.racon.api.voice_artifacts import VoiceArtifactStore, reset_voice_artifact_store
from protocols import TaskType


def test_protocol_has_voice_task_types():
    assert TaskType.AUDIO_TRANSCRIPTION.value == "audio_transcription"
    assert TaskType.SPEECH_SYNTHESIS.value == "speech_synthesis"


def test_voice_artifact_store_bounds_and_ownership():
    store = VoiceArtifactStore(max_artifacts=2, max_bytes=16, ttl_seconds=60)
    first = store.put(b"hello", "audio/wav", owner_node="node-a", task_id="task-1")
    assert first["artifact_id"].startswith("voice-")
    item = store.get(first["artifact_id"])
    assert item is not None and item["data"] == b"hello"
    assert item["owner_node"] == "node-a"
    second = store.put(b"world", "audio/wav", owner_node="node-b")
    third = store.put(b"again", "audio/wav", owner_node="node-c")
    assert store.get(first["artifact_id"]) is None  # oldest evicted by max_artifacts
    assert store.get(second["artifact_id"]) is not None
    assert store.get(third["artifact_id"]) is not None
    assert store.delete(second["artifact_id"]) is True
    assert store.get(second["artifact_id"]) is None
    try:
        store.put(b"x" * 20, "audio/wav")
        raise AssertionError("oversized artifact should be rejected")
    except ValueError:
        pass


def test_voice_status_endpoint_and_worker_auth_guard():
    reset_voice_artifact_store()
    client = TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"})
    status = client.get("/api/v1/network/voice/status")
    assert status.status_code == 200, status.text
    data = status.json()
    assert data["stt_model"] == "faster-whisper-small"
    assert data["tts_model"] == "neutts-mini-1"
    assert "stt_workers" in data and "tts_workers" in data

    # Worker artifact routes are exempt from API-token auth but require worker session auth.
    unauthorized = client.post(
        "/api/v1/network/voice/worker/artifact",
        content=b"audio",
        headers={"Content-Type": "audio/wav"},
    )
    assert unauthorized.status_code == 401
    assert unauthorized.json()["error"]["code"] == "worker_auth_failed"

    download = client.get("/api/v1/network/voice/worker/artifact/voice-missing")
    assert download.status_code == 401


def test_voice_speak_requires_text():
    reset_voice_artifact_store()
    client = TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"})
    response = client.post("/api/v1/network/voice/speak", json={"text": ""})
    assert response.status_code == 422
    response = client.post("/api/v1/network/voice/speak", json={"text": "hello"})
    # No voice candidate worker is active in the test coordinator state -> 503 fallback signal.
    if response.status_code == 503:
        assert response.json()["error"]["code"] == "no_voice_worker"
    else:
        assert response.status_code in (200, 502, 504)
