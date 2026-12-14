"""Placement rules: which queued task may run on which provider.

The rules are pure functions so they can be tested without a database or a live node.
"""
from __future__ import annotations

from typing import Any


def node_online(last_heartbeat: float | None, now: float, timeout_s: int) -> bool:
    return last_heartbeat is not None and (now - last_heartbeat) <= timeout_s


def check_fit(
    task: dict[str, Any],
    node: dict[str, Any],
    reserved: dict[str, float],
    now: float,
    heartbeat_timeout_s: int,
) -> tuple[bool, str]:
    if node.get("status") != "approved":
        return False, "node is not approved"
    if not node.get("docker_available"):
        return False, "Docker is not available on this node"
    if not node_online(node.get("last_heartbeat"), now, heartbeat_timeout_s):
        return False, "node heartbeat is stale"

    resources = task.get("resources") or {}
    requested_cpu = float(resources.get("cpu_cores", 1) or 0)
    requested_ram = float(resources.get("ram_mb", 512) or 0)
    requested_gpus = int(resources.get("gpu_count", 0) or 0)
    requested_vram = float(resources.get("gpu_vram_mb", 0) or 0)
    network = str(resources.get("network", "none"))

    node_cpu = float(node.get("cpu_cores", 0) or 0) * 0.9 - reserved.get("cpu_cores", 0.0)
    node_ram = float(node.get("ram_available_mb", 0) or 0) - reserved.get("ram_mb", 0.0)
    node_gpus = int(node.get("gpu_count", 0) or 0) - int(reserved.get("gpu_count", 0))

    if requested_cpu > max(node_cpu, 0.0):
        return False, "not enough CPU capacity"
    if requested_ram > max(node_ram, 0.0):
        return False, "not enough free RAM"
    if requested_gpus > max(node_gpus, 0):
        return False, "not enough GPUs"
    if requested_gpus > 0:
        if not node.get("gpu_docker"):
            return False, "NVIDIA container runtime is not available"
        node_vram = float(node.get("gpu_vram_mb", 0) or 0)
        if requested_vram > 0 and node_vram > 0 and requested_vram > node_vram:
            return False, "requested GPU memory exceeds the device"
    if network == "bridge" and not node.get("allow_network"):
        return False, "node policy disallows networked jobs"
    return True, ""


def task_order_key(task: dict[str, Any], job_priority: int) -> tuple:
    return (
        -int(job_priority),
        float(task.get("created_at", 0.0)),
        str(task.get("id", "")),
    )


def provider_quality(node: dict[str, Any]) -> float:
    completed = int(node.get("tasks_completed", 0) or 0)
    failed = int(node.get("tasks_failed", 0) or 0)
    total = completed + failed
    if total == 0:
        return 0.5
    return completed / total
