"""Network defaults that let an installed app join and use RACoN with no manual setup.

Every value is overridable by an environment variable so an operator can point a deployment
elsewhere without rebuilding the installer.
"""
from __future__ import annotations

import os
import socket


def _env(name: str, default: str) -> str:
    value = os.environ.get(name, "").strip()
    return value or default


def _local_opt_in() -> bool:
    """True only when the operator explicitly wants a co-located coordinator.

    Workers must never silently enroll into whatever happens to listen on
    127.0.0.1:8765 (e.g. the desktop app's own local engine on the server host).
    """
    return os.environ.get("RACON_WORKER_LOCAL", "").strip().lower() in ("1", "true", "yes", "on")


# Installed clients join the public coordinator by default. This is the stable
# https domain fronted by the Cloudflare Tunnel, which routes the signed worker
# paths (/enroll, /heartbeat, /tasks/*) to the coordinator. It survives
# Tailscale hostname/IP changes and works for machines that are not on the
# owner's tailnet at all.
# Override with RACON_COORDINATOR_URL=http://<host>:8765 (tailnet/LAN) or set
# RACON_WORKER_LOCAL=1 to use a coordinator running on this machine.
PUBLIC_COORDINATOR_URL = _env(
    "RACON_COORDINATOR_URL", "https://racon.metademic.org"
)
DEFAULT_COORDINATOR_URL = PUBLIC_COORDINATOR_URL
DEFAULT_JOIN_CODE = _env("RACON_JOIN_CODE", "RCN-PUBLIC-JOIN")
DEFAULT_GATEWAY_URL = _env("RACON_GATEWAY_URL_DEFAULT", "https://racon.metademic.org")


def _local_coordinator_available(timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", 8765), timeout=timeout):
            return True
    except OSError:
        return False


def default_coordinator_url() -> str:
    """Pick the coordinator this machine should join.

    An explicit ``RACON_COORDINATOR_URL`` wins. A co-located coordinator is used
    only when ``RACON_WORKER_LOCAL=1`` is set; otherwise the public server baked
    into the app is used, so a stranger's install cannot self-enroll by accident.
    """
    explicit = os.environ.get("RACON_COORDINATOR_URL", "").strip()
    if explicit:
        return explicit.rstrip("/")
    if _local_opt_in() and _local_coordinator_available():
        return "http://127.0.0.1:8765"
    return PUBLIC_COORDINATOR_URL.rstrip("/")


def coordinator_url(explicit: str | None = None) -> str:
    """Resolve the coordinator URL from an argument, the environment, or the default."""
    if explicit and explicit.strip():
        return explicit.strip().rstrip("/")
    return default_coordinator_url()


def rpc_port() -> int:
    try:
        return int(os.environ.get("RACON_RPC_PORT", "50052"))
    except ValueError:
        return 50052
