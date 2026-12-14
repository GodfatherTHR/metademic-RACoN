"""Deterministic credit pricing for compute tasks.

Rates are expressed per minute of measured server-side runtime. They are deliberately
small so a seed grant funds many test jobs.
"""
from __future__ import annotations

CPU_CORE_MINUTE = 0.01
RAM_GB_MINUTE = 0.002
GPU_MINUTE = 0.12


def task_cost(resources: dict, duration_seconds: float) -> float:
    minutes = max(duration_seconds, 1.0) / 60.0
    cpu = float(resources.get("cpu_cores", 1) or 0)
    ram_gb = float(resources.get("ram_mb", 512) or 0) / 1024.0
    gpu = int(resources.get("gpu_count", 0) or 0)
    cost = minutes * (cpu * CPU_CORE_MINUTE + ram_gb * RAM_GB_MINUTE + gpu * GPU_MINUTE)
    return round(max(cost, 0.0001), 4)


def split_cost(cost: float, platform_fee_pct: int) -> tuple[float, float]:
    fee = round(cost * max(0, min(100, platform_fee_pct)) / 100.0, 4)
    reward = round(cost - fee, 4)
    return fee, reward


def estimate_job_cost(tasks: list[dict], expected_seconds: float = 60.0) -> float:
    return round(
        sum(task_cost(task.get("resources", {}), expected_seconds) for task in tasks),
        4,
    )
