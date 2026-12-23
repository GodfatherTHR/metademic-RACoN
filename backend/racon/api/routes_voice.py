"""Voice bridge routes for web chat and voice-capable workers.

Chat routes (`/api/v1/network/voice/...`) are protected by the normal API token middleware.
They select an approved, online, free worker that advertises the required voice model and
feature, create a signed task in the coordinator task plane, wait for the result, and
return either JSON text (STT) or WAV bytes (TTS). If no worker is available/free the route
returns 503 `no_voice_worker` so the chat service can fall back to its own server runtime.

Worker artifact routes under `/api/v1/network/voice/worker/...` are exempted from token
auth in app.py and authenticated with the worker's node id + session token headers; they
only exchange bounded, short-lived audio bytes for an assigned task.
"""
from __future__ import annotations

import asyncio
import logging
import time
from typing import Any, Optional

from fastapi import APIRouter, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from protocols import TaskType, TrustState
from racon import netdefaults

from .coordinator_state import get_coordinator_state
from .voice_artifacts import MAX_ARTIFACT_BYTES, get_voice_artifact_store

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/network/voice", tags=["Voice Bridge"])

STT_MODEL_ID = "faster-whisper-small"
TTS_MODEL_ID = "neutts-mini-1"
VOICE_STT_FEATURE = "voice_stt"
VOICE_TTS_FEATURE = "voice_tts"
ONLINE_WINDOW_SECONDS = 30.0
VOICE_TASK_TIMEOUT_S = 150.0
VOICE_POLL_INTERVAL_S = 0.15


class SpeakRequest(BaseModel):
    text: str = Field(..., min_length=1, max_length=4000)
    voice: Optional[str] = Field(default=None, max_length=80)
    language: Optional[str] = Field(default=None, max_length=16)


def _voice_error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(
        status_code=status,
        content={"error": {"code": code, "message": message}},
    )


def _online_voice_nodes(feature: str, model_id: str) -> list[Any]:
    """Approved, online, free nodes serving *model_id* with *feature*."""
    state = get_coordinator_state()
    now = time.time()
    ranked: list[tuple[int, str, Any]] = []
    for node in state.registry.list_nodes():
        if node.trust_state != TrustState.APPROVED:
            continue
        if now - float(node.last_heartbeat or 0.0) > ONLINE_WINDOW_SECONDS:
            continue
        features = {str(item) for item in (getattr(node, "features", None) or [])}
        if feature not in features:
            continue
        models = {str(item).strip().lower() for item in (getattr(node, "models", None) or [])}
        if model_id.lower() not in models:
            continue
        busy = {str(item) for item in (getattr(node, "active_tasks", None) or [])}
        try:
            busy.update(state.tasks.busy_task_ids_for_node(str(node.node_id)))
        except Exception:
            pass
        slots = max(1, int(getattr(node, "slots", 1) or 1))
        if len(busy) >= slots:
            continue
        ranked.append((len(busy), str(node.node_id), node))
    ranked.sort(key=lambda item: (item[0], item[1]))
    return [item[2] for item in ranked]


def _all_online_voice_nodes(feature: str, model_id: str) -> list[Any]:
    state = get_coordinator_state()
    now = time.time()
    out: list[Any] = []
    for node in state.registry.list_nodes():
        if node.trust_state != TrustState.APPROVED:
            continue
        if now - float(node.last_heartbeat or 0.0) > ONLINE_WINDOW_SECONDS:
            continue
        features = {str(item) for item in (getattr(node, "features", None) or [])}
        models = {str(item).strip().lower() for item in (getattr(node, "models", None) or [])}
        if feature in features and model_id.lower() in models:
            out.append(node)
    return out


@router.get("/status")
async def voice_status() -> dict[str, Any]:
    return {
        "stt_model": STT_MODEL_ID,
        "tts_model": TTS_MODEL_ID,
        "stt_workers": len(_all_online_voice_nodes(VOICE_STT_FEATURE, STT_MODEL_ID)),
        "tts_workers": len(_all_online_voice_nodes(VOICE_TTS_FEATURE, TTS_MODEL_ID)),
        "stt_free": len(_online_voice_nodes(VOICE_STT_FEATURE, STT_MODEL_ID)),
        "tts_free": len(_online_voice_nodes(VOICE_TTS_FEATURE, TTS_MODEL_ID)),
    }


async def _wait_for_voice_task(task_id: str, timeout_s: float) -> Optional[dict[str, Any]]:
    state = get_coordinator_state()
    deadline = time.monotonic() + max(1.0, timeout_s)
    while time.monotonic() < deadline:
        entry = state.tasks.get_task(task_id)
        if entry and str(entry.get("state") or "") in ("completed", "failed", "cancelled"):
            return entry
        await asyncio.sleep(VOICE_POLL_INTERVAL_S)
    state.tasks.cancel_task(task_id, "Voice task timed out")
    return None


def _worker_headers(request: Request) -> tuple[str, str]:
    node_id = request.headers.get("x-racon-node", "").strip()
    token = request.headers.get("x-racon-session-token", "").strip()
    return node_id, token


def _authenticate_worker(request: Request) -> tuple[Optional[str], Optional[JSONResponse]]:
    state = get_coordinator_state()
    node_id, token = _worker_headers(request)
    if not node_id or not token or not state.registry.authenticate_session(node_id, token):
        return None, _voice_error(401, "worker_auth_failed", "Valid worker session required.")
    return node_id, None


@router.post("/worker/artifact")
async def upload_worker_artifact(request: Request):
    node_id, error = _authenticate_worker(request)
    if error is not None:
        return error
    task_id = request.headers.get("x-racon-task-id", "").strip()
    state = get_coordinator_state()
    if not task_id:
        return _voice_error(400, "missing_task_id", "X-RACoN-Task-Id header is required.")
    task = state.tasks.get_task(task_id)
    if task is None or str(task.get("node_id") or "") != node_id:
        return _voice_error(403, "task_not_assigned", "Task is not assigned to this worker.")
    data = await request.body()
    if not data:
        return _voice_error(400, "empty_artifact", "Audio artifact is empty.")
    if len(data) > MAX_ARTIFACT_BYTES:
        return _voice_error(413, "artifact_too_large", "Audio artifact exceeds the limit.")
    mime = request.headers.get("content-type", "application/octet-stream").split(";")[0].strip()
    try:
        stored = get_voice_artifact_store().put(
            data,
            mime or "application/octet-stream",
            owner_node=node_id,
            task_id=task_id,
        )
    except ValueError as exc:
        return _voice_error(413, "artifact_too_large", str(exc))
    return stored


@router.get("/worker/artifact/{artifact_id}")
async def download_worker_artifact(artifact_id: str, request: Request):
    node_id, error = _authenticate_worker(request)
    if error is not None:
        return error
    artifact = get_voice_artifact_store().get(artifact_id)
    if artifact is None:
        return _voice_error(404, "artifact_not_found", "Audio artifact not found or expired.")
    owner = artifact.get("owner_node")
    if owner and owner != node_id:
        return _voice_error(403, "artifact_forbidden", "Artifact belongs to another worker task.")
    return Response(
        content=artifact["data"],
        media_type=artifact.get("mime") or "application/octet-stream",
        headers={"Cache-Control": "no-store"},
    )


@router.post("/transcribe")
async def network_transcribe(
    audio: UploadFile = File(...),
    language: Optional[str] = Form(None),
):
    nodes = _online_voice_nodes(VOICE_STT_FEATURE, STT_MODEL_ID)
    if not nodes:
        return _voice_error(
            503,
            "no_voice_worker",
            f"No active free worker is serving {STT_MODEL_ID}.",
        )
    max_bytes = 15 * 1024 * 1024
    data = await audio.read(max_bytes + 1)
    await audio.close()
    if not data:
        return _voice_error(400, "empty_audio", "Audio upload is empty.")
    if len(data) > max_bytes:
        return _voice_error(413, "audio_too_large", "Audio upload exceeds the size limit.")
    mime = (audio.content_type or "application/octet-stream").split(";")[0].strip()
    node = nodes[0]
    state = get_coordinator_state()
    try:
        stored = get_voice_artifact_store().put(
            data,
            mime,
            owner_node=str(node.node_id),
            ttl_seconds=300.0,
        )
    except ValueError as exc:
        return _voice_error(413, "audio_too_large", str(exc))
    artifact_id = stored["artifact_id"]
    try:
        envelope = state.tasks.create_task(
            node_id=str(node.node_id),
            task_type=TaskType.AUDIO_TRANSCRIPTION,
            model_name=STT_MODEL_ID,
            parameters={
                "audio_artifact_id": artifact_id,
                "audio_mime": mime,
                "language": (language or "").strip()[:16] or None,
            },
            expiry_seconds=VOICE_TASK_TIMEOUT_S + 30.0,
        )
    except Exception as exc:
        get_voice_artifact_store().delete(artifact_id)
        logger.warning("Could not create transcription task: %s", exc)
        return _voice_error(502, "voice_task_failed", f"Could not dispatch transcription: {exc}")
    try:
        entry = await _wait_for_voice_task(envelope.task_id, VOICE_TASK_TIMEOUT_S)
    finally:
        get_voice_artifact_store().delete(artifact_id)
    if not entry:
        return _voice_error(504, "voice_task_timeout", "Worker transcription timed out.")
    if str(entry.get("state") or "") != "completed":
        return _voice_error(
            502,
            "voice_worker_failed",
            str(entry.get("error") or "Worker transcription failed."),
        )
    result = entry.get("result_data") or {}
    text = str(result.get("text") or "").strip()
    if not text:
        return _voice_error(502, "voice_worker_failed", "Worker returned no transcription text.")
    return {
        "text": text,
        "language": result.get("language") or "",
        "duration_s": float(result.get("duration_s") or 0.0),
        "source": "worker",
        "node_id": str(node.node_id),
        "model": STT_MODEL_ID,
    }


@router.post("/speak")
async def network_speak(payload: SpeakRequest):
    nodes = _online_voice_nodes(VOICE_TTS_FEATURE, TTS_MODEL_ID)
    if not nodes:
        return _voice_error(
            503,
            "no_voice_worker",
            f"No active free worker is serving {TTS_MODEL_ID}.",
        )
    node = nodes[0]
    state = get_coordinator_state()
    try:
        envelope = state.tasks.create_task(
            node_id=str(node.node_id),
            task_type=TaskType.SPEECH_SYNTHESIS,
            model_name=TTS_MODEL_ID,
            parameters={
                "text": payload.text,
                "voice": (payload.voice or "").strip()[:80] or None,
                "language": (payload.language or "").strip()[:16] or None,
            },
            expiry_seconds=VOICE_TASK_TIMEOUT_S + 30.0,
        )
    except Exception as exc:
        logger.warning("Could not create speech task: %s", exc)
        return _voice_error(502, "voice_task_failed", f"Could not dispatch speech: {exc}")
    entry = await _wait_for_voice_task(envelope.task_id, VOICE_TASK_TIMEOUT_S)
    if not entry:
        return _voice_error(504, "voice_task_timeout", "Worker speech synthesis timed out.")
    if str(entry.get("state") or "") != "completed":
        return _voice_error(
            502,
            "voice_worker_failed",
            str(entry.get("error") or "Worker speech synthesis failed."),
        )
    result = entry.get("result_data") or {}
    artifact_id = str(result.get("artifact_id") or "")
    artifact = get_voice_artifact_store().get(artifact_id) if artifact_id else None
    if artifact is None:
        return _voice_error(502, "voice_worker_failed", "Worker returned no audio artifact.")
    get_voice_artifact_store().delete(artifact_id)
    return Response(
        content=artifact["data"],
        media_type=artifact.get("mime") or "audio/wav",
        headers={
            "Cache-Control": "no-store",
            "X-RACoN-Voice-Source": "worker",
            "X-RACoN-Voice-Node": str(node.node_id),
            "X-RACoN-Voice-Model": TTS_MODEL_ID,
        },
    )
