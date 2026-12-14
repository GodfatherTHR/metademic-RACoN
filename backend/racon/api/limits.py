"""Request-body limits for worker ingress routes."""
from __future__ import annotations

from fastapi import HTTPException, Request

from backend.racon.observability.metrics import HEARTBEAT_REJECTED
from protocols import MAX_HEARTBEAT_BYTES, MAX_RESULT_BYTES


async def _enforce(request: Request, max_bytes: int, label: str) -> None:
    declared = request.headers.get("content-length")
    if declared:
        try:
            if int(declared) > max_bytes:
                raise HTTPException(
                    status_code=413,
                    detail=f"{label} exceeds the {max_bytes}-byte protocol limit",
                )
        except ValueError:
            pass
    body = await request.body()
    if len(body) > max_bytes:
        raise HTTPException(
            status_code=413,
            detail=f"{label} exceeds the {max_bytes}-byte protocol limit",
        )


async def heartbeat_body_limit(request: Request) -> None:
    try:
        await _enforce(request, MAX_HEARTBEAT_BYTES, "Heartbeat")
    except HTTPException:
        HEARTBEAT_REJECTED.inc()
        raise


async def result_body_limit(request: Request) -> None:
    await _enforce(request, MAX_RESULT_BYTES, "Task result")
