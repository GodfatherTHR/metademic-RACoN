"""RACoN public web chat.

A visitor can send three prompts without an account. After that the chat asks them to
sign in. Answers come from an active, free RACoN node when one exists, and from the
server's own Ollama model when none does.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import secrets
import time
import uuid
from collections import defaultdict, deque
from contextlib import aclosing, asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, AsyncIterator, Optional
from urllib.parse import parse_qsl, quote, urlencode, urlsplit

import httpx
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from sqlalchemy import select, text

import apikeys
import engine
import google_auth
import memory
import rag
import semantic_cache
import voice
import web_search
from config import settings
from db import (
    WebChatConversation,
    WebChatConversationShare,
    WebChatDesktopDevice,
    WebChatDeviceAuth,
    WebChatMessage,
    WebChatSession,
    WebChatUser,
    conversation_to_dict,
    init_db,
    message_to_dict,
    new_expiry,
    session_scope,
    utcnow,
)
from security import (
    hash_password,
    hash_token,
    new_session_token,
    normalise_email,
    validate_email,
    validate_password,
    verify_password,
)

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)
logger = logging.getLogger("racon.chat")

STATIC_DIR = Path(__file__).resolve().parent / "static"
SEND_LIMIT_PER_MINUTE = 20
AUTH_LIMIT_PER_MINUTE = 10
RAG_UPLOAD_LIMIT_PER_MINUTE = 10
RAG_QUERY_LIMIT_PER_MINUTE = 30
_BUCKET_CAP = 5000

_send_hits: dict[str, deque] = defaultdict(deque)
_auth_hits: dict[str, deque] = defaultdict(deque)
_key_hits: dict[str, deque] = defaultdict(deque)
_rag_upload_hits: dict[str, deque] = defaultdict(deque)
_rag_query_hits: dict[str, deque] = defaultdict(deque)
_voice_transcribe_hits: dict[str, deque] = defaultdict(deque)
_voice_speak_hits: dict[str, deque] = defaultdict(deque)
_voice_speak_locks: dict[str, asyncio.Lock] = {}
_device_start_hits: dict[str, deque] = defaultdict(deque)
_device_poll_hits: dict[str, deque] = defaultdict(deque)
_oauth_states: dict[str, dict[str, Any]] = {}
_OAUTH_STATE_LIMIT = 1000
DEVICE_AUTH_TTL_SECONDS = 600
DEVICE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    init_db()
    try:
        cache_info = await asyncio.to_thread(semantic_cache.prepare)
        logger.info("Semantic cache ready: %s", cache_info)
    except Exception as exc:  # noqa: BLE001 - cache warmup must not block start
        logger.warning("Semantic cache warmup failed: %s", exc)
    try:
        if settings.voice_enabled:
            asyncio.create_task(asyncio.to_thread(voice.warmup))
    except Exception as exc:  # noqa: BLE001 - voice warmup must not block start
        logger.warning("Voice warmup scheduling failed: %s", exc)
    logger.info(
        "RACoN web chat listening on %s:%s (server model %s)",
        settings.host,
        settings.port,
        settings.server_model,
    )
    yield


app = FastAPI(
    title="RACoN Web Chat",
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
    lifespan=lifespan,
)
app.mount("/chat/assets", StaticFiles(directory=str(STATIC_DIR)), name="chat_assets")


# --------------------------------------------------------------------------- helpers


def _error(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={"error": {"code": code, "message": message}})


def _client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[0].strip()[:64]
    return (request.client.host if request.client else "")[:64]


def _rate_limited(bucket: dict[str, deque], key: str, limit: int) -> bool:
    now = time.monotonic()
    if len(bucket) > _BUCKET_CAP:
        bucket.clear()
    hits = bucket[key]
    while hits and now - hits[0] > 60.0:
        hits.popleft()
    if len(hits) >= limit:
        return True
    hits.append(now)
    return False


def _cookie_secure_override() -> Optional[bool]:
    raw = os.environ.get("RACON_CHAT_COOKIE_SECURE", "").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    return None


def _cookie_is_secure(request: Request) -> bool:
    override = _cookie_secure_override()
    if override is not None:
        return override
    if request.url.scheme == "https":
        return True
    return request.headers.get("x-forwarded-proto", "").lower() == "https"


def _set_cookie(response: Any, request: Request, token: str) -> None:
    response.set_cookie(
        settings.cookie_name,
        token,
        max_age=settings.session_ttl_days * 24 * 3600,
        httponly=True,
        samesite="lax",
        secure=_cookie_is_secure(request),
        path="/chat",
    )


def _clear_cookie(response: Any) -> None:
    response.delete_cookie(settings.cookie_name, path="/chat")


def _load_session(request: Request) -> Optional[WebChatSession]:
    token = request.cookies.get(settings.cookie_name)
    if not token:
        return None
    digest = hash_token(token)
    with session_scope() as db:
        row = db.execute(
            select(WebChatSession).where(WebChatSession.token_hash == digest)
        ).scalar_one_or_none()
        if row is None:
            return None
        if row.expires_at and _is_expired(row.expires_at, utcnow()):
            db.delete(row)
            return None
        row.last_seen_at = utcnow()
        return row


def _create_session(request: Request, user_id: Optional[str], is_guest: bool) -> tuple[WebChatSession, str]:
    token, digest = new_session_token()
    row = WebChatSession(
        id=str(uuid.uuid4()),
        token_hash=digest,
        user_id=user_id,
        is_guest=is_guest,
        prompts_used=0,
        expires_at=new_expiry(),
        user_agent=request.headers.get("user-agent", "")[:255],
        ip_address=_client_ip(request),
    )
    with session_scope() as db:
        db.add(row)
    return row, token


def _load_user(user_id: Optional[str]) -> Optional[WebChatUser]:
    if not user_id:
        return None
    with session_scope() as db:
        return db.get(WebChatUser, user_id)


def _allowance(row: Optional[WebChatSession]) -> dict[str, Any]:
    if row is None:
        # A visitor with no session yet has the full allowance; the session is created
        # when they send their first prompt.
        return {"limit": settings.free_prompts, "used": 0, "remaining": settings.free_prompts}
    if not row.is_guest:
        return {"limit": settings.free_prompts, "used": 0, "remaining": None}
    used = int(row.prompts_used or 0)
    return {
        "limit": settings.free_prompts,
        "used": used,
        "remaining": max(0, settings.free_prompts - used),
    }


def _owns(conversation: WebChatConversation, row: Optional[WebChatSession]) -> bool:
    if row is None:
        return False
    if row.user_id:
        return conversation.user_id == row.user_id
    return conversation.user_id is None and conversation.session_id == row.id


def _claim_guest_conversations(
    row: WebChatSession, user_id: str, new_session_id: str
) -> int:
    """Carry a visitor's pre-login chats into their account.

    The threads are re-homed onto the new session as well as the user: the old session is
    deleted straight after, and its foreign key cascades to anything still attached.
    """
    with session_scope() as db:
        rows = db.execute(
            select(WebChatConversation).where(
                WebChatConversation.session_id == row.id,
                WebChatConversation.user_id.is_(None),
            )
        ).scalars().all()
        for conversation in rows:
            conversation.user_id = user_id
            conversation.session_id = new_session_id
        return len(rows)


def _discard_session(row: Optional[WebChatSession]) -> None:
    """Drop the session the browser used before it signed in."""
    if row is None:
        return
    with session_scope() as db:
        current = db.get(WebChatSession, row.id)
        if current is not None:
            db.delete(current)


def _title_from(content: str) -> str:
    flat = " ".join(content.split())
    return flat[:60] + ("…" if len(flat) > 60 else "")


# --------------------------------------------------------------------------- models


class Credentials(BaseModel):
    email: str = Field(..., min_length=3, max_length=255)
    password: str = Field(..., min_length=1, max_length=200)
    display_name: Optional[str] = Field(default=None, max_length=80)


class NewConversation(BaseModel):
    title: Optional[str] = Field(default=None, max_length=160)


class SharePayload(BaseModel):
    recipient_email: Optional[str] = Field(default=None, max_length=255)
    rotate: bool = False


class SendMessage(BaseModel):
    conversation_id: Optional[str] = Field(default=None, max_length=36)
    content: str = Field(..., min_length=1, max_length=settings.max_message_chars)
    web_search: Optional[str] = Field(default="auto", max_length=16)
    rag_mode: Optional[str] = Field(default="auto", max_length=16)


class RagQueryPayload(BaseModel):
    question: str = Field(..., min_length=1, max_length=settings.max_message_chars)
    history: list[dict[str, Any]] = Field(default_factory=list)
    top_k: Optional[int] = Field(default=None, ge=1, le=12)


class VoiceSpeakPayload(BaseModel):
    text: str = Field(..., min_length=1, max_length=settings.voice_max_text_chars)
    voice: Optional[str] = Field(default=None, max_length=80)
    language: Optional[str] = Field(default=None, max_length=16)


class MemoryPayload(BaseModel):
    content: str = Field(..., min_length=2, max_length=400)


class ApiKeyPayload(BaseModel):
    name: Optional[str] = Field(default=None, max_length=100)


class DeviceStartPayload(BaseModel):
    device_name: Optional[str] = Field(default=None, max_length=100)
    platform: Optional[str] = Field(default=None, max_length=64)
    app_version: Optional[str] = Field(default=None, max_length=32)


class DeviceApprovePayload(BaseModel):
    code: str = Field(..., min_length=4, max_length=32)


class DevicePollPayload(BaseModel):
    device_code: str = Field(..., min_length=20, max_length=256)


# --------------------------------------------------------------------------- pages


@app.api_route("/chat", methods=["GET", "HEAD"], include_in_schema=False)
@app.api_route("/chat/", methods=["GET", "HEAD"], include_in_schema=False)
async def chat_page() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "chat.html"))


@app.api_route("/chat/profile", methods=["GET", "HEAD"], include_in_schema=False)
async def chat_profile_page() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "profile.html"))


@app.api_route("/chat/rag", methods=["GET", "HEAD"], include_in_schema=False)
@app.api_route("/chat/rag/", methods=["GET", "HEAD"], include_in_schema=False)
async def chat_rag_page() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "rag.html"))


@app.api_route("/chat/device", methods=["GET", "HEAD"], include_in_schema=False)
async def chat_device_page() -> FileResponse:
    return FileResponse(str(STATIC_DIR / "device.html"))


@app.api_route("/chat/shared/{token}", methods=["GET", "HEAD"], include_in_schema=False)
async def chat_shared_page(token: str) -> FileResponse:
    return FileResponse(str(STATIC_DIR / "chat.html"))


@app.get("/chat/api/health")
async def health() -> dict[str, Any]:
    return {"status": "ok", "service": "racon-web-chat", "server_model": settings.server_model}


# --------------------------------------------------------------------------- state


async def _network_payload(force: bool = False) -> dict[str, Any]:
    availability = await engine.check_availability(force=force)
    return {
        "reachable": availability["reachable"],
        "free_count": availability["free_count"],
        "online_count": availability["online_count"],
        "nodes": [
            {
                "node_id": node.get("node_id"),
                "free": node.get("free"),
                "reason": node.get("reason"),
                "model": node.get("model"),
                "idle_pct": node.get("idle_pct"),
                "active_tasks": len(node.get("active_tasks") or []),
                "slots": node.get("slots"),
            }
            for node in availability["nodes"]
        ],
    }


@app.get("/chat/api/network")
async def network_status() -> dict[str, Any]:
    return await _network_payload(force=True)


@app.get("/chat/api/bootstrap")
async def bootstrap(request: Request) -> dict[str, Any]:
    row = _load_session(request)
    user = _load_user(row.user_id) if row else None
    network = await _network_payload()
    return {
        "authenticated": user is not None,
        "user": (
            {"id": user.id, "email": user.email, "display_name": user.display_name}
            if user
            else None
        ),
        "allowance": _allowance(row),
        "server_model": settings.server_model,
        "network": network,
        "google_auth_enabled": google_auth.configured(),
        "rag_enabled": settings.rag_enabled,
    }


# --------------------------------------------------------------------------- auth


@app.post("/chat/api/auth/signup")
async def signup(payload: Credentials, request: Request):
    if _rate_limited(_auth_hits, _client_ip(request), AUTH_LIMIT_PER_MINUTE):
        return _error(429, "rate_limited", "Too many attempts. Try again in a minute.")
    email = normalise_email(payload.email)
    if not validate_email(email):
        return _error(400, "invalid_email", "That email address does not look valid.")
    if not validate_password(payload.password):
        return _error(
            400,
            "weak_password",
            "Use a password of at least 8 characters.",
        )
    display_name = (payload.display_name or "").strip() or email.split("@")[0]

    with session_scope() as db:
        existing = db.execute(
            select(WebChatUser).where(WebChatUser.email == email)
        ).scalar_one_or_none()
        if existing is not None:
            return _error(409, "email_taken", "That email is already registered. Sign in instead.")
        user = WebChatUser(
            id=str(uuid.uuid4()),
            email=email,
            display_name=display_name[:80],
            password_hash=hash_password(payload.password),
            last_login_at=utcnow(),
        )
        db.add(user)
        user_id = user.id

    previous = _load_session(request)
    row, token = _create_session(request, user_id=user_id, is_guest=False)
    claimed = _claim_guest_conversations(previous, user_id, row.id) if previous else 0
    _discard_session(previous)
    response = JSONResponse(
        {
            "authenticated": True,
            "user": {"id": user_id, "email": email, "display_name": display_name[:80]},
            "claimed_conversations": claimed,
        }
    )
    _set_cookie(response, request, token)
    return response


@app.post("/chat/api/auth/login")
async def login(payload: Credentials, request: Request):
    if _rate_limited(_auth_hits, _client_ip(request), AUTH_LIMIT_PER_MINUTE):
        return _error(429, "rate_limited", "Too many attempts. Try again in a minute.")
    email = normalise_email(payload.email)
    with session_scope() as db:
        user = db.execute(
            select(WebChatUser).where(WebChatUser.email == email)
        ).scalar_one_or_none()
        if user is None or not verify_password(payload.password, user.password_hash):
            return _error(401, "invalid_credentials", "That email and password do not match.")
        user.last_login_at = utcnow()
        user_id = user.id
        display_name = user.display_name

    previous = _load_session(request)
    row, token = _create_session(request, user_id=user_id, is_guest=False)
    claimed = _claim_guest_conversations(previous, user_id, row.id) if previous else 0
    _discard_session(previous)
    response = JSONResponse(
        {
            "authenticated": True,
            "user": {"id": user_id, "email": email, "display_name": display_name},
            "claimed_conversations": claimed,
        }
    )
    _set_cookie(response, request, token)
    return response


@app.post("/chat/api/auth/logout")
async def logout(request: Request):
    token = request.cookies.get(settings.cookie_name)
    if token:
        with session_scope() as db:
            row = db.execute(
                select(WebChatSession).where(WebChatSession.token_hash == hash_token(token))
            ).scalar_one_or_none()
            if row is not None:
                db.delete(row)
    response = JSONResponse({"authenticated": False})
    _clear_cookie(response)
    return response


def _prune_oauth_states(now: float) -> None:
    expired = [
        key for key, item in _oauth_states.items() if item.get("expires", 0) < now
    ]
    for key in expired:
        _oauth_states.pop(key, None)
    while len(_oauth_states) >= _OAUTH_STATE_LIMIT:
        oldest = min(_oauth_states, key=lambda key: _oauth_states[key].get("expires", 0))
        _oauth_states.pop(oldest, None)


def _safe_chat_next(value: Any) -> str:
    raw = str(value or "").strip()
    if not raw or len(raw) > 300:
        return ""
    if raw != "/chat" and not raw.startswith("/chat/") and not raw.startswith("/chat?"):
        return ""
    if raw.startswith("//") or "\\" in raw:
        return ""
    if any(ch in raw for ch in ("\r", "\n", "\x00")):
        return ""
    parsed = urlsplit(raw)
    if parsed.scheme or parsed.netloc:
        return ""
    return raw


def _google_error_redirect(code: str, next_path: str = "") -> RedirectResponse:
    target = _safe_chat_next(next_path)
    if target:
        parts = urlsplit(target)
        if parts.path == "/chat/device":
            params = [
                (key, value)
                for key, value in parse_qsl(parts.query, keep_blank_values=True)
                if key != "auth_error"
            ]
            params.append(("auth_error", code))
            location = f"{parts.path}?{urlencode(params)}"
        else:
            separator = "&" if parts.query else "?"
            location = f"{target}{separator}auth_error={quote(code)}"
    else:
        location = "/chat?auth_error=" + quote(code)
    response = RedirectResponse(location, status_code=303)
    response.delete_cookie(google_auth.STATE_COOKIE, path="/chat")
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/chat/api/auth/google/start")
async def google_start(request: Request, next: Optional[str] = None):
    if not google_auth.configured():
        return _error(
            503,
            "google_not_configured",
            "Google sign-in is not available yet.",
        )
    now = time.time()
    _prune_oauth_states(now)
    state = secrets.token_urlsafe(32)
    verifier, challenge = google_auth.new_pkce_pair()
    entry: dict[str, Any] = {
        "verifier": verifier,
        "expires": now + google_auth.STATE_TTL_SECONDS,
    }
    next_path = _safe_chat_next(next)
    if next_path:
        entry["next"] = next_path
    _oauth_states[state] = entry
    response = RedirectResponse(
        google_auth.authorization_url(state, challenge), status_code=302
    )
    response.set_cookie(
        google_auth.STATE_COOKIE,
        state,
        max_age=google_auth.STATE_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=_cookie_is_secure(request),
        path="/chat",
    )
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/chat/api/auth/google/callback")
async def google_callback(request: Request):
    error = request.query_params.get("error")
    state = request.query_params.get("state")
    entry = _oauth_states.get(state) if state else None
    next_path = str((entry or {}).get("next") or "")
    if error:
        if state:
            _oauth_states.pop(state, None)
        return _google_error_redirect(
            "google_cancelled" if error == "access_denied" else "google_failed",
            next_path,
        )
    code = request.query_params.get("code")
    cookie_state = request.cookies.get(google_auth.STATE_COOKIE)
    if (
        not code
        or not state
        or not cookie_state
        or not hmac.compare_digest(state, cookie_state)
    ):
        return _google_error_redirect("google_state", next_path)
    entry = _oauth_states.pop(state, None)
    if entry is None or entry.get("expires", 0) < time.time():
        return _google_error_redirect("google_state", next_path)
    try:
        identity = await google_auth.fetch_identity(code, entry["verifier"])
    except google_auth.GoogleAuthError as exc:
        logger.warning("Google sign-in failed: %s", exc.code)
        return _google_error_redirect(exc.code, next_path)

    email = identity["email"]
    google_sub = identity["sub"]
    with session_scope() as db:
        user = db.execute(
            select(WebChatUser).where(WebChatUser.google_sub == google_sub)
        ).scalar_one_or_none()
        if user is None:
            user = db.execute(
                select(WebChatUser).where(WebChatUser.email == email)
            ).scalar_one_or_none()
            if user is None:
                user = WebChatUser(
                    id=str(uuid.uuid4()),
                    email=email,
                    display_name=identity["display_name"],
                    password_hash="",
                    google_sub=google_sub,
                    avatar_url=identity["avatar_url"] or None,
                    last_login_at=utcnow(),
                )
                db.add(user)
            else:
                user.google_sub = google_sub
                if not user.display_name:
                    user.display_name = identity["display_name"]
        else:
            if user.email != email:
                conflict = db.execute(
                    select(WebChatUser).where(
                        WebChatUser.email == email,
                        WebChatUser.id != user.id,
                    )
                ).scalar_one_or_none()
                if conflict is None:
                    user.email = email
            if identity["display_name"]:
                user.display_name = identity["display_name"]
        if identity["avatar_url"]:
            user.avatar_url = identity["avatar_url"]
        user.last_login_at = utcnow()
        user_id = user.id

    previous = _load_session(request)
    row, token = _create_session(request, user_id=user_id, is_guest=False)
    if previous:
        _claim_guest_conversations(previous, user_id, row.id)
    _discard_session(previous)
    target = _safe_chat_next(entry.get("next")) or "/chat"
    response = RedirectResponse(target, status_code=303)
    _set_cookie(response, request, token)
    response.delete_cookie(google_auth.STATE_COOKIE, path="/chat")
    response.headers["Cache-Control"] = "no-store"
    return response


# --------------------------------------------------------------------------- desktop device auth


def _normalise_user_code(value: Any) -> str:
    raw = "".join(ch for ch in str(value or "").upper() if ch.isalnum())
    if len(raw) != 8:
        return ""
    if any(ch not in DEVICE_CODE_ALPHABET for ch in raw):
        return ""
    return raw


def _is_expired(value: Optional[datetime], now: datetime) -> bool:
    if value is None:
        return False
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    if now.tzinfo is None:
        now = now.replace(tzinfo=timezone.utc)
    return value <= now


def _public_base_url(request: Request) -> str:
    redirect = str(settings.google_redirect_uri or "").strip()
    if redirect:
        parts = urlsplit(redirect)
        if parts.scheme and parts.netloc:
            return f"{parts.scheme}://{parts.netloc}"
    proto = (
        request.headers.get("x-forwarded-proto") or request.url.scheme or "https"
    ).split(",")[0].strip()
    host = (
        request.headers.get("x-forwarded-host")
        or request.headers.get("host")
        or request.url.netloc
    ).split(",")[0].strip()
    return f"{proto}://{host}".rstrip("/")


@app.post("/chat/api/auth/device/start")
async def device_start(payload: DeviceStartPayload, request: Request):
    if _rate_limited(_device_start_hits, _client_ip(request), 20):
        return _error(429, "rate_limited", "Too many sign-in attempts. Try again in a minute.")
    device_name = " ".join(str(payload.device_name or "").split())[:100] or "RACoN Desktop"
    platform = " ".join(str(payload.platform or "").split())[:64] or "unknown"
    app_version = " ".join(str(payload.app_version or "").split())[:32]
    device_code = secrets.token_urlsafe(40)
    digest = hash_token(device_code)
    now = utcnow()
    expires_at = now + timedelta(seconds=DEVICE_AUTH_TTL_SECONDS)
    with session_scope() as db:
        user_code = ""
        for _ in range(8):
            candidate = "".join(
                secrets.choice(DEVICE_CODE_ALPHABET) for _ in range(8)
            )
            existing = db.execute(
                select(WebChatDeviceAuth.id).where(
                    WebChatDeviceAuth.user_code == candidate
                )
            ).scalar_one_or_none()
            if existing is None:
                user_code = candidate
                break
        if not user_code:
            return _error(503, "device_code_unavailable", "Could not start sign-in. Try again.")
        db.add(
            WebChatDeviceAuth(
                id=str(uuid.uuid4()),
                device_code_hash=digest,
                user_code=user_code,
                device_name=device_name,
                platform=platform,
                app_version=app_version,
                status="pending",
                created_at=now,
                expires_at=expires_at,
                ip_address=_client_ip(request),
                user_agent=request.headers.get("user-agent", "")[:255],
            )
        )
    verification_url = f"{_public_base_url(request)}/chat/device?code={user_code}"
    return {
        "device_code": device_code,
        "user_code": user_code,
        "expires_in": DEVICE_AUTH_TTL_SECONDS,
        "verification_url": verification_url,
        "google_auth_enabled": google_auth.configured(),
    }


@app.get("/chat/api/auth/device/info")
async def device_info(request: Request, code: str = ""):
    user_code = _normalise_user_code(code)
    if not user_code:
        return _error(400, "invalid_code", "That device code is not valid.")
    with session_scope() as db:
        row = db.execute(
            select(WebChatDeviceAuth).where(WebChatDeviceAuth.user_code == user_code)
        ).scalar_one_or_none()
        if row is None:
            return _error(404, "invalid_code", "That device code was not found.")
        now = utcnow()
        status = row.status
        if status == "pending" and _is_expired(row.expires_at, now):
            row.status = "expired"
            status = "expired"
        payload: dict[str, Any] = {
            "status": status,
            "device_name": row.device_name,
            "platform": row.platform,
            "app_version": row.app_version,
            "expires_at": row.expires_at.isoformat() if row.expires_at else None,
            "google_auth_enabled": google_auth.configured(),
        }
    session = _load_session(request)
    user = _load_user(session.user_id) if session else None
    payload["authenticated"] = user is not None
    payload["user"] = (
        {
            "id": user.id,
            "email": user.email,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url or "",
        }
        if user
        else None
    )
    return payload


@app.post("/chat/api/auth/device/approve")
async def device_approve(payload: DeviceApprovePayload, request: Request):
    session = _load_session(request)
    if session is None or not session.user_id:
        return _error(401, "login_required", "Sign in to authorize this device.")
    user_code = _normalise_user_code(payload.code)
    if not user_code:
        return _error(400, "invalid_code", "That device code is not valid.")
    with session_scope() as db:
        row = db.execute(
            select(WebChatDeviceAuth).where(WebChatDeviceAuth.user_code == user_code)
        ).scalar_one_or_none()
        if row is None:
            return _error(404, "invalid_code", "That device code was not found.")
        now = utcnow()
        if row.status == "consumed":
            return _error(409, "device_code_used", "This device code has already been used.")
        if row.status == "expired" or (
            row.status == "pending" and _is_expired(row.expires_at, now)
        ):
            row.status = "expired"
            return _error(
                410,
                "device_code_expired",
                "This device code has expired. Start sign-in again in the app.",
            )
        if row.status == "approved":
            if row.user_id == session.user_id:
                return {"status": "approved", "device_name": row.device_name}
            return _error(409, "device_code_used", "This device code is already being authorized.")
        if row.status != "pending":
            return _error(409, "device_code_unavailable", "This device code cannot be authorized.")
        row.status = "approved"
        row.user_id = session.user_id
        row.approved_at = now
        device_name = row.device_name
    return {"status": "approved", "device_name": device_name}


@app.post("/chat/api/auth/device/poll")
async def device_poll(payload: DevicePollPayload, request: Request):
    if _rate_limited(_device_poll_hits, _client_ip(request), 120):
        return _error(429, "rate_limited", "Too many sign-in checks. Slow down and try again.")
    digest = hash_token(payload.device_code.strip())
    now = utcnow()
    with session_scope() as db:
        row = db.execute(
            select(WebChatDeviceAuth).where(WebChatDeviceAuth.device_code_hash == digest)
        ).scalar_one_or_none()
        if row is None:
            return _error(404, "invalid_device_code", "This sign-in request was not found.")
        if row.status == "pending":
            if _is_expired(row.expires_at, now):
                row.status = "expired"
                return {"status": "expired"}
            return {"status": "pending"}
        if row.status in ("expired", "consumed"):
            return {"status": row.status}
        if row.status != "approved":
            return {"status": row.status}
        if _is_expired(row.expires_at, now):
            row.status = "expired"
            return {"status": "expired"}
        if not row.user_id:
            return _error(409, "device_code_unavailable", "This sign-in request has no account.")
        user = db.get(WebChatUser, row.user_id)
        if user is None:
            return _error(410, "account_unavailable", "The authorizing account no longer exists.")
        auth_id = row.id
        user_id = row.user_id
        device_name = row.device_name
        platform = row.platform
        app_version = row.app_version
        user_payload = {
            "id": user.id,
            "email": user.email,
            "display_name": user.display_name,
            "avatar_url": user.avatar_url or "",
        }
        row.status = "consumed"
        row.consumed_at = now
    try:
        created = await asyncio.to_thread(
            apikeys.create_key, user_id, f"RACoN Desktop · {device_name}"[:100]
        )
    except Exception as exc:  # noqa: BLE001 - restore the code so the app can retry
        logger.exception("Could not issue desktop API key for %s: %s", user_id, exc)
        with session_scope() as db:
            restore = db.get(WebChatDeviceAuth, auth_id)
            if restore is not None and restore.status == "consumed":
                restore.status = "approved"
                restore.consumed_at = None
        return _error(500, "key_issue_failed", "Could not issue a RACoN API key. Try again.")
    device_id = str(uuid.uuid4())
    key_id = str(created["record"]["id"])
    with session_scope() as db:
        db.add(
            WebChatDesktopDevice(
                id=device_id,
                user_id=user_id,
                device_name=device_name,
                platform=platform,
                app_version=app_version,
                api_key_id=key_id,
                created_at=now,
                last_login_at=now,
            )
        )
        auth_row = db.get(WebChatDeviceAuth, auth_id)
        if auth_row is not None:
            auth_row.device_id = device_id
    return {
        "status": "approved",
        "api_key": created["key"],
        "api_key_id": key_id,
        "replaced_active": int(created.get("replaced_active") or 0),
        "base_url": _public_base_url(request),
        "user": user_payload,
        "device": {
            "id": device_id,
            "name": device_name,
            "platform": platform,
            "app_version": app_version,
        },
    }


@app.post("/chat/api/auth/device/revoke")
async def device_revoke(request: Request):
    auth_header = request.headers.get("authorization", "")
    token = auth_header[7:].strip() if auth_header.lower().startswith("bearer ") else ""
    if not token:
        token = request.headers.get("x-racon-key", "").strip()
    if not token or not token.startswith("rk_"):
        return _error(401, "api_key_required", "A RACoN API key is required.")
    digest = hash_token(token)
    with session_scope() as db:
        row = db.execute(
            text(
                "SELECT id, user_id FROM api_keys "
                "WHERE key_hash = :digest AND revoked_at IS NULL AND user_id IS NOT NULL"
            ),
            {"digest": digest},
        ).mappings().first()
    if row is None:
        return _error(401, "invalid_api_key", "That API key is not active.")
    revoked = await asyncio.to_thread(apikeys.revoke_key, row["user_id"], row["id"])
    with session_scope() as db:
        db.execute(
            text(
                "UPDATE web_chat_desktop_devices SET revoked_at = :now "
                "WHERE user_id = :user_id AND api_key_id = :key_id AND revoked_at IS NULL"
            ),
            {"now": utcnow(), "user_id": row["user_id"], "key_id": row["id"]},
        )
    return {"revoked": bool(revoked)}


# --------------------------------------------------------------------------- profile API keys


def _profile_user_id(request: Request) -> tuple[Optional[WebChatSession], Optional[str]]:
    row = _load_session(request)
    if row is None or not row.user_id:
        return row, None
    return row, row.user_id


@app.get("/chat/api/profile/keys")
async def list_profile_keys(request: Request):
    _, user_id = _profile_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to manage API keys.")
    keys = await asyncio.to_thread(apikeys.list_keys, user_id)
    return {
        "keys": keys,
        "policy": {"one_active_key": True, "one_device_at_a_time": True},
    }


@app.post("/chat/api/profile/keys")
async def create_profile_key(payload: ApiKeyPayload, request: Request):
    if _rate_limited(_key_hits, _client_ip(request), AUTH_LIMIT_PER_MINUTE):
        return _error(429, "rate_limited", "Too many key attempts. Try again in a minute.")
    _, user_id = _profile_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to manage API keys.")
    try:
        created = await asyncio.to_thread(apikeys.create_key, user_id, payload.name or "")
    except Exception as exc:
        logger.exception("API key creation failed")
        return _error(500, "key_create_failed", "Could not create an API key.")
    keys = await asyncio.to_thread(apikeys.list_keys, user_id)
    return {
        "key": created["key"],
        "record": created["record"],
        "keys": keys,
        "replaced_active": created["replaced_active"],
    }


@app.delete("/chat/api/profile/keys/{key_id}")
async def revoke_profile_key(key_id: str, request: Request):
    _, user_id = _profile_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to manage API keys.")
    revoked = await asyncio.to_thread(apikeys.revoke_key, user_id, key_id)
    if not revoked:
        return _error(404, "key_not_found", "API key not found or already revoked.")
    keys = await asyncio.to_thread(apikeys.list_keys, user_id)
    return {"revoked": True, "id": key_id, "keys": keys}


# --------------------------------------------------------------------------- memory


def _memory_user_id(request: Request) -> tuple[Optional[WebChatSession], Optional[str]]:
    row = _load_session(request)
    if row is None or not row.user_id:
        return row, None
    return row, row.user_id


@app.get("/chat/api/memory")
async def list_memory(request: Request):
    _, user_id = _memory_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to use persistent memory.")
    items = await asyncio.to_thread(memory.list_memories, user_id)
    return {"memories": items}


@app.post("/chat/api/memory")
async def add_memory(payload: MemoryPayload, request: Request):
    _, user_id = _memory_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to use persistent memory.")
    saved = await asyncio.to_thread(
        memory.add_memory, user_id, payload.content, "manual"
    )
    if saved is None:
        return _error(400, "invalid_memory", "Memory must be 2-400 characters.")
    items = await asyncio.to_thread(memory.list_memories, user_id)
    item = {key: value for key, value in saved.items() if key != "created"}
    return {
        "memory": item,
        "created": bool(saved.get("created")),
        "memories": items,
    }


@app.delete("/chat/api/memory/{memory_id}")
async def delete_memory(memory_id: str, request: Request):
    _, user_id = _memory_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to use persistent memory.")
    deleted = await asyncio.to_thread(memory.delete_memory, user_id, memory_id)
    if not deleted:
        return _error(404, "not_found", "That memory does not exist.")
    items = await asyncio.to_thread(memory.list_memories, user_id)
    return {"deleted": memory_id, "memories": items}


@app.delete("/chat/api/memory")
async def clear_memory(request: Request):
    _, user_id = _memory_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to use persistent memory.")
    count = await asyncio.to_thread(memory.clear_memories, user_id)
    return {"deleted": count, "memories": []}


# --------------------------------------------------------------------------- voice


def _voice_coordinator_headers() -> dict[str, str]:
    headers = {"Accept": "application/json"}
    if settings.coordinator_token:
        headers["X-RACON-TOKEN"] = settings.coordinator_token
    return headers


async def _voice_worker_status() -> dict[str, Any]:
    url = f"{settings.coordinator_url}/api/v1/network/voice/status"
    try:
        async with httpx.AsyncClient(timeout=2.5) as client:
            response = await client.get(url, headers=_voice_coordinator_headers())
        if response.status_code == 200:
            data = response.json()
            return data if isinstance(data, dict) else {}
    except Exception as exc:  # noqa: BLE001 - status must never fail the chat
        logger.debug("Voice worker status unavailable: %s", exc)
    return {}


@app.get("/chat/api/voice/status")
async def voice_status_endpoint() -> dict[str, Any]:
    server = await asyncio.to_thread(voice.status)
    workers = await _voice_worker_status()
    return {
        "enabled": settings.voice_enabled,
        "stt_model": settings.voice_stt_model,
        "tts_model": settings.voice_tts_model,
        "max_audio_mb": settings.voice_max_audio_mb,
        "max_text_chars": settings.voice_max_text_chars,
        "browser_fallback": settings.voice_browser_fallback,
        "server": server,
        "workers": {
            "stt_workers": int(workers.get("stt_workers") or 0),
            "tts_workers": int(workers.get("tts_workers") or 0),
            "stt_free": int(workers.get("stt_free") or 0),
            "tts_free": int(workers.get("tts_free") or 0),
        },
    }


async def _coordinator_voice_transcribe(
    data: bytes,
    filename: str,
    mime: str,
    language: Optional[str],
) -> Optional[dict[str, Any]]:
    url = f"{settings.coordinator_url}/api/v1/network/voice/transcribe"
    form_data = {"language": language} if language else {}
    try:
        timeout = httpx.Timeout(settings.voice_worker_timeout_s + 10.0, connect=5.0)
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(
                url,
                files={"audio": (filename or "voice-input.webm", data, mime or "application/octet-stream")},
                data=form_data,
                headers=_voice_coordinator_headers(),
            )
        if response.status_code == 200:
            payload = response.json()
            if str(payload.get("text") or "").strip():
                payload["source"] = "worker"
                return payload
        logger.info(
            "Voice worker transcription unavailable (HTTP %s): %s",
            response.status_code,
            response.text[:160],
        )
    except Exception as exc:  # noqa: BLE001 - worker failure falls back to server runtime
        logger.info("Voice worker transcription failed: %s", exc)
    return None


async def _coordinator_voice_speak(
    text: str,
    voice_name: Optional[str],
    language: Optional[str],
) -> Optional[dict[str, Any]]:
    url = f"{settings.coordinator_url}/api/v1/network/voice/speak"
    body = {"text": text}
    if voice_name:
        body["voice"] = voice_name
    if language:
        body["language"] = language
    try:
        timeout = httpx.Timeout(settings.voice_worker_timeout_s + 10.0, connect=5.0)
        async with httpx.AsyncClient(timeout=timeout) as client:
            response = await client.post(
                url,
                json=body,
                headers=_voice_coordinator_headers(),
            )
        if response.status_code == 200 and response.content:
            return {
                "audio": response.content,
                "content_type": response.headers.get("content-type", "audio/wav"),
                "node_id": response.headers.get("x-racon-voice-node", ""),
                "model": response.headers.get("x-racon-voice-model", settings.voice_tts_model),
                "source": "worker",
            }
        logger.info(
            "Voice worker speech unavailable (HTTP %s): %s",
            response.status_code,
            response.text[:160],
        )
    except Exception as exc:  # noqa: BLE001 - worker failure falls back to server runtime
        logger.info("Voice worker speech failed: %s", exc)
    return None


@app.post("/chat/api/voice/transcribe")
async def voice_transcribe(
    request: Request,
    audio: UploadFile = File(...),
    language: Optional[str] = Form(None),
):
    if not settings.voice_enabled:
        return _error(503, "voice_disabled", "Voice chat is disabled on this server.")
    if _rate_limited(_voice_transcribe_hits, _client_ip(request), 30):
        return _error(429, "rate_limited", "Too many voice requests. Try again in a minute.")
    filename = (audio.filename or "voice-input.webm").strip()[:255]
    mime = (audio.content_type or "").split(";")[0].strip().lower() or "application/octet-stream"
    if not (
        mime.startswith("audio/")
        or filename.lower().endswith((".wav", ".webm", ".ogg", ".mp3", ".m4a", ".mp4", ".flac"))
    ):
        await audio.close()
        return _error(400, "invalid_audio", "Upload a recorded audio clip.")
    max_bytes = settings.voice_max_audio_mb * 1024 * 1024
    try:
        data = await audio.read(max_bytes + 1)
    finally:
        await audio.close()
    if not data:
        return _error(400, "empty_audio", "The audio recording is empty.")
    if len(data) > max_bytes:
        return _error(
            413,
            "audio_too_large",
            f"Audio clip is too large; maximum size is {settings.voice_max_audio_mb} MB.",
        )

    worker = await _coordinator_voice_transcribe(data, filename, mime, language)
    if worker is not None:
        return {
            "text": worker.get("text", ""),
            "language": worker.get("language", ""),
            "duration_s": float(worker.get("duration_s") or 0.0),
            "source": "worker",
            "node_id": worker.get("node_id", ""),
            "model": worker.get("model", settings.voice_stt_model),
        }
    try:
        local = await asyncio.to_thread(voice.transcribe_audio, data, mime, language)
    except voice.VoiceError as exc:
        return _error(503, "voice_unavailable", str(exc))
    except Exception as exc:  # noqa: BLE001
        logger.exception("Server speech transcription failed")
        return _error(500, "voice_failed", f"Speech transcription failed: {exc}")
    return {
        "text": local.get("text", ""),
        "language": local.get("language", ""),
        "duration_s": float(local.get("duration_s") or 0.0),
        "source": "server",
        "node_id": "",
        "model": local.get("model", settings.voice_stt_model),
    }


def _voice_audio_response(
    audio: bytes,
    content_type: str,
    *,
    source: str,
    model: str,
    node_id: str = "",
    cache_status: str = "miss",
    cache_key: str = "",
) -> Response:
    headers = {
        "Cache-Control": "private, max-age=86400",
        "X-RACoN-Voice-Source": source or "server",
        "X-RACoN-Voice-Node": str(node_id or ""),
        "X-RACoN-Voice-Model": str(model or settings.voice_tts_model),
        "X-RACoN-Voice-Cache": cache_status,
    }
    if cache_key:
        headers["ETag"] = f'"{cache_key}"'
    return Response(
        content=audio,
        media_type=content_type or "audio/wav",
        headers=headers,
    )


def _prune_voice_speak_locks() -> None:
    if len(_voice_speak_locks) <= 128:
        return
    for key in list(_voice_speak_locks.keys()):
        lock = _voice_speak_locks.get(key)
        if lock is not None and not lock.locked():
            _voice_speak_locks.pop(key, None)
            if len(_voice_speak_locks) <= 64:
                break


@app.post("/chat/api/voice/speak")
async def voice_speak(payload: VoiceSpeakPayload, request: Request):
    if not settings.voice_enabled:
        return _error(503, "voice_disabled", "Voice chat is disabled on this server.")
    text = payload.text.strip()
    if not text:
        return _error(400, "empty_text", "There is no text to speak.")

    cache_key = voice.tts_cache_key(text, payload.voice, payload.language)
    cached = await asyncio.to_thread(voice.tts_cache_get, cache_key)
    if cached is not None:
        return _voice_audio_response(
            cached["audio"],
            cached.get("content_type") or "audio/wav",
            source=cached.get("source") or "cache",
            model=cached.get("model") or settings.voice_tts_model,
            node_id=cached.get("node_id") or "",
            cache_status="hit",
            cache_key=cache_key,
        )

    if _rate_limited(_voice_speak_hits, _client_ip(request), 30):
        return _error(429, "rate_limited", "Too many voice requests. Try again in a minute.")

    lock = _voice_speak_locks.get(cache_key)
    if lock is None:
        lock = asyncio.Lock()
        _voice_speak_locks[cache_key] = lock
    try:
        async with lock:
            cached = await asyncio.to_thread(voice.tts_cache_get, cache_key)
            if cached is not None:
                return _voice_audio_response(
                    cached["audio"],
                    cached.get("content_type") or "audio/wav",
                    source=cached.get("source") or "cache",
                    model=cached.get("model") or settings.voice_tts_model,
                    node_id=cached.get("node_id") or "",
                    cache_status="hit",
                    cache_key=cache_key,
                )
            worker = await _coordinator_voice_speak(text, payload.voice, payload.language)
            if worker is not None:
                entry = {
                    "audio": worker["audio"],
                    "content_type": worker.get("content_type") or "audio/wav",
                    "source": "worker",
                    "node_id": str(worker.get("node_id") or ""),
                    "model": str(worker.get("model") or settings.voice_tts_model),
                }
                await asyncio.to_thread(voice.tts_cache_put, cache_key, entry)
                return _voice_audio_response(
                    entry["audio"],
                    entry["content_type"],
                    source="worker",
                    model=entry["model"],
                    node_id=entry["node_id"],
                    cache_status="miss",
                    cache_key=cache_key,
                )
            try:
                local = await asyncio.to_thread(
                    voice.synthesize_speech, text, payload.voice, payload.language
                )
            except voice.VoiceError as exc:
                return _error(503, "voice_unavailable", str(exc))
            except Exception as exc:  # noqa: BLE001
                logger.exception("Server speech synthesis failed")
                return _error(500, "voice_failed", f"Speech synthesis failed: {exc}")
            entry = {
                "audio": local["audio"],
                "content_type": local.get("mime", "audio/wav"),
                "source": "server",
                "node_id": "",
                "model": str(local.get("model") or settings.voice_tts_model),
            }
            await asyncio.to_thread(voice.tts_cache_put, cache_key, entry)
            return _voice_audio_response(
                entry["audio"],
                entry["content_type"],
                source="server",
                model=entry["model"],
                node_id="",
                cache_status="miss",
                cache_key=cache_key,
            )
    finally:
        _prune_voice_speak_locks()


# --------------------------------------------------------------------------- RAG


def _rag_user_id(request: Request) -> tuple[Optional[WebChatSession], Optional[str]]:
    row = _load_session(request)
    if row is None or not row.user_id:
        return row, None
    return row, row.user_id


async def _rag_status_payload(user_id: str) -> dict[str, Any]:
    model_name, dims = await asyncio.to_thread(semantic_cache.embedding_model_info)
    stats = await asyncio.to_thread(rag.user_stats, user_id)
    return {
        "enabled": settings.rag_enabled,
        "embedding_model": model_name,
        "embedding_dims": dims,
        "max_upload_mb": settings.rag_max_upload_mb,
        "max_pages": settings.rag_max_pages,
        "top_k": settings.rag_top_k,
        **stats,
    }


@app.get("/chat/api/rag/status")
async def rag_status(request: Request):
    if not settings.rag_enabled:
        return _error(503, "rag_disabled", "The PDF knowledge base is disabled on this server.")
    _, user_id = _rag_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to use your private knowledge base.")
    return await _rag_status_payload(user_id)


@app.get("/chat/api/rag/documents")
async def list_rag_documents(request: Request):
    if not settings.rag_enabled:
        return _error(503, "rag_disabled", "The PDF knowledge base is disabled on this server.")
    _, user_id = _rag_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to use your private knowledge base.")
    documents = await asyncio.to_thread(rag.list_documents, user_id)
    return {"documents": documents}


@app.post("/chat/api/rag/documents")
async def upload_rag_document(
    request: Request,
    file: UploadFile = File(...),
    title: Optional[str] = Form(None),
):
    if not settings.rag_enabled:
        return _error(503, "rag_disabled", "The PDF knowledge base is disabled on this server.")
    _, user_id = _rag_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to upload PDFs to your knowledge base.")
    if _rate_limited(_rag_upload_hits, user_id, RAG_UPLOAD_LIMIT_PER_MINUTE):
        return _error(429, "rate_limited", "Too many PDF uploads. Try again in a minute.")

    filename = (file.filename or "document.pdf").strip()
    if not filename.lower().endswith(".pdf"):
        await file.close()
        return _error(400, "invalid_file", "Only PDF files (.pdf) are supported.")
    max_bytes = settings.rag_max_upload_mb * 1024 * 1024
    try:
        data = await file.read(max_bytes + 1)
    finally:
        await file.close()
    if not data:
        return _error(400, "empty_file", "Choose a non-empty PDF file.")
    if len(data) > max_bytes:
        return _error(
            413,
            "file_too_large",
            f"PDF is too large; maximum size is {settings.rag_max_upload_mb} MB.",
        )
    try:
        document = await asyncio.to_thread(rag.ingest_pdf, user_id, filename, data, title)
    except rag.RagError as exc:
        return _error(400, "invalid_pdf", str(exc))
    except Exception as exc:  # noqa: BLE001 - keep user-facing errors clean
        logger.exception("PDF ingestion failed for user %s", user_id)
        return _error(500, "rag_failed", "Could not process that PDF. Please try again.")
    documents = await asyncio.to_thread(rag.list_documents, user_id)
    return {
        "document": document,
        "documents": documents,
        "status": await _rag_status_payload(user_id),
    }


@app.delete("/chat/api/rag/documents/{document_id}")
async def delete_rag_document(document_id: str, request: Request):
    if not settings.rag_enabled:
        return _error(503, "rag_disabled", "The PDF knowledge base is disabled on this server.")
    _, user_id = _rag_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to manage your knowledge base.")
    deleted = await asyncio.to_thread(rag.delete_document, user_id, document_id)
    if not deleted:
        return _error(404, "not_found", "That document does not exist.")
    documents = await asyncio.to_thread(rag.list_documents, user_id)
    return {
        "deleted": document_id,
        "documents": documents,
        "status": await _rag_status_payload(user_id),
    }


def _sanitize_rag_history(items: Any) -> list[dict[str, str]]:
    history: list[dict[str, str]] = []
    if not isinstance(items, list):
        return history
    for item in items[-8:]:
        if not isinstance(item, dict):
            continue
        role = str(item.get("role") or "").strip().lower()
        content = str(item.get("content") or "").strip()
        if role in ("user", "assistant") and content:
            history.append({"role": role, "content": content[:4000]})
    return history


async def _rag_query_stream(
    user_id: str,
    question: str,
    history: list[dict[str, str]],
    top_k: Optional[int],
    caller: Optional[dict[str, Any]] = None,
) -> AsyncIterator[bytes]:
    context = ""
    sources: list[dict[str, Any]] = []
    try:
        hits = await asyncio.to_thread(
            rag.retrieve,
            user_id,
            question,
            top_k=top_k,
            min_score=0.0,
        )
        if hits:
            context, sources = rag.format_rag_context(hits)
    except Exception as exc:  # noqa: BLE001 - retrieval failure reports cleanly
        logger.warning("RAG retrieval failed: %s", exc)
        context, sources = "", []

    if not context:
        yield _frame(
            {
                "type": "meta",
                "source": "server",
                "node_id": "",
                "model": settings.server_model,
                "fallback": False,
                "web_used": False,
                "web_sources": [],
                "rag_used": False,
                "rag_sources": [],
            }
        )
        yield _frame(
            {
                "type": "delta",
                "content": "No relevant passages were found in your uploaded PDFs. "
                "Try uploading more documents or asking a question that matches their content.",
            }
        )
        yield _frame({"type": "done", "rag_used": False, "rag_sources": []})
        yield b"data: [DONE]\n\n"
        return

    messages = engine.build_messages(history, question, rag_context=context)
    source = "server"
    node_id = ""
    model = settings.server_model
    sent_meta = False
    try:
        async with aclosing(engine.stream_answer(messages, caller=caller)) as stream:
            async for event in stream:
                kind = event.get("type")
                if kind == "meta":
                    source = str(event.get("source") or source)
                    node_id = str(event.get("node_id") or "")
                    model = str(event.get("model") or model)
                    sent_meta = True
                    yield _frame(
                        {
                            "type": "meta",
                            "source": source,
                            "node_id": node_id,
                            "model": model,
                            "fallback": bool(event.get("fallback")),
                            "web_used": False,
                            "web_search": "off",
                            "web_sources": [],
                            "rag_used": True,
                            "rag_sources": sources,
                        }
                    )
                elif kind == "delta":
                    if not sent_meta:
                        sent_meta = True
                        yield _frame(
                            {
                                "type": "meta",
                                "source": source,
                                "node_id": node_id,
                                "model": model,
                                "fallback": False,
                                "web_used": False,
                                "web_search": "off",
                                "web_sources": [],
                                "rag_used": True,
                                "rag_sources": sources,
                            }
                        )
                    text = str(event.get("content") or "")
                    if text:
                        yield _frame({"type": "delta", "content": text})
                elif kind == "error":
                    yield _frame(
                        {
                            "type": "error",
                            "message": str(event.get("message") or "The answer failed."),
                        }
                    )
    except Exception as exc:  # noqa: BLE001 - stream always terminates
        logger.exception("RAG answer stream failed")
        yield _frame({"type": "error", "message": f"The answer failed: {exc}"})
    yield _frame(
        {
            "type": "done",
            "source": source,
            "node_id": node_id,
            "model": model,
            "rag_used": True,
            "rag_sources": sources,
        }
    )
    yield b"data: [DONE]\n\n"


@app.post("/chat/api/rag/query")
async def rag_query(payload: RagQueryPayload, request: Request):
    if not settings.rag_enabled:
        return _error(503, "rag_disabled", "The PDF knowledge base is disabled on this server.")
    row, user_id = _rag_user_id(request)
    if not user_id:
        return _error(401, "login_required", "Sign in to query your private knowledge base.")
    if _rate_limited(_rag_query_hits, user_id, RAG_QUERY_LIMIT_PER_MINUTE):
        return _error(429, "rate_limited", "Too many questions. Try again in a minute.")
    question = payload.question.strip()
    if not question:
        return _error(400, "empty_question", "Write a question first.")
    history = _sanitize_rag_history(payload.history)
    caller = _caller_identity(request, row) if row is not None else None
    return StreamingResponse(
        _rag_query_stream(user_id, question, history, payload.top_k, caller=caller),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# --------------------------------------------------------------------------- chats


@app.get("/chat/api/conversations")
async def list_conversations(request: Request):
    row = _load_session(request)
    if row is None:
        return {"conversations": []}
    with session_scope() as db:
        query = select(WebChatConversation)
        if row.user_id:
            query = query.where(WebChatConversation.user_id == row.user_id)
        else:
            query = query.where(
                WebChatConversation.session_id == row.id,
                WebChatConversation.user_id.is_(None),
            )
        rows = db.execute(query.order_by(WebChatConversation.updated_at.desc()).limit(100)).scalars().all()
        return {"conversations": [conversation_to_dict(item) for item in rows]}


@app.post("/chat/api/conversations")
async def create_conversation(payload: NewConversation, request: Request):
    row = _load_session(request)
    if row is None:
        row, token = _create_session(request, user_id=None, is_guest=True)
    else:
        token = None
    conversation = WebChatConversation(
        id=str(uuid.uuid4()),
        user_id=row.user_id,
        session_id=row.id,
        title=(payload.title or "New chat").strip()[:160] or "New chat",
    )
    with session_scope() as db:
        db.add(conversation)
    response = JSONResponse({"conversation": conversation_to_dict(conversation)})
    if token:
        _set_cookie(response, request, token)
    return response


@app.delete("/chat/api/conversations/{conversation_id}")
async def delete_conversation(conversation_id: str, request: Request):
    row = _load_session(request)
    if row is None:
        return _error(401, "no_session", "Start a chat first.")
    with session_scope() as db:
        conversation = db.get(WebChatConversation, conversation_id)
        if conversation is None or not _owns(conversation, row):
            return _error(404, "not_found", "That chat does not exist.")
        db.delete(conversation)
    return {"deleted": conversation_id}


def _new_share_token() -> str:
    return secrets.token_urlsafe(24)


def _share_payload(share: WebChatConversationShare, request: Request) -> dict[str, Any]:
    return {
        "id": share.id,
        "url": f"{_public_base_url(request)}/chat/shared/{share.token}",
        "recipient_email": share.recipient_email,
        "created_at": share.created_at.isoformat() if share.created_at else None,
        "updated_at": share.updated_at.isoformat() if share.updated_at else None,
        "last_viewed_at": (
            share.last_viewed_at.isoformat() if share.last_viewed_at else None
        ),
        "view_count": int(share.view_count or 0),
    }


def _share_owner_context(
    request: Request, conversation_id: str
) -> tuple[Optional[WebChatSession], Optional[WebChatUser], list[Any]]:
    row = _load_session(request)
    if row is None or not row.user_id:
        return None, None, [401, "login_required", "Sign in to share a chat thread."]
    user = _load_user(row.user_id)
    if user is None:
        return None, None, [401, "login_required", "Sign in to share a chat thread."]
    with session_scope() as db:
        conversation = db.get(WebChatConversation, conversation_id)
        if (
            conversation is None
            or conversation.user_id != row.user_id
            or not conversation.user_id
        ):
            return None, None, [404, "not_found", "That chat does not exist."]
    return row, user, []


def _resolve_shared_token(
    request: Request, token: str
) -> tuple[Optional[dict[str, Any]], Optional[list[Any]]]:
    row = _load_session(request)
    if row is None or not row.user_id:
        return None, [401, "login_required", "Sign in to view this shared chat."]
    viewer = _load_user(row.user_id)
    if viewer is None:
        return None, [401, "login_required", "Sign in to view this shared chat."]
    with session_scope() as db:
        share = db.execute(
            select(WebChatConversationShare).where(
                WebChatConversationShare.token == token
            )
        ).scalar_one_or_none()
        if share is None:
            return None, [
                404,
                "share_not_found",
                "This shared chat link is invalid or has been revoked.",
            ]
        conversation = db.get(WebChatConversation, share.conversation_id)
        if conversation is None:
            return None, [
                404,
                "share_not_found",
                "This shared chat link is invalid or has been revoked.",
            ]
        is_owner = viewer.id == share.owner_user_id
        if (
            share.recipient_email
            and not is_owner
            and viewer.email.lower() != share.recipient_email.lower()
        ):
            return None, [
                403,
                "not_recipient",
                "This chat was shared with a different account.",
            ]
        owner = db.get(WebChatUser, share.owner_user_id)
        messages = db.execute(
            select(WebChatMessage)
            .where(WebChatMessage.conversation_id == conversation.id)
            .order_by(WebChatMessage.created_at.asc())
        ).scalars().all()
        share.view_count = int(share.view_count or 0) + 1
        share.last_viewed_at = utcnow()
        return {
            "session": row,
            "viewer": viewer,
            "share": share,
            "conversation": conversation,
            "owner": owner,
            "messages": messages,
            "is_owner": is_owner,
        }, None


@app.get("/chat/api/conversations/{conversation_id}/share")
async def get_conversation_share(conversation_id: str, request: Request):
    row, _user, failure = _share_owner_context(request, conversation_id)
    if failure:
        return _error(*failure)
    with session_scope() as db:
        share = db.execute(
            select(WebChatConversationShare).where(
                WebChatConversationShare.conversation_id == conversation_id
            )
        ).scalar_one_or_none()
        return {"share": _share_payload(share, request) if share else None}


@app.post("/chat/api/conversations/{conversation_id}/share")
async def create_conversation_share(
    conversation_id: str, payload: SharePayload, request: Request
):
    row, user, failure = _share_owner_context(request, conversation_id)
    if failure:
        return _error(*failure)
    recipient = None
    if payload.recipient_email and payload.recipient_email.strip():
        recipient = normalise_email(payload.recipient_email)
        if not validate_email(recipient):
            return _error(400, "invalid_email", "Enter a valid recipient email address.")
    with session_scope() as db:
        share = db.execute(
            select(WebChatConversationShare).where(
                WebChatConversationShare.conversation_id == conversation_id
            )
        ).scalar_one_or_none()
        if share is None:
            share = WebChatConversationShare(
                id=str(uuid.uuid4()),
                conversation_id=conversation_id,
                owner_user_id=row.user_id,
                token=_new_share_token(),
                recipient_email=recipient,
                view_count=0,
            )
            db.add(share)
        else:
            rotate = bool(payload.rotate) or (share.recipient_email or None) != recipient
            share.owner_user_id = row.user_id
            share.recipient_email = recipient
            if rotate:
                share.token = _new_share_token()
                share.view_count = 0
                share.last_viewed_at = None
            share.updated_at = utcnow()
        db.flush()
        result = _share_payload(share, request)
    return {"share": result}


@app.delete("/chat/api/conversations/{conversation_id}/share")
async def revoke_conversation_share(conversation_id: str, request: Request):
    row, _user, failure = _share_owner_context(request, conversation_id)
    if failure:
        return _error(*failure)
    with session_scope() as db:
        share = db.execute(
            select(WebChatConversationShare).where(
                WebChatConversationShare.conversation_id == conversation_id
            )
        ).scalar_one_or_none()
        if share is None:
            return {"removed": False}
        db.delete(share)
    return {"removed": True}


@app.get("/chat/api/shared/{token}")
async def get_shared_conversation(token: str, request: Request):
    resolved, failure = _resolve_shared_token(request, token)
    if failure:
        return _error(*failure)
    assert resolved is not None
    share = resolved["share"]
    conversation = resolved["conversation"]
    owner = resolved["owner"]
    shared_by = (
        (owner.display_name or owner.email) if owner is not None else "RACoN user"
    )
    return {
        "share": {
            "title": conversation.title,
            "shared_by": shared_by,
            "recipient_email": share.recipient_email,
            "created_at": share.created_at.isoformat() if share.created_at else None,
            "view_count": int(share.view_count or 0),
        },
        "viewer_is_owner": bool(resolved["is_owner"]),
        "conversation": conversation_to_dict(conversation),
        "messages": [message_to_dict(item) for item in resolved["messages"]],
    }


@app.post("/chat/api/shared/{token}/copy")
async def copy_shared_conversation(token: str, request: Request):
    resolved, failure = _resolve_shared_token(request, token)
    if failure:
        return _error(*failure)
    assert resolved is not None
    row = resolved["session"]
    viewer = resolved["viewer"]
    source = resolved["conversation"]
    source_messages = resolved["messages"]
    copy_id = str(uuid.uuid4())
    with session_scope() as db:
        copied = WebChatConversation(
            id=copy_id,
            user_id=viewer.id,
            session_id=row.id,
            title=f"Shared · {source.title}"[:160],
        )
        db.add(copied)
        db.flush()
        for item in source_messages:
            db.add(
                WebChatMessage(
                    id=str(uuid.uuid4()),
                    conversation_id=copy_id,
                    role=item.role,
                    content=item.content,
                    source=item.source,
                    model=item.model,
                    node_id=item.node_id,
                    duration_ms=item.duration_ms,
                    sources=item.sources,
                    rag_sources=item.rag_sources,
                )
            )
        db.flush()
        return {
            "conversation": conversation_to_dict(copied),
            "messages_copied": len(source_messages),
        }


@app.get("/chat/api/conversations/{conversation_id}/messages")
async def list_messages(conversation_id: str, request: Request):
    row = _load_session(request)
    if row is None:
        return _error(401, "no_session", "Start a chat first.")
    with session_scope() as db:
        conversation = db.get(WebChatConversation, conversation_id)
        if conversation is None or not _owns(conversation, row):
            return _error(404, "not_found", "That chat does not exist.")
        rows = db.execute(
            select(WebChatMessage)
            .where(WebChatMessage.conversation_id == conversation_id)
            .order_by(WebChatMessage.created_at.asc())
        ).scalars().all()
        return {
            "conversation": conversation_to_dict(conversation),
            "messages": [message_to_dict(item) for item in rows],
        }


def _frame(payload: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(payload, separators=(',', ':'))}\n\n".encode("utf-8")


def _caller_identity(request: Request, row: WebChatSession) -> dict[str, Any]:
    """Who is asking, for the admin live-routing view.

    Authenticated users are identified by email; guests have no identity, so
    they show as anonymous with their public IP.
    """
    label = ""
    auth = "anonymous"
    if row.user_id:
        with session_scope() as db:
            user = db.get(WebChatUser, row.user_id)
            if user is not None:
                auth = "user"
                label = user.display_name or user.email
    return {"auth": auth, "label": label, "client_ip": _client_ip(request)}


def _chunk_text(text: str, size: int = 120) -> list[str]:
    if len(text) <= size:
        return [text]
    chunks: list[str] = []
    start = 0
    while start < len(text):
        end = min(len(text), start + size)
        if end < len(text):
            cut = max(text.rfind("\n", start, end), text.rfind(" ", start, end))
            if cut > start:
                end = cut + 1
        chunks.append(text[start:end])
        start = end
    return chunks


def _remember_conversation_node(conversation_id: str, node_id: str) -> None:
    """Persist sticky conversation→worker affinity without ever breaking chat."""
    if not conversation_id or not node_id:
        return
    try:
        with session_scope() as db:
            conversation = db.get(WebChatConversation, conversation_id)
            if conversation is not None and conversation.preferred_node_id != node_id:
                conversation.preferred_node_id = str(node_id)[:64]
    except Exception as exc:  # noqa: BLE001 - affinity must never break chat
        logger.warning("Conversation affinity update failed: %s", exc)


async def _answer_stream(
    request: Request,
    row: WebChatSession,
    conversation_id: str,
    user_message_id: str,
    history: list[dict[str, Any]],
    prompt: str,
    web_mode: str = "auto",
    saved_memories: Optional[list[dict[str, Any]]] = None,
    rag_mode: str = "auto",
    preferred_node_id: Optional[str] = None,
) -> AsyncIterator[bytes]:
    started = time.monotonic()
    parts: list[str] = []
    source = "server"
    node_id = ""
    model = settings.server_model
    message_id = str(uuid.uuid4())
    persisted = False
    web_sources: list[dict[str, Any]] = []
    web_context: Optional[str] = None
    web_used = False
    saved_memory_items = list(saved_memories or [])
    memory_context = ""
    memory_used = False
    if row.user_id and settings.memory_enabled:
        try:
            memory_context, _ = await asyncio.to_thread(
                memory.memory_context_for_user, row.user_id
            )
            memory_used = bool(memory_context)
        except Exception as exc:  # noqa: BLE001 - memory must never break chat
            logger.warning("Memory context load failed: %s", exc)

    rag_context = ""
    rag_sources: list[dict[str, Any]] = []
    rag_used = False
    if row.user_id and settings.rag_enabled and rag_mode != "off":
        try:
            rag_context, rag_sources, rag_used = await asyncio.to_thread(
                rag.context_for_query, row.user_id, prompt, rag_mode
            )
            if not rag_used:
                rag_context, rag_sources = "", []
        except Exception as exc:  # noqa: BLE001 - RAG must never break chat
            logger.warning("RAG context load failed: %s", exc)
            rag_context, rag_sources, rag_used = "", [], False

    def persist() -> int:
        nonlocal persisted
        content = "".join(parts).strip()
        duration_ms = int((time.monotonic() - started) * 1000)
        if content and not persisted:
            persisted = True
            with session_scope() as db:
                db.add(
                    WebChatMessage(
                        id=message_id,
                        conversation_id=conversation_id,
                        role="assistant",
                        content=content,
                        source=source,
                        model=model,
                        node_id=node_id,
                        duration_ms=duration_ms,
                        sources=web_sources or None,
                        rag_sources=(rag_sources if rag_used else None),
                    )
                )
                conversation = db.get(WebChatConversation, conversation_id)
                if conversation is not None:
                    conversation.updated_at = utcnow()
        return duration_ms

    # Cache lookup and storage are allowed for any self-contained prompt. The cache
    # module itself rejects generic follow-ups and context-dependent prompts (e.g.
    # "tell me more", "this article", "how does it work") so answers are never
    # replayed across unrelated context.
    allow_lookup = settings.semantic_cache_enabled and not memory_used and not rag_used
    allow_store = settings.semantic_cache_enabled and not memory_used and not rag_used
    cached: Optional[dict[str, Any]] = None
    if allow_lookup and web_mode != "on":
        try:
            cached = await asyncio.to_thread(semantic_cache.lookup, prompt)
        except Exception as exc:  # noqa: BLE001 - cache failure must never break chat
            logger.warning("Semantic cache lookup failed: %s", exc)
            cached = None

    if cached and str(cached.get("response") or "").strip():
        source = "cache"
        node_id = str(cached.get("node_id") or "")
        model = str(cached.get("model") or settings.server_model)
        content = str(cached.get("response") or "")
        parts.append(content)
        similarity = round(float(cached.get("similarity") or 1.0), 4)
        logger.info(
            "Semantic cache hit (similarity %.3f, %d chars)", similarity, len(content)
        )
        yield _frame(
            {
                "type": "meta",
                "conversation_id": conversation_id,
                "user_message_id": user_message_id,
                "source": "cache",
                "node_id": node_id,
                "model": model,
                "fallback": False,
                "cached": True,
                "cache_similarity": similarity,
                "cache_confidence": cached.get("confidence"),
                "cache_path": cached.get("path"),
                "web_used": False,
                "web_search": web_mode,
                "web_sources": [],
                "memory_used": False,
                "saved_memories": [],
                "rag_used": False,
                "rag_sources": [],
            }
        )
        chunks = _chunk_text(content, settings.semantic_cache_stream_chunk_chars)
        stream_delay = max(0.0, settings.semantic_cache_stream_delay_ms / 1000.0)
        for index, chunk in enumerate(chunks):
            yield _frame({"type": "delta", "content": chunk})
            if index + 1 < len(chunks) and stream_delay > 0:
                await asyncio.sleep(stream_delay)
        duration_ms = persist()
        if persisted:
            yield _frame(
                {
                    "type": "done",
                    "message_id": message_id,
                    "conversation_id": conversation_id,
                    "source": source,
                    "node_id": node_id,
                    "model": model,
                    "duration_ms": duration_ms,
                    "allowance": _allowance(row),
                    "cached": True,
                }
            )
        yield b"data: [DONE]\n\n"
        return

    if (
        not rag_used
        and rag_mode != "on"
        and settings.web_search_enabled
        and web_search.should_search(prompt, web_mode)
    ):
        try:
            yield b": web-search\n\n"
            result = await web_search.search_web(prompt)
            if result and result.get("context"):
                web_context = str(result["context"])
                web_sources = list(result.get("sources") or [])
                web_used = bool(web_sources)
                logger.info(
                    "Web search returned %d source(s) (cached=%s) for %r",
                    len(web_sources),
                    result.get("cached"),
                    prompt[:80],
                )
        except Exception as exc:  # noqa: BLE001 - search failure falls back to LLM
            logger.warning("Web search failed: %s", exc)

    # Pump the engine into a queue. Timing out on queue.get() must never cancel
# the producer: asyncio.wait_for(gen.__anext__()) cancels the generator's
# current await (a queue-slot wait or an httpx read), kills the stream, and
# leaks the node slot token — the node still finishes its task, so admin
# shows green while the visitor sees an empty stream.
    queue: asyncio.Queue = asyncio.Queue()
    _DONE = object()

    async def _pump() -> None:
        try:
            async with aclosing(
                engine.stream_answer(
                    engine.build_messages(
                        history,
                        prompt,
                        web_context=web_context,
                        memory_context=memory_context,
                        rag_context=rag_context if rag_used else None,
                    ),
                    caller=_caller_identity(request, row),
                    conversation_id=conversation_id,
                    preferred_node_id=preferred_node_id,
                )
            ) as stream:
                async for event in stream:
                    await queue.put(event)
        except Exception as exc:  # noqa: BLE001 - forwarded to the consumer below
            await queue.put({"type": "error", "message": f"The chat failed: {exc}"})
        finally:
            await queue.put(_DONE)

    pump_task = asyncio.create_task(_pump())
    completed = False
    had_error = False
    try:
        while True:
            try:
                event = await asyncio.wait_for(queue.get(), timeout=10.0)
            except asyncio.TimeoutError:
                # A cold or busy node can sit silent for tens of seconds before
                # its first token. Comment frames keep nginx and the tunnel
                # from closing the idle SSE connection underneath the answer.
                yield b": keepalive\n\n"
                continue
            if event is _DONE:
                completed = True
                break
            kind = event.get("type")
            if kind == "meta":
                source = str(event.get("source") or source)
                node_id = str(event.get("node_id") or "")
                model = str(event.get("model") or model)
                if source == "node" and node_id and node_id != preferred_node_id:
                    preferred_node_id = node_id
                    await asyncio.to_thread(
                        _remember_conversation_node, conversation_id, node_id
                    )
                yield _frame(
                    {
                        "type": "meta",
                        "conversation_id": conversation_id,
                        "user_message_id": user_message_id,
                        "source": source,
                        "node_id": node_id,
                        "model": model,
                        "fallback": bool(event.get("fallback")),
                        "cached": False,
                        "web_used": web_used,
                        "web_search": web_mode,
                        "web_sources": web_sources if web_used else [],
                        "memory_used": memory_used,
                        "saved_memories": saved_memory_items,
                        "rag_used": rag_used,
                        "rag_sources": rag_sources if rag_used else [],
                    }
                )
            elif kind == "delta":
                text = str(event.get("content") or "")
                if text:
                    parts.append(text)
                    yield _frame({"type": "delta", "content": text})
            elif kind == "error":
                had_error = True
                yield _frame({"type": "error", "message": str(event.get("message") or "failed")})
    except Exception as exc:  # noqa: BLE001 - the client must always learn why it stopped
        logger.exception("Chat stream failed")
        yield _frame({"type": "error", "message": f"The chat failed: {exc}"})
    finally:
        # A visitor who closes the tab mid-answer should still find the partial reply
        # in their history, so the text is saved even when the stream is cancelled.
        # The producer is cancelled too so it stops holding a node slot.
        if not pump_task.done():
            pump_task.cancel()
        duration_ms = persist()

    if persisted:
        content = "".join(parts).strip()
        if (
            completed
            and not had_error
            and source in ("node", "server")
            and content
            and allow_store
            and not web_used
            and not memory_used
            and not rag_used
        ):
            try:
                await asyncio.to_thread(
                    semantic_cache.store, prompt, content, source, model, node_id
                )
            except Exception as exc:  # noqa: BLE001 - cache write must never break chat
                logger.warning("Semantic cache store failed: %s", exc)
        yield _frame(
            {
                "type": "done",
                "message_id": message_id,
                "conversation_id": conversation_id,
                "source": source,
                "node_id": node_id,
                "model": model,
                "duration_ms": duration_ms,
                "allowance": _allowance(row),
                "rag_used": rag_used,
                "rag_sources": rag_sources if rag_used else [],
            }
        )
    yield b"data: [DONE]\n\n"


@app.post("/chat/api/messages")
async def send_message(payload: SendMessage, request: Request):
    if _rate_limited(_send_hits, _client_ip(request), SEND_LIMIT_PER_MINUTE):
        return _error(429, "rate_limited", "You are sending too fast. Wait a moment.")

    row = _load_session(request)
    token: Optional[str] = None
    if row is None:
        row, token = _create_session(request, user_id=None, is_guest=True)

    if row.is_guest and int(row.prompts_used or 0) >= settings.free_prompts:
        response = _error(
            401,
            "login_required",
            f"You have used your {settings.free_prompts} free prompts. Sign in to keep chatting.",
        )
        if token:
            _set_cookie(response, request, token)
        return response

    content = payload.content.strip()
    if not content:
        return _error(400, "empty_message", "Write something first.")
    web_mode = str(payload.web_search or "auto").strip().lower()
    if web_mode not in ("auto", "on", "off"):
        web_mode = "auto"
    rag_mode = str(payload.rag_mode or "auto").strip().lower()
    if rag_mode not in ("auto", "on", "off"):
        rag_mode = "auto"

    saved_memories: list[dict[str, Any]] = []
    if row.user_id and settings.memory_enabled:
        try:
            saved_memories = await asyncio.to_thread(
                memory.capture_from_message, row.user_id, content
            )
        except Exception as exc:  # noqa: BLE001 - memory capture must never break chat
            logger.warning("Memory capture failed: %s", exc)

    conversation_id = (payload.conversation_id or "").strip()
    preferred_node_id = ""
    with session_scope() as db:
        if conversation_id:
            conversation = db.get(WebChatConversation, conversation_id)
            if conversation is None or not _owns(conversation, row):
                return _error(404, "not_found", "That chat does not exist.")
        else:
            conversation = WebChatConversation(
                id=str(uuid.uuid4()),
                user_id=row.user_id,
                session_id=row.id,
                title=_title_from(content),
            )
            db.add(conversation)
            db.flush()
        conversation_id = conversation.id
        preferred_node_id = str(conversation.preferred_node_id or "")

        history = [
            {"role": item.role, "content": item.content}
            for item in db.execute(
                select(WebChatMessage)
                .where(WebChatMessage.conversation_id == conversation_id)
                .order_by(WebChatMessage.created_at.asc())
            ).scalars().all()
        ]
        user_message = WebChatMessage(
            id=str(uuid.uuid4()),
            conversation_id=conversation_id,
            role="user",
            content=content,
            source="user",
        )
        db.add(user_message)
        user_message_id = user_message.id
        conversation.updated_at = utcnow()

    if row.is_guest:
        with session_scope() as db:
            current = db.get(WebChatSession, row.id)
            if current is not None:
                current.prompts_used = int(current.prompts_used or 0) + 1
                row.prompts_used = current.prompts_used

    stream = StreamingResponse(
        _answer_stream(
            request,
            row,
            conversation_id,
            user_message_id,
            history,
            content,
            web_mode=web_mode,
            saved_memories=saved_memories,
            rag_mode=rag_mode,
            preferred_node_id=preferred_node_id or None,
        ),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
    if token:
        _set_cookie(stream, request, token)
    return stream
