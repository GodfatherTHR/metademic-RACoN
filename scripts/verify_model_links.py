"""Verify every downloadable RACoN catalog model against Hugging Face.

The check uses HEAD requests only; it never downloads model weights. Public files must
return 200 and a Content-Length that matches the catalog byte size. Gated repositories are
reported as ``gated`` when they return 401/403 without a token, and are verified when
``HF_TOKEN`` is set and the account has accepted the license.

Usage:
    python scripts/verify_model_links.py
    python scripts/verify_model_links.py --strict   # gated-without-token is a failure
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from racon.models.catalog import build_catalog  # noqa: E402


def _token() -> str:
    for key in ("HF_TOKEN", "HUGGINGFACE_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
        value = os.environ.get(key, "").strip()
        if value:
            return value
    return ""


def check(entry, client: httpx.Client, token: str) -> dict:
    primary = entry.files[0]
    headers = {"User-Agent": "RACoN-model-link-check/1.0"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    result = {
        "id": entry.id,
        "url": primary.url,
        "status": None,
        "expected_bytes": primary.size_bytes,
        "actual_bytes": None,
        "outcome": "unknown",
        "detail": "",
    }
    try:
        response = client.head(primary.url, headers=headers)
        result["status"] = response.status_code
        result["actual_bytes"] = response.headers.get("content-length")
        if response.status_code == 200:
            result["outcome"] = "ok"
            if primary.size_bytes and result["actual_bytes"]:
                if int(result["actual_bytes"]) != int(primary.size_bytes):
                    result["outcome"] = "size_mismatch"
                    result["detail"] = (
                        f"catalog={primary.size_bytes} remote={result['actual_bytes']}"
                    )
            return result
        if response.status_code in (401, 403):
            result["outcome"] = "gated"
            result["detail"] = "requires an accepted license and HF_TOKEN"
            return result
        result["outcome"] = "failed"
        result["detail"] = f"HTTP {response.status_code}"
    except Exception as exc:  # network failures must be visible
        result["outcome"] = "failed"
        result["detail"] = f"{type(exc).__name__}: {exc}"
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--strict", action="store_true", help="Treat gated files as failures.")
    parser.add_argument("--timeout", type=float, default=30.0)
    args = parser.parse_args()

    token = _token()
    failures = 0
    gated = 0
    entries = [entry for entry in build_catalog() if entry.download_url]

    with httpx.Client(timeout=args.timeout, follow_redirects=True) as client:
        for entry in entries:
            result = check(entry, client, token)
            marker = {
                "ok": "OK  ",
                "gated": "GATE",
                "failed": "FAIL",
                "size_mismatch": "SIZE",
            }.get(result["outcome"], "????")
            print(
                f"{marker} {entry.hardware_tier:<10} {entry.id} "
                f"[{result['status']}] {result['detail']}".rstrip()
            )
            if result["outcome"] in ("failed", "size_mismatch"):
                failures += 1
            elif result["outcome"] == "gated":
                gated += 1
                if args.strict:
                    failures += 1

    print(
        f"\n{len(entries)} entries checked: "
        f"{len(entries) - failures - gated} public OK, {gated} gated, {failures} failed"
    )
    if gated and not token:
        print("Gated entries need HF_TOKEN after accepting the license on Hugging Face.")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
