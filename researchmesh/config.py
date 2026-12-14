"""Configuration and filesystem layout for ResearchMesh.

The server, worker agent and CLI all resolve their data directory the same way:
``RESEARCHMESH_DATA_DIR`` first, then the per-user application data directory.
"""
from __future__ import annotations

import os
from pathlib import Path

from platformdirs import user_data_dir
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from researchmesh.version import APP_AUTHOR, APP_NAME

DEFAULT_SERVER_URL = "http://127.0.0.1:8766"
DEFAULT_PORT = 8766


def get_data_dir() -> Path:
    override = os.environ.get("RESEARCHMESH_DATA_DIR")
    if override:
        return Path(override).expanduser()
    return Path(user_data_dir(APP_NAME, APP_AUTHOR))


class Settings(BaseSettings):
    """Server settings. Environment variables use the RESEARCHMESH_ prefix."""

    model_config = SettingsConfigDict(
        env_prefix="RESEARCHMESH_",
        env_file=".env",
        extra="ignore",
        case_sensitive=False,
    )

    host: str = "0.0.0.0"
    port: int = DEFAULT_PORT
    data_dir: Path = Field(default_factory=get_data_dir)
    database_path: Path | None = None
    invite_code: str = ""
    auto_approve_workers: bool = True
    heartbeat_timeout_s: int = 45
    lease_grace_s: int = 30
    max_task_log_bytes: int = 2_000_000
    max_artifact_bytes: int = 512 * 1024 * 1024
    max_tasks_per_job: int = 32
    platform_fee_pct: int = 25
    initial_admin_credits: float = 1000.0
    api_rate_limit_per_minute: int = 240
    maintenance_interval_s: float = 5.0
    cors_origins: list[str] = Field(default_factory=list)

    @property
    def db_path(self) -> Path:
        return self.database_path or (self.data_dir / "researchmesh.db")

    @property
    def artifacts_dir(self) -> Path:
        return self.data_dir / "artifacts"

    @property
    def work_dir(self) -> Path:
        return self.data_dir / "work"

    @property
    def keys_dir(self) -> Path:
        return self.data_dir / "keys"

    def ensure_dirs(self) -> None:
        for path in (self.data_dir, self.artifacts_dir, self.work_dir, self.keys_dir):
            path.mkdir(parents=True, exist_ok=True)
