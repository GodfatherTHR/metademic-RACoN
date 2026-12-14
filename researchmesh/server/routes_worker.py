"""Provider ingress routes.

Providers present an Ed25519 key at enrollment, receive a bearer token plus the
coordinator public key, and sign every heartbeat and result. Task assignments are signed by
the coordinator so a provider will not execute work it cannot attribute to the server.
"""
from __future__ import annotations

import hmac
import secrets
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, Form, Request, UploadFile
from fastapi.responses import FileResponse

from protocols.crypto import (
    load_public_key_from_hex,
    sign_message,
    verify_signature,
)
from researchmesh.protocol import (
    PROTOCOL_VERSION,
    ArtifactUploadResponse,
    TaskAssignment,
    TaskClaimResponse,
    TaskLogRequest,
    TaskResultRequest,
    WorkerEnrollRequest,
    WorkerEnrollResponse,
    WorkerHeartbeat,
    WorkerHeartbeatAck,
)
from researchmesh.version import __version__

from .auth import NODE_TOKEN_PREFIX, ApiError, authenticate_node
from .uploads import commit_upload, save_upload

router = APIRouter(prefix="/worker/v1", tags=["Provider ingress"])


def _runtime(request: Request) -> Any:
    return request.app.state.runtime


def _verify_node_signature(node: dict[str, Any], payload: bytes, signature: str) -> bool:
    try:
        public_key = load_public_key_from_hex(node["public_key"])
        return verify_signature(public_key, payload, signature)
    except Exception:
        return False


@router.get("/discover")
def discover(request: Request) -> dict[str, Any]:
    runtime = _runtime(request)
    return {
        "service": "researchmesh-provider-ingress",
        "version": __version__,
        "protocol_version": PROTOCOL_VERSION,
        "coordinator_public_key": runtime.coordinator_public,
        "auto_approve": runtime.settings.auto_approve_workers,
        "invite_required": True,
        "heartbeat_interval_s": 5,
        "max_concurrent_tasks": 4,
        "docker_required": True,
    }


@router.post("/enroll", response_model=WorkerEnrollResponse)
def enroll(req: WorkerEnrollRequest, request: Request) -> WorkerEnrollResponse:
    runtime = _runtime(request)
    if req.protocol_version != PROTOCOL_VERSION:
        raise ApiError(
            400,
            "protocol_mismatch",
            f"Server speaks protocol {PROTOCOL_VERSION}, client sent {req.protocol_version}.",
        )
    try:
        public_key = load_public_key_from_hex(req.public_key_hex)
        signed = verify_signature(public_key, req.payload_bytes(), req.signature)
    except Exception:
        signed = False
    if not signed:
        raise ApiError(401, "invalid_signature", "Enrollment signature is invalid.")
    if not hmac.compare_digest(req.invite_code.strip(), runtime.invite_code):
        raise ApiError(403, "invalid_invite", "The invite code is not valid.")

    token = NODE_TOKEN_PREFIX + secrets.token_urlsafe(32)
    node = runtime.store.enroll_node(
        public_key_hex=req.public_key_hex,
        name=req.node_name,
        capabilities=req.capabilities.model_dump(mode="json"),
        allow_network=req.allow_network,
        max_concurrent_tasks=req.max_concurrent_tasks,
        auto_approve=runtime.settings.auto_approve_workers,
        token=token,
    )
    if node is None:
        raise ApiError(403, "node_revoked", "This provider has been revoked.")
    return WorkerEnrollResponse(
        node_id=node["id"],
        node_token=token,
        coordinator_public_key=runtime.coordinator_public,
        trust_state=node["status"],
        server_version=__version__,
        heartbeat_interval_s=5,
    )


@router.post("/heartbeat", response_model=WorkerHeartbeatAck)
def heartbeat(
    msg: WorkerHeartbeat,
    request: Request,
    node: dict[str, Any] = Depends(authenticate_node),
) -> WorkerHeartbeatAck:
    if msg.node_id != node["id"]:
        raise ApiError(403, "node_mismatch", "Heartbeat node does not match the provider token.")
    if abs(time.time() - msg.timestamp) > 600:
        raise ApiError(400, "clock_skew", "Heartbeat timestamp is outside the accepted window.")
    if not _verify_node_signature(node, msg.payload_bytes(), msg.signature):
        raise ApiError(401, "invalid_signature", "Heartbeat signature is invalid.")
    runtime = _runtime(request)
    result = runtime.store.record_heartbeat(
        node["id"],
        cpu_util_pct=msg.cpu_util_pct,
        ram_available_mb=msg.ram_available_mb,
        gpu_util_pct=msg.gpu_util_pct,
        active_task_id=msg.active_task_id,
        now=time.time(),
    )
    return WorkerHeartbeatAck(
        status=result["status"],
        server_time=time.time(),
        cancel_tasks=result["cancel_tasks"],
        commands=[],
    )


@router.post("/tasks/claim", response_model=TaskClaimResponse)
def claim(
    request: Request, node: dict[str, Any] = Depends(authenticate_node)
) -> TaskClaimResponse:
    runtime = _runtime(request)
    if node["status"] != "approved":
        raise ApiError(403, "node_pending", "This provider is waiting for operator approval.")
    data = runtime.store.claim_task(
        node["id"], heartbeat_timeout_s=runtime.settings.heartbeat_timeout_s
    )
    if not data:
        return TaskClaimResponse(task=None, poll_after_s=2.0)
    assignment = TaskAssignment(**data, coordinator_signature="0" * 128)
    assignment.coordinator_signature = sign_message(
        runtime.coordinator_private, assignment.payload_bytes()
    )
    return TaskClaimResponse(task=assignment, poll_after_s=0.5)


@router.post("/tasks/{task_id}/logs")
def upload_logs(
    task_id: str,
    payload: TaskLogRequest,
    request: Request,
    node: dict[str, Any] = Depends(authenticate_node),
) -> dict[str, Any]:
    if payload.task_id != task_id:
        raise ApiError(400, "task_mismatch", "Log payload task id does not match the path.")
    runtime = _runtime(request)
    try:
        result = runtime.store.append_logs(
            task_id,
            node["id"],
            payload.chunks,
            runtime.settings.max_task_log_bytes,
        )
    except PermissionError as exc:
        raise ApiError(409, "task_not_running", str(exc)) from exc
    except ValueError as exc:
        raise ApiError(404, "task_not_found", str(exc)) from exc
    return result


@router.post("/tasks/{task_id}/artifact", response_model=ArtifactUploadResponse)
async def upload_artifact(
    task_id: str,
    request: Request,
    file: UploadFile = File(...),
    sha256: str = Form(...),
    name: str = Form("output.zip"),
    node: dict[str, Any] = Depends(authenticate_node),
) -> ArtifactUploadResponse:
    runtime = _runtime(request)
    task = runtime.store.get_task(task_id)
    if not task or task["node_id"] != node["id"] or task["status"] != "running":
        raise ApiError(409, "task_not_running", "Task is not assigned to this provider.")
    declared = sha256.strip().lower()
    if len(declared) != 64 or any(char not in "0123456789abcdef" for char in declared):
        raise ApiError(422, "invalid_sha256", "sha256 must be 64 hexadecimal characters.")
    temp, computed, size = await save_upload(
        file, runtime.settings.work_dir / "uploads", runtime.settings.max_artifact_bytes
    )
    if computed != declared:
        temp.unlink(missing_ok=True)
        raise ApiError(400, "hash_mismatch", "Uploaded bytes do not match the declared sha256.")
    target = runtime.store.artifact_path(computed)
    commit_upload(temp, target)
    try:
        artifact = runtime.store.register_task_artifact(
            task_id=task_id,
            node_id=node["id"],
            name=Path(name).name or "output.zip",
            sha256=computed,
            size_bytes=size,
            path=target,
        )
    except PermissionError as exc:
        raise ApiError(409, "task_not_running", str(exc)) from exc
    return ArtifactUploadResponse(
        id=artifact["id"],
        name=artifact["name"],
        sha256=artifact["sha256"],
        size_bytes=artifact["size_bytes"],
    )


@router.get("/artifacts/{artifact_id}")
def download_artifact(
    artifact_id: str,
    request: Request,
    node: dict[str, Any] = Depends(authenticate_node),
) -> FileResponse:
    runtime = _runtime(request)
    artifact = runtime.store.get_artifact(artifact_id)
    if not artifact or not runtime.store.artifact_allowed_for_node(artifact_id, node["id"]):
        raise ApiError(404, "artifact_not_found", "Artifact not found for this provider.")
    path = Path(artifact["path"])
    if not path.exists():
        raise ApiError(410, "artifact_missing", "Artifact data is no longer on disk.")
    return FileResponse(path, media_type="application/octet-stream", filename=artifact["name"])


@router.post("/tasks/{task_id}/result")
def submit_result(
    task_id: str,
    payload: TaskResultRequest,
    request: Request,
    node: dict[str, Any] = Depends(authenticate_node),
) -> dict[str, Any]:
    if payload.task_id != task_id:
        raise ApiError(400, "task_mismatch", "Result task id does not match the path.")
    if payload.node_id != node["id"]:
        raise ApiError(403, "node_mismatch", "Result node does not match the provider token.")
    if not _verify_node_signature(node, payload.payload_bytes(), payload.signature):
        raise ApiError(401, "invalid_signature", "Result signature is invalid.")
    runtime = _runtime(request)
    try:
        summary = runtime.store.finish_task(
            task_id=task_id,
            node_id=node["id"],
            status=payload.status,
            exit_code=payload.exit_code,
            error=payload.error,
            output_artifact_id=payload.output_artifact_id,
            metrics=payload.metrics,
            platform_fee_pct=runtime.settings.platform_fee_pct,
        )
    except PermissionError as exc:
        raise ApiError(409, "task_not_running", str(exc)) from exc
    except ValueError as exc:
        raise ApiError(400, "invalid_result", str(exc)) from exc
    return {"accepted": True, **summary}
