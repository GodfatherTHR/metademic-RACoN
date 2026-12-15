"""Self-hosted SearXNG web search for the RACoN web chat.

Uses only SearXNG's JSON API (no external search API keys, no page crawler). Returned
snippets are packed into a bounded context block that the chat model answers from, with
numbered source citations. Results are cached in PostgreSQL for a short TTL.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import uuid
from datetime import timedelta
from typing import Any, Optional
from urllib.parse import urlsplit

import httpx
from sqlalchemy import or_, select

from config import settings
from db import WebChatWebCache, session_scope, utcnow

logger = logging.getLogger("racon.chat.web_search")

_CURRENT_CUES = re.compile(
    r"\b(?:latest|today|current|currently|now|news|weather|forecast|price|prices|"
    r"stock|stocks|score|scores|schedule|release|released|version|changelog|"
    r"recent|recently|update|updated|new|who won|when did|when is|where is|"
    r"search|look up|find online|official|website|docs|documentation|github|"
    r"20(?:2[4-9]|3[0-9]))\b",
    re.IGNORECASE,
)

_GENERATIVE_RE = re.compile(
    r"\b(?:write|writing|code|coding|function|script|program|class|method|sql|regex|"
    r"poem|haiku|story|essay|paper|letter|email|draft|compose|implement|refactor|"
    r"debug|translate|convert|sort|reverse|summarize|summary|outline|recipe|"
    r"generate|create)\b",
    re.IGNORECASE,
)

_GREETING_RE = re.compile(
    r"^(?:hi|hello|hey|thanks|thank you|ok|okay|yes|no|yo|sup)\b",
    re.IGNORECASE,
)

_QUESTION_STARTS = (
    "what",
    "who",
    "where",
    "when",
    "why",
    "how",
    "which",
    "is ",
    "are ",
    "was ",
    "were ",
    "do ",
    "does ",
    "did ",
    "can ",
    "could ",
    "should ",
    "explain",
    "describe",
    "define",
    "compare",
    "tell me about",
    "find ",
    "list ",
    "show ",
    "give me",
)

_URL_RE = re.compile(r"https?://[^\s<>\"']+", re.IGNORECASE)


def normalize_query(text: str) -> str:
    return " ".join(str(text or "").lower().split())


def query_hash(query: str) -> str:
    return hashlib.sha256(normalize_query(query).encode("utf-8")).hexdigest()


def should_search(prompt: str, mode: str = "auto") -> bool:
    """Decide whether a prompt should trigger a web search.

    ``on`` always searches, ``off`` never searches, and ``auto`` uses deterministic
    signals (no tool-calling needed from small models).
    """
    if not settings.web_search_enabled:
        return False
    normalized_mode = str(mode or "auto").strip().lower()
    if normalized_mode == "off":
        return False
    if normalized_mode == "on":
        return bool(str(prompt or "").strip())

    text = " ".join(str(prompt or "").split())
    if not text:
        return False
    if _URL_RE.search(text):
        return True
    if _GREETING_RE.match(text):
        return False
    try:
        from semantic_cache import is_cacheable_prompt

        if not is_cacheable_prompt(text):
            return False
    except Exception:
        pass
    if _GENERATIVE_RE.search(text):
        return False
    if _CURRENT_CUES.search(text):
        return True

    lowered = text.lower()
    if "?" in text or lowered.startswith(_QUESTION_STARTS):
        return len(lowered.split()) >= 2
    # Longer informational statements can still benefit from web grounding.
    return len(lowered.split()) >= 4


def _valid_result_url(url: str) -> bool:
    try:
        parsed = urlsplit(url)
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and bool(parsed.hostname)


async def searx_search(query: str) -> list[dict[str, Any]]:
    """Query the local SearXNG JSON API and return normalized sources."""
    if not settings.web_search_enabled or not settings.searxng_url:
        return []
    params = {
        "q": query,
        "format": "json",
        "language": "en",
        "safesearch": 1,
        "categories": "general",
    }
    headers = {
        "Accept": "application/json",
        "User-Agent": "RACoN-WebChat/1.0 (+https://racon.metademic.org)",
    }
    timeout = httpx.Timeout(settings.web_search_timeout_s, connect=2.0)
    async with httpx.AsyncClient(timeout=timeout) as client:
        response = await client.get(
            f"{settings.searxng_url}/search", params=params, headers=headers
        )
        response.raise_for_status()
        payload = response.json()

    raw_results = payload.get("results") if isinstance(payload, dict) else None
    if not isinstance(raw_results, list):
        return []

    sources: list[dict[str, Any]] = []
    seen_urls: set[str] = set()
    for item in raw_results:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        if not url or not _valid_result_url(url) or url in seen_urls:
            continue
        title = str(item.get("title") or url).strip()
        snippet = str(
            item.get("content") or item.get("snippet") or item.get("description") or ""
        )
        snippet = " ".join(snippet.split())
        if not snippet:
            continue
        seen_urls.add(url)
        sources.append(
            {
                "index": len(sources) + 1,
                "title": title[:220],
                "url": url[:500],
                "snippet": snippet[: settings.web_search_snippet_max_chars],
                "engine": str(item.get("engine") or "")[:40],
            }
        )
        if len(sources) >= settings.web_search_max_results:
            break
    return sources


def build_web_context(query: str, sources: list[dict[str, Any]]) -> str:
    lines = [f'Web search results for "{query}":', ""]
    used = 0
    budget = settings.web_search_context_max_chars
    for source in sources:
        block = (
            f"[{source['index']}] {source['title']}\n"
            f"URL: {source['url']}\n"
            f"Snippet: {source['snippet']}\n"
        )
        remaining = budget - used
        if remaining <= 80:
            break
        if len(block) > remaining:
            block = block[:remaining].rstrip() + "\n"
        lines.append(block)
        used += len(block)
    return "\n".join(lines).strip()


def _cache_get(query: str) -> Optional[dict[str, Any]]:
    digest = query_hash(query)
    now = utcnow()
    with session_scope() as db:
        db.query(WebChatWebCache).filter(
            WebChatWebCache.expires_at.is_not(None),
            WebChatWebCache.expires_at < now,
        ).delete(synchronize_session=False)
        row = db.execute(
            select(WebChatWebCache)
            .where(WebChatWebCache.query_hash == digest)
            .where(
                or_(
                    WebChatWebCache.expires_at.is_(None),
                    WebChatWebCache.expires_at > now,
                )
            )
        ).scalar_one_or_none()
        if row is None:
            return None
        return {
            "query": row.query,
            "sources": row.sources or [],
            "context": row.context or "",
            "cached": True,
        }


def _cache_put(query: str, sources: list[dict[str, Any]], context: str) -> None:
    digest = query_hash(query)
    now = utcnow()
    expires_at = now + timedelta(minutes=settings.web_search_cache_ttl_minutes)
    with session_scope() as db:
        row = db.execute(
            select(WebChatWebCache).where(WebChatWebCache.query_hash == digest)
        ).scalar_one_or_none()
        if row is None:
            db.add(
                WebChatWebCache(
                    id=str(uuid.uuid4()),
                    query_hash=digest,
                    query=query,
                    sources=sources,
                    context=context,
                    created_at=now,
                    expires_at=expires_at,
                )
            )
        else:
            row.query = query
            row.sources = sources
            row.context = context
            row.created_at = now
            row.expires_at = expires_at


async def search_web(query: str) -> Optional[dict[str, Any]]:
    """Return {query, sources, context, cached} from cache or SearXNG, else None."""
    if not settings.web_search_enabled:
        return None
    cleaned_query = " ".join(str(query or "").split())
    if not cleaned_query:
        return None

    try:
        cached = await asyncio.to_thread(_cache_get, cleaned_query)
    except Exception as exc:  # noqa: BLE001 - cache failure must not block search
        logger.warning("Web search cache read failed: %s", exc)
        cached = None
    if cached and cached.get("context"):
        return cached

    try:
        sources = await searx_search(cleaned_query)
    except Exception as exc:  # noqa: BLE001 - fail open to normal chat
        logger.warning("SearXNG search failed: %s", exc)
        return None
    if not sources:
        return None

    context = build_web_context(cleaned_query, sources)
    if not context:
        return None

    try:
        await asyncio.to_thread(_cache_put, cleaned_query, sources, context)
    except Exception as exc:  # noqa: BLE001 - cache write must not break search
        logger.warning("Web search cache write failed: %s", exc)

    return {
        "query": cleaned_query,
        "sources": sources,
        "context": context,
        "cached": False,
    }
