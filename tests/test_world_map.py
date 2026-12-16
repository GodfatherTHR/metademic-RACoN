"""Tests for the admin worker world-map endpoint and IP geolocation helper."""
from __future__ import annotations

import asyncio
import json
import re


def test_geoip_filters_non_public_and_invalid_addresses():
    from backend.racon.network.geoip import geolocate_ips

    result = asyncio.run(
        geolocate_ips(["127.0.0.1", "10.0.0.8", "192.168.1.5", "not-an-ip", ""])
    )
    assert result["127.0.0.1"] == {"geo": None, "status": "private"}
    assert result["10.0.0.8"] == {"geo": None, "status": "private"}
    assert result["192.168.1.5"] == {"geo": None, "status": "private"}
    assert result["not-an-ip"] == {"geo": None, "status": "invalid"}
    assert "" not in result


def test_geoip_normalise_validates_coordinates():
    from backend.racon.network.geoip import _normalise

    geo = _normalise(23.7104, 90.4074, city="Dhaka", country="Bangladesh", country_code="bd", provider="test")
    assert geo["latitude"] == 23.7104
    assert geo["longitude"] == 90.4074
    assert geo["country_code"] == "BD"
    assert _normalise(200, 90) is None
    assert _normalise("nope", 90) is None
    assert _normalise(0, 0) is None


def test_world_map_uses_encrypted_labels_and_never_exposes_hosts(monkeypatch):
    from fastapi.testclient import TestClient

    from backend.racon.api import routes_admin
    from backend.racon.api.app import app

    nodes = [
        {
            "id": "node-afa51a3001a0",
            "name": "win32 10.0.26340 · node-afa51a3",
            "is_local": False,
            "online": True,
            "trust_state": "approved",
            "status": "available",
            "role": "contributor",
            "host": "103.38.55.226",
            "os": "win32",
            "models": ["qwen2.5:0.5b"],
            "active_tasks": [],
            "last_heartbeat": "2026-12-16T00:00:00+00:00",
            "heartbeat_age_s": 2.1,
        },
        {
            "id": "node-offline-abcdef",
            "name": "secret-linux-worker",
            "is_local": False,
            "online": False,
            "trust_state": "approved",
            "status": "offline",
            "role": "contributor",
            "host": "2603:8000:be00:e99b:fda2:5e03:9efe:74eb",
            "os": "linux",
            "models": [],
            "active_tasks": [],
            "last_heartbeat": "2026-12-15T20:00:00+00:00",
            "heartbeat_age_s": 900.0,
        },
        {
            "id": "node-local",
            "name": "Local Node",
            "is_local": True,
            "online": True,
            "trust_state": "approved",
            "status": "available",
            "role": "head",
            "host": "127.0.0.1",
            "os": "linux",
            "models": [],
            "active_tasks": [],
        },
    ]

    async def fake_geo(hosts):
        result = {}
        for host in hosts:
            if host == "103.38.55.226":
                result[host] = {
                    "geo": {
                        "latitude": 23.7104,
                        "longitude": 90.4074,
                        "city": "Dhaka",
                        "region": "Dhaka Division",
                        "country": "Bangladesh",
                        "country_code": "BD",
                        "provider": "test",
                    },
                    "status": "located",
                }
            else:
                result[host] = {"geo": None, "status": "unresolved"}
        return result

    monkeypatch.setattr(routes_admin, "_merge_nodes", lambda: nodes)
    monkeypatch.setattr(routes_admin, "geolocate_ips", fake_geo)

    with TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"}) as client:
        response = client.get("/api/v1/admin/world-map")
        geo_response = client.get("/admin/world-geo.json")
        admin_response = client.get("/admin")

    assert response.status_code == 200
    data = response.json()
    assert len(data["nodes"]) == 2  # local coordinator node excluded
    labels = [item["worker_label"] for item in data["nodes"]]
    assert all(re.fullmatch(r"[0-9a-f]{8}", label) for label in labels)
    assert len(set(labels)) == 2
    assert data["summary"]["total"] == 2
    assert data["summary"]["online"] == 1
    assert data["summary"]["offline"] == 1
    assert data["summary"]["located"] == 1
    assert data["summary"]["unlocated"] == 1

    located = next(item for item in data["nodes"] if item["geo"])
    assert located["geo"]["city"] == "Dhaka"
    assert located["online"] is True
    assert located["connected_before"] is True
    offline = next(item for item in data["nodes"] if not item["geo"])
    assert offline["online"] is False
    assert offline["connected_before"] is True

    blob = json.dumps(data)
    for secret in ("103.38.55.226", "2603:8000", "node-afa51a3001a0", "secret-linux-worker", "win32 10.0.26340"):
        assert secret not in blob

    assert geo_response.status_code == 200
    assert len(geo_response.json()["land"]) > 1000
    assert admin_response.status_code == 200
    assert "Worker world geometry" in admin_response.text


def test_public_world_map_is_unauthenticated_trimmed_and_omits_revoked(monkeypatch):
    from fastapi.testclient import TestClient

    from backend.racon.api import routes_admin
    from backend.racon.api.app import app

    nodes = [
        {
            "id": "node-public-online",
            "name": "secret-online-host",
            "is_local": False,
            "online": True,
            "trust_state": "approved",
            "status": "available",
            "role": "contributor",
            "host": "103.38.55.226",
            "os": "linux",
            "models": ["qwen2.5:0.5b"],
            "active_tasks": [],
            "last_heartbeat": "2026-12-16T00:00:00+00:00",
            "heartbeat_age_s": 1.2,
        },
        {
            "id": "node-public-offline",
            "name": "secret-offline-host",
            "is_local": False,
            "online": False,
            "trust_state": "approved",
            "status": "offline",
            "role": "contributor",
            "host": "2606:4700:4700::1111",
            "os": "windows",
            "models": [],
            "active_tasks": [],
            "last_heartbeat": "2026-12-15T10:00:00+00:00",
            "heartbeat_age_s": 300.0,
        },
        {
            "id": "node-public-revoked",
            "name": "secret-revoked-host",
            "is_local": False,
            "online": False,
            "trust_state": "revoked",
            "status": "offline",
            "role": "contributor",
            "host": "103.38.55.226",
            "os": "linux",
            "models": [],
            "active_tasks": [],
            "last_heartbeat": "2026-12-10T10:00:00+00:00",
            "heartbeat_age_s": 9999.0,
        },
        {
            "id": "node-local",
            "name": "Local Node",
            "is_local": True,
            "online": True,
            "trust_state": "approved",
            "status": "available",
            "host": "127.0.0.1",
            "os": "linux",
            "models": [],
            "active_tasks": [],
        },
    ]

    async def fake_geo(hosts):
        return {
            "103.38.55.226": {
                "geo": {
                    "latitude": 23.7104,
                    "longitude": 90.4074,
                    "city": "Dhaka",
                    "region": "Dhaka Division",
                    "country": "Bangladesh",
                    "country_code": "BD",
                    "provider": "test",
                },
                "status": "located",
            },
            "2606:4700:4700::1111": {
                "geo": {
                    "latitude": 37.7621,
                    "longitude": -122.3971,
                    "city": "San Francisco",
                    "region": "California",
                    "country": "United States",
                    "country_code": "US",
                    "provider": "test",
                },
                "status": "located",
            },
        }

    monkeypatch.setattr(routes_admin, "_merge_nodes", lambda: nodes)
    monkeypatch.setattr(routes_admin, "geolocate_ips", fake_geo)

    with TestClient(app) as anonymous:
        public_response = anonymous.get("/api/v1/public/world-map")
        admin_denied = anonymous.get("/api/v1/admin/world-map")

    assert public_response.status_code == 200
    assert "no-store" in public_response.headers.get("cache-control", "")
    data = public_response.json()
    assert data["summary"]["total"] == 2  # local + revoked omitted publicly
    assert data["summary"]["online"] == 1
    assert data["summary"]["offline"] == 1
    labels = {item["worker_label"] for item in data["nodes"]}
    assert len(labels) == 2
    assert all(re.fullmatch(r"[0-9a-f]{8}", label) for label in labels)
    allowed_fields = {"worker_label", "online", "connected_before", "trust_state", "status", "geo", "geo_status"}
    assert all(set(item) == allowed_fields for item in data["nodes"])
    blob = json.dumps(data)
    for secret in (
        "103.38.55.226",
        "2606:4700",
        "node-public",
        "secret-online-host",
        "secret-offline-host",
        "secret-revoked-host",
        "localhost",
    ):
        assert secret not in blob
    assert admin_denied.status_code == 401
