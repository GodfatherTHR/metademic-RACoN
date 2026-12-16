"""Worker coordinator resolution must default to the public domain.

A stranger's install has no tailnet address and must never silently enroll
into a coordinator that merely happens to listen on loopback.
"""

from racon import netdefaults


def test_default_is_public_domain(monkeypatch):
    monkeypatch.delenv("RACON_COORDINATOR_URL", raising=False)
    monkeypatch.delenv("RACON_WORKER_LOCAL", raising=False)
    assert netdefaults.PUBLIC_COORDINATOR_URL == "https://racon.metademic.org"
    assert netdefaults.default_coordinator_url() == "https://racon.metademic.org"


def test_explicit_env_wins(monkeypatch):
    monkeypatch.setenv("RACON_COORDINATOR_URL", "http://100.125.77.125:8765/")
    assert netdefaults.default_coordinator_url() == "http://100.125.77.125:8765"


def test_loopback_only_with_explicit_opt_in(monkeypatch):
    monkeypatch.delenv("RACON_COORDINATOR_URL", raising=False)
    monkeypatch.setenv("RACON_WORKER_LOCAL", "1")
    monkeypatch.setattr(netdefaults, "_local_coordinator_available", lambda timeout=0.5: True)
    assert netdefaults.default_coordinator_url() == "http://127.0.0.1:8765"
    # Without the opt-in the same listening loopback must be ignored.
    monkeypatch.delenv("RACON_WORKER_LOCAL", raising=False)
    assert netdefaults.default_coordinator_url() == "https://racon.metademic.org"
