"""First-token budgets that distinguish a cold model load from a warm model.

A cold llama.cpp load can legitimately spend minutes reading a GGUF. Once the model is
resident, the same wait indicates a stuck worker. The heartbeat's ``loaded_models`` list is
the signal that lets the coordinator use the short budget only when it is safe.
"""
from __future__ import annotations

import os
from typing import Iterable, Optional


def _env_positive_float(name: str, default: float) -> float:
    try:
        value = float(os.environ.get(name, ""))
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def cold_first_token_timeout() -> float:
    return _env_positive_float("RACON_FIRST_TOKEN_TIMEOUT", 180.0)


def warm_first_token_timeout() -> float:
    return _env_positive_float("RACON_WARM_FIRST_TOKEN_TIMEOUT", 30.0)


def first_token_timeout(
    loaded_models: Iterable[str],
    model: str,
    *,
    cold_s: Optional[float] = None,
    warm_s: Optional[float] = None,
    budget_s: Optional[float] = None,
) -> float:
    """Return the per-target first-token budget, capped by the remaining target budget."""
    wanted = (model or "").strip().lower()
    loaded = {
        str(item).strip().lower()
        for item in (loaded_models or ())
        if str(item).strip()
    }
    warm = bool(wanted and wanted in loaded)
    value = (
        float(warm_s)
        if warm and warm_s is not None
        else (
            float(warm_first_token_timeout())
            if warm
            else (
                float(cold_s)
                if cold_s is not None
                else cold_first_token_timeout()
            )
        )
    )
    if budget_s is not None:
        value = min(value, max(0.5, float(budget_s)))
    return max(0.5, value)
