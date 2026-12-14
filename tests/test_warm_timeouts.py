"""Warm models get a short first-token budget; cold loads keep the long one."""
from __future__ import annotations

from backend.racon.orchestration.timeouts import first_token_timeout


def test_warm_model_uses_the_short_budget(monkeypatch):
    monkeypatch.setenv("RACON_WARM_FIRST_TOKEN_TIMEOUT", "12")
    monkeypatch.setenv("RACON_FIRST_TOKEN_TIMEOUT", "180")
    assert first_token_timeout(["model-a"], "model-a") == 12.0


def test_cold_model_uses_the_long_budget(monkeypatch):
    monkeypatch.setenv("RACON_WARM_FIRST_TOKEN_TIMEOUT", "12")
    monkeypatch.setenv("RACON_FIRST_TOKEN_TIMEOUT", "180")
    assert first_token_timeout(["other"], "model-a") == 180.0
    assert first_token_timeout([], "model-a") == 180.0


def test_remaining_budget_caps_both_values(monkeypatch):
    monkeypatch.setenv("RACON_WARM_FIRST_TOKEN_TIMEOUT", "30")
    monkeypatch.setenv("RACON_FIRST_TOKEN_TIMEOUT", "180")
    assert first_token_timeout(["model-a"], "model-a", budget_s=5.0) == 5.0
    assert first_token_timeout([], "model-a", budget_s=5.0) == 5.0
