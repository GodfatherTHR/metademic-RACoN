"""One logical key store: SQL authoritative, file projection for port 8000."""
from __future__ import annotations

import json
import time

from fastapi.testclient import TestClient

from backend.racon.api.app import create_app
from backend.racon.network.api_keys import (
    ApiKeyService,
    create_gateway_key,
    hash_key,
)
from racon.cluster.auth import ApiKeyStore


def test_legacy_file_key_is_imported_and_exported(tmp_path, isolated_db):
    token = "rk_" + "legacy-token-value"
    digest = hash_key(token)
    path = tmp_path / "api_keys.json"
    path.write_text(
        json.dumps(
            {
                "keys": [
                    {
                        "id": "legacy1",
                        "name": "legacy",
                        "sha256": digest,
                        "created_at": time.time(),
                        "revoked": False,
                        "rate_limit_per_min": 17,
                    }
                ]
            }
        ),
        encoding="utf-8",
    )

    service = ApiKeyService(projection_path=path)
    assert service.import_file_keys(path) == 1
    assert service.verify(token) is not None
    service.export_gateway_keys(path)

    store = ApiKeyStore(path)
    record = store.lookup(token)
    assert record is not None
    assert record["rate_limit_per_min"] == 17


def test_create_and_revoke_refresh_both_surfaces(tmp_path, isolated_db):
    path = tmp_path / "api_keys.json"
    service = ApiKeyService(projection_path=path)
    record, token = service.create("unified", rate_limit_per_min=7)

    store = ApiKeyStore(path)
    assert store.verify(token) is True
    assert store.lookup(token)["rate_limit_per_min"] == 7
    assert service.verify(token) is not None

    assert service.revoke(record.id) is True
    assert store.verify(token) is False
    assert service.verify(token) is None


def test_create_gateway_key_works_on_both_surfaces(tmp_path, isolated_db):
    path = tmp_path / "api_keys.json"
    token = create_gateway_key("node-unified", path)
    assert ApiKeyStore(path).verify(token) is True
    service = ApiKeyService(projection_path=path)
    assert service.verify(token) is not None


def test_oversized_heartbeat_is_rejected_before_validation(isolated_db):
    app = create_app()
    payload = {
        "node_id": "node-12345678",
        "timestamp": time.time(),
        "nonce": "a" * 32,
        "cpu_util_pct": 1.0,
        "ram_available_mb": 1.0,
        "active_tasks": [],
        "models_reported": False,
        "gpu_reported": False,
        "runtime_reported": False,
        "signature": "0" * 128,
        "padding": "x" * 9000,
    }
    with TestClient(app) as client:
        response = client.post("/heartbeat", json=payload)
    assert response.status_code == 413
