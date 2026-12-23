"""Short-lived in-memory audio artifacts for worker-routed voice tasks.

Voice input/output never goes through signed task result payloads (those are limited to
256 KB). The coordinator holds a bounded, TTL-expiring copy only long enough for a
worker to fetch an input or for the chat service to fetch a synthesized reply.
"""
from __future__ import annotations

import secrets
import threading
import time
from typing import Any, Optional

MAX_ARTIFACT_BYTES = 16 * 1024 * 1024
MAX_ARTIFACTS = 128
DEFAULT_TTL_SECONDS = 900.0


class VoiceArtifactStore:
    def __init__(
        self,
        *,
        max_artifacts: int = MAX_ARTIFACTS,
        max_bytes: int = MAX_ARTIFACT_BYTES,
        ttl_seconds: float = DEFAULT_TTL_SECONDS,
    ) -> None:
        self._lock = threading.RLock()
        self._items: dict[str, dict[str, Any]] = {}
        self._max_artifacts = max_artifacts
        self._max_bytes = max_bytes
        self._ttl = ttl_seconds

    def _prune_locked(self, now: float) -> None:
        expired = [
            artifact_id
            for artifact_id, item in self._items.items()
            if item["expires_at"] <= now
        ]
        for artifact_id in expired:
            self._items.pop(artifact_id, None)
        while len(self._items) > self._max_artifacts:
            oldest = min(self._items, key=lambda key: self._items[key]["created_at"])
            self._items.pop(oldest, None)

    def put(
        self,
        data: bytes,
        mime: str = "application/octet-stream",
        *,
        owner_node: Optional[str] = None,
        task_id: Optional[str] = None,
        ttl_seconds: Optional[float] = None,
    ) -> dict[str, Any]:
        payload = bytes(data or b"")
        if not payload:
            raise ValueError("Cannot store an empty voice artifact.")
        if len(payload) > self._max_bytes:
            raise ValueError(
                f"Voice artifact is too large ({len(payload)} bytes; max {self._max_bytes})."
            )
        now = time.monotonic()
        artifact_id = f"voice-{secrets.token_hex(16)}"
        item = {
            "id": artifact_id,
            "data": payload,
            "mime": str(mime or "application/octet-stream")[:80],
            "owner_node": owner_node,
            "task_id": task_id,
            "created_at": now,
            "expires_at": now + float(ttl_seconds or self._ttl),
        }
        with self._lock:
            self._prune_locked(now)
            self._items[artifact_id] = item
        return {
            "artifact_id": artifact_id,
            "size_bytes": len(payload),
            "mime": item["mime"],
        }

    def get(self, artifact_id: str) -> Optional[dict[str, Any]]:
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)
            item = self._items.get(artifact_id)
            return dict(item) if item is not None else None

    def delete(self, artifact_id: str) -> bool:
        with self._lock:
            return self._items.pop(artifact_id, None) is not None


_STORE: Optional[VoiceArtifactStore] = None
_STORE_LOCK = threading.Lock()


def get_voice_artifact_store() -> VoiceArtifactStore:
    global _STORE
    if _STORE is None:
        with _STORE_LOCK:
            if _STORE is None:
                _STORE = VoiceArtifactStore()
    assert _STORE is not None
    return _STORE


def reset_voice_artifact_store() -> None:
    global _STORE
    with _STORE_LOCK:
        _STORE = None
