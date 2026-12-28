"""Per-user RACoN inference keys managed from the web chat profile.

Keys are stored in the coordinator's ``api_keys`` table (same PostgreSQL database)
so the coordinator validates them unchanged. Only the SHA-256 digest is persisted;
the plaintext ``rk_...`` token is returned once at creation. Each user has at most
one active key; creating a new key revokes the previous one.
"""
from __future__ import annotations

import hashlib
import secrets
import uuid
from datetime import datetime, timezone
from typing import Any, Optional

from sqlalchemy import text

from db import session_scope, utcnow

KEY_PREFIX = "rk_"
DEFAULT_SCOPES = "inference"
DEFAULT_RATE_LIMIT = 60
MAX_NAME_CHARS = 100


def _iso(value: Optional[datetime]) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, str):
        return value
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def _row(row: Any) -> dict[str, Any]:
    data = dict(row)
    return {
        "id": data["id"],
        "name": data["name"],
        "prefix": data["prefix"],
        "scopes": [part.strip() for part in str(data.get("scopes") or "").split(",") if part.strip()],
        "rate_limit_per_min": int(data.get("rate_limit_per_min") or DEFAULT_RATE_LIMIT),
        "created_at": _iso(data.get("created_at")),
        "last_used_at": _iso(data.get("last_used_at")),
        "revoked": data.get("revoked_at") is not None,
        "revoked_at": _iso(data.get("revoked_at")),
    }


def list_keys(user_id: str) -> list[dict[str, Any]]:
    with session_scope() as db:
        rows = db.execute(
            text(
                "SELECT id, name, prefix, scopes, rate_limit_per_min, created_at, "
                "last_used_at, revoked_at FROM api_keys WHERE user_id = :user_id "
                "ORDER BY (revoked_at IS NULL) DESC, created_at DESC"
            ),
            {"user_id": user_id},
        ).mappings().all()
        return [_row(row) for row in rows]


def create_key(user_id: str, name: str = "") -> dict[str, Any]:
    token = KEY_PREFIX + secrets.token_urlsafe(32)
    key_id = f"key_{uuid.uuid4().hex[:12]}"
    prefix = token[:12]
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
    clean_name = " ".join(str(name or "").split())[:MAX_NAME_CHARS] or "racon-cli"
    now = utcnow()
    with session_scope() as db:
        lock = "" if db.get_bind().dialect.name == "sqlite" else " FOR UPDATE"
        # Serialize key rotation for this account.
        db.execute(
            text(f"SELECT id FROM web_chat_users WHERE id = :user_id{lock}"),
            {"user_id": user_id},
        )
        active = db.execute(
            text(
                "SELECT id FROM api_keys WHERE user_id = :user_id AND revoked_at IS NULL"
                + lock
            ),
            {"user_id": user_id},
        ).scalars().all()
        for old_id in active:
            db.execute(
                text("UPDATE api_keys SET revoked_at = :now WHERE id = :id"),
                {"now": now, "id": old_id},
            )
        db.execute(
            text(
                "INSERT INTO api_keys "
                "(id, name, prefix, key_hash, scopes, rate_limit_per_min, created_at, user_id) "
                "VALUES (:id, :name, :prefix, :key_hash, :scopes, :rate_limit, :created_at, :user_id)"
            ),
            {
                "id": key_id,
                "name": clean_name,
                "prefix": prefix,
                "key_hash": digest,
                "scopes": DEFAULT_SCOPES,
                "rate_limit": DEFAULT_RATE_LIMIT,
                "created_at": now,
                "user_id": user_id,
            },
        )
        row = db.execute(
            text(
                "SELECT id, name, prefix, scopes, rate_limit_per_min, created_at, "
                "last_used_at, revoked_at FROM api_keys WHERE id = :id"
            ),
            {"id": key_id},
        ).mappings().one()
        record = _row(row)
    record["key"] = token
    return {"record": record, "key": token, "replaced_active": len(active)}


def revoke_key(user_id: str, key_id: str) -> bool:
    with session_scope() as db:
        result = db.execute(
            text(
                "UPDATE api_keys SET revoked_at = :now "
                "WHERE id = :id AND user_id = :user_id AND revoked_at IS NULL RETURNING id"
            ),
            {"now": utcnow(), "id": key_id, "user_id": user_id},
        ).first()
        return result is not None
