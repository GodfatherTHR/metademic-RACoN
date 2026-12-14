"""One in-process sliding-window rate limiter for every RACoN HTTP surface.

The port-8000 cluster gateway and the port-8765 coordinator previously used separate
implementations with different constructor and return contracts. This module is the single
implementation. Both old modules re-export it, and both callers use the same
``check(key, limit, window_seconds) -> (allowed, remaining, retry_after)`` contract.
"""
from __future__ import annotations

import math
import threading
import time
from collections import deque
from typing import Callable, Deque, Dict, Optional, Tuple


class SlidingWindowLimiter:
    def __init__(
        self,
        max_events: Optional[int] = None,
        window_s: float = 60.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._default_limit = int(max_events) if max_events is not None else None
        self._window = float(window_s)
        self._clock = clock
        self._events: Dict[str, Deque[float]] = {}
        self._lock = threading.Lock()

    def check(
        self,
        key: str,
        limit: Optional[int] = None,
        window_seconds: Optional[float] = None,
    ) -> Tuple[bool, int, int]:
        """Record one hit and return ``(allowed, remaining, retry_after_seconds)``."""
        maximum = int(limit if limit is not None else (self._default_limit or 60))
        maximum = max(1, maximum)
        window = max(1.0, float(window_seconds or self._window))
        now = self._clock()
        cutoff = now - window
        with self._lock:
            events = self._events.setdefault(key, deque())
            while events and events[0] <= cutoff:
                events.popleft()
            if len(events) >= maximum:
                retry_after = max(1, int(math.ceil(events[0] + window - now)))
                return False, 0, retry_after
            events.append(now)
            if len(self._events) > 10_000:
                self._prune(cutoff)
            remaining = max(0, maximum - len(events))
            return True, remaining, 0

    def reset(self, key: Optional[str] = None) -> None:
        with self._lock:
            if key is None:
                self._events.clear()
            else:
                self._events.pop(key, None)

    def _prune(self, cutoff: float) -> None:
        for name in [name for name, hits in self._events.items() if not hits or hits[-1] <= cutoff]:
            del self._events[name]
