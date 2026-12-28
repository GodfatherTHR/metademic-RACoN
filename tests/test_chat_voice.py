"""Tests for web-chat voice helpers and worker-first/server-fallback endpoints."""
from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import pytest
from fastapi.testclient import TestClient

CHAT_DIR = Path(__file__).resolve().parents[1] / "chat"
if str(CHAT_DIR) not in sys.path:
    sys.path.insert(0, str(CHAT_DIR))

import voice  # noqa: E402


@pytest.fixture(autouse=True)
def _isolate_tts_cache(tmp_path, monkeypatch):
    cache_dir = tmp_path / "tts-cache"
    monkeypatch.setattr(voice, "tts_cache_directory", lambda: cache_dir)
    voice.reset_tts_cache(clear_disk=True)
    yield
    voice.reset_tts_cache(clear_disk=True)


def test_split_tts_text_keeps_short_and_splits_long():
    assert voice.split_tts_text("  Hello   world. ") == ["Hello world."]
    long_text = " ".join(f"Sentence number {i} talks about RACoN voice chat." for i in range(30))
    chunks = voice.split_tts_text(long_text, max_chars=120)
    assert len(chunks) > 1
    assert all(0 < len(chunk) <= 120 for chunk in chunks)
    assert " ".join(chunks).replace("  ", " ") == " ".join(long_text.split())


def test_pcm16_wav_bytes_is_valid_wav():
    samples = np.array([0.0, 0.5, -0.5, 1.0, -1.0], dtype=np.float32)
    wav = voice.pcm16_wav_bytes(samples, 24000)
    assert wav[:4] == b"RIFF"
    assert wav[8:12] == b"WAVE"
    assert len(wav) > 44


def test_voice_status_reports_missing_models(tmp_path, monkeypatch):
    monkeypatch.setattr(voice, "model_root", lambda: tmp_path)
    status = voice.status()
    assert status["stt"]["installed"] is False
    assert status["tts"]["installed"] is False
    assert "model.bin" in status["stt"]["missing_files"]
    assert status["stt"]["model"] == voice.settings.voice_stt_model


def test_voice_status_detects_installed_model_files(tmp_path, monkeypatch):
    monkeypatch.setattr(voice, "model_root", lambda: tmp_path)
    stt = tmp_path / voice.settings.voice_stt_model
    stt.mkdir(parents=True)
    for name in voice.STT_REQUIRED_FILES:
        (stt / name).write_bytes(b"x")
    status = voice.status()
    assert status["stt"]["installed"] is True
    assert status["stt"]["missing_files"] == []


def _chat_app():
    import app as chat_app  # noqa: PLC0415
    return chat_app


def test_voice_transcribe_falls_back_to_server(monkeypatch):
    chat_app = _chat_app()

    async def no_worker(*args, **kwargs):
        return None

    monkeypatch.setattr(chat_app, "_coordinator_voice_transcribe", no_worker)
    monkeypatch.setattr(
        chat_app.voice,
        "transcribe_audio",
        lambda data, mime, language=None: {
            "text": "hello from the server",
            "language": "en",
            "duration_s": 1.2,
            "model": "faster-whisper-small",
        },
    )
    client = TestClient(chat_app.app)
    response = client.post(
        "/chat/api/voice/transcribe",
        files={"audio": ("voice.webm", b"fake-audio", "audio/webm")},
    )
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["text"] == "hello from the server"
    assert data["source"] == "server"
    assert data["model"] == "faster-whisper-small"


def test_voice_transcribe_uses_worker_first(monkeypatch):
    chat_app = _chat_app()

    async def worker_result(*args, **kwargs):
        return {
            "text": "worker heard me",
            "language": "en",
            "duration_s": 0.8,
            "node_id": "node-voice",
            "model": "faster-whisper-small",
        }

    monkeypatch.setattr(chat_app, "_coordinator_voice_transcribe", worker_result)
    monkeypatch.setattr(
        chat_app.voice,
        "transcribe_audio",
        lambda *args, **kwargs: pytest.fail("server fallback should not run when worker succeeds"),
    )
    client = TestClient(chat_app.app)
    response = client.post(
        "/chat/api/voice/transcribe",
        files={"audio": ("voice.webm", b"fake-audio", "audio/webm")},
    )
    assert response.status_code == 200
    data = response.json()
    assert data["source"] == "worker"
    assert data["node_id"] == "node-voice"


def test_voice_speak_falls_back_to_server(monkeypatch):
    chat_app = _chat_app()

    async def no_worker(*args, **kwargs):
        return None

    monkeypatch.setattr(chat_app, "_coordinator_voice_speak", no_worker)
    monkeypatch.setattr(
        chat_app.voice,
        "synthesize_speech",
        lambda text, voice_name=None, language=None: {
            "audio": b"RIFFfakewav",
            "mime": "audio/wav",
            "duration_s": 0.5,
            "model": "neutts-mini-1",
        },
    )
    client = TestClient(chat_app.app)
    response = client.post("/chat/api/voice/speak", json={"text": "hello there"})
    assert response.status_code == 200, response.text
    assert response.content == b"RIFFfakewav"
    assert response.headers["content-type"].startswith("audio/wav")
    assert response.headers["x-racon-voice-source"] == "server"


def test_voice_speak_returns_worker_audio(monkeypatch):
    chat_app = _chat_app()

    async def worker_audio(*args, **kwargs):
        return {
            "audio": b"RIFFworkerwav",
            "content_type": "audio/wav",
            "source": "worker",
            "node_id": "node-voice",
            "model": "neutts-mini-1",
        }

    monkeypatch.setattr(chat_app, "_coordinator_voice_speak", worker_audio)
    client = TestClient(chat_app.app)
    response = client.post("/api/../chat/api/voice/speak", json={"text": "hello"})
    assert response.status_code == 200
    assert response.content == b"RIFFworkerwav"
    assert response.headers["x-racon-voice-source"] == "worker"


def test_voice_speak_unavailable_returns_503(monkeypatch):
    chat_app = _chat_app()

    async def no_worker(*args, **kwargs):
        return None

    def unavailable(*args, **kwargs):
        raise chat_app.voice.VoiceError("NeuTTS model is not installed")

    monkeypatch.setattr(chat_app, "_coordinator_voice_speak", no_worker)
    monkeypatch.setattr(chat_app.voice, "synthesize_speech", unavailable)
    client = TestClient(chat_app.app)
    response = client.post("/chat/api/voice/speak", json={"text": "hello"})
    assert response.status_code == 503
    assert response.json()["error"]["code"] == "voice_unavailable"


def test_tts_cache_key_normalizes_and_separates_voice():
    assert voice.tts_cache_key("  Hello   world. ") == voice.tts_cache_key("Hello world.")
    assert voice.tts_cache_key("Hello") != voice.tts_cache_key("Hello", voice="other")
    assert voice.tts_cache_key("Hello") != voice.tts_cache_key("Hello", language="es")


def test_tts_cache_persists_to_disk():
    key = voice.tts_cache_key("Replay this cached answer")
    voice.tts_cache_put(
        key,
        {
            "audio": b"RIFFcache",
            "content_type": "audio/wav",
            "source": "server",
            "model": "neutts-mini-1",
        },
    )
    voice.reset_tts_cache()  # clear memory only; disk entry should remain
    cached = voice.tts_cache_get(key)
    assert cached is not None
    assert cached["audio"] == b"RIFFcache"
    assert cached["content_type"] == "audio/wav"
    assert cached["source"] == "server"


def test_voice_speak_caches_audio_and_skips_second_synthesis(monkeypatch):
    chat_app = _chat_app()
    calls = {"count": 0}

    async def worker_audio(*args, **kwargs):
        calls["count"] += 1
        return {
            "audio": b"RIFFcachedwav",
            "content_type": "audio/wav",
            "source": "worker",
            "node_id": "node-voice",
            "model": "neutts-mini-1",
        }

    monkeypatch.setattr(chat_app, "_coordinator_voice_speak", worker_audio)
    monkeypatch.setattr(
        chat_app.voice,
        "synthesize_speech",
        lambda *args, **kwargs: pytest.fail("server fallback should not run for cached text"),
    )
    client = TestClient(chat_app.app)
    first = client.post("/chat/api/voice/speak", json={"text": "cache this reply"})
    second = client.post("/chat/api/voice/speak", json={"text": "cache this reply"})
    assert first.status_code == 200, first.text
    assert second.status_code == 200, second.text
    assert first.content == b"RIFFcachedwav"
    assert second.content == b"RIFFcachedwav"
    assert first.headers["x-racon-voice-cache"] == "miss"
    assert second.headers["x-racon-voice-cache"] == "hit"
    assert first.headers["x-racon-voice-source"] == "worker"
    assert second.headers["x-racon-voice-source"] == "worker"
    assert "max-age" in first.headers["cache-control"]
    assert calls["count"] == 1


def test_voice_status_endpoint(monkeypatch):
    chat_app = _chat_app()

    async def workers():
        return {"stt_workers": 1, "tts_workers": 2, "stt_free": 1, "tts_free": 1}

    monkeypatch.setattr(chat_app, "_voice_worker_status", workers)
    monkeypatch.setattr(
        chat_app.voice,
        "status",
        lambda: {"enabled": True, "stt": {"available": True}, "tts": {"available": False}},
    )
    client = TestClient(chat_app.app)
    response = client.get("/chat/api/voice/status")
    assert response.status_code == 200
    data = response.json()
    assert data["enabled"] is True
    assert data["workers"]["stt_workers"] == 1
    assert data["server"]["stt"]["available"] is True
