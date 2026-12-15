"""Tests for Google OAuth helpers in the RACoN web chat."""
import base64
import hashlib
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock
from urllib.parse import parse_qs, urlparse

CHAT_DIR = Path(__file__).resolve().parents[1] / "chat"
if str(CHAT_DIR) not in sys.path:
    sys.path.insert(0, str(CHAT_DIR))

import google_auth  # noqa: E402


class GoogleIdentityTests(unittest.TestCase):
    def test_clean_identity_normalizes_verified_profile(self):
        identity = google_auth.clean_identity(
            {
                "sub": " 1234567890 ",
                "email": "  Ada@Example.COM ",
                "email_verified": True,
                "name": "  Ada   Lovelace ",
                "picture": "https://lh3.googleusercontent.com/a/avatar",
            }
        )
        self.assertEqual(identity["sub"], "1234567890")
        self.assertEqual(identity["email"], "ada@example.com")
        self.assertEqual(identity["display_name"], "Ada Lovelace")
        self.assertEqual(
            identity["avatar_url"], "https://lh3.googleusercontent.com/a/avatar"
        )

    def test_clean_identity_requires_verified_email(self):
        with self.assertRaises(google_auth.GoogleAuthError) as ctx:
            google_auth.clean_identity(
                {"sub": "1", "email": "ada@example.com", "email_verified": False}
            )
        self.assertEqual(ctx.exception.code, "google_email_unverified")

    def test_clean_identity_rejects_bad_profiles(self):
        cases = [
            ({"email": "ada@example.com", "email_verified": True}, "google_invalid_profile"),
            ({"sub": "1", "email": "not-an-email", "email_verified": True}, "google_invalid_email"),
        ]
        for payload, code in cases:
            with self.assertRaises(google_auth.GoogleAuthError) as ctx:
                google_auth.clean_identity(payload)
            self.assertEqual(ctx.exception.code, code)

    def test_avatar_requires_https_and_name_falls_back_to_email(self):
        identity = google_auth.clean_identity(
            {
                "sub": "1",
                "email": "ada@example.com",
                "email_verified": "true",
                "picture": "http://insecure.example/a.png",
            }
        )
        self.assertEqual(identity["display_name"], "ada")
        self.assertEqual(identity["avatar_url"], "")


class GooglePkceAndUrlTests(unittest.TestCase):
    def test_pkce_challenge_matches_verifier(self):
        verifier, challenge = google_auth.new_pkce_pair()
        expected = (
            base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
            .rstrip(b"=")
            .decode("ascii")
        )
        self.assertEqual(challenge, expected)
        self.assertGreaterEqual(len(verifier), 43)

    def test_authorization_url_contains_required_params(self):
        fake = SimpleNamespace(
            google_client_id="client-123",
            google_client_secret="secret",
            google_redirect_uri="https://racon.metademic.org/chat/api/auth/google/callback",
        )
        with mock.patch.object(google_auth, "settings", fake):
            self.assertTrue(google_auth.configured())
            url = google_auth.authorization_url("state-abc", "challenge-xyz")
        parsed = urlparse(url)
        query = parse_qs(parsed.query)
        self.assertEqual(parsed.netloc, "accounts.google.com")
        self.assertEqual(query["client_id"], ["client-123"])
        self.assertEqual(query["response_type"], ["code"])
        self.assertEqual(query["state"], ["state-abc"])
        self.assertEqual(query["code_challenge"], ["challenge-xyz"])
        self.assertEqual(query["code_challenge_method"], ["S256"])
        self.assertEqual(query["scope"], ["openid email profile"])
        self.assertEqual(
            query["redirect_uri"],
            ["https://racon.metademic.org/chat/api/auth/google/callback"],
        )

    def test_not_configured_without_client_secret(self):
        fake = SimpleNamespace(
            google_client_id="client-123",
            google_client_secret="",
            google_redirect_uri="https://racon.metademic.org/chat/api/auth/google/callback",
        )
        with mock.patch.object(google_auth, "settings", fake):
            self.assertFalse(google_auth.configured())


class FakeResponse:
    def __init__(self, status_code, payload):
        self.status_code = status_code
        self._payload = payload

    def json(self):
        return self._payload


class FakeClient:
    def __init__(self, token_response, info_response):
        self.token_response = token_response
        self.info_response = info_response
        self.posts = []
        self.gets = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False

    async def post(self, url, data=None, headers=None):
        self.posts.append((url, data, headers))
        return self.token_response

    async def get(self, url, headers=None):
        self.gets.append((url, headers))
        return self.info_response


class GoogleExchangeTests(unittest.IsolatedAsyncioTestCase):
    async def test_fetch_identity_exchanges_code_and_reads_profile(self):
        client = FakeClient(
            FakeResponse(200, {"access_token": "token-1"}),
            FakeResponse(
                200,
                {
                    "sub": "42",
                    "email": "ada@example.com",
                    "email_verified": True,
                    "name": "Ada",
                    "picture": "https://example.com/a.png",
                },
            ),
        )
        fake = SimpleNamespace(
            google_client_id="client-123",
            google_client_secret="secret",
            google_redirect_uri="https://racon.metademic.org/chat/api/auth/google/callback",
        )
        with mock.patch.object(google_auth, "settings", fake), mock.patch.object(
            google_auth.httpx, "AsyncClient", lambda timeout=10.0: client
        ):
            identity = await google_auth.fetch_identity("auth-code", "verifier-1")
        self.assertEqual(identity["email"], "ada@example.com")
        self.assertEqual(client.posts[0][0], google_auth.GOOGLE_TOKEN_URL)
        self.assertEqual(client.posts[0][1]["code"], "auth-code")
        self.assertEqual(client.posts[0][1]["code_verifier"], "verifier-1")
        self.assertEqual(client.posts[0][1]["client_secret"], "secret")
        self.assertEqual(client.posts[0][1]["redirect_uri"], fake.google_redirect_uri)
        self.assertEqual(client.gets[0][1]["Authorization"], "Bearer token-1")

    async def test_token_failure_is_safe_error(self):
        client = FakeClient(FakeResponse(400, {"error": "invalid_grant"}), None)
        fake = SimpleNamespace(
            google_client_id="client-123",
            google_client_secret="secret",
            google_redirect_uri="https://racon.metademic.org/chat/api/auth/google/callback",
        )
        with mock.patch.object(google_auth, "settings", fake), mock.patch.object(
            google_auth.httpx, "AsyncClient", lambda timeout=10.0: client
        ):
            with self.assertRaises(google_auth.GoogleAuthError) as ctx:
                await google_auth.fetch_identity("bad-code", "verifier-1")
        self.assertEqual(ctx.exception.code, "google_token_failed")


if __name__ == "__main__":
    unittest.main()
