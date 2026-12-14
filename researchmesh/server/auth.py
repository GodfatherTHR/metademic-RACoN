"""Authentication for the researcher API and the worker ingress."""
from __future__ import annotations

import threading
import time
from collections import deque
from typing import Any, Callable

from fastapi import Request

API_KEY_PREFIX = "rm_"
NODE_TOKEN_PREFIX = "rnode_"


class ApiError(Exception):
    def __init__(
        self,
        status_code: int,
        code: str,
        message: str,
        details: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details or {}


class SlidingWindowLimiter:
    def __init__(self, limit: int, window_seconds: float = 60.0) -> None:
        self.limit = max(1, limit)
        self.window = window_seconds
        self._hits: dict[str, deque[float]] = {}
        self._lock = threading.Lock()

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        with self._lock:
            bucket = self._hits.setdefault(key, deque())
            while bucket and now - bucket[0] > self.window:
                bucket.popleft()
            if len(bucket) >= self.limit:
                return False
            bucket.append(now)
            return True


def _bearer(request: Request) -> str:
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        return header[7:].strip()
    for name in ("x-api-key", "x-rmesh-token"):
        value = request.headers.get(name)
        if value:
            return value.strip()
    return ""


def _runtime(request: Request) -> Any:
    return request.app.state.runtime


def _has_scope(scopes: list[str], required: str | None) -> bool:
    if required is None:
        return True
    return "admin" in scopes or required in scopes


def authenticate_api_key(request: Request, required_scope: str | None) -> dict[str, Any]:
    token = _bearer(request)
    if not token:
        raise ApiError(401, "unauthorized", "An API key is required.")
    if not token.startswith(API_KEY_PREFIX):
        raise ApiError(401, "unauthorized", "Invalid API key.")
    runtime = _runtime(request)
    key = runtime.store.find_api_key_by_token(token)
    if key is None or key["revoked"]:
        raise ApiError(401, "unauthorized", "Invalid or revoked API key.")
    if not _has_scope(key["scopes"], required_scope):
        raise ApiError(
            403,
            "forbidden",
            f"This key lacks the '{required_scope}' scope.",
        )
    if not runtime.limiter.allow(key["id"]):
        raise ApiError(429, "rate_limited", "Too many requests for this API key.")
    runtime.store.touch_api_key(key["id"])
    return key


def authenticate_node(request: Request) -> dict[str, Any]:
    token = _bearer(request)
    if not token.startswith(NODE_TOKEN_PREFIX):
        raise ApiError(401, "unauthorized", "A provider token is required.")
    runtime = _runtime(request)
    node = runtime.store.get_node_by_token(token)
    if node is None:
        raise ApiError(401, "unauthorized", "Unknown provider token.")
    if node["status"] == "revoked":
        raise ApiError(403, "node_revoked", "This provider has been revoked.")
    return node


def scope_dependency(scope: str | None) -> Callable[[Request], dict[str, Any]]:
    def dependency(request: Request) -> dict[str, Any]:
        return authenticate_api_key(request, scope)

    return dependency
