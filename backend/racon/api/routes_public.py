"""Public read-only endpoints used by the marketing/landing website.

These routes are explicitly allow-listed in the auth middleware (GET only) and must
never expose raw IPs, hostnames, node names, or node IDs. The world map uses the same
HMAC worker labels and approximate city-level geolocation as the admin map.
"""
from __future__ import annotations

from fastapi import APIRouter, Response

from .routes_admin import build_world_map_payload

router = APIRouter(prefix="/api/v1/public", tags=["Public"])


@router.get("/world-map")
async def public_world_map(response: Response):
    response.headers["Cache-Control"] = "no-store, max-age=0"
    return await build_world_map_payload(include_revoked=False, public=True)
