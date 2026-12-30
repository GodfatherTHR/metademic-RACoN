"""Service/API tests for owner-scoped mesh clusters, planning and credits."""
from __future__ import annotations

import os
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient

from backend.racon.mesh import service as mesh
from backend.racon.storage.db import session_scope
from backend.racon.storage.models import Node, NodeCapability


def _make_node(node_id: str, owner: str | None, *, ram_mb: float = 6000.0, vram_mb: float = 0.0):
    with session_scope() as session:
        node = Node(id=node_id, name=node_id, status="online", host="100.64.0.2", port=8765)
        node.owner_user_id = owner
        session.add(node)
        session.flush()
        session.add(
            NodeCapability(
                node_id=node_id,
                cpu_name="Test CPU",
                cpu_cores=8,
                ram_total_mb=ram_mb,
                ram_available_mb=ram_mb,
                gpu_name="Test GPU" if vram_mb else None,
                gpu_vram_mb=vram_mb if vram_mb else None,
                rpc_endpoint="100.64.0.9:50052",
            )
        )


def _seed_cluster(owner: str = "owner-1"):
    _make_node("mesh-node-head", owner, ram_mb=4000.0)
    _make_node("mesh-node-b", owner, ram_mb=6000.0, vram_mb=0.0)
    _make_node("mesh-node-c", owner, ram_mb=4000.0)
    _make_node("mesh-node-other", "owner-2", ram_mb=4000.0)
    cluster = mesh.create_cluster(
        owner_user_id=owner,
        name="Test Mesh",
        model_id="test/Qwen3.5-32B-Q4_K_M.gguf",
        model_size_bytes=26 * 20 * 1024 * 1024,
        model_total_layers=26,
        model_alias="mesh-test",
    )
    mesh.add_cluster_member(cluster["id"], node_id="mesh-node-head", role="head", compute_score=1.0)
    mesh.add_cluster_member(
        cluster["id"],
        node_id="mesh-node-b",
        role="worker",
        rpc_endpoint="100.64.0.2:50052",
        compute_score=2.0,
    )
    mesh.add_cluster_member(
        cluster["id"],
        node_id="mesh-node-c",
        role="worker",
        rpc_endpoint="100.64.0.3:50052",
        compute_score=1.0,
    )
    return cluster


def test_cluster_plan_creates_ranked_session_and_rejects_unowned_nodes(isolated_db):
    cluster = _seed_cluster()
    cluster = mesh.get_cluster(cluster["id"])
    assert cluster["policy"] == "owner_only"
    assert cluster["state"] == "ready"

    with pytest.raises(mesh.MeshPermissionError):
        mesh.add_cluster_member(cluster["id"], node_id="mesh-node-other", role="worker")

    with pytest.raises(mesh.MeshNotFoundError):
        mesh.add_cluster_member(cluster["id"], node_id="missing-node", role="worker")

    with pytest.raises(mesh.MeshError):
        mesh.create_cluster(
            owner_user_id="owner-1",
            name="Public",
            model_id="m.gguf",
            policy="public_pool",
        )

    session = mesh.plan_cluster_session(cluster["id"], split_policy="always", bytes_per_layer_mb=20.0)
    assert session["state"] == "planned"
    assert session["plan"]["total_layers"] == 26
    assignments = session["plan"]["assignments"]
    covered = []
    for item in assignments:
        covered.extend(range(item["layer_start"], item["layer_end"] + 1))
    assert sorted(covered) == list(range(26))
    assert len(session["ranks"]) >= 2
    ranks = sorted(session["ranks"], key=lambda item: item["rank"])
    assert ranks[0]["role"] == "head"
    assert ranks[0]["node_id"] == "mesh-node-head"
    assert all(rank["role"] == "worker" for rank in ranks[1:])
    assert {worker["node_id"] for worker in session["topology"]["workers"]} <= {
        "mesh-node-b",
        "mesh-node-c",
    }
    assert session["plan"]["worker_ratios"]

    cancelled = mesh.cancel_session(session["id"])
    assert cancelled["state"] == "cancelled"
    assert all(rank["state"] == "cancelled" for rank in cancelled["ranks"])
    again = mesh.cancel_session(session["id"])
    assert again["state"] == "cancelled"


def test_session_start_stop_list_lifecycle(isolated_db):
    cluster = _seed_cluster()
    session = mesh.plan_cluster_session(cluster["id"], split_policy="always", bytes_per_layer_mb=20.0)
    started = mesh.start_session(session["id"])
    assert started["state"] == "running"
    assert all(rank["state"] == "running" for rank in started["ranks"])
    assert started["started_at"] is not None

    listed = mesh.list_sessions(cluster["id"])
    assert listed[0]["id"] == session["id"]

    stopped = mesh.stop_session(session["id"])
    assert stopped["state"] == "stopped"
    assert stopped["ended_at"] is not None
    assert all(rank["state"] == "stopped" for rank in stopped["ranks"])
    with pytest.raises(mesh.MeshError, match="cannot be started"):
        mesh.start_session(session["id"])

    second = mesh.plan_cluster_session(cluster["id"], split_policy="always", bytes_per_layer_mb=20.0)
    failed = mesh.stop_session(second["id"], error_message="head failed to load model")
    assert failed["state"] == "failed"
    assert failed["error_code"] == "launch_or_runtime_error"
    assert failed["error_message"] == "head failed to load model"
    assert all(rank["state"] == "failed" for rank in failed["ranks"])


def test_cluster_rejects_public_rpc_endpoint_and_second_head(isolated_db):
    cluster = _seed_cluster()
    with pytest.raises(mesh.MeshError, match="not a private"):
        mesh.add_cluster_member(
            cluster["id"],
            node_id="mesh-node-b",
            role="worker",
            rpc_endpoint="8.8.8.8:50052",
        )
    with pytest.raises(mesh.MeshError, match="already has a head"):
        mesh.add_cluster_member(cluster["id"], node_id="mesh-node-b", role="head")


def test_node_membership_moves_between_owner_clusters_and_reclaims_stale_owner_link(
    isolated_db,
):
    old_cluster = _seed_cluster()
    old_session = mesh.plan_cluster_session(
        old_cluster["id"], split_policy="always", bytes_per_layer_mb=20.0
    )
    new_cluster = mesh.create_cluster(
        owner_user_id="owner-1",
        name="New Mesh",
        model_id="test/model.gguf",
        model_size_bytes=26 * 20 * 1024 * 1024,
        model_total_layers=26,
    )
    mesh.add_cluster_member(new_cluster["id"], node_id="mesh-node-head", role="head")
    mesh.add_cluster_member(
        new_cluster["id"],
        node_id="mesh-node-b",
        role="worker",
        rpc_endpoint="100.64.0.2:50052",
    )
    old_after = mesh.get_cluster(old_cluster["id"])
    assert "mesh-node-b" not in {m["node_id"] for m in old_after["members"]}
    old_session_after = mesh.get_session(old_session["id"])
    assert old_session_after["state"] == "cancelled"

    running = mesh.plan_cluster_session(
        new_cluster["id"], split_policy="always", bytes_per_layer_mb=20.0
    )
    mesh.start_session(running["id"])
    third = mesh.create_cluster(
        owner_user_id="owner-1",
        name="Third Mesh",
        model_id="test/model.gguf",
        model_size_bytes=26 * 20 * 1024 * 1024,
        model_total_layers=26,
    )
    with pytest.raises(mesh.MeshError, match="currently|serving"):
        mesh.add_cluster_member(
            third["id"],
            node_id="mesh-node-b",
            role="worker",
            rpc_endpoint="100.64.0.2:50052",
        )

    # Stale membership left in another owner's cluster is reclaimed once the
    # node is verifiably owned by the new account.
    _make_node("mesh-migrated", "owner-2", ram_mb=4000.0)
    stale_cluster = mesh.create_cluster(
        owner_user_id="owner-2",
        name="Old owner cluster",
        model_id="test/model.gguf",
        model_size_bytes=26 * 20 * 1024 * 1024,
        model_total_layers=26,
    )
    mesh.add_cluster_member(stale_cluster["id"], node_id="mesh-migrated", role="head")
    with session_scope() as db_session:
        migrated = db_session.get(Node, "mesh-migrated")
        migrated.owner_user_id = "owner-1"
    reclaimed = mesh.create_cluster(
        owner_user_id="owner-1",
        name="Reclaimed Mesh",
        model_id="test/model.gguf",
        model_size_bytes=26 * 20 * 1024 * 1024,
        model_total_layers=26,
    )
    member = mesh.add_cluster_member(reclaimed["id"], node_id="mesh-migrated", role="head")
    assert member["node_id"] == "mesh-migrated"
    stale_after = mesh.get_cluster(stale_cluster["id"])
    assert stale_after["members"] == []
    assert stale_after["state"] == "draft"


def test_cluster_plan_rejects_worker_that_stopped_sharing_rpc(isolated_db):
    cluster = _seed_cluster()
    with session_scope() as session:
        cap = session.query(NodeCapability).filter_by(node_id="mesh-node-b").one()
        cap.rpc_endpoint = None
    with pytest.raises(mesh.MeshError, match="not sharing mesh RPC"):
        mesh.plan_cluster_session(cluster["id"], split_policy="always", bytes_per_layer_mb=20.0)
    with session_scope() as session:
        cap = session.query(NodeCapability).filter_by(node_id="mesh-node-b").one()
        cap.rpc_endpoint = "100.64.0.2:50052"
    session = mesh.plan_cluster_session(cluster["id"], split_policy="always", bytes_per_layer_mb=20.0)
    assert session["state"] == "planned"


def test_cluster_plan_requires_model_layers_and_worker_endpoint(isolated_db):
    _make_node("mesh-solo", "owner-solo", ram_mb=4000.0)
    cluster = mesh.create_cluster(
        owner_user_id="owner-solo",
        name="Solo",
        model_id="budget/model.gguf",
        model_size_bytes=20 * 1024 * 1024,
    )
    mesh.add_cluster_member(cluster["id"], node_id="mesh-solo", role="head")
    with pytest.raises(mesh.MeshError, match="model_total_layers"):
        mesh.plan_cluster_session(cluster["id"], bytes_per_layer_mb=20.0)

    _make_node("mesh-no-endpoint", "owner-solo", ram_mb=4000.0)
    # Remove the capability endpoint to test missing endpoint validation.
    with session_scope() as session:
        cap = session.query(NodeCapability).filter_by(node_id="mesh-no-endpoint").one()
        cap.rpc_endpoint = None
    with pytest.raises(mesh.MeshError, match="rpc_endpoint"):
        mesh.add_cluster_member(
            cluster["id"],
            node_id="mesh-no-endpoint",
            role="worker",
            rpc_endpoint=None,
        )


def test_grant_credits_is_idempotent_and_balanced(isolated_db):
    first = mesh.grant_credits("user:alice", "100", idempotency_key="seed-1", note="seed")
    assert first["duplicate"] is False
    assert first["account"]["balance_available"] == "100.000000"
    assert sum(Decimal(line["amount"]) for line in first["lines"]) == Decimal("0")
    second = mesh.grant_credits("user:alice", "100", idempotency_key="seed-1", note="seed")
    assert second["duplicate"] is True
    assert second["account"]["balance_available"] == "100.000000"
    assert mesh.get_account("user:alice")["balance_available"] == "100.000000"


def test_reward_transaction_books_pending_rewards_and_fee_with_idempotency(isolated_db):
    mesh.grant_credits("user:requester", "1000", idempotency_key="req-fund")
    usages = [
        {
            "node_id": "node-a",
            "account_id": "user:alice",
            "prompt_tokens": 1000,
            "completion_tokens": 100,
            "active_parameters_b": 7.0,
            "layer_start": 0,
            "layer_end": 12,
            "total_layers": 26,
            "duration_ms": 1000,
            "average_power_w": 100.0,
            "power_source": "nvml",
        },
        {
            "node_id": "node-b",
            "account_id": "user:bob",
            "prompt_tokens": 1000,
            "completion_tokens": 100,
            "active_parameters_b": 7.0,
            "layer_start": 13,
            "layer_end": 25,
            "total_layers": 26,
            "duration_ms": 1000,
            "average_power_w": 150.0,
            "power_source": "rapl",
        },
    ]
    preview = mesh.preview_credit_transaction("user:requester", usages)
    assert preview["lines"]
    tx = mesh.apply_reward_transaction(
        "user:requester",
        usages,
        idempotency_key="req-1",
        enforce_balance=True,
    )
    assert tx["duplicate"] is False
    assert sum(Decimal(line["amount"]) for line in tx["lines"]) == Decimal("0")
    requester = mesh.get_account("user:requester")
    assert Decimal(requester["balance_available"]) < Decimal("1000")
    alice = mesh.get_account("user:alice")
    assert Decimal(alice["balance_pending"]) > 0
    assert Decimal(alice["lifetime_earned"]) > 0
    assert Decimal(mesh.get_account("platform:fees")["balance_available"]) > 0

    duplicate = mesh.apply_reward_transaction(
        "user:requester",
        usages,
        idempotency_key="req-1",
        enforce_balance=True,
    )
    assert duplicate["duplicate"] is True
    assert mesh.get_account("user:requester")["balance_available"] == requester["balance_available"]
    assert mesh.get_account("user:alice")["balance_pending"] == alice["balance_pending"]


def test_reward_transaction_insufficient_balance_raises_when_enforced(isolated_db):
    usages = [
        {
            "node_id": "node-a",
            "account_id": "user:alice",
            "prompt_tokens": 1000,
            "completion_tokens": 100,
            "active_parameters_b": 7.0,
        }
    ]
    with pytest.raises(mesh.InsufficientCreditsError):
        mesh.apply_reward_transaction(
            "user:empty",
            usages,
            idempotency_key="empty-1",
            enforce_balance=True,
        )
    # Shadow mode records the ledger but does not reject the request.
    shadow = mesh.apply_reward_transaction(
        "user:empty",
        usages,
        idempotency_key="empty-2",
        enforce_balance=False,
    )
    assert shadow["duplicate"] is False
    assert shadow["lines"]


def test_credit_holds_reserve_release_and_capture_idempotently(isolated_db):
    mesh.grant_credits("user:holder", "100", idempotency_key="hold-fund")
    first = mesh.hold_credits(
        "user:holder",
        "30",
        ref_type="mesh_request",
        ref_id="req-1",
        idempotency_key="hold-1",
    )
    assert first["duplicate"] is False
    assert first["hold"]["state"] == "held"
    assert first["account"]["balance_available"] == "70.000000"
    duplicate = mesh.hold_credits(
        "user:holder",
        "30",
        ref_type="mesh_request",
        ref_id="req-1",
        idempotency_key="hold-1",
    )
    assert duplicate["duplicate"] is True
    assert duplicate["account"]["balance_available"] == "70.000000"

    released = mesh.release_hold(first["hold"]["id"])
    assert released["hold"]["state"] == "released"
    assert released["account"]["balance_available"] == "100.000000"
    released_again = mesh.release_hold(first["hold"]["id"])
    assert released_again["duplicate"] is True
    assert released_again["account"]["balance_available"] == "100.000000"
    with pytest.raises(mesh.MeshError, match="released"):
        mesh.capture_hold(first["hold"]["id"])

    second = mesh.hold_credits(
        "user:holder",
        "20",
        ref_type="mesh_request",
        ref_id="req-2",
        idempotency_key="hold-2",
    )
    assert second["account"]["balance_available"] == "80.000000"
    captured = mesh.capture_hold(second["hold"]["id"])
    assert captured["hold"]["state"] == "captured"
    assert captured["account"]["balance_available"] == "80.000000"
    assert captured["account"]["lifetime_spent"] == "20.000000"
    assert sum(Decimal(line["amount"]) for line in captured["lines"]) == Decimal("0")
    captured_again = mesh.capture_hold(second["hold"]["id"])
    assert captured_again["duplicate"] is True
    with pytest.raises(mesh.MeshError, match="captured"):
        mesh.release_hold(second["hold"]["id"])
    with pytest.raises(mesh.InsufficientCreditsError):
        mesh.hold_credits(
            "user:holder",
            "1000",
            ref_type="mesh_request",
            ref_id="req-3",
            enforce_balance=True,
        )
    assert len(mesh.list_holds("user:holder")) == 2


def test_usage_event_never_fabricates_missing_measurements(isolated_db):
    event = mesh.record_usage_event(
        node_id="node-a",
        prompt_tokens=100,
        completion_tokens=10,
        active_parameters_b=7.0,
        layer_start=0,
        layer_end=12,
        total_layers=26,
        average_power_w=None,
        power_source="unknown",
        idempotency_key="usage-1",
    )
    assert event["useful_flops"] is not None
    assert event["average_power_w"] is None
    assert event["flops_per_watt"] is None
    assert event["efficiency_multiplier"] == 1.0
    duplicate = mesh.record_usage_event(
        node_id="node-a",
        prompt_tokens=100,
        completion_tokens=10,
        active_parameters_b=7.0,
        idempotency_key="usage-1",
    )
    assert duplicate["id"] == event["id"]


def test_mesh_http_api_plan_cluster_and_credits(monkeypatch):
    import uuid

    from backend.racon.api.app import create_app

    monkeypatch.setenv("RACON_MESH_ENABLED", "true")
    suffix = uuid.uuid4().hex[:8]
    owner = f"api-owner-{suffix}"
    head_id = f"api-node-head-{suffix}"
    worker_id = f"api-node-worker-{suffix}"
    requester = f"api-requester-{suffix}"
    contributor = f"api-contributor-{suffix}"
    _make_node(head_id, owner, ram_mb=4000.0)
    _make_node(worker_id, owner, ram_mb=6000.0)
    headers = {"X-RACON-TOKEN": "racon-local-dev-token"}
    app = create_app()
    with TestClient(app, headers=headers) as client:
        status = client.get("/api/v1/mesh/status")
        assert status.status_code == 200
        assert status.json()["enabled"] is True
        assert status.json()["credits"]["cash_out"] is False

        plan_resp = client.post(
            "/api/v1/mesh/plan",
            json={
                "total_layers": 26,
                "bytes_per_layer_mb": 20,
                "split_policy": "always",
                "head": {"node_id": "api-head", "memory_free_mb": 4000},
                "workers": [
                    {"node_id": "api-worker", "memory_free_mb": 6000, "compute_score": 2.0}
                ],
            },
        )
        assert plan_resp.status_code == 200
        assert plan_resp.json()["total_layers"] == 26

        created = client.post(
            "/api/v1/mesh/clusters",
            json={
                "owner_user_id": owner,
                "name": "API Mesh",
                "model_id": "api/model.gguf",
                "model_size_bytes": 26 * 20 * 1024 * 1024,
                "model_total_layers": 26,
            },
        )
        assert created.status_code == 200, created.text
        cluster_id = created.json()["id"]

        head_member = client.post(
            f"/api/v1/mesh/clusters/{cluster_id}/members",
            json={"node_id": head_id, "role": "head"},
        )
        assert head_member.status_code == 200, head_member.text
        worker_member = client.post(
            f"/api/v1/mesh/clusters/{cluster_id}/members",
            json={
                "node_id": worker_id,
                "role": "worker",
                "rpc_endpoint": "100.64.0.2:50052",
                "compute_score": 2.0,
            },
        )
        assert worker_member.status_code == 200, worker_member.text

        planned = client.post(
            f"/api/v1/mesh/clusters/{cluster_id}/plan",
            json={"split_policy": "always"},
        )
        assert planned.status_code == 200, planned.text
        session_id = planned.json()["id"]
        assert planned.json()["state"] == "planned"
        assert client.get(f"/api/v1/mesh/sessions/{session_id}").status_code == 200
        sessions_resp = client.get(f"/api/v1/mesh/clusters/{cluster_id}/sessions?owner_user_id={owner}")
        assert sessions_resp.status_code == 200
        assert sessions_resp.json()["sessions"][0]["id"] == session_id
        started_resp = client.post(f"/api/v1/mesh/sessions/{session_id}/start?owner_user_id={owner}")
        assert started_resp.status_code == 200, started_resp.text
        assert started_resp.json()["state"] == "running"
        stopped_resp = client.post(
            f"/api/v1/mesh/sessions/{session_id}/stop?owner_user_id={owner}",
            json={},
        )
        assert stopped_resp.status_code == 200, stopped_resp.text
        assert stopped_resp.json()["state"] == "stopped"
        assert client.post(f"/api/v1/mesh/sessions/{session_id}/cancel").json()["state"] == "stopped"

        granted = client.post(
            f"/api/v1/admin/mesh/credits/{requester}/grant",
            json={"amount": "1000", "idempotency_key": f"api-grant-{suffix}"},
        )
        assert granted.status_code == 200, granted.text
        tx = client.post(
            "/api/v1/admin/mesh/credits/transactions",
            json={
                "requester_account_id": requester,
                "idempotency_key": f"api-tx-{suffix}",
                "enforce_balance": True,
                "rank_usages": [
                    {
                        "node_id": worker_id,
                        "account_id": contributor,
                        "prompt_tokens": 1000,
                        "completion_tokens": 100,
                        "active_parameters_b": 7.0,
                        "layer_start": 0,
                        "layer_end": 12,
                        "total_layers": 26,
                        "duration_ms": 1000,
                        "average_power_w": 100.0,
                        "power_source": "nvml",
                    }
                ],
            },
        )
        assert tx.status_code == 200, tx.text
        assert tx.json()["duplicate"] is False
        account = client.get(f"/api/v1/mesh/credits/{contributor}")
        assert account.status_code == 200
        assert Decimal(account.json()["account"]["balance_pending"]) > 0


def test_mesh_http_credit_holds(monkeypatch):
    import uuid

    from backend.racon.api.app import create_app

    monkeypatch.setenv("RACON_MESH_ENABLED", "true")
    suffix = uuid.uuid4().hex[:8]
    account = f"hold-account-{suffix}"
    app = create_app()
    with TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"}) as client:
        grant = client.post(
            f"/api/v1/admin/mesh/credits/{account}/grant",
            json={"amount": "25", "idempotency_key": f"hold-grant-{suffix}"},
        )
        assert grant.status_code == 200, grant.text
        hold = client.post(
            f"/api/v1/mesh/credits/{account}/holds",
            json={
                "amount": "10",
                "ref_type": "mesh_request",
                "ref_id": "req-http",
                "idempotency_key": f"hold-http-{suffix}",
            },
        )
        assert hold.status_code == 200, hold.text
        hold_id = hold.json()["hold"]["id"]
        assert hold.json()["account"]["balance_available"] == "15.000000"
        conflict = client.post(f"/api/v1/mesh/credits/holds/{hold_id}/capture")
        assert conflict.status_code == 200
        second_capture = client.post(f"/api/v1/mesh/credits/holds/{hold_id}/capture")
        assert second_capture.status_code == 200
        assert second_capture.json()["duplicate"] is True
        listed = client.get(f"/api/v1/mesh/credits/{account}/holds")
        assert listed.status_code == 200
        assert listed.json()["holds"][0]["state"] == "captured"


def test_mesh_http_cluster_writes_gated_when_disabled(isolated_db, monkeypatch):
    from backend.racon.api.app import create_app

    monkeypatch.delenv("RACON_MESH_ENABLED", raising=False)
    app = create_app()
    with TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"}) as client:
        assert client.get("/api/v1/mesh/status").json()["enabled"] is False
        response = client.post(
            "/api/v1/mesh/clusters",
            json={"owner_user_id": "x", "name": "x", "model_id": "x"},
        )
        assert response.status_code == 503
        # Pure dry-run planner still works for UI previews.
        plan_resp = client.post(
            "/api/v1/mesh/plan",
            json={
                "total_layers": 10,
                "bytes_per_layer_mb": 20,
                "split_policy": "never",
                "head": {"node_id": "head", "memory_free_mb": 8000},
            },
        )
        assert plan_resp.status_code == 200
