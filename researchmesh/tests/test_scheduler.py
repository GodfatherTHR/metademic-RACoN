from __future__ import annotations

import time

from researchmesh.pricing import split_cost, task_cost
from researchmesh.scheduler import check_fit, node_online, provider_quality


def _node(**overrides):
    base = {
        "status": "approved",
        "docker_available": True,
        "gpu_docker": False,
        "last_heartbeat": time.time(),
        "cpu_cores": 8,
        "ram_available_mb": 16000,
        "gpu_count": 0,
        "gpu_vram_mb": 0,
        "allow_network": True,
        "tasks_completed": 8,
        "tasks_failed": 2,
    }
    base.update(overrides)
    return base


def _task(**overrides):
    base = {
        "resources": {
            "cpu_cores": 2,
            "ram_mb": 2048,
            "gpu_count": 0,
            "gpu_vram_mb": 0,
            "network": "none",
        }
    }
    base.update(overrides)
    return base


def test_fit_cpu_and_ram() -> None:
    assert check_fit(_task(), _node(), {}, time.time(), 60)[0]
    assert not check_fit(
        _task(resources={"cpu_cores": 64, "ram_mb": 512, "gpu_count": 0, "network": "none"}),
        _node(),
        {},
        time.time(),
        60,
    )[0]


def test_fit_rejects_stale_or_missing_docker() -> None:
    stale = _node(last_heartbeat=time.time() - 120)
    assert not check_fit(_task(), stale, {}, time.time(), 60)[0]
    assert not check_fit(_task(), _node(docker_available=False), {}, time.time(), 60)[0]


def test_gpu_fit_requires_runtime_and_memory() -> None:
    gpu_task = _task(
        resources={"cpu_cores": 1, "ram_mb": 512, "gpu_count": 1, "gpu_vram_mb": 8000, "network": "none"}
    )
    assert not check_fit(gpu_task, _node(gpu_count=1, gpu_vram_mb=8000), {}, time.time(), 60)[0]
    assert check_fit(
        gpu_task,
        _node(gpu_count=1, gpu_vram_mb=8000, gpu_docker=True),
        {},
        time.time(),
        60,
    )[0]
    assert not check_fit(
        gpu_task,
        _node(gpu_count=1, gpu_vram_mb=4000, gpu_docker=True),
        {},
        time.time(),
        60,
    )[0]


def test_reserved_capacity_is_subtracted() -> None:
    assert not check_fit(
        _task(resources={"cpu_cores": 6, "ram_mb": 512, "gpu_count": 0, "network": "none"}),
        _node(),
        {"cpu_cores": 3.0, "ram_mb": 0, "gpu_count": 0},
        time.time(),
        60,
    )[0]


def test_network_policy() -> None:
    task = _task(resources={"cpu_cores": 1, "ram_mb": 512, "gpu_count": 0, "network": "bridge"})
    assert check_fit(task, _node(allow_network=True), {}, time.time(), 60)[0]
    assert not check_fit(task, _node(allow_network=False), {}, time.time(), 60)[0]


def test_node_online() -> None:
    now = time.time()
    assert node_online(now - 5, now, 60)
    assert not node_online(now - 120, now, 60)
    assert not node_online(None, now, 60)


def test_pricing_is_deterministic() -> None:
    assert task_cost({"cpu_cores": 1, "ram_mb": 1024, "gpu_count": 0}, 60) == 0.012
    assert task_cost({"cpu_cores": 1, "ram_mb": 1024, "gpu_count": 1}, 60) == 0.132
    fee, reward = split_cost(0.132, 25)
    assert fee == 0.033
    assert reward == 0.099


def test_provider_quality() -> None:
    assert provider_quality({"tasks_completed": 0, "tasks_failed": 0}) == 0.5
    assert provider_quality({"tasks_completed": 9, "tasks_failed": 1}) == 0.9
