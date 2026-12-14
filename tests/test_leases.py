"""Reservation ledger and global concurrency cap."""
from __future__ import annotations

import asyncio
import time

from racon.coordinator.leases import GlobalTaskLimiter, LeaseLedger


def test_reserve_enforces_node_slots():
    ledger = LeaseLedger(ttl_s=30.0)
    first = ledger.reserve("node-a", "job-1", "task-1", capacity_slots=1)
    assert first is not None
    assert ledger.reserve("node-a", "job-2", "task-2", capacity_slots=1) is None
    assert ledger.reserve("node-b", "job-2", "task-2", capacity_slots=1) is not None
    assert ledger.active_slots("node-a") == 1


def test_release_frees_the_slot():
    ledger = LeaseLedger(ttl_s=30.0)
    lease = ledger.reserve("node-a", "job-1", "task-1", capacity_slots=1)
    assert lease is not None
    ledger.release(lease.lease_id)
    assert ledger.active_slots("node-a") == 0
    assert ledger.reserve("node-a", "job-1", "task-2", capacity_slots=1) is not None


def test_remote_task_mapping_releases_the_right_lease():
    ledger = LeaseLedger(ttl_s=30.0)
    lease = ledger.reserve("node-a", "job-1", "task-1", capacity_slots=1)
    assert lease is not None
    ledger.attach(lease.lease_id, "task-remote-1")
    released = ledger.release_task("task-remote-1")
    assert released is not None
    assert ledger.active_slots("node-a") == 0


def test_heartbeat_renewal_extends_active_leases():
    ledger = LeaseLedger(ttl_s=0.12)
    assert ledger.reserve("node-a", "job-1", "task-1", capacity_slots=1) is not None
    time.sleep(0.07)
    assert ledger.renew_node("node-a") == 1
    time.sleep(0.07)
    assert ledger.active_slots("node-a") == 1
    time.sleep(0.14)
    assert ledger.active_slots("node-a") == 0


def test_hard_expiry_cannot_be_renewed_forever():
    ledger = LeaseLedger(ttl_s=0.05)
    lease = ledger.reserve(
        "node-a",
        "job-1",
        "task-1",
        capacity_slots=1,
        max_lifetime_s=0.12,
    )
    assert lease is not None
    time.sleep(0.06)
    ledger.renew_node("node-a")
    time.sleep(0.08)
    assert ledger.active_slots("node-a") == 0


def test_global_limiter_caps_concurrent_tasks():
    limiter = GlobalTaskLimiter(2)
    active = 0
    peak = 0
    lock = asyncio.Lock()

    async def worker():
        nonlocal active, peak
        async with limiter:
            async with lock:
                active += 1
                peak = max(peak, active)
            await asyncio.sleep(0.02)
            async with lock:
                active -= 1

    async def main():
        await asyncio.gather(*(worker() for _ in range(8)))
        return limiter.in_flight

    remaining = asyncio.run(main())
    assert peak <= 2
    assert remaining == 0
