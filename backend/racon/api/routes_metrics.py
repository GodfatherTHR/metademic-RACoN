"""Prometheus-format metrics endpoints."""
from __future__ import annotations

import os

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import PlainTextResponse

from backend.racon.observability.collectors import collect_runtime_metrics
from backend.racon.observability.metrics import register_collector, render_metrics
from backend.racon.security import get_token_scope

router = APIRouter(tags=["Observability"])
register_collector(collect_runtime_metrics)

_TRUE = {"1", "true", "yes", "on"}


def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in _TRUE


def _is_loopback(host: str | None) -> bool:
    text = (host or "").strip().lower()
    return text in {"127.0.0.1", "::1", "localhost"} or text.startswith("127.")


def _request_token(request: Request) -> str:
    token = (
        request.headers.get("x-api-key")
        or request.headers.get("X-RACON-TOKEN")
        or request.headers.get("X-API-Token")
        or ""
    )
    if not token:
        auth = request.headers.get("Authorization") or ""
        if auth.lower().startswith("bearer "):
            token = auth[7:].strip()
    if not token:
        token = request.query_params.get("token") or ""
    return token


def _metrics_response() -> PlainTextResponse:
    return PlainTextResponse(
        render_metrics(),
        media_type="text/plain; version=0.0.4; charset=utf-8",
    )


@router.get("/api/v1/admin/metrics")
async def admin_metrics() -> PlainTextResponse:
    """Admin-scoped scrape endpoint. The auth middleware protects this path."""
    return _metrics_response()


@router.get("/metrics")
async def public_metrics(request: Request) -> PlainTextResponse:
    """Loopback scrape endpoint, or token-protected outside the host."""
    if _env_bool("RACON_METRICS_PUBLIC", False):
        return _metrics_response()
    client = request.client.host if request.client else None
    if _is_loopback(client):
        return _metrics_response()
    if get_token_scope(_request_token(request)) == "admin":
        return _metrics_response()
    raise HTTPException(status_code=404, detail="Not found")
