"""Approximate IP geolocation for the operator worker map.

Only public IP addresses are sent to a small provider chain over HTTPS. Private,
loopback, link-local and reserved addresses never leave the server. Results are
cached in-process so the admin dashboard can refresh frequently without hammering
the providers. Coordinates are approximate city-level locations for visualization.
"""
from __future__ import annotations

import asyncio
import ipaddress
import logging
import math
import os
import threading
import time
from typing import Any, Iterable, Optional

import httpx

logger = logging.getLogger(__name__)

PROVIDERS = (
    ("ipwho.is", "https://ipwho.is/{ip}"),
    ("ipapi.co", "https://ipapi.co/{ip}/json/"),
    ("ipinfo.io", "https://ipinfo.io/{ip}/json"),
)
CACHE_TTL_S = float(os.environ.get("RACON_GEOIP_TTL_S", "21600") or 21600)
NEGATIVE_TTL_S = float(os.environ.get("RACON_GEOIP_NEGATIVE_TTL_S", "600") or 600)
TIMEOUT_S = float(os.environ.get("RACON_GEOIP_TIMEOUT_S", "4.0") or 4.0)
MAX_CONCURRENCY = 4

_CACHE: dict[str, tuple[float, Optional[dict[str, Any]], str]] = {}
_CACHE_LOCK = threading.Lock()


def _clean_text(value: Any, limit: int = 80) -> str:
    text = " ".join(str(value or "").split())
    return text[:limit]


def _normalise(
    latitude: Any,
    longitude: Any,
    *,
    city: Any = "",
    region: Any = "",
    country: Any = "",
    country_code: Any = "",
    provider: str = "",
) -> Optional[dict[str, Any]]:
    try:
        lat = float(latitude)
        lon = float(longitude)
    except (TypeError, ValueError):
        return None
    if not (math.isfinite(lat) and math.isfinite(lon)):
        return None
    if lat < -90 or lat > 90 or lon < -180 or lon > 180:
        return None
    city_text = _clean_text(city)
    country_text = _clean_text(country)
    if lat == 0.0 and lon == 0.0 and not city_text and not country_text:
        return None
    return {
        "latitude": round(lat, 4),
        "longitude": round(lon, 4),
        "city": city_text,
        "region": _clean_text(region),
        "country": country_text,
        "country_code": _clean_text(country_code, 8).upper(),
        "provider": provider,
    }


def _parse_ipwho(data: Any) -> Optional[dict[str, Any]]:
    if not isinstance(data, dict) or data.get("success") is False:
        return None
    return _normalise(
        data.get("latitude"),
        data.get("longitude"),
        city=data.get("city"),
        region=data.get("region"),
        country=data.get("country"),
        country_code=data.get("country_code"),
        provider="ipwho.is",
    )


def _parse_ipapi(data: Any) -> Optional[dict[str, Any]]:
    if not isinstance(data, dict) or data.get("error"):
        return None
    return _normalise(
        data.get("latitude"),
        data.get("longitude"),
        city=data.get("city"),
        region=data.get("region"),
        country=data.get("country_name") or data.get("country"),
        country_code=data.get("country_code"),
        provider="ipapi.co",
    )


def _parse_ipinfo(data: Any) -> Optional[dict[str, Any]]:
    if not isinstance(data, dict) or data.get("bogon"):
        return None
    loc = str(data.get("loc") or "")
    if "," not in loc:
        return None
    lat, lon = loc.split(",", 1)
    return _normalise(
        lat,
        lon,
        city=data.get("city"),
        region=data.get("region"),
        country=data.get("country"),
        country_code=data.get("country_code") or data.get("country"),
        provider="ipinfo.io",
    )


_PARSERS = {
    "ipwho.is": _parse_ipwho,
    "ipapi.co": _parse_ipapi,
    "ipinfo.io": _parse_ipinfo,
}


def _clean_ip(value: Any) -> str:
    text = str(value or "").strip()
    if text.startswith("[") and text.endswith("]"):
        text = text[1:-1]
    return text


def _is_public_ip(ip: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip.split("%", 1)[0])
    except ValueError:
        return False
    return bool(
        addr.is_global
        and not addr.is_private
        and not addr.is_loopback
        and not addr.is_link_local
        and not addr.is_multicast
        and not addr.is_reserved
        and not addr.is_unspecified
    )


async def _lookup(ip: str, client: httpx.AsyncClient) -> tuple[Optional[dict[str, Any]], str]:
    if not _is_public_ip(ip):
        try:
            ipaddress.ip_address(ip.split("%", 1)[0])
        except ValueError:
            return None, "invalid"
        return None, "private"
    for provider, template in PROVIDERS:
        url = template.format(ip=ip)
        try:
            response = await client.get(url)
            if response.status_code != 200:
                continue
            data = response.json()
        except Exception as exc:
            logger.debug("GeoIP provider %s failed for %s: %s", provider, ip, exc)
            continue
        parsed = _PARSERS[provider](data)
        if parsed:
            parsed["provider"] = provider
            return parsed, "located"
    return None, "unresolved"


async def geolocate_ips(hosts: Iterable[Any]) -> dict[str, dict[str, Any]]:
    """Resolve a batch of host strings to approximate coordinates.

    Returns ``{host: {"geo": {...}|None, "status": "located|private|invalid|unresolved|disabled"}}``.
    Duplicate hosts are looked up once, and successful/negative results are cached.
    """
    results: dict[str, dict[str, Any]] = {}
    unique: list[str] = []
    for raw in hosts:
        host = _clean_ip(raw)
        if not host or host in results:
            continue
        if not _is_public_ip(host):
            try:
                ipaddress.ip_address(host.split("%", 1)[0])
                status = "private"
            except ValueError:
                status = "invalid"
            results[host] = {"geo": None, "status": status}
            continue
        unique.append(host)

    if not unique:
        return results
    if os.environ.get("RACON_GEOIP_DISABLED", "").strip().lower() in ("1", "true", "yes", "on"):
        for host in unique:
            results[host] = {"geo": None, "status": "disabled"}
        return results

    now = time.time()
    pending: list[str] = []
    with _CACHE_LOCK:
        for host in unique:
            cached = _CACHE.get(host)
            if cached and cached[0] > now:
                geo, status = cached[1], cached[2]
                results[host] = {"geo": dict(geo) if geo else None, "status": status}
            else:
                pending.append(host)

    if not pending:
        return results

    semaphore = asyncio.Semaphore(MAX_CONCURRENCY)
    headers = {
        "User-Agent": "RACoN-admin-world-map/1.6",
        "Accept": "application/json",
    }
    async with httpx.AsyncClient(
        timeout=httpx.Timeout(TIMEOUT_S),
        headers=headers,
        follow_redirects=False,
    ) as client:
        async def resolve(host: str) -> tuple[str, Optional[dict[str, Any]], str]:
            async with semaphore:
                try:
                    geo, status = await _lookup(host, client)
                except Exception as exc:
                    logger.debug("GeoIP lookup crashed for %s: %s", host, exc)
                    geo, status = None, "unresolved"
            ttl = CACHE_TTL_S if geo else NEGATIVE_TTL_S
            with _CACHE_LOCK:
                _CACHE[host] = (time.time() + ttl, dict(geo) if geo else None, status)
            return host, geo, status

        resolved = await asyncio.gather(*(resolve(host) for host in pending))
    for host, geo, status in resolved:
        results[host] = {"geo": geo, "status": status}
    return results


def clear_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()
