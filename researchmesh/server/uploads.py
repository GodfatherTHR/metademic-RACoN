"""Streaming upload handling shared by researcher and provider endpoints."""
from __future__ import annotations

import hashlib
import secrets
from pathlib import Path

from fastapi import UploadFile

from .auth import ApiError


async def save_upload(
    upload: UploadFile, target_dir: Path, max_bytes: int
) -> tuple[Path, str, int]:
    target_dir.mkdir(parents=True, exist_ok=True)
    temp = target_dir / f".upload-{secrets.token_hex(8)}"
    hasher = hashlib.sha256()
    size = 0
    try:
        with temp.open("wb") as handle:
            while True:
                chunk = await upload.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > max_bytes:
                    raise ApiError(
                        413,
                        "artifact_too_large",
                        f"Artifact exceeds the {max_bytes} byte limit.",
                    )
                hasher.update(chunk)
                handle.write(chunk)
    except Exception:
        temp.unlink(missing_ok=True)
        raise
    if size == 0:
        temp.unlink(missing_ok=True)
        raise ApiError(400, "empty_artifact", "The uploaded file is empty.")
    return temp, hasher.hexdigest(), size


def commit_upload(temp: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        temp.unlink(missing_ok=True)
    else:
        temp.replace(target)
