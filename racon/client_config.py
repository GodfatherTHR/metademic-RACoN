"""Per-install client connection settings.

Release installers write ``client.json`` next to the user's RACoN data. The desktop
shell reads it at launch and hands the values to the SPA, so a normal install connects
without anyone pasting a token and without the token being compiled into JavaScript.

The file contains the limited-scope client token only. The administrator token is never
read from or written to this file.
"""

from __future__ import annotations

import json
import logging
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

from platformdirs import user_data_dir

from racon.settings import load_dotenv
from racon.version import APP_AUTHOR, APP_NAME

logger = logging.getLogger(__name__)

CLIENT_CONFIG_FILENAME = "client.json"


@dataclass(frozen=True)
class ClientConfig:
    """Connection values resolved for this installation."""

    api_base: str = ""
    auth_token: str = ""
    coordinator_url: str = ""
    source: str = ""

    @property
    def configured(self) -> bool:
        return bool(self.api_base or self.auth_token)

    def to_dict(self) -> dict[str, str]:
        return {
            "api_base": self.api_base,
            "auth_token": self.auth_token,
            "coordinator_url": self.coordinator_url,
            "source": self.source,
        }


def _candidate_paths() -> list[Path]:
    paths: list[Path] = []
    override = os.environ.get("RACON_CLIENT_CONFIG", "").strip()
    if override:
        paths.append(Path(override).expanduser())

    data_override = os.environ.get("RACON_DATA_DIR", "").strip()
    if data_override:
        paths.append(Path(data_override).expanduser() / CLIENT_CONFIG_FILENAME)

    paths.extend(
        [
            Path(user_data_dir(APP_NAME, APP_AUTHOR)) / CLIENT_CONFIG_FILENAME,
            Path(user_data_dir("racon", "RACoN")) / CLIENT_CONFIG_FILENAME,
            Path(user_data_dir(APP_NAME)) / CLIENT_CONFIG_FILENAME,
        ]
    )

    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        paths.append(Path(local_app_data) / "RACoN" / CLIENT_CONFIG_FILENAME)

    meipass = getattr(sys, "_MEIPASS", "")
    if meipass:
        paths.append(Path(meipass) / CLIENT_CONFIG_FILENAME)
    if getattr(sys, "frozen", False):
        executable_dir = Path(sys.executable).resolve().parent
        paths.append(executable_dir / CLIENT_CONFIG_FILENAME)
        paths.append(executable_dir / "_internal" / CLIENT_CONFIG_FILENAME)
    paths.append(Path.cwd() / CLIENT_CONFIG_FILENAME)

    seen: set[str] = set()
    unique: list[Path] = []
    for path in paths:
        key = str(path).lower()
        if key not in seen:
            seen.add(key)
            unique.append(path)
    return unique


def _read_json(path: Path) -> Optional[ClientConfig]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(payload, dict):
        return None

    api_base = str(
        payload.get("api_base")
        or payload.get("server_url")
        or payload.get("base_url")
        or ""
    ).strip().rstrip("/")
    token = str(
        payload.get("auth_token")
        or payload.get("client_token")
        or payload.get("token")
        or ""
    ).strip()
    coordinator_url = str(
        payload.get("coordinator_url")
        or payload.get("worker_url")
        or ""
    ).strip().rstrip("/")
    if not api_base and not token and not coordinator_url:
        return None
    return ClientConfig(
        api_base=api_base,
        auth_token=token,
        coordinator_url=coordinator_url,
        source=str(path),
    )


def load_client_config() -> ClientConfig:
    """Resolve the installed client configuration.

    File values win because the installer is the authority for a packaged build.
    Environment and ``.env`` values are the fallback for source checkouts and for
    operators who deliberately override a build.
    """
    for path in _candidate_paths():
        if path.is_file():
            config = _read_json(path)
            if config is not None:
                return config

    file_values = load_dotenv()
    api_base = (
        os.environ.get("RACON_PUBLIC_URL")
        or os.environ.get("RACON_API_BASE")
        or file_values.get("RACON_PUBLIC_URL", "")
        or file_values.get("RACON_API_BASE", "")
    ).strip().rstrip("/")
    token = (
        os.environ.get("RACON_CLIENT_TOKEN")
        or os.environ.get("CLIENT_TOKEN")
        or file_values.get("RACON_CLIENT_TOKEN", "")
        or file_values.get("CLIENT_TOKEN", "")
    ).strip()
    coordinator_url = (
        os.environ.get("RACON_COORDINATOR_URL")
        or file_values.get("RACON_COORDINATOR_URL", "")
        or ""
    ).strip().rstrip("/")
    if api_base or token or coordinator_url:
        return ClientConfig(
            api_base=api_base,
            auth_token=token,
            coordinator_url=coordinator_url,
            source="environment",
        )
    return ClientConfig()


def default_config_path() -> Path:
    """Return the writable per-user path used by installers and tooling."""
    override = os.environ.get("RACON_CLIENT_CONFIG", "").strip()
    if override:
        return Path(override).expanduser()
    return Path(user_data_dir(APP_NAME, APP_AUTHOR)) / CLIENT_CONFIG_FILENAME


def write_client_config(
    api_base: str,
    auth_token: str,
    path: Optional[Path] = None,
    coordinator_url: str = "",
) -> Path:
    """Write the client connection file with restrictive permissions."""
    target = Path(path) if path else default_config_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "api_base": (api_base or "").strip().rstrip("/"),
        "auth_token": (auth_token or "").strip(),
        "coordinator_url": (coordinator_url or "").strip().rstrip("/"),
    }
    target.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    try:
        target.chmod(0o600)
    except OSError:
        pass
    return target
