"""Resolve a RACoN API key to the verified chat account that owns it.

The chat and coordinator share the same PostgreSQL database, so worker enrollment can
link a node to an account by hashing the presented inference key and joining
``api_keys`` with ``web_chat_users``. The plaintext key is never stored or logged.
"""
from __future__ import annotations

import hashlib
import logging
from typing import Any, Optional

from sqlalchemy import text

from ..storage.db import session_scope

logger = logging.getLogger(__name__)

ACCOUNT_KEY_PREFIX = "rk_"


def _hash_key(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def resolve_account_token(token: Optional[str]) -> Optional[dict[str, Any]]:
    """Return the verified account identity for ``rk_...``, or ``None``."""
    raw = str(token or "").strip()
    if not raw.startswith(ACCOUNT_KEY_PREFIX) or len(raw) > 256:
        return None
    digest = _hash_key(raw)
    try:
        with session_scope() as session:
            row = session.execute(
                text(
                    "SELECT u.id, u.email, u.display_name, u.avatar_url, u.google_sub "
                    "FROM api_keys k "
                    "JOIN web_chat_users u ON u.id = k.user_id "
                    "WHERE k.key_hash = :digest AND k.revoked_at IS NULL "
                    "LIMIT 1"
                ),
                {"digest": digest},
            ).mappings().first()
    except Exception as exc:  # noqa: BLE001 - missing tables must never block enrollment
        logger.debug("Account lookup unavailable: %s", exc)
        return None
    if row is None:
        return None
    email = str(row.get("email") or "").strip().lower()
    if not email:
        return None
    display_name = " ".join(str(row.get("display_name") or "").split())[:80]
    if not display_name:
        display_name = email.split("@", 1)[0][:80]
    return {
        "user_id": str(row.get("id") or ""),
        "email": email,
        "display_name": display_name,
        "avatar_url": str(row.get("avatar_url") or ""),
        "provider": "google" if row.get("google_sub") else "api_key",
    }


def resolve_account_token_id(token: Optional[str]) -> Optional[str]:
    """Convenience helper returning only the verified account id."""
    owner = resolve_account_token(token)
    return owner["user_id"] if owner else None
