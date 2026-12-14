from __future__ import annotations

from pathlib import Path

import pytest

from researchmesh.protocol import JobSpec, LogChunk, TaskSpec
from researchmesh.storage import Store


def _store(tmp_path: Path) -> Store:
    store = Store(tmp_path / "test.db", tmp_path / "artifacts")
    store.initialize()
    return store


def _key(store: Store, credits: float = 20.0):
    return store.create_api_key("test-key", ["admin", "submit", "read"], credits=credits)


def _node(store: Store, now: float = 1000.0):
    node = store.enroll_node(
        public_key_hex="a" * 64,
        name="storage-node",
        capabilities={
            "cpu_name": "CPU",
            "cpu_cores": 8,
            "ram_total_mb": 32000,
            "ram_available_mb": 30000,
            "gpu_name": "",
            "gpu_count": 0,
            "gpu_vram_mb": 0,
            "os_name": "Test",
            "docker_version": "28",
            "docker_available": True,
            "gpu_docker": False,
            "disk_free_mb": 1000,
        },
        allow_network=True,
        max_concurrent_tasks=1,
        auto_approve=True,
        token="rnode_test",
    )
    assert node is not None
    store.record_heartbeat(
        node["id"],
        cpu_util_pct=2.0,
        ram_available_mb=30000,
        gpu_util_pct=None,
        active_task_id=None,
        now=now,
    )
    return node


def _spec(max_attempts: int = 2) -> JobSpec:
    return JobSpec(
        name="storage-job",
        max_credits=5.0,
        tasks=[
            TaskSpec(
                name="main",
                image="alpine:3.20",
                command=["echo", "hello"],
                timeout_s=30,
                max_attempts=max_attempts,
            )
        ],
    )


def test_escrow_and_insufficient_credits(tmp_path: Path) -> None:
    store = _store(tmp_path)
    key, _token = _key(store, credits=1.0)
    with pytest.raises(ValueError):
        store.create_job(_spec(), key["id"], now=1000.0)
    assert store.get_api_key(key["id"])["credit_balance"] == 1.0


def test_lease_expiry_requeues_then_fails(tmp_path: Path) -> None:
    store = _store(tmp_path)
    key, _token = _key(store, credits=10.0)
    job = store.create_job(_spec(max_attempts=2), key["id"], now=1000.0)
    node = _node(store, now=1000.0)

    first = store.claim_task(node["id"], now=1000.0, heartbeat_timeout_s=60)
    assert first is not None
    assert first["attempt"] == 1

    assert store.expire_leases(now=10000.0) == 1
    task = store.get_task(first["task_id"])
    assert task["status"] == "queued"
    assert task["node_id"] is None
    assert task["attempts"] == 1

    store.record_heartbeat(
        node["id"],
        cpu_util_pct=2.0,
        ram_available_mb=30000,
        gpu_util_pct=None,
        active_task_id=None,
        now=10000.0,
    )
    second = store.claim_task(node["id"], now=10000.0, heartbeat_timeout_s=60)
    assert second is not None
    assert second["attempt"] == 2

    assert store.expire_leases(now=20000.0) == 1
    task = store.get_task(first["task_id"])
    assert task["status"] == "failed"
    assert store.get_job(job["id"])["status"] == "failed"
    assert store.get_node(node["id"])["tasks_failed"] == 1
    assert store.get_api_key(key["id"])["credit_balance"] == pytest.approx(10.0)


def test_log_cap_and_duplicate_sequences(tmp_path: Path) -> None:
    store = _store(tmp_path)
    key, _token = _key(store)
    job = store.create_job(_spec(max_attempts=1), key["id"], now=1000.0)
    node = _node(store, now=1000.0)
    assignment = store.claim_task(node["id"], now=1000.0, heartbeat_timeout_s=60)
    assert assignment is not None
    chunks = [
        LogChunk(seq=0, stream="stdout", chunk="abc"),
        LogChunk(seq=1, stream="stdout", chunk="def"),
        LogChunk(seq=1, stream="stdout", chunk="ignored duplicate"),
        LogChunk(seq=2, stream="stderr", chunk="x" * 50),
    ]
    result = store.append_logs(assignment["task_id"], node["id"], chunks, max_bytes=10)
    assert result["accepted"] == 2
    assert result["truncated"] is True
    logs = store.get_logs(assignment["task_id"])
    assert [chunk["chunk"] for chunk in logs["chunks"]] == ["abc", "def"]
    assert logs["truncated"] is True
    assert store.get_job(job["id"])["status"] == "running"


def test_finish_task_is_idempotent(tmp_path: Path) -> None:
    store = _store(tmp_path)
    key, _token = _key(store, credits=10.0)
    job = store.create_job(_spec(max_attempts=1), key["id"], now=1000.0)
    node = _node(store, now=1000.0)
    assignment = store.claim_task(node["id"], now=1000.0, heartbeat_timeout_s=60)
    assert assignment is not None

    first = store.finish_task(
        task_id=assignment["task_id"],
        node_id=node["id"],
        status="completed",
        exit_code=0,
        error=None,
        output_artifact_id=None,
        metrics={"engine": "test"},
        platform_fee_pct=25,
        now=1060.0,
    )
    assert first["charged"] > 0
    second = store.finish_task(
        task_id=assignment["task_id"],
        node_id=node["id"],
        status="completed",
        exit_code=0,
        error=None,
        output_artifact_id=None,
        metrics={},
        platform_fee_pct=25,
        now=1061.0,
    )
    assert second["duplicate"] is True
    assert second["charged"] == 0.0
    finished = store.get_job(job["id"])
    assert finished["status"] == "completed"
    spent = finished["credits_spent"]
    assert store.get_api_key(key["id"])["credit_balance"] == pytest.approx(10.0 - spent)
    ledger = store.ledger()
    assert any(entry["kind"] == "reward" and entry["node_id"] == node["id"] for entry in ledger)
    assert any(entry["kind"] == "charge" and entry["amount"] == spent for entry in ledger)


def test_revoked_node_cannot_claim(tmp_path: Path) -> None:
    store = _store(tmp_path)
    key, _token = _key(store)
    store.create_job(_spec(), key["id"], now=1000.0)
    node = _node(store, now=1000.0)
    store.set_node_status(node["id"], "revoked")
    assert store.claim_task(node["id"], now=1000.0, heartbeat_timeout_s=60) is None
    assert store.get_node_by_token("rnode_test")["status"] == "revoked"


def test_cancel_refunds_unused_budget(tmp_path: Path) -> None:
    store = _store(tmp_path)
    key, _token = _key(store, credits=10.0)
    job = store.create_job(_spec(max_attempts=1), key["id"], now=1000.0)
    _node(store, now=1000.0)
    cancelled = store.request_cancel(job["id"], now=1010.0)
    assert cancelled["status"] == "cancelled"
    assert store.get_api_key(key["id"])["credit_balance"] == pytest.approx(10.0)
