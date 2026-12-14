"""Coordinator-owned reservations for worker task slots.

A heartbeat reports what a worker is doing at one instant. That is not enough to schedule
concurrent jobs: two plans can both choose the same idle node before either task starts.
This ledger turns the snapshot into a lease:

* a scheduler reserves one or more slots on a node before dispatch;
* the worker heartbeat renews every lease on that node;
* progress messages renew the specific lease;
* a finished, failed, or cancelled task releases it immediately;
* a worker that stops heartbeating loses its leases after the soft TTL;
* a lease can never outlive its hard deadline, so a stuck task cannot hold a slot forever.

The ledger is process-local, which matches the single-coordinator product. A future
multi-coordinator deployment must move this table into shared storage.
"""
from __future__ import annotations

import asyncio
import os
import threading
import time
import uuid
from dataclasses import dataclass
from typing import Any, Optional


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


def node_task_slots() -> int:
    return _env_positive_int("RACON_NODE_TASK_SLOTS", 1)


def local_task_slots() -> int:
    return _env_positive_int("RACON_LOCAL_TASK_SLOTS", 1)


def lease_ttl_seconds() -> float:
    return _env_positive_float("RACON_LEASE_TTL_S", 30.0)


def cancel_ttl_seconds() -> float:
    return _env_positive_float("RACON_CANCEL_TTL_S", 120.0)


@dataclass
class Lease:
    """One reservation on a node for one task."""

    lease_id: str
    node_id: str
    job_id: str
    task_id: str
    model: str = ""
    slots: int = 1
    acquired_at: float = 0.0
    renewed_at: float = 0.0
    expires_at: float = 0.0
    hard_expires_at: float = 0.0
    remote_task_id: Optional[str] = None

    def to_dict(self) -> dict[str, Any]:
        now = time.monotonic()
        return {
            "lease_id": self.lease_id,
            "node_id": self.node_id,
            "job_id": self.job_id,
            "task_id": self.task_id,
            "remote_task_id": self.remote_task_id,
            "model": self.model,
            "slots": self.slots,
            "age_s": round(max(0.0, now - self.acquired_at), 2),
            "ttl_s": round(max(0.0, self.expires_at - now), 2),
            "hard_ttl_s": round(max(0.0, self.hard_expires_at - now), 2),
        }


class LeaseLedger:
    """Thread-safe reservation table keyed by lease id and remote task id."""

    def __init__(self, *, ttl_s: Optional[float] = None) -> None:
        self._lock = threading.RLock()
        self._leases: dict[str, Lease] = {}
        self._by_remote: dict[str, str] = {}
        self._ttl_s = float(ttl_s) if ttl_s is not None else lease_ttl_seconds()

    # -- reservations ------------------------------------------------------

    def reserve(
        self,
        node_id: str,
        job_id: str,
        task_id: str,
        *,
        slots: int = 1,
        capacity_slots: int = 1,
        model: str = "",
        ttl_s: Optional[float] = None,
        max_lifetime_s: Optional[float] = None,
    ) -> Optional[Lease]:
        """Reserve slots on a node, or return None when the node is full."""
        slots = max(1, int(slots))
        capacity = max(1, int(capacity_slots))
        now = time.monotonic()
        ttl = max(1.0, float(ttl_s)) if ttl_s is not None else self._ttl_s
        lifetime = max(
            ttl,
            float(max_lifetime_s) if max_lifetime_s is not None else ttl * 4.0,
        )
        with self._lock:
            self._purge(now)
            used = sum(
                lease.slots
                for lease in self._leases.values()
                if lease.node_id == node_id
            )
            if used + slots > capacity:
                return None
            lease = Lease(
                lease_id=f"lease-{uuid.uuid4().hex[:12]}",
                node_id=node_id,
                job_id=job_id,
                task_id=task_id,
                model=model,
                slots=slots,
                acquired_at=now,
                renewed_at=now,
                expires_at=now + ttl,
                hard_expires_at=now + lifetime,
            )
            self._leases[lease.lease_id] = lease
            return lease

    def attach(self, lease_id: str, remote_task_id: str) -> None:
        """Link an orchestration lease to the signed envelope task id."""
        if not lease_id or not remote_task_id:
            return
        with self._lock:
            lease = self._leases.get(lease_id)
            if lease is None:
                return
            lease.remote_task_id = remote_task_id
            self._by_remote[remote_task_id] = lease_id

    def release(self, lease_id: str) -> Optional[Lease]:
        with self._lock:
            lease = self._leases.pop(lease_id, None)
            if lease is not None and lease.remote_task_id:
                self._by_remote.pop(lease.remote_task_id, None)
            return lease

    def release_task(self, remote_task_id: str) -> Optional[Lease]:
        with self._lock:
            lease_id = self._by_remote.get(remote_task_id)
            if lease_id is None:
                return None
        return self.release(lease_id)

    # -- renewal -----------------------------------------------------------

    def renew_node(self, node_id: str, ttl_s: Optional[float] = None) -> int:
        """Renew every lease on a node. Called from the heartbeat handler."""
        now = time.monotonic()
        ttl = max(1.0, float(ttl_s)) if ttl_s is not None else self._ttl_s
        renewed = 0
        with self._lock:
            self._purge(now)
            for lease in self._leases.values():
                if lease.node_id != node_id:
                    continue
                if now >= lease.hard_expires_at:
                    continue
                lease.expires_at = min(now + ttl, lease.hard_expires_at)
                lease.renewed_at = now
                renewed += 1
        return renewed

    def renew_task(self, remote_task_id: str, ttl_s: Optional[float] = None) -> bool:
        now = time.monotonic()
        ttl = max(1.0, float(ttl_s)) if ttl_s is not None else self._ttl_s
        with self._lock:
            lease_id = self._by_remote.get(remote_task_id)
            lease = self._leases.get(lease_id) if lease_id else None
            if lease is None or now >= lease.hard_expires_at:
                return False
            lease.expires_at = min(now + ttl, lease.hard_expires_at)
            lease.renewed_at = now
            return True

    # -- inspection --------------------------------------------------------

    def active_slots(self, node_id: str) -> int:
        now = time.monotonic()
        with self._lock:
            self._purge(now)
            return sum(
                lease.slots for lease in self._leases.values() if lease.node_id == node_id
            )

    def active_leases(self, node_id: Optional[str] = None) -> list[dict[str, Any]]:
        now = time.monotonic()
        with self._lock:
            self._purge(now)
            return [
                lease.to_dict()
                for lease in self._leases.values()
                if node_id is None or lease.node_id == node_id
            ]

    def snapshot(self) -> dict[str, int]:
        now = time.monotonic()
        with self._lock:
            self._purge(now)
            counts: dict[str, int] = {}
            for lease in self._leases.values():
                counts[lease.node_id] = counts.get(lease.node_id, 0) + lease.slots
            return counts

    def reset(self) -> None:
        with self._lock:
            self._leases.clear()
            self._by_remote.clear()

    # -- internals ---------------------------------------------------------

    def _purge(self, now: float) -> None:
        expired = [
            lease_id
            for lease_id, lease in self._leases.items()
            if now >= lease.expires_at or now >= lease.hard_expires_at
        ]
        for lease_id in expired:
            lease = self._leases.pop(lease_id, None)
            if lease is not None and lease.remote_task_id:
                self._by_remote.pop(lease.remote_task_id, None)


_LEDGER: Optional[LeaseLedger] = None
_LEDGER_LOCK = threading.Lock()


def get_lease_ledger() -> LeaseLedger:
    global _LEDGER
    if _LEDGER is None:
        with _LEDGER_LOCK:
            if _LEDGER is None:
                _LEDGER = LeaseLedger()
    return _LEDGER


def reset_lease_ledger() -> None:
    global _LEDGER
    with _LEDGER_LOCK:
        if _LEDGER is not None:
            _LEDGER.reset()
        _LEDGER = None


class GlobalTaskLimiter:
    """One process-wide cap on in-flight tasks across every scheduler.

    ``asyncio.Semaphore`` is created for the running loop on demand. Tests that create a
    fresh event loop for each async test therefore never inherit a semaphore bound to a
    dead loop.
    """

    def __init__(self, limit: Optional[int] = None) -> None:
        self._limit = max(1, int(limit)) if limit is not None else _env_positive_int(
            "RACON_MAX_CONCURRENT_TASKS", 8
        )
        self._lock = threading.Lock()
        self._semaphore: Optional[asyncio.Semaphore] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._in_flight = 0

    @property
    def limit(self) -> int:
        return self._limit

    @property
    def in_flight(self) -> int:
        with self._lock:
            return self._in_flight

    def _get_semaphore(self) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        with self._lock:
            if self._semaphore is None or self._loop is not loop:
                self._semaphore = asyncio.Semaphore(self._limit)
                self._loop = loop
                self._in_flight = 0
            return self._semaphore

    async def acquire(self) -> None:
        semaphore = self._get_semaphore()
        await semaphore.acquire()
        with self._lock:
            self._in_flight += 1

    def release(self) -> None:
        semaphore = self._semaphore
        if semaphore is None:
            return
        with self._lock:
            if self._in_flight > 0:
                self._in_flight -= 1
        semaphore.release()

    async def __aenter__(self) -> "GlobalTaskLimiter":
        await self.acquire()
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        self.release()

    def reset(self) -> None:
        with self._lock:
            self._semaphore = None
            self._loop = None
            self._in_flight = 0


_LIMITER: Optional[GlobalTaskLimiter] = None
_LIMITER_LOCK = threading.Lock()


def get_global_task_limiter() -> GlobalTaskLimiter:
    global _LIMITER
    if _LIMITER is None:
        with _LIMITER_LOCK:
            if _LIMITER is None:
                _LIMITER = GlobalTaskLimiter()
    return _LIMITER


def reset_global_task_limiter() -> None:
    global _LIMITER
    with _LIMITER_LOCK:
        if _LIMITER is not None:
            _LIMITER.reset()
        _LIMITER = None
