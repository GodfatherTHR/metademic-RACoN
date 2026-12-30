"""Tests for authenticated web-chat thread sharing."""
from __future__ import annotations

import sys
import uuid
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
def make_chat_client(tmp_path, monkeypatch):
    database_path = tmp_path / "chat-sharing.db"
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
    monkeypatch.setattr(chat_app, "init_db", lambda: engine)
    monkeypatch.setattr(chat_app.semantic_cache, "prepare", lambda: {"enabled": False})
    monkeypatch.setattr(chat_app.voice, "warmup", lambda: None)

    clients: list[TestClient] = []

    def make() -> TestClient:
        client = TestClient(chat_app.app)
        client.__enter__()
        clients.append(client)
        return client

    try:
        yield make
    finally:
        for client in reversed(clients):
            try:
                client.__exit__(None, None, None)
            except Exception:
                pass
        if chat_db._engine is not None:
            chat_db._engine.dispose()
        chat_db._engine = None
        chat_db._factory = None
        chat_db._engine_url = None


def _signup(client: TestClient, email: str, display_name: str) -> dict:
    response = client.post(
        "/chat/api/auth/signup",
        json={
            "email": email,
            "password": "correct-horse-battery",
            "display_name": display_name,
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


def _conversation(client: TestClient, title: str = "Shared thread") -> dict:
    response = client.post("/chat/api/conversations", json={"title": title})
    assert response.status_code == 200, response.text
    return response.json()["conversation"]


def _messages(conversation_id: str) -> None:
    with chat_db.session_scope() as db:
        db.add(
            chat_db.WebChatMessage(
                id=str(uuid.uuid4()),
                conversation_id=conversation_id,
                role="user",
                content="How do I share a chat?",
                source="user",
            )
        )
        db.add(
            chat_db.WebChatMessage(
                id=str(uuid.uuid4()),
                conversation_id=conversation_id,
                role="assistant",
                content="Use the Share button and send the link.",
                source="server",
                model="test-model",
            )
        )


def _token(share: dict) -> str:
    marker = "/chat/shared/"
    assert marker in share["url"]
    return share["url"].split(marker, 1)[1]


def test_guest_cannot_share_threads(make_chat_client):
    guest = make_chat_client()
    conversation = _conversation(guest)
    response = guest.post(f"/chat/api/conversations/{conversation['id']}/share", json={})
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "login_required"


def test_authenticated_share_view_copy_and_owner_isolation(make_chat_client):
    alice = make_chat_client()
    _signup(alice, "alice@example.com", "Alice")
    conversation = _conversation(alice, "Alice's shared thread")
    _messages(conversation["id"])

    created = alice.post(f"/chat/api/conversations/{conversation['id']}/share", json={})
    assert created.status_code == 200, created.text
    share = created.json()["share"]
    token = _token(share)
    assert share["recipient_email"] is None
    assert share["url"].endswith(f"/chat/shared/{token}")

    # Page route serves the chat UI; API still requires a signed-in viewer.
    page = alice.get(f"/chat/shared/{token}")
    assert page.status_code == 200
    assert 'id="share-modal"' in page.text

    anonymous = make_chat_client()
    denied = anonymous.get(f"/chat/api/shared/{token}")
    assert denied.status_code == 401
    assert denied.json()["error"]["code"] == "login_required"

    bob = make_chat_client()
    _signup(bob, "bob@example.com", "Bob")
    viewed = bob.get(f"/chat/api/shared/{token}")
    assert viewed.status_code == 200, viewed.text
    body = viewed.json()
    assert body["share"]["shared_by"] == "Alice"
    assert body["share"]["title"] == "Alice's shared thread"
    assert body["viewer_is_owner"] is False
    assert [item["content"] for item in body["messages"]] == [
        "How do I share a chat?",
        "Use the Share button and send the link.",
    ]

    # A recipient cannot use the owner endpoints or open the original thread directly.
    blocked = bob.get(f"/chat/api/conversations/{conversation['id']}/messages")
    assert blocked.status_code == 404
    blocked_share = bob.post(
        f"/chat/api/conversations/{conversation['id']}/share", json={}
    )
    assert blocked_share.status_code == 404

    # The authenticated recipient can save a private copy into their own chats.
    copied = bob.post(f"/chat/api/shared/{token}/copy")
    assert copied.status_code == 200, copied.text
    copy = copied.json()
    assert copy["messages_copied"] == 2
    copy_id = copy["conversation"]["id"]
    own = bob.get(f"/chat/api/conversations/{copy_id}/messages")
    assert own.status_code == 200
    assert len(own.json()["messages"]) == 2

    # Owner can view their own share link and sees the owner flag.
    owner_view = alice.get(f"/chat/api/shared/{token}")
    assert owner_view.status_code == 200
    assert owner_view.json()["viewer_is_owner"] is True


def test_recipient_email_restriction_rotate_and_revoke(make_chat_client):
    alice = make_chat_client()
    _signup(alice, "alice@example.com", "Alice")
    conversation = _conversation(alice, "Private share")
    _messages(conversation["id"])

    first = alice.post(f"/chat/api/conversations/{conversation['id']}/share", json={})
    first_token = _token(first.json()["share"])

    restricted = alice.post(
        f"/chat/api/conversations/{conversation['id']}/share",
        json={"recipient_email": "Bob@Example.com"},
    )
    assert restricted.status_code == 200, restricted.text
    share = restricted.json()["share"]
    assert share["recipient_email"] == "bob@example.com"
    token = _token(share)
    assert token != first_token

    # Changing the recipient rotates the link, invalidating the previous one.
    old = alice.get(f"/chat/api/shared/{first_token}")
    assert old.status_code == 404

    bob = make_chat_client()
    _signup(bob, "bob@example.com", "Bob")
    assert bob.get(f"/chat/api/shared/{token}").status_code == 200
    carol = make_chat_client()
    _signup(carol, "carol@example.com", "Carol")
    wrong = carol.get(f"/chat/api/shared/{token}")
    assert wrong.status_code == 403
    assert wrong.json()["error"]["code"] == "not_recipient"
    assert carol.post(f"/chat/api/shared/{token}/copy").status_code == 403

    invalid = alice.post(
        f"/chat/api/conversations/{conversation['id']}/share",
        json={"recipient_email": "not-an-email"},
    )
    assert invalid.status_code == 400
    assert invalid.json()["error"]["code"] == "invalid_email"

    rotated = alice.post(
        f"/chat/api/conversations/{conversation['id']}/share",
        json={"recipient_email": "bob@example.com", "rotate": True},
    )
    assert rotated.status_code == 200
    rotated_token = _token(rotated.json()["share"])
    assert rotated_token != token
    assert bob.get(f"/chat/api/shared/{token}").status_code == 404
    assert bob.get(f"/chat/api/shared/{rotated_token}").status_code == 200

    fetched = alice.get(f"/chat/api/conversations/{conversation['id']}/share")
    assert fetched.status_code == 200
    assert fetched.json()["share"]["url"].endswith(rotated_token)
    assert fetched.json()["share"]["view_count"] >= 1

    revoked = alice.delete(f"/chat/api/conversations/{conversation['id']}/share")
    assert revoked.status_code == 200
    assert revoked.json()["removed"] is True
    assert bob.get(f"/chat/api/shared/{rotated_token}").status_code == 404
    after = alice.get(f"/chat/api/conversations/{conversation['id']}/share")
    assert after.status_code == 200
    assert after.json()["share"] is None
