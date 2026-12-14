"""FastAPI application factory for ResearchMesh."""
from __future__ import annotations

import asyncio
import contextlib
import logging
import secrets
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.asymmetric import ed25519
from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, RedirectResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from protocols.crypto import (
    generate_keypair,
    load_private_key_from_bytes,
    private_key_to_bytes,
    public_key_to_hex,
)
from researchmesh.config import Settings
from researchmesh.storage import Store
from researchmesh.version import __version__

from . import routes_api, routes_worker
from .auth import ApiError, SlidingWindowLimiter

logger = logging.getLogger(__name__)


@dataclass
class Runtime:
    settings: Settings
    store: Store
    coordinator_private: ed25519.Ed25519PrivateKey
    coordinator_public: str
    invite_code: str
    bootstrap_admin_key: str | None
    started_at: float
    limiter: SlidingWindowLimiter


def _load_or_create_coordinator_key(settings: Settings) -> tuple[ed25519.Ed25519PrivateKey, str]:
    path = settings.keys_dir / "coordinator_key.bin"
    if path.exists():
        try:
            private = load_private_key_from_bytes(path.read_bytes())
            return private, public_key_to_hex(private.public_key())
        except Exception as exc:
            logger.warning("Coordinator key at %s is unreadable (%s); generating a new key", path, exc)
    private, _public = generate_keypair()
    path.write_bytes(private_key_to_bytes(private))
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return private, public_key_to_hex(private.public_key())


def _resolve_invite(settings: Settings) -> str:
    if settings.invite_code:
        return settings.invite_code.strip()
    path = settings.data_dir / "invite_code.txt"
    if path.exists():
        value = path.read_text(encoding="utf-8").strip()
        if value:
            return value
    code = "rmi_" + secrets.token_urlsafe(24)
    path.write_text(code, encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return code


def _bootstrap_admin(settings: Settings, store: Store) -> str | None:
    path = settings.data_dir / "admin_key.txt"
    if store.count_admin_keys() > 0:
        if path.exists():
            value = path.read_text(encoding="utf-8").strip()
            if value.startswith("rm_"):
                return value
        logger.warning(
            "Admin keys exist but %s is missing; the original token cannot be recovered.", path
        )
        return None
    record, token = store.create_api_key(
        "bootstrap-admin",
        ["admin", "submit", "read"],
        credits=settings.initial_admin_credits,
    )
    path.write_text(token, encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    logger.info(
        "Created bootstrap admin key %s with %.2f credits; token written to %s",
        record["id"],
        settings.initial_admin_credits,
        path,
    )
    return token


async def _maintenance(runtime: Runtime) -> None:
    while True:
        await asyncio.sleep(max(1.0, runtime.settings.maintenance_interval_s))
        try:
            runtime.store.expire_leases()
            runtime.store.cancel_over_budget_jobs()
        except Exception:
            logger.exception("Maintenance cycle failed")


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    settings.ensure_dirs()
    store = Store(settings.db_path, settings.artifacts_dir)
    store.initialize()
    private, public = _load_or_create_coordinator_key(settings)
    runtime = Runtime(
        settings=settings,
        store=store,
        coordinator_private=private,
        coordinator_public=public,
        invite_code=_resolve_invite(settings),
        bootstrap_admin_key=_bootstrap_admin(settings, store),
        started_at=time.time(),
        limiter=SlidingWindowLimiter(settings.api_rate_limit_per_minute),
    )

    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI):
        task = asyncio.create_task(_maintenance(runtime), name="researchmesh-maintenance")
        try:
            yield
        finally:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    app = FastAPI(
        title="ResearchMesh API",
        description="Distributed compute sharing for research workloads.",
        version=__version__,
        lifespan=lifespan,
    )
    app.state.runtime = runtime

    if settings.cors_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=settings.cors_origins,
            allow_credentials=False,
            allow_methods=["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type", "X-API-Key"],
        )

    @app.exception_handler(ApiError)
    async def api_error_handler(_request: Request, exc: ApiError) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "error": {
                    "code": exc.code,
                    "message": exc.message,
                    "details": exc.details,
                }
            },
        )

    @app.exception_handler(RequestValidationError)
    async def validation_handler(
        _request: Request, exc: RequestValidationError
    ) -> JSONResponse:
        return JSONResponse(
            status_code=422,
            content={
                "error": {
                    "code": "validation_error",
                    "message": "The request body is invalid.",
                    "details": {"errors": jsonable_encoder(exc.errors())},
                }
            },
        )

    @app.exception_handler(StarletteHTTPException)
    async def http_error_handler(
        _request: Request, exc: StarletteHTTPException
    ) -> JSONResponse:
        return JSONResponse(
            status_code=exc.status_code,
            content={
                "error": {
                    "code": "http_error",
                    "message": str(exc.detail),
                    "details": {},
                }
            },
        )

    @app.exception_handler(Exception)
    async def unhandled_handler(_request: Request, exc: Exception) -> JSONResponse:
        logger.exception("Unhandled server error: %s", exc)
        return JSONResponse(
            status_code=500,
            content={
                "error": {
                    "code": "internal_error",
                    "message": "The server hit an unexpected error.",
                    "details": {},
                }
            },
        )

    app.include_router(routes_worker.router)
    app.include_router(routes_api.router)

    @app.get("/health", tags=["Meta"])
    def health(request: Request) -> dict[str, Any]:
        rt: Runtime = request.app.state.runtime
        stats = rt.store.stats(heartbeat_timeout_s=rt.settings.heartbeat_timeout_s)
        return {
            "status": "ok",
            "service": "researchmesh",
            "version": __version__,
            "server_time": time.time(),
            "uptime_s": round(time.time() - rt.started_at, 1),
            "nodes_online": stats["nodes"]["online"],
            "jobs_queued": stats["jobs"].get("queued", 0),
            "jobs_running": stats["jobs"].get("running", 0) + stats["jobs"].get("cancelling", 0),
        }

    @app.get("/dashboard", include_in_schema=False)
    def dashboard() -> Any:
        path = Path(__file__).with_name("dashboard.html")
        if not path.exists():
            return HTMLResponse("<h1>ResearchMesh</h1><p>Dashboard asset is missing.</p>")
        return FileResponse(path, media_type="text/html")

    @app.get("/", include_in_schema=False)
    def root() -> RedirectResponse:
        return RedirectResponse("/dashboard")

    return app
