"""Persistent per-user memory for the RACoN web chat.

Memory is scoped to an authenticated user and stored in PostgreSQL. Memories are
captured from explicit phrases ("remember that ...", "my name is ...", "I prefer ...")
and from the Memory panel, then injected into the system prompt for that user's chats.
"""
from __future__ import annotations

import logging
import re
import uuid
from typing import Any, Optional

from sqlalchemy import select

from config import settings
from db import WebChatUserMemory, session_scope, utcnow

logger = logging.getLogger("racon.chat.memory")

MAX_ITEM_CHARS = 400

_REMEMBER_RE = re.compile(
    r"(?:^|[.!?]\s+)"
    r"(?:(?:can you|could you|would you|please)\s+)?"
    r"(?:remember|save|note|keep in mind)"
    r"(?:\s+(?:that|this))?[:\s,]+"
    r"(.{3,400})",
    re.IGNORECASE,
)

_NAME_RE = re.compile(
    r"^(?:(?:hi|hello|hey)[,!.\s]+)?"
    r"(?:my name is|i am called|call me)\s+(.{2,160})$",
    re.IGNORECASE,
)

_PREFERENCE_RE = re.compile(
    r"^(?:(?:hi|hello|hey)[,!.\s]+)?"
    r"((?:i\s+(?:prefer|like|love|dislike|hate|use|work\b|live\b|am\s+(?:from|a\b|an\b))"
    r"|i['’]m\s+(?:from|a\b|an\b)).{0,320})$",
    re.IGNORECASE,
)


def _clean(content: str) -> str:
    text = " ".join(str(content or "").split()).strip()
    if len(text) > MAX_ITEM_CHARS:
        text = text[:MAX_ITEM_CHARS].rstrip()
    return text


def _normalize(content: str) -> str:
    return _clean(content).rstrip(" .!?").lower()


def _trim_fact(content: str) -> str:
    fact = _clean(content).strip(" -:;")
    fact = fact.rstrip(".!?").strip()
    if fact:
        fact = fact[0].upper() + fact[1:]
    return fact[:MAX_ITEM_CHARS]


def extract_memory_candidates(text: str) -> list[tuple[str, str]]:
    """Return (content, source) pairs explicitly/implicitly worth remembering."""
    raw = " ".join(str(text or "").split()).strip()
    if not raw:
        return []

    found: list[tuple[str, str]] = []
    seen: set[str] = set()

    def add(value: str, source: str) -> None:
        fact = _trim_fact(value)
        norm = _normalize(fact)
        if len(norm) < 5 or norm in seen:
            return
        if fact.endswith("?"):
            return
        seen.add(norm)
        found.append((fact, source))

    remember = _REMEMBER_RE.search(raw)
    if remember:
        add(remember.group(1), "remember")

    if not raw.endswith("?"):
        name = _NAME_RE.match(raw)
        if name:
            add(f"my name is {name.group(1).strip()}", "auto")

        pref = _PREFERENCE_RE.match(raw)
        if pref:
            add(pref.group(1).strip(), "auto")

    return found[:3]


def _to_dict(row: WebChatUserMemory) -> dict[str, Any]:
    return {
        "id": row.id,
        "content": row.content,
        "source": row.source,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def list_memories(user_id: str) -> list[dict[str, Any]]:
    if not user_id:
        return []
    with session_scope() as db:
        rows = db.execute(
            select(WebChatUserMemory)
            .where(WebChatUserMemory.user_id == user_id)
            .order_by(WebChatUserMemory.updated_at.desc())
        ).scalars().all()
        return [_to_dict(row) for row in rows]


def add_memory(
    user_id: str, content: str, source: str = "manual"
) -> Optional[dict[str, Any]]:
    """Add or refresh one memory. Returns the stored memory, or None if invalid."""
    if not user_id:
        return None
    fact = _trim_fact(content)
    normalized = _normalize(fact)
    if len(normalized) < 2 or len(fact) > MAX_ITEM_CHARS:
        return None
    now = utcnow()
    with session_scope() as db:
        existing = db.execute(
            select(WebChatUserMemory).where(
                WebChatUserMemory.user_id == user_id,
                WebChatUserMemory.normalized == normalized,
            )
        ).scalar_one_or_none()
        if existing is not None:
            existing.content = fact
            existing.source = source[:16] or "manual"
            existing.updated_at = now
            return {**_to_dict(existing), "created": False}

        count = len(
            db.execute(
                select(WebChatUserMemory.id).where(
                    WebChatUserMemory.user_id == user_id
                )
            ).scalars().all()
        )
        if count >= settings.memory_max_items:
            oldest = db.execute(
                select(WebChatUserMemory)
                .where(WebChatUserMemory.user_id == user_id)
                .order_by(WebChatUserMemory.updated_at.asc())
                .limit(count - settings.memory_max_items + 1)
            ).scalars().all()
            for row in oldest:
                db.delete(row)

        row = WebChatUserMemory(
            id=str(uuid.uuid4()),
            user_id=user_id,
            content=fact,
            normalized=normalized,
            source=(source or "manual")[:16],
            created_at=now,
            updated_at=now,
        )
        db.add(row)
        db.flush()
        return {**_to_dict(row), "created": True}


def delete_memory(user_id: str, memory_id: str) -> bool:
    if not user_id or not memory_id:
        return False
    with session_scope() as db:
        row = db.get(WebChatUserMemory, memory_id)
        if row is None or row.user_id != user_id:
            return False
        db.delete(row)
        return True


def clear_memories(user_id: str) -> int:
    if not user_id:
        return 0
    with session_scope() as db:
        rows = db.execute(
            select(WebChatUserMemory).where(WebChatUserMemory.user_id == user_id)
        ).scalars().all()
        for row in rows:
            db.delete(row)
        return len(rows)


def capture_from_message(user_id: str, text: str) -> list[dict[str, Any]]:
    if not user_id or not settings.memory_enabled:
        return []
    saved: list[dict[str, Any]] = []
    for content, source in extract_memory_candidates(text):
        try:
            result = add_memory(user_id, content, source=source)
        except Exception as exc:  # noqa: BLE001 - capture must never break chat
            logger.warning("Could not store memory %r: %s", content[:60], exc)
            continue
        if result and result.get("created"):
            saved.append({k: v for k, v in result.items() if k != "created"})
    return saved


def format_memory_context(memories: list[dict[str, Any]]) -> str:
    if not memories:
        return ""
    lines: list[str] = []
    used = 0
    budget = settings.memory_max_context_chars
    for item in memories:
        text = _clean(str(item.get("content") or ""))
        if not text:
            continue
        line = f"- {text}\n"
        if used + len(line) > budget:
            break
        lines.append(line)
        used += len(line)
    return "".join(lines).strip()


def memory_context_for_user(user_id: Optional[str]) -> tuple[str, list[dict[str, Any]]]:
    if not user_id or not settings.memory_enabled:
        return "", []
    items = list_memories(user_id)
    return format_memory_context(items), items
