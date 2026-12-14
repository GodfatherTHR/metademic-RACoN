"""Shared pytest configuration.

Tests must never depend on a developer's local ``.env`` or on a token that only exists on
one machine, so an explicit test token is exported before any application module reads
its settings.
"""
import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

# Deterministic credentials for the API tests. Set before backend.racon.config is imported.
# AUTH_TOKEN is set as well because pydantic-settings reads a developer's .env directly;
# environment variables take precedence over that file.
os.environ.setdefault("RACON_AUTH_TOKEN", "racon-local-dev-token")
os.environ.setdefault("AUTH_TOKEN", "racon-local-dev-token")
os.environ.setdefault("RACON_DEV_MODE", "true")
os.environ.setdefault("RACON_DB_PATH", str(ROOT / ".pytest_cache" / "racon_test.db"))
# Keep coordinator keys, invites and model mirrors out of the developer's real profile.
os.environ.setdefault("RACON_DATA_DIR", str(ROOT / ".pytest_cache" / "racon_data"))
os.environ.setdefault("RACON_LOG_DIR", str(ROOT / ".pytest_cache" / "racon_logs"))
os.environ.setdefault("RACON_MODEL_DIR", str(ROOT / ".pytest_cache" / "racon_models"))
os.environ.setdefault("RACON_JOIN_CODE", "RCN-TEST-JOIN")
os.environ.setdefault("RACON_AUTO_APPROVE_WORKERS", "true")
# The optional layer-RPC bridge must never start during the unit suite.
os.environ["RACON_CLUSTER_ENABLED"] = "false"
os.environ["RACON_METRICS_PUBLIC"] = "false"
# Tests that exercise local-first behavior opt in explicitly.
os.environ.setdefault("RACON_AGENTIC_LOCAL_FIRST", "false")
# Never let a developer .env or an exported shell variable with a real Together AI key turn
# the unit suite into a live network test. The agentic tests inject a fake client explicitly.
# Assign rather than setdefault: the point is to override the ambient environment.
os.environ["TOGETHER_ENABLED"] = "false"
os.environ["RACON_AGENTIC_ENABLED"] = "false"


@pytest.fixture(autouse=True)
def _reset_runtime_singletons():
    """Keep lease, cache, metrics and bridge state from leaking between tests."""
    from backend.racon.agentic.decision_cache import reset_decision_cache
    from backend.racon.distributed.bridge import reset_cluster_bridge
    from backend.racon.observability.metrics import reset_metrics
    from racon.coordinator.leases import (
        reset_global_task_limiter,
        reset_lease_ledger,
    )

    def _reset() -> None:
        reset_lease_ledger()
        reset_global_task_limiter()
        reset_decision_cache()
        reset_metrics()
        reset_cluster_bridge()

    _reset()
    try:
        yield
    finally:
        _reset()


@pytest.fixture()
def isolated_db(tmp_path):
    """Run a test against its own SQLite file, then restore the shared test database."""
    from backend.racon.storage import db as db_module

    db_module.close_db()
    db_module.init_db(tmp_path / "isolated.db")
    try:
        yield db_module.get_database()
    finally:
        db_module.close_db()
        restore = os.environ.get("RACON_DB_PATH")
        db_module.init_db(Path(restore) if restore else None)
