"""Tests for linking enrolled workers to verified RACoN accounts."""
from __future__ import annotations

import asyncio
import hashlib
import time

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import inspect, text

from backend.racon.api import coordinator_state as cs
from backend.racon.api import routes_admin
from backend.racon.api.app import app
from backend.racon.network.account_identity import resolve_account_token
from protocols import (
    EnrollmentRequest,
    HardwareCapabilities,
    NodeRole,
    PROTOCOL_VERSION,
)
from protocols.crypto import (
    generate_keypair,
    public_key_to_hex,
    sign_message,
)
from racon.coordinator.registry import NodeRegistry

TOKEN = "racon-local-dev-token"
ACCOUNT_KEY = "rk_" + "A" * 43
ACCOUNT_USER_ID = "user-ada-0001"


def _create_account_tables(engine) -> None:
    with engine.begin() as conn:
        conn.execute(
            text(
                """
                CREATE TABLE IF NOT EXISTS web_chat_users (
                    id VARCHAR(36) PRIMARY KEY,
                    email VARCHAR(255) NOT NULL,
                    display_name VARCHAR(80) NOT NULL DEFAULT '',
                    avatar_url VARCHAR(512),
                    google_sub VARCHAR(255)
                )
                """
            )
        )
        conn.execute(
            text(
                """
                CREATE TABLE IF NOT EXISTS api_keys (
                    id VARCHAR(32) PRIMARY KEY,
                    name VARCHAR(128) NOT NULL,
                    prefix VARCHAR(16) NOT NULL,
                    key_hash VARCHAR(64) NOT NULL,
                    scopes VARCHAR(128) NOT NULL DEFAULT 'inference',
                    rate_limit_per_min INTEGER NOT NULL DEFAULT 60,
                    created_at TIMESTAMP,
                    last_used_at TIMESTAMP,
                    revoked_at TIMESTAMP,
                    user_id VARCHAR(36)
                )
                """
            )
        )
    columns = {column["name"] for column in inspect(engine).get_columns("api_keys")}
    if "user_id" not in columns:
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE api_keys ADD COLUMN user_id VARCHAR(36)"))
    with engine.begin() as conn:
        conn.execute(
            text(
                "INSERT OR IGNORE INTO web_chat_users "
                "(id, email, display_name, avatar_url, google_sub) "
                "VALUES (:id, :email, :name, :avatar, :sub)"
            ),
            {
                "id": ACCOUNT_USER_ID,
                "email": "ada@example.com",
                "name": "Ada Lovelace",
                "avatar": "https://lh3.googleusercontent.com/a/ada",
                "sub": "google-123",
            },
        )
        conn.execute(
            text(
                "INSERT OR IGNORE INTO api_keys "
                "(id, name, prefix, key_hash, scopes, rate_limit_per_min, created_at, user_id) "
                "VALUES (:id, :name, :prefix, :hash, 'inference', 60, CURRENT_TIMESTAMP, :user_id)"
            ),
            {
                "id": "key_owner_test",
                "name": "RACoN Desktop",
                "prefix": ACCOUNT_KEY[:12],
                "hash": hashlib.sha256(ACCOUNT_KEY.encode()).hexdigest(),
                "user_id": ACCOUNT_USER_ID,
            },
        )


def _caps() -> HardwareCapabilities:
    return HardwareCapabilities(
        cpu_name="Owner Test CPU",
        cpu_cores=8,
        ram_total_mb=16384.0,
        ram_available_mb=8192.0,
        runtimes=["llama_cpp"],
        os_name="Linux",
    )


def _signed_request(
    private, public_hex: str, node_id: str, account_token=None, timestamp=None
) -> EnrollmentRequest:
    request = EnrollmentRequest(
        node_id=node_id,
        public_key_hex=public_hex,
        invite_code="RCN-TEST-JOIN",
        role=NodeRole.CONTRIBUTOR,
        capabilities=_caps(),
        protocol_version=PROTOCOL_VERSION,
        timestamp=time.time() if timestamp is None else timestamp,
        account_token=account_token,
        signature="0" * 128,
    )
    request.signature = sign_message(private, request.payload_bytes())
    return request


def test_account_token_is_outside_signed_payload():
    private, public = generate_keypair()
    public_hex = public_key_to_hex(public)
    timestamp = time.time()
    plain = _signed_request(private, public_hex, "node-owner-test-1", timestamp=timestamp)
    with_token = _signed_request(
        private, public_hex, "node-owner-test-1", account_token=ACCOUNT_KEY, timestamp=timestamp
    )
    assert plain.payload_bytes() == with_token.payload_bytes()
    assert plain.signature == with_token.signature
    assert with_token.account_token == ACCOUNT_KEY


def test_resolve_account_token_links_verified_google_account(isolated_db):
    from backend.racon.storage import db as db_module

    _create_account_tables(db_module.get_engine())
    owner = resolve_account_token(ACCOUNT_KEY)
    assert owner == {
        "user_id": ACCOUNT_USER_ID,
        "email": "ada@example.com",
        "display_name": "Ada Lovelace",
        "avatar_url": "https://lh3.googleusercontent.com/a/ada",
        "provider": "google",
    }
    assert resolve_account_token("rk_" + "B" * 43) is None
    assert resolve_account_token("not-a-key") is None
    assert resolve_account_token("") is None
    assert resolve_account_token(None) is None

    with db_module.get_engine().begin() as conn:
        conn.execute(
            text("UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP WHERE id = 'key_owner_test'")
        )
    assert resolve_account_token(ACCOUNT_KEY) is None


def test_registry_owner_updates_and_persists_across_reenroll():
    coord_priv, coord_pub = generate_keypair()
    coordinator_hex = public_key_to_hex(coord_pub)
    registry = NodeRegistry(coordinator_public_key_hex=coordinator_hex)
    private, public = generate_keypair()
    public_hex = public_key_to_hex(public)
    owner = {
        "user_id": ACCOUNT_USER_ID,
        "email": "ada@example.com",
        "display_name": "Ada Lovelace",
        "avatar_url": "",
        "provider": "google",
    }
    request = _signed_request(private, public_hex, "node-owner-registry-1")
    response = registry.register_node(
        request, is_invite_valid=True, auto_approve=True, owner=owner
    )
    assert response.trust_state.value == "approved"
    record = registry.get_node(request.node_id)
    assert record.owner_user_id == ACCOUNT_USER_ID
    assert record.owner_email == "ada@example.com"
    assert record.owner_provider == "google"
    assert record.owner_linked_at

    # Re-enrolling without a token keeps the last verified owner.
    response = registry.register_node(
        _signed_request(private, public_hex, request.node_id),
        is_invite_valid=True,
        auto_approve=True,
    )
    assert response.status == "approved"
    record = registry.get_node(request.node_id)
    assert record.owner_email == "ada@example.com"

    # A different verified account replaces the owner.
    other = {
        "user_id": "user-grace-0002",
        "email": "grace@example.com",
        "display_name": "Grace Hopper",
        "avatar_url": "",
        "provider": "google",
    }
    registry.register_node(
        _signed_request(private, public_hex, request.node_id),
        is_invite_valid=True,
        auto_approve=True,
        owner=other,
    )
    record = registry.get_node(request.node_id)
    assert record.owner_user_id == "user-grace-0002"
    assert record.owner_email == "grace@example.com"


def test_enroll_links_owner_and_admin_api_exposes_it_but_public_map_does_not(monkeypatch):
    import os
    from pathlib import Path

    from backend.racon.storage import db as db_module

    db_module.close_db()
    db_module.init_db(Path(os.environ["RACON_DB_PATH"]))
    _create_account_tables(db_module.get_engine())
    cs.reset_coordinator_state()
    with TestClient(app, headers={"X-RACON-TOKEN": TOKEN}) as client:
        private, public = generate_keypair()
        public_hex = public_key_to_hex(public)
        node_id = "node-owner-route-1"
        request = _signed_request(
            private, public_hex, node_id, account_token=ACCOUNT_KEY
        )
        response = client.post("/enroll", json=request.model_dump())
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["trust_state"] == "approved"

        state = cs.get_coordinator_state()
        live = state.registry.get_node(node_id)
        assert live is not None
        assert live.owner_email == "ada@example.com"
        assert live.owner_provider == "google"

        admin_nodes = client.get("/api/v1/admin/nodes")
        assert admin_nodes.status_code == 200
        node = next(item for item in admin_nodes.json() if item["id"] == node_id)
        assert node["owner"]["email"] == "ada@example.com"
        assert node["owner"]["display_name"] == "Ada Lovelace"
        assert node["owner"]["provider"] == "google"

        async def fake_geo(hosts):
            return {
                host: {
                    "geo": {
                        "city": "Tokyo",
                        "region": "Tokyo",
                        "country": "Japan",
                        "latitude": 35.68,
                        "longitude": 139.69,
                    },
                    "status": "ok",
                }
                for host in hosts
            }

        monkeypatch.setattr(routes_admin, "geolocate_ips", fake_geo)
        admin_map = asyncio.run(
            routes_admin.build_world_map_payload(include_revoked=True, public=False)
        )
        admin_item = next(
            item
            for item in admin_map["nodes"]
            if item["owner"] and item["owner"]["email"] == "ada@example.com"
        )
        assert admin_item["owner"]["display_name"] == "Ada Lovelace"

        public_map = asyncio.run(
            routes_admin.build_world_map_payload(include_revoked=False, public=True)
        )
        for item in public_map["nodes"]:
            assert "owner" not in item
            assert "ada@example.com" not in str(item)

        # Persisted node row survives a registry restart and carries the owner.
        persisted = db_module.get_database().get_node(node_id)
        assert persisted["owner"]["email"] == "ada@example.com"
    cs.reset_coordinator_state()
