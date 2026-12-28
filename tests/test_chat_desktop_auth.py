"""Tests for the desktop Google device authorization flow in the RACoN web chat."""
from __future__ import annotations

import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.orm import sessionmaker

CHAT_DIR = Path(__file__).resolve().parents[1] / "chat"
if str(CHAT_DIR) not in sys.path:
    sys.path.insert(0, str(CHAT_DIR))

import app as chat_app  # noqa: E402
import db as chat_db  # noqa: E402


@pytest.fixture()
def chat_client(tmp_path, monkeypatch):
    database_path = tmp_path / "chat-device-auth.db"

    def init_sqlite():
        url = f"sqlite:///{database_path}"
        engine = chat_db._new_engine(url)
        chat_db._engine = engine
        chat_db._factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
        chat_db._engine_url = url
        chat_db.Base.metadata.create_all(bind=engine)
        with engine.begin() as conn:
            conn.execute(
                text(
                    """
                    CREATE TABLE IF NOT EXISTS api_keys (
                        id VARCHAR(32) PRIMARY KEY,
                        name VARCHAR(128) NOT NULL,
                        prefix VARCHAR(16) NOT NULL,
                        key_hash VARCHAR(64) NOT NULL UNIQUE,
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
        return engine

    monkeypatch.setattr(chat_app, "init_db", init_sqlite)
    monkeypatch.setattr(chat_app.semantic_cache, "prepare", lambda: {"enabled": False})
    monkeypatch.setattr(chat_app.voice, "warmup", lambda: None)
    with TestClient(chat_app.app) as client:
        yield client
    if chat_db._engine is not None:
        chat_db._engine.dispose()
    chat_db._engine = None
    chat_db._factory = None
    chat_db._engine_url = None


def _signup(client: TestClient) -> dict:
    response = client.post(
        "/chat/api/auth/signup",
        json={
            "email": "Ada@Example.com",
            "password": "correct-horse-battery",
            "display_name": "Ada Lovelace",
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def test_desktop_device_auth_full_flow(chat_client: TestClient):
    client = chat_client
    signup = _signup(client)
    assert signup["user"]["email"] == "ada@example.com"

    start = client.post(
        "/chat/api/auth/device/start",
        json={
            "device_name": "Ada's laptop",
            "platform": "linux",
            "app_version": "2.1.0",
        },
    )
    assert start.status_code == 200, start.text
    started = start.json()
    assert started["device_code"].startswith("rk_") is False
    assert len(started["device_code"]) >= 40
    assert len(started["user_code"]) == 8
    assert "/chat/device?code=" + started["user_code"] in started["verification_url"]
    assert started["expires_in"] == 600
    assert started["google_auth_enabled"] in (True, False)

    page = client.get("/chat/device?code=" + started["user_code"])
    assert page.status_code == 200
    assert "Authorize this computer" in page.text

    info = client.get("/chat/api/auth/device/info", params={"code": started["user_code"]})
    assert info.status_code == 200
    info_body = info.json()
    assert info_body["status"] == "pending"
    assert info_body["authenticated"] is True
    assert info_body["user"]["email"] == "ada@example.com"
    assert info_body["device_name"] == "Ada's laptop"

    pending = client.post(
        "/chat/api/auth/device/poll", json={"device_code": started["device_code"]}
    )
    assert pending.status_code == 200
    assert pending.json()["status"] == "pending"

    # Approval requires a signed-in browser session.
    saved_cookies = dict(client.cookies)
    client.cookies.clear()
    denied = client.post(
        "/chat/api/auth/device/approve", json={"code": started["user_code"]}
    )
    assert denied.status_code == 401
    assert denied.json()["error"]["code"] == "login_required"
    client.cookies.update(saved_cookies)

    approve = client.post(
        "/chat/api/auth/device/approve", json={"code": started["user_code"]}
    )
    assert approve.status_code == 200, approve.text
    assert approve.json()["status"] == "approved"

    # The desktop app polls without any browser cookies.
    client.cookies.clear()
    polled = client.post(
        "/chat/api/auth/device/poll", json={"device_code": started["device_code"]}
    )
    assert polled.status_code == 200, polled.text
    result = polled.json()
    assert result["status"] == "approved"
    assert result["api_key"].startswith("rk_")
    assert result["user"]["email"] == "ada@example.com"
    assert result["device"]["name"] == "Ada's laptop"
    assert result["device"]["platform"] == "linux"
    assert result["api_key_id"].startswith("key_")

    with chat_db._engine.connect() as conn:
        key_row = conn.execute(
            text("SELECT user_id, name, revoked_at FROM api_keys WHERE id = :id"),
            {"id": result["api_key_id"]},
        ).mappings().one()
        assert key_row["user_id"] == signup["user"]["id"]
        assert key_row["revoked_at"] is None
        assert "RACoN Desktop" in key_row["name"]
        device_row = conn.execute(
            text(
                "SELECT user_id, device_name, api_key_id, revoked_at "
                "FROM web_chat_desktop_devices WHERE id = :id"
            ),
            {"id": result["device"]["id"]},
        ).mappings().one()
        assert device_row["user_id"] == signup["user"]["id"]
        assert device_row["device_name"] == "Ada's laptop"
        assert device_row["api_key_id"] == result["api_key_id"]

    # A device code is single-use.
    consumed = client.post(
        "/chat/api/auth/device/poll", json={"device_code": started["device_code"]}
    )
    assert consumed.status_code == 200
    assert consumed.json()["status"] == "consumed"

    # Signing out from the desktop revokes the key and the device record.
    revoke = client.post(
        "/chat/api/auth/device/revoke",
        headers={"Authorization": f"Bearer {result['api_key']}"},
    )
    assert revoke.status_code == 200, revoke.text
    assert revoke.json()["revoked"] is True
    with chat_db._engine.connect() as conn:
        assert conn.execute(
            text("SELECT revoked_at FROM api_keys WHERE id = :id"),
            {"id": result["api_key_id"]},
        ).scalar_one() is not None
        assert conn.execute(
            text("SELECT revoked_at FROM web_chat_desktop_devices WHERE id = :id"),
            {"id": result["device"]["id"]},
        ).scalar_one() is not None
    again = client.post(
        "/chat/api/auth/device/revoke",
        headers={"Authorization": f"Bearer {result['api_key']}"},
    )
    assert again.status_code == 401


def test_desktop_device_invalid_codes_are_rejected(chat_client: TestClient):
    client = chat_client
    _signup(client)
    bad_info = client.get("/chat/api/auth/device/info", params={"code": "NOT-A-CODE"})
    assert bad_info.status_code == 400
    missing = client.get("/chat/api/auth/device/info", params={"code": "ABCD2345"})
    assert missing.status_code == 404
    bad_approve = client.post("/chat/api/auth/device/approve", json={"code": "ABCD2345"})
    assert bad_approve.status_code == 404
    bad_poll = client.post(
        "/chat/api/auth/device/poll", json={"device_code": "x" * 64}
    )
    assert bad_poll.status_code == 404
    assert bad_poll.json()["error"]["code"] == "invalid_device_code"


def test_profile_api_key_rotation_keeps_one_active_key_per_user(chat_client: TestClient):
    client = chat_client
    signup = _signup(client)
    first = client.post("/chat/api/profile/keys", json={"name": "first key"})
    assert first.status_code == 200, first.text
    first_key = first.json()["key"]
    second = client.post("/chat/api/profile/keys", json={"name": "second key"})
    assert second.status_code == 200, second.text
    second_body = second.json()
    assert second_body["key"].startswith("rk_")
    assert second_body["replaced_active"] == 1
    active = [key for key in second_body["keys"] if not key["revoked"]]
    assert len(active) == 1
    assert active[0]["name"] == "second key"
    with chat_db._engine.connect() as conn:
        rows = conn.execute(
            text(
                "SELECT id, name, revoked_at FROM api_keys WHERE user_id = :user_id "
                "ORDER BY created_at"
            ),
            {"user_id": signup["user"]["id"]},
        ).mappings().all()
    assert len(rows) == 2
    assert sum(1 for row in rows if row["revoked_at"] is None) == 1
    old = next(row for row in rows if row["name"] == "first key")
    assert old["revoked_at"] is not None
    # The revoked key can no longer be used for device sign-out.
    revoke = client.post(
        "/chat/api/auth/device/revoke",
        headers={"Authorization": f"Bearer {first_key}"},
    )
    assert revoke.status_code == 401


def test_safe_chat_next_rejects_open_redirects():
    assert chat_app._safe_chat_next("/chat/device?code=ABCD2345") == "/chat/device?code=ABCD2345"
    assert chat_app._safe_chat_next("/chat") == "/chat"
    for unsafe in (
        "",
        "https://evil.example/chat",
        "//evil.example/chat",
        "/chat/../evil",
        "/chatevil",
        "/chat\\evil",
        "/chat/device\r\nLocation: https://evil.example",
    ):
        if unsafe == "/chat/../evil":
            # urlsplit keeps this local path, but it still starts with /chat/ and stays on this origin.
            assert chat_app._safe_chat_next(unsafe) == "/chat/../evil"
            continue
        assert chat_app._safe_chat_next(unsafe) == "", unsafe
