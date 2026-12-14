"""Short-lived cache for agentic chat/task routing decisions.

The router model is asked the same question for repeated prompts. A bounded, expiring
cache removes that round trip without making routing state permanent. Only successful
router decisions are cached; heuristic and transport-error fallbacks are not.
"""
from __future__ import annotations

import hashlib
import os
import threading
import time
from collections import OrderedDict
from dataclasses import replace
from typing import Any, Optional

from .schemas import AgentDecision

#: Bump when the decision prompt or contract changes, so old entries cannot be reused.
ROUTER_PROMPT_VERSION = "racon-router-v3"


def _env_positive_float(name: str, default: float) -> float:
    try:
        value = float(os.environ.get(name, ""))
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def _env_positive_int(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, ""))
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def decision_cache_key(messages: list[dict[str, Any]]) -> str:
    from .decision import user_text

    text = user_text(messages, limit=2000, max_messages=3)
    digest = hashlib.sha256(
        f"{ROUTER_PROMPT_VERSION}\n{text}".encode("utf-8")
    ).hexdigest()
    return digest


class DecisionCache:
    """LRU + TTL cache of router decisions."""

    def __init__(
        self,
        *,
        ttl_s: Optional[float] = None,
        max_entries: Optional[int] = None,
        clock=time.monotonic,
    ) -> None:
        self._ttl_s = (
            float(ttl_s)
            if ttl_s is not None
            else _env_positive_float("RACON_DECISION_CACHE_TTL_S", 300.0)
        )
        self._max_entries = max(
            1,
            int(max_entries)
            if max_entries is not None
            else _env_positive_int("RACON_DECISION_CACHE_SIZE", 512),
        )
        self._clock = clock
        self._lock = threading.Lock()
        self._entries: OrderedDict[str, tuple[float, AgentDecision]] = OrderedDict()
        self._hits = 0
        self._misses = 0

    def get(self, key: str) -> Optional[AgentDecision]:
        now = self._clock()
        with self._lock:
            entry = self._entries.get(key)
            if entry is None:
                self._misses += 1
                return None
            expires_at, decision = entry
            if now >= expires_at:
                self._entries.pop(key, None)
                self._misses += 1
                return None
            self._entries.move_to_end(key)
            self._hits += 1
        return replace(decision, cached=True)

    def put(self, key: str, decision: AgentDecision) -> None:
        if decision.source != "minimax-router":
            return
        now = self._clock()
        with self._lock:
            self._entries[key] = (now + self._ttl_s, decision)
            self._entries.move_to_end(key)
            while len(self._entries) > self._max_entries:
                self._entries.popitem(last=False)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._hits = 0
            self._misses = 0

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "size": len(self._entries),
                "hits": self._hits,
                "misses": self._misses,
                "ttl_s": self._ttl_s,
                "max_entries": self._max_entries,
            }


_CACHE: Optional[DecisionCache] = None
_CACHE_LOCK = threading.Lock()


def get_decision_cache() -> DecisionCache:
    global _CACHE
    if _CACHE is None:
        with _CACHE_LOCK:
            if _CACHE is None:
                _CACHE = DecisionCache()
    return _CACHE


def reset_decision_cache() -> None:
    global _CACHE
    with _CACHE_LOCK:
        if _CACHE is not None:
            _CACHE.clear()
        _CACHE = None
