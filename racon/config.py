"""Application configuration and paths."""
import logging
import os
from pathlib import Path

from platformdirs import user_data_dir, user_log_dir

from racon.version import APP_NAME, APP_AUTHOR, __version__

logger = logging.getLogger(__name__)

__all__ = [
    "APP_NAME",
    "APP_AUTHOR",
    "VERSION",
    "get_data_dir",
    "get_log_dir",
    "get_db_path",
    "get_log_path",
]

VERSION = __version__


def get_data_dir() -> Path:
    """Return the application data directory, creating it if needed.

    ``RACON_DATA_DIR`` wins over the platform default so tests, containers and temporary
    servers never write into the real user profile.
    """
    configured = os.environ.get("RACON_DATA_DIR", "").strip()
    p = Path(configured) if configured else Path(user_data_dir(APP_NAME, APP_AUTHOR))
    p.mkdir(parents=True, exist_ok=True)
    return p


def get_log_dir() -> Path:
    """Return the log directory, creating it if needed."""
    configured = os.environ.get("RACON_LOG_DIR", "").strip()
    p = Path(configured) if configured else Path(user_log_dir(APP_NAME, APP_AUTHOR))
    p.mkdir(parents=True, exist_ok=True)
    return p


def get_db_path() -> Path:
    """Return the SQLite database file path."""
    return get_data_dir() / "racon_lab.db"


def get_log_path() -> Path:
    """Return the application log file path."""
    return get_log_dir() / "racon_lab.log"
