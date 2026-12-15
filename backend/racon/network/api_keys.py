"""Database-backed RACoN API keys.

Only SHA-256 digests are persisted. The plaintext token is returned exactly once at
creation and cannot be recovered. Keys are scoped; v1 issues ``inference`` keys only.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import secrets
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional

from backend.racon.storage.db import session_scope
from backend.racon.storage.models import ApiKey

logger = logging.getLogger(__name__)

KEY_PREFIX = "rk_"
DEFAULT_SCOPES = ("inference",)
LAST_USED_THROTTLE_SECONDS = 60.0


def hash_key(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _iso(value: Optional[datetime]) -> Optional[str]:
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


@dataclass(frozen=True)
class ApiKeyRecord:
    id: str
    name: str
    prefix: str
    scopes: frozenset[str]
    rate_limit_per_min: int
    created_at: Optional[datetime]
    last_used_at: Optional[datetime]
    revoked_at: Optional[datetime]

    @property
    def revoked(self) -> bool:
        return self.revoked_at is not None

    def has_scope(self, scope: str) -> bool:
        return scope in self.scopes

    def to_dict(self, *, include_key: Optional[str] = None) -> dict:
        payload = {
            "id": self.id,
            "name": self.name,
            "prefix": self.prefix,
            "scopes": sorted(self.scopes),
            "rate_limit_per_min": self.rate_limit_per_min,
            "created_at": _iso(self.created_at),
            "last_used_at": _iso(self.last_used_at),
            "revoked": self.revoked,
            "revoked_at": _iso(self.revoked_at),
        }
        if include_key is not None:
            payload["key"] = include_key
        return payload


def _record(model: ApiKey) -> ApiKeyRecord:
    scopes = frozenset(
        item.strip() for item in (model.scopes or "").split(",") if item.strip()
    )
    return ApiKeyRecord(
        id=model.id,
        name=model.name,
        prefix=model.prefix,
        scopes=scopes or frozenset(DEFAULT_SCOPES),
        rate_limit_per_min=int(model.rate_limit_per_min or 60),
        created_at=model.created_at,
        last_used_at=model.last_used_at,
        revoked_at=model.revoked_at,
    )


class ApiKeyService:
    def __init__(self, projection_path: Optional[Path] = None) -> None:
        self._lock = threading.Lock()
        self._last_touch: dict[str, float] = {}
        self._projection_path = Path(projection_path) if projection_path else None
        self._active_devices: dict[str, dict[str, int]] = {}

    def configure_projection(self, path: Optional[Path]) -> None:
        """Set the legacy port-8000 key file refreshed after every change."""
        self._projection_path = Path(path) if path else None

    def acquire_device(self, key_id: str, device_id: str) -> bool:
        """Allow one active device per key at a time; same-device concurrency is allowed."""
        device = (device_id or "default").strip()[:128] or "default"
        with self._lock:
            active = self._active_devices.setdefault(key_id, {})
            if active and device not in active:
                return False
            active[device] = active.get(device, 0) + 1
            return True

    def release_device(self, key_id: str, device_id: str) -> None:
        device = (device_id or "default").strip()[:128] or "default"
        with self._lock:
            active = self._active_devices.get(key_id)
            if not active:
                return
            count = active.get(device, 0)
            if count <= 1:
                active.pop(device, None)
            else:
                active[device] = count - 1
            if not active:
                self._active_devices.pop(key_id, None)

    def create(
        self,
        name: str,
        *,
        scopes: tuple[str, ...] | list[str] = DEFAULT_SCOPES,
        rate_limit_per_min: int = 60,
    ) -> tuple[ApiKeyRecord, str]:
        token = KEY_PREFIX + secrets.token_urlsafe(32)
        key_id = f"key_{uuid.uuid4().hex[:12]}"
        scope_text = ",".join(sorted({str(item).strip() for item in scopes if str(item).strip()}))
        with session_scope() as session:
            model = ApiKey(
                id=key_id,
                name=name.strip()[:128] or "client",
                prefix=token[:12],
                key_hash=hash_key(token),
                scopes=scope_text or "inference",
                rate_limit_per_min=max(1, min(int(rate_limit_per_min), 10000)),
            )
            session.add(model)
            session.flush()
            record = _record(model)
        self.export_gateway_keys()
        return record, token

    def list(self) -> list[ApiKeyRecord]:
        with session_scope() as session:
            rows = session.query(ApiKey).order_by(ApiKey.created_at.desc()).all()
            return [_record(row) for row in rows]

    def revoke(self, key_id: str) -> bool:
        revoked = False
        with session_scope() as session:
            model = session.get(ApiKey, key_id)
            if model is None or model.revoked_at is not None:
                return False
            model.revoked_at = datetime.now(timezone.utc)
            revoked = True
        if revoked:
            self.export_gateway_keys()
        return revoked

    def export_gateway_keys(self, path: Optional[Path] = None) -> Optional[Path]:
        """Write the derived JSON projection used by the port-8000 cluster gateway."""
        target = Path(path) if path else self._projection_path
        if target is None:
            return None
        try:
            with session_scope() as session:
                rows = session.query(ApiKey).all()
                keys = [
                    {
                        "id": row.id,
                        "name": row.name,
                        "sha256": row.key_hash,
                        "created_at": (
                            row.created_at.timestamp() if row.created_at else time.time()
                        ),
                        "revoked": row.revoked_at is not None,
                        "rate_limit_per_min": int(row.rate_limit_per_min or 60),
                    }
                    for row in rows
                ]
            target.parent.mkdir(parents=True, exist_ok=True)
            tmp = target.with_suffix(".tmp")
            tmp.write_text(
                json.dumps({"keys": keys}, indent=2), encoding="utf-8"
            )
            os.replace(tmp, target)
            return target
        except Exception as exc:
            logger.warning("Could not export gateway key projection: %s", exc)
            return None

    def import_file_keys(self, path: Optional[Path] = None) -> int:
        """Import legacy JSON keys into SQL so one key works on both surfaces."""
        target = Path(path) if path else self._projection_path
        if target is None or not target.exists():
            return 0
        try:
            data = json.loads(target.read_text(encoding="utf-8"))
        except Exception as exc:
            logger.warning("Could not read legacy key file %s: %s", target, exc)
            return 0

        imported = 0
        with session_scope() as session:
            existing = {
                str(row[0])
                for row in session.query(ApiKey.key_hash).all()
                if row and row[0]
            }
            for entry in data.get("keys", []) or []:
                if not isinstance(entry, dict):
                    continue
                digest = str(entry.get("sha256") or "").strip()
                if not digest or digest in existing:
                    continue
                created = datetime.now(timezone.utc)
                raw_created = entry.get("created_at")
                try:
                    created = datetime.fromtimestamp(float(raw_created), tz=timezone.utc)
                except (TypeError, ValueError, OSError):
                    pass
                revoked_at = created if entry.get("revoked") else None
                session.add(
                    ApiKey(
                        id=f"key_{uuid.uuid4().hex[:12]}",
                        name=str(entry.get("name") or "legacy")[:128],
                        prefix=digest[:12],
                        key_hash=digest,
                        scopes="inference",
                        rate_limit_per_min=max(
                            1, min(int(entry.get("rate_limit_per_min") or 60), 10000)
                        ),
                        created_at=created,
                        revoked_at=revoked_at,
                    )
                )
                existing.add(digest)
                imported += 1
        if imported:
            self.export_gateway_keys(target)
            logger.info("Imported %d legacy gateway key(s) into SQL", imported)
        return imported

    def verify(self, token: str, *, required_scope: str = "inference") -> Optional[ApiKeyRecord]:
        if not token or not token.startswith(KEY_PREFIX):
            return None
        digest = hash_key(token)
        with session_scope() as session:
            model = session.query(ApiKey).filter(ApiKey.key_hash == digest).one_or_none()
            if model is None or model.revoked_at is not None:
                return None
            if not hmac.compare_digest(model.key_hash, digest):
                return None
            record = _record(model)
            if not record.has_scope(required_scope):
                return None
            self._touch(model)
            return record

    def _touch(self, model: ApiKey) -> None:
        now = time.monotonic()
        with self._lock:
            previous = self._last_touch.get(model.id, 0.0)
            if now - previous < LAST_USED_THROTTLE_SECONDS:
                return
            self._last_touch[model.id] = now
        try:
            model.last_used_at = datetime.now(timezone.utc)
        except Exception:
            # Auditing must never reject a valid key.
            pass


def create_gateway_key(
    node_id: str, projection_path: Optional[Path] = None
) -> str:
    """Issue one key that works on both the 8765 and 8000 gateways.

    SQL is authoritative. The JSON file is refreshed as a projection. If the database is
    unavailable the helper falls back to the legacy file store and logs that the key will
    only work on the port-8000 gateway until the next import.
    """
    service = get_api_key_service()
    if projection_path is not None:
        service.configure_projection(projection_path)
    try:
        _record, token = service.create(f"node:{node_id}")
        return token
    except Exception as exc:
        logger.warning(
            "Unified key store unavailable (%s); falling back to the file projection", exc
        )
        if projection_path is None:
            raise
        from racon.cluster.auth import ApiKeyStore

        return ApiKeyStore(projection_path).create(f"node:{node_id}")


_SERVICE: Optional[ApiKeyService] = None
_SERVICE_LOCK = threading.Lock()


def get_api_key_service() -> ApiKeyService:
    global _SERVICE
    if _SERVICE is None:
        with _SERVICE_LOCK:
            if _SERVICE is None:
                _SERVICE = ApiKeyService()
    return _SERVICE


def reset_api_key_service() -> None:
    """Test helper: drop the singleton (the DB rows stay)."""
    global _SERVICE
    with _SERVICE_LOCK:
        _SERVICE = None
