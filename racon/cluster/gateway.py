"""Public API gateway: authenticates API keys and proxies OpenAI-compatible /v1 calls to the head.

Only /health and /v1/* are exposed. Anything else returns 404, so the gateway can be published
through Tailscale Funnel without exposing the head, workers or admin functions.
"""
from __future__ import annotations

import json
import logging
from contextlib import asynccontextmanager
from typing import Optional

import httpx
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

from racon.cluster.auth import ApiKeyStore
from racon.cluster.config import ClusterConfig
from racon.cluster.ratelimit import SlidingWindowLimiter
from racon.config import VERSION

logger = logging.getLogger(__name__)

ALLOWED_V1_PATHS = {"/v1/chat/completions", "/v1/models", "/v1/completions", "/v1/embeddings"}
HOP_BY_HOP = {
    "host", "connection", "content-length", "transfer-encoding", "authorization", "x-api-key", "accept-encoding",
    "cf-connecting-ip", "cf-ray", "cf-visitor", "x-forwarded-for", "x-forwarded-proto", "x-real-ip",
}


def _extract_key(request: Request) -> Optional[str]:
    auth = request.headers.get("authorization", "")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip()
    return request.headers.get("x-api-key")


def _client_ip(request: Request) -> str:
    """Real client address. The gateway only listens on loopback, so cloudflared is the only peer."""
    return (
        request.headers.get("cf-connecting-ip")
        or (request.client.host if request.client else "unknown")
    )


def _requested_max_tokens(body: bytes) -> Optional[int]:
    try:
        value = json.loads(body).get("max_tokens")
    except (ValueError, AttributeError):
        return None
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _rate_limited(retry_after: float, limit: int | None = None) -> JSONResponse:
    headers = {"Retry-After": str(max(1, int(retry_after) + 1))}
    if limit is not None:
        headers.update(
            {
                "X-RateLimit-Limit": str(limit),
                "X-RateLimit-Remaining": "0",
            }
        )
    return JSONResponse(
        {"error": {"message": "Rate limit exceeded", "type": "rate_limit_error"}},
        status_code=429,
        headers=headers,
    )


def create_gateway(
    cfg: ClusterConfig,
    keys: ApiKeyStore,
    head_url: str,
    head_api_key: str,
    max_request_bytes: int = 256 * 1024,
    ip_limit_per_min: int = 30,
    key_limit_per_min: int = 60,
) -> FastAPI:
    ip_limiter = SlidingWindowLimiter(ip_limit_per_min)
    key_limiter = SlidingWindowLimiter(key_limit_per_min)
    client = httpx.AsyncClient(
        base_url=head_url,
        headers={"Authorization": f"Bearer {head_api_key}"},
        timeout=httpx.Timeout(600.0, connect=10.0),
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        yield
        await client.aclose()

    app = FastAPI(
        title="RACoN Cluster Gateway",
        version=VERSION,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )

    @app.middleware("http")
    async def normalize_openai_path(request: Request, call_next):
        """Accept both /v1 and bare OpenAI paths, with or without a trailing slash."""
        path = request.url.path.rstrip("/") or request.url.path
        if path == "/chat/completions":
            path = "/v1/chat/completions"
        elif path == "/models":
            path = "/v1/models"
        elif path.startswith("/v1/"):
            path = path.rstrip("/") or path
        if path != request.url.path:
            request.scope["path"] = path
            if "raw_path" in request.scope:
                request.scope["raw_path"] = path.encode("utf-8")
        return await call_next(request)

    @app.get("/health")
    async def health() -> dict:
        return {"status": "ok", "model": cfg.model_alias}

    @app.api_route("/v1/{rest:path}", methods=["GET", "POST"])
    async def proxy_v1(rest: str, request: Request) -> Response:
        path = f"/v1/{rest}"
        if path not in ALLOWED_V1_PATHS:
            return JSONResponse({"error": {"message": "Not found", "type": "invalid_request_error"}}, status_code=404)

        allowed, _remaining, retry = ip_limiter.check(
            _client_ip(request), ip_limit_per_min
        )
        if not allowed:
            return _rate_limited(retry, ip_limit_per_min)

        token = _extract_key(request) or ""
        record = keys.lookup(token)
        if record is None:
            return JSONResponse(
                {"error": {"message": "Invalid or missing API key", "type": "authentication_error"}},
                status_code=401,
                headers={"WWW-Authenticate": "Bearer"},
            )

        per_key_limit = max(
            1, int(record.get("rate_limit_per_min") or key_limit_per_min)
        )
        allowed, key_remaining, retry = key_limiter.check(
            str(record.get("id") or token), per_key_limit
        )
        if not allowed:
            return _rate_limited(retry, per_key_limit)

        body = await request.body()
        if len(body) > max_request_bytes:
            return JSONResponse({"error": {"message": "Request too large", "type": "invalid_request_error"}}, status_code=413)
        if request.method == "POST":
            requested = _requested_max_tokens(body)
            if requested is not None and requested > cfg.max_tokens_limit:
                return JSONResponse(
                    {"error": {
                        "message": f"max_tokens must be <= {cfg.max_tokens_limit}",
                        "type": "invalid_request_error",
                    }},
                    status_code=400,
                )

        headers = {k: v for k, v in request.headers.items() if k.lower() not in HOP_BY_HOP}
        upstream = client.build_request(request.method, path, content=body, headers=headers, params=request.query_params)
        try:
            resp = await client.send(upstream, stream=True)
        except httpx.TransportError as exc:
            logger.error("Head unreachable: %s", exc)
            return JSONResponse({"error": {"message": "Model backend unavailable", "type": "server_error"}}, status_code=503)

        async def relay():
            try:
                async for chunk in resp.aiter_raw():
                    yield chunk
            finally:
                await resp.aclose()

        content_type = resp.headers.get("content-type", "application/json")
        return StreamingResponse(
            relay(),
            status_code=resp.status_code,
            media_type=content_type,
            headers={
                "X-RateLimit-Limit": str(per_key_limit),
                "X-RateLimit-Remaining": str(key_remaining),
            },
        )

    @app.exception_handler(404)
    async def not_found(request: Request, exc) -> JSONResponse:
        return JSONResponse({"error": {"message": "Not found", "type": "invalid_request_error"}}, status_code=404)

    return app
