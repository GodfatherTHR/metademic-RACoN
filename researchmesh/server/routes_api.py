"""Researcher and operator API."""
from __future__ import annotations

import secrets
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, File, Query, Request, UploadFile
from fastapi.responses import FileResponse

from researchmesh import pricing
from researchmesh.protocol import (
    CreateKeyRequest,
    GrantCreditsRequest,
    JobSpec,
    NodeTrustRequest,
)
from researchmesh.version import __version__

from .auth import ApiError, scope_dependency
from .uploads import commit_upload, save_upload

router = APIRouter(prefix="/api/v1", tags=["Research API"])

require_read = scope_dependency("read")
require_submit = scope_dependency("submit")
require_admin = scope_dependency("admin")


def _runtime(request: Request) -> Any:
    return request.app.state.runtime


def _is_admin(key: dict[str, Any]) -> bool:
    return "admin" in key["scopes"]


def _can_access(key: dict[str, Any], owner_key_id: str | None) -> bool:
    return _is_admin(key) or owner_key_id == key["id"]


def _job_or_404(runtime: Any, job_id: str) -> dict[str, Any]:
    job = runtime.store.get_job(job_id)
    if not job:
        raise ApiError(404, "job_not_found", "Job not found.")
    return job


def _owned_job(runtime: Any, job_id: str, key: dict[str, Any]) -> dict[str, Any]:
    job = _job_or_404(runtime, job_id)
    if not _can_access(key, job["api_key_id"]):
        raise ApiError(404, "job_not_found", "Job not found.")
    return job


def _public_node(node: dict[str, Any], now: float, timeout_s: int) -> dict[str, Any]:
    online = (
        node["status"] == "approved"
        and node["last_heartbeat"] is not None
        and (now - node["last_heartbeat"]) <= timeout_s
    )
    return {
        "id": node["id"],
        "name": node["name"],
        "status": node["status"],
        "online": online,
        "enrolled_at": node["enrolled_at"],
        "last_heartbeat": node["last_heartbeat"],
        "cpu_name": node["cpu_name"],
        "cpu_cores": node["cpu_cores"],
        "ram_total_mb": node["ram_total_mb"],
        "ram_available_mb": node["ram_available_mb"],
        "gpu_name": node["gpu_name"],
        "gpu_count": node["gpu_count"],
        "gpu_vram_mb": node["gpu_vram_mb"],
        "gpu_util_pct": node["gpu_util_pct"],
        "os_name": node["os_name"],
        "docker_version": node["docker_version"],
        "docker_available": node["docker_available"],
        "gpu_docker": node["gpu_docker"],
        "disk_free_mb": node["disk_free_mb"],
        "allow_network": node["allow_network"],
        "max_concurrent_tasks": node["max_concurrent_tasks"],
        "active_task_id": node["active_task_id"],
        "tasks_completed": node["tasks_completed"],
        "tasks_failed": node["tasks_failed"],
        "credits_earned": node["credits_earned"],
    }


def _public_task(task: dict[str, Any]) -> dict[str, Any]:
    data = dict(task)
    data.pop("api_key_id", None)
    return data


@router.get("/info")
def info(request: Request, key: dict = Depends(require_read)) -> dict[str, Any]:
    runtime = _runtime(request)
    return {
        "service": "researchmesh",
        "version": __version__,
        "protocol_version": "1.0",
        "server_time": time.time(),
        "pricing": {
            "cpu_core_minute": pricing.CPU_CORE_MINUTE,
            "ram_gb_minute": pricing.RAM_GB_MINUTE,
            "gpu_minute": pricing.GPU_MINUTE,
        },
        "limits": {
            "max_tasks_per_job": runtime.settings.max_tasks_per_job,
            "max_artifact_bytes": runtime.settings.max_artifact_bytes,
            "max_task_log_bytes": runtime.settings.max_task_log_bytes,
            "platform_fee_pct": runtime.settings.platform_fee_pct,
        },
        "key": {
            "id": key["id"],
            "name": key["name"],
            "scopes": key["scopes"],
            "credit_balance": round(float(key["credit_balance"]), 4),
        },
    }


@router.post("/jobs", status_code=202)
def create_job(
    spec: JobSpec, request: Request, key: dict = Depends(require_submit)
) -> dict[str, Any]:
    runtime = _runtime(request)
    if len(spec.tasks) > runtime.settings.max_tasks_per_job:
        raise ApiError(
            422,
            "too_many_tasks",
            f"This server allows at most {runtime.settings.max_tasks_per_job} tasks per job.",
        )
    try:
        job = runtime.store.create_job(spec, key["id"])
    except ValueError as exc:
        message = str(exc)
        if "insufficient credits" in message:
            raise ApiError(402, "insufficient_credits", message) from exc
        raise ApiError(400, "invalid_job", message) from exc
    return job


@router.get("/jobs")
def list_jobs(
    request: Request,
    status: str | None = Query(None, max_length=32),
    limit: int = Query(50, ge=1, le=200),
    key: dict = Depends(require_read),
) -> dict[str, Any]:
    runtime = _runtime(request)
    owner = None if _is_admin(key) else key["id"]
    jobs = runtime.store.list_jobs(api_key_id=owner, status=status, limit=limit)
    return {"jobs": jobs}


@router.get("/jobs/{job_id}")
def get_job(job_id: str, request: Request, key: dict = Depends(require_read)) -> dict[str, Any]:
    runtime = _runtime(request)
    return _owned_job(runtime, job_id, key)


@router.post("/jobs/{job_id}/cancel")
def cancel_job(
    job_id: str, request: Request, key: dict = Depends(require_submit)
) -> dict[str, Any]:
    runtime = _runtime(request)
    _owned_job(runtime, job_id, key)
    job = runtime.store.request_cancel(job_id)
    if not job:
        raise ApiError(404, "job_not_found", "Job not found.")
    return job


@router.get("/tasks/{task_id}")
def get_task(task_id: str, request: Request, key: dict = Depends(require_read)) -> dict[str, Any]:
    runtime = _runtime(request)
    task = runtime.store.get_task(task_id)
    if not task or not _can_access(key, task["api_key_id"]):
        raise ApiError(404, "task_not_found", "Task not found.")
    return _public_task(task)


@router.get("/tasks/{task_id}/logs")
def get_task_logs(
    task_id: str,
    request: Request,
    after_seq: int = Query(0, ge=0),
    limit: int = Query(1000, ge=1, le=5000),
    key: dict = Depends(require_read),
) -> dict[str, Any]:
    runtime = _runtime(request)
    task = runtime.store.get_task(task_id)
    if not task or not _can_access(key, task["api_key_id"]):
        raise ApiError(404, "task_not_found", "Task not found.")
    logs = runtime.store.get_logs(task_id, after_seq=after_seq, limit=limit)
    if logs is None:
        raise ApiError(404, "task_not_found", "Task not found.")
    return logs


@router.get("/nodes")
def list_nodes(
    request: Request,
    limit: int = Query(100, ge=1, le=500),
    key: dict = Depends(require_read),
) -> dict[str, Any]:
    runtime = _runtime(request)
    now = time.time()
    nodes = runtime.store.list_nodes(include_pending=_is_admin(key))
    visible = [
        _public_node(node, now, runtime.settings.heartbeat_timeout_s)
        for node in nodes
        if _is_admin(key) or node["status"] == "approved"
    ]
    return {"nodes": visible[:limit]}


@router.post("/artifacts")
async def upload_artifact(
    request: Request,
    file: UploadFile = File(...),
    key: dict = Depends(require_submit),
) -> dict[str, Any]:
    runtime = _runtime(request)
    name = Path(file.filename or "artifact").name[:255] or "artifact"
    temp, sha256, size = await save_upload(
        file, runtime.settings.work_dir / "uploads", runtime.settings.max_artifact_bytes
    )
    target = runtime.store.artifact_path(sha256)
    commit_upload(temp, target)
    artifact = runtime.store.register_input_artifact(
        owner_key_id=key["id"],
        name=name,
        sha256=sha256,
        size_bytes=size,
        path=target,
    )
    return {
        "id": artifact["id"],
        "name": artifact["name"],
        "sha256": artifact["sha256"],
        "size_bytes": artifact["size_bytes"],
    }


@router.get("/artifacts/{artifact_id}")
def download_artifact(
    artifact_id: str, request: Request, key: dict = Depends(require_read)
) -> FileResponse:
    runtime = _runtime(request)
    artifact = runtime.store.get_artifact(artifact_id)
    if not artifact:
        raise ApiError(404, "artifact_not_found", "Artifact not found.")
    allowed = _can_access(key, artifact.get("owner_key_id"))
    if artifact.get("job_id"):
        job = runtime.store.get_job(artifact["job_id"])
        allowed = allowed or bool(job and _can_access(key, job["api_key_id"]))
    if not allowed:
        raise ApiError(404, "artifact_not_found", "Artifact not found.")
    path = Path(artifact["path"])
    if not path.exists():
        raise ApiError(410, "artifact_missing", "Artifact data is no longer on disk.")
    return FileResponse(
        path,
        media_type="application/octet-stream",
        filename=artifact["name"],
    )


@router.post("/admin/keys", status_code=201)
def create_key(
    payload: CreateKeyRequest, request: Request, key: dict = Depends(require_admin)
) -> dict[str, Any]:
    runtime = _runtime(request)
    record, token = runtime.store.create_api_key(
        payload.name, payload.scopes, credits=payload.credits
    )
    return {"key": record, "token": token}


@router.get("/admin/keys")
def list_keys(request: Request, key: dict = Depends(require_admin)) -> dict[str, Any]:
    return {"keys": _runtime(request).store.list_api_keys()}


@router.delete("/admin/keys/{key_id}")
def revoke_key(
    key_id: str, request: Request, key: dict = Depends(require_admin)
) -> dict[str, Any]:
    if key_id == key["id"]:
        raise ApiError(400, "cannot_revoke_self", "The key used for this request cannot be revoked.")
    if not _runtime(request).store.revoke_api_key(key_id):
        raise ApiError(404, "key_not_found", "API key not found.")
    return {"status": "revoked", "id": key_id}


@router.post("/admin/keys/{key_id}/grant")
def grant_credits(
    key_id: str,
    payload: GrantCreditsRequest,
    request: Request,
    key: dict = Depends(require_admin),
) -> dict[str, Any]:
    record = _runtime(request).store.grant_credits(key_id, payload.amount, payload.note)
    if not record:
        raise ApiError(404, "key_not_found", "API key not found.")
    return record


@router.patch("/admin/nodes/{node_id}")
def set_node_status(
    node_id: str,
    payload: NodeTrustRequest,
    request: Request,
    key: dict = Depends(require_admin),
) -> dict[str, Any]:
    runtime = _runtime(request)
    node = runtime.store.set_node_status(node_id, payload.status)
    if not node:
        raise ApiError(404, "node_not_found", "Provider not found.")
    return _public_node(node, time.time(), runtime.settings.heartbeat_timeout_s)


@router.get("/admin/stats")
def admin_stats(request: Request, key: dict = Depends(require_admin)) -> dict[str, Any]:
    runtime = _runtime(request)
    stats = runtime.store.stats(heartbeat_timeout_s=runtime.settings.heartbeat_timeout_s)
    stats["limits"] = {
        "max_tasks_per_job": runtime.settings.max_tasks_per_job,
        "max_artifact_bytes": runtime.settings.max_artifact_bytes,
        "max_task_log_bytes": runtime.settings.max_task_log_bytes,
        "platform_fee_pct": runtime.settings.platform_fee_pct,
    }
    stats["events"] = runtime.store.events(limit=30)
    stats["ledger"] = runtime.store.ledger(limit=30)
    return stats


@router.get("/admin/ledger")
def admin_ledger(
    request: Request,
    limit: int = Query(100, ge=1, le=500),
    node_id: str | None = Query(None, max_length=80),
    key: dict = Depends(require_admin),
) -> dict[str, Any]:
    return {"ledger": _runtime(request).store.ledger(limit=limit, node_id=node_id)}


@router.get("/admin/events")
def admin_events(
    request: Request,
    limit: int = Query(100, ge=1, le=500),
    key: dict = Depends(require_admin),
) -> dict[str, Any]:
    return {"events": _runtime(request).store.events(limit=limit)}


@router.get("/admin/invite")
def get_invite(request: Request, key: dict = Depends(require_admin)) -> dict[str, Any]:
    return {"invite_code": _runtime(request).invite_code}


@router.post("/admin/invite/rotate")
def rotate_invite(request: Request, key: dict = Depends(require_admin)) -> dict[str, Any]:
    runtime = _runtime(request)
    new_code = "rmi_" + secrets.token_urlsafe(24)
    path = runtime.settings.data_dir / "invite_code.txt"
    path.write_text(new_code, encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    runtime.invite_code = new_code
    return {"invite_code": new_code}
