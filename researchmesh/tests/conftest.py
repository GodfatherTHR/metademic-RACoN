from __future__ import annotations

import os
import sys
import time
from dataclasses import dataclass
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
os.environ.setdefault("RESEARCHMESH_DATA_DIR", str(ROOT / ".pytest_cache" / "researchmesh"))

from protocols.crypto import generate_keypair, public_key_to_hex, sign_message
from researchmesh.config import Settings
from researchmesh.protocol import NodeCapabilities, WorkerEnrollRequest, WorkerHeartbeat
from researchmesh.server.app import create_app


@dataclass
class Provider:
    node_id: str
    token: str
    public_hex: str
    private_key: object
    coordinator_public: str
    headers: dict

    def heartbeat_headers(self) -> dict:
        return {"Authorization": f"Bearer {self.token}"}


@pytest.fixture
def server_settings(tmp_path: Path) -> Settings:
    return Settings(
        data_dir=tmp_path / "data",
        invite_code="test-invite",
        auto_approve_workers=True,
        heartbeat_timeout_s=60,
        maintenance_interval_s=3600,
        initial_admin_credits=1000.0,
        max_artifact_bytes=16 * 1024 * 1024,
    )


@pytest.fixture
def application(server_settings: Settings):
    return create_app(server_settings)


@pytest.fixture
def client(application):
    with TestClient(application, raise_server_exceptions=False) as test_client:
        yield test_client


@pytest.fixture
def admin_headers(application) -> dict:
    token = application.state.runtime.bootstrap_admin_key
    assert token
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture
def enroll_provider(client, application):
    def _enroll(
        name: str = "test-provider",
        allow_network: bool = True,
        capabilities: dict | None = None,
        invite: str = "test-invite",
    ) -> Provider:
        private, _public = generate_keypair()
        public_hex = public_key_to_hex(private.public_key())
        caps = capabilities or {
            "cpu_name": "Test CPU",
            "cpu_cores": 8,
            "ram_total_mb": 32000,
            "ram_available_mb": 30000,
            "gpu_name": "",
            "gpu_count": 0,
            "gpu_vram_mb": 0,
            "os_name": "TestOS",
            "docker_version": "28.0",
            "docker_available": True,
            "gpu_docker": False,
            "disk_free_mb": 100000,
        }
        request = WorkerEnrollRequest(
            node_name=name,
            public_key_hex=public_hex,
            invite_code=invite,
            capabilities=NodeCapabilities(**caps),
            allow_network=allow_network,
            max_concurrent_tasks=1,
            signature="0" * 128,
        )
        request.signature = sign_message(private, request.payload_bytes())
        response = client.post("/worker/v1/enroll", json=request.model_dump(mode="json"))
        assert response.status_code == 200, response.text
        payload = response.json()
        provider = Provider(
            node_id=payload["node_id"],
            token=payload["node_token"],
            public_hex=public_hex,
            private_key=private,
            coordinator_public=payload["coordinator_public_key"],
            headers={"Authorization": f"Bearer {payload['node_token']}"},
        )
        heartbeat = WorkerHeartbeat(
            node_id=provider.node_id,
            timestamp=time.time(),
            nonce="a" * 16,
            cpu_util_pct=5.0,
            ram_available_mb=30000.0,
            gpu_util_pct=None,
            active_task_id=None,
            signature="0" * 128,
        )
        heartbeat.signature = sign_message(private, heartbeat.payload_bytes())
        response = client.post(
            "/worker/v1/heartbeat",
            json=heartbeat.model_dump(mode="json"),
            headers=provider.headers,
        )
        assert response.status_code == 200, response.text
        return provider

    return _enroll
