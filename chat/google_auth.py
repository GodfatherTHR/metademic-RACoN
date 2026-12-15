"""Google OAuth 2.0 helpers for the RACoN web chat.

Authorization Code flow with PKCE. Profile data is fetched from Google's userinfo
endpoint over TLS using the access token returned by the token exchange; no JWT
verification dependency is needed.
"""
from __future__ import annotations

import base64
import hashlib
import secrets
from typing import Any

import httpx

from config import settings
from security import normalise_email, validate_email

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
GOOGLE_USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo"
GOOGLE_SCOPE = "openid email profile"
STATE_COOKIE = "racon_oauth_state"
STATE_TTL_SECONDS = 600


class GoogleAuthError(Exception):
    """A safe, user-facing Google sign-in failure."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def configured() -> bool:
    return bool(
        settings.google_client_id
        and settings.google_client_secret
        and settings.google_redirect_uri
    )


def new_pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(64)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
        .rstrip(b"=")
        .decode("ascii")
    )
    return verifier, challenge


def authorization_url(state: str, code_challenge: str) -> str:
    params = {
        "client_id": settings.google_client_id,
        "redirect_uri": settings.google_redirect_uri,
        "response_type": "code",
        "scope": GOOGLE_SCOPE,
        "state": state,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
        "access_type": "online",
        "prompt": "select_account",
    }
    return f"{GOOGLE_AUTH_URL}?{httpx.QueryParams(params)}"


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in ("1", "true", "yes")


def clean_identity(info: dict[str, Any]) -> dict[str, str]:
    sub = str(info.get("sub") or "").strip()
    if not sub:
        raise GoogleAuthError(
            "google_invalid_profile", "Google did not return an account id."
        )
    if not _truthy(info.get("email_verified", False)):
        raise GoogleAuthError(
            "google_email_unverified",
            "Google did not verify that email address.",
        )
    email = normalise_email(str(info.get("email") or ""))
    if not validate_email(email):
        raise GoogleAuthError(
            "google_invalid_email",
            "Google did not return a valid email address.",
        )
    display_name = " ".join(str(info.get("name") or "").split())[:80]
    if not display_name:
        display_name = email.split("@")[0][:80]
    picture = str(info.get("picture") or "").strip()
    avatar_url = picture[:512] if picture.startswith("https://") else ""
    return {
        "sub": sub[:255],
        "email": email,
        "display_name": display_name,
        "avatar_url": avatar_url,
    }


async def fetch_identity(code: str, code_verifier: str) -> dict[str, str]:
    token_payload = {
        "code": code,
        "client_id": settings.google_client_id,
        "client_secret": settings.google_client_secret,
        "redirect_uri": settings.google_redirect_uri,
        "grant_type": "authorization_code",
        "code_verifier": code_verifier,
    }
    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            token_response = await client.post(
                GOOGLE_TOKEN_URL,
                data=token_payload,
                headers={"Accept": "application/json"},
            )
            if token_response.status_code != 200:
                raise GoogleAuthError(
                    "google_token_failed",
                    "Google sign-in could not be completed.",
                )
            access_token = token_response.json().get("access_token")
            if not access_token:
                raise GoogleAuthError(
                    "google_token_failed",
                    "Google sign-in could not be completed.",
                )
            info_response = await client.get(
                GOOGLE_USERINFO_URL,
                headers={
                    "Authorization": f"Bearer {access_token}",
                    "Accept": "application/json",
                },
            )
            if info_response.status_code != 200:
                raise GoogleAuthError(
                    "google_profile_failed",
                    "Google did not share your profile. Try again.",
                )
            info = info_response.json()
    except GoogleAuthError:
        raise
    except (httpx.HTTPError, ValueError, TypeError) as exc:
        raise GoogleAuthError(
            "google_unreachable",
            "Could not reach Google to complete sign-in.",
        ) from exc
    if not isinstance(info, dict):
        raise GoogleAuthError(
            "google_invalid_profile", "Google did not return a usable profile."
        )
    return clean_identity(info)
