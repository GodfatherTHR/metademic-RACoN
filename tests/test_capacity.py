"""Tests for the shared CPU/RAM/GPU free-capacity score."""
from __future__ import annotations

from types import SimpleNamespace

import pytest

from backend.racon.orchestration.capacity import (
    capacity_snapshot,
    cpu_free_pct,
    gpu_free_pct,
    node_capacity,
    ram_free_pct,
)
from backend.racon.orchestration.schemas import TaskSpec
from backend.racon.orchestration.selector import WorkerTelemetry, select_worker


def _task(task_id: str = "a") -> TaskSpec:
    return TaskSpec(task_id=task_id, title="A", instruction="do a")


def test_cpu_and_ram_free_percentages():
    assert cpu_free_pct(20.0) == pytest.approx(80.0)
    assert cpu_free_pct(None) is None
    assert ram_free_pct(4096.0, 8192.0) == pytest.approx(50.0)
    assert ram_free_pct(4096.0, None) is None
    assert ram_free_pct(0.0, 8192.0) == pytest.approx(0.0)


def test_gpu_free_averages_utilization_and_vram_headroom():
    # utilization 40 -> 60 free; VRAM 1024/4096 free -> 25; average = 42.5
    assert gpu_free_pct(
        utilization_pct=40.0, vram_free_mb=1024.0, vram_total_mb=4096.0
    ) == pytest.approx(42.5)
    assert gpu_free_pct(utilization_pct=100.0) == pytest.approx(0.0)
    assert gpu_free_pct(vram_used_mb=4096.0, vram_total_mb=4096.0) == pytest.approx(0.0)


def test_idle_pct_is_the_average_of_measured_components():
    snapshot = capacity_snapshot(
        cpu_util_pct=20.0,
        ram_available_mb=4096.0,
        ram_total_mb=8192.0,
        gpu_util_pct=40.0,
        gpu_vram_free_mb=1024.0,
        gpu_vram_total_mb=4096.0,
    )
    # CPU 80, RAM 50, GPU 42.5 -> 57.5
    assert snapshot.idle_pct == pytest.approx(57.5)
    assert snapshot.cpu_free_pct == pytest.approx(80.0)
    assert snapshot.ram_free_pct == pytest.approx(50.0)
    assert snapshot.gpu_free_pct == pytest.approx(42.5)
    assert snapshot.unmeasured == ()


def test_missing_signals_are_excluded_not_treated_as_zero():
    snapshot = capacity_snapshot(cpu_util_pct=25.0)
    assert snapshot.idle_pct == pytest.approx(75.0)
    assert snapshot.unmeasured == ("ram", "gpu")

    empty = capacity_snapshot()
    assert empty.idle_pct is None
    assert empty.unmeasured == ("cpu", "ram", "gpu")


def test_node_capacity_reads_live_node_record():
    node = SimpleNamespace(
        cpu_util_pct=10.0,
        ram_available_mb=3000.0,
        gpu_util_pct=50.0,
        gpu_vram_free_mb=1000.0,
        capabilities=SimpleNamespace(ram_total_mb=6000.0, gpu_vram_mb=4000.0),
    )
    snapshot = node_capacity(node)
    # CPU 90, RAM 50, GPU average(50, 25)=37.5 -> 59.17
    assert snapshot.idle_pct == pytest.approx(59.17, abs=0.01)
    assert snapshot.gpu_free_pct == pytest.approx(37.5)


def test_selector_prefers_the_node_with_more_average_free_capacity():
    task = _task()
    idle = WorkerTelemetry(
        worker_id="idle",
        workload_pct=10.0,
        ram_available_mb=7000.0,
        ram_total_mb=8000.0,
        gpu_util_pct=5.0,
        gpu_vram_free_mb=3600.0,
        gpu_vram_mb=4000.0,
    )
    busy = WorkerTelemetry(
        worker_id="busy",
        workload_pct=55.0,
        ram_available_mb=2500.0,
        ram_total_mb=8000.0,
        gpu_util_pct=90.0,
        gpu_vram_free_mb=200.0,
        gpu_vram_mb=4000.0,
    )
    best = select_worker(task, [busy, idle])
    assert best.worker_id == "idle"
    assert best.components["idle_pct"] > 60.0
    assert best.components["gpu_free_pct"] == pytest.approx(92.5)


def test_together_environment_orders_workers_by_idle_and_summarizes_capacity(monkeypatch):
    from backend.racon.agentic import selection

    idle = SimpleNamespace(
        node_id="node-idle",
        models=["qwen2.5-0.5b-instruct"],
        features=["text_generation", "streaming_chat"],
        active_tasks=[],
        cpu_util_pct=5.0,
        ram_available_mb=7000.0,
        gpu_util_pct=10.0,
        gpu_vram_free_mb=3500.0,
        capabilities=SimpleNamespace(
            ram_total_mb=8000.0,
            ram_available_mb=7000.0,
            gpu_name="NVIDIA RTX 3060",
            gpu_vram_mb=4000.0,
        ),
    )
    busy = SimpleNamespace(
        node_id="node-busy",
        models=["qwen2.5-0.5b-instruct"],
        features=["text_generation", "streaming_chat"],
        active_tasks=["task-a"],
        cpu_util_pct=80.0,
        ram_available_mb=2000.0,
        gpu_util_pct=None,
        gpu_vram_free_mb=None,
        capabilities=SimpleNamespace(
            ram_total_mb=8000.0,
            ram_available_mb=2000.0,
            gpu_name=None,
            gpu_vram_mb=None,
        ),
    )
    monkeypatch.setattr(selection, "online_workers", lambda: [busy, idle])
    monkeypatch.setattr(selection, "local_worker_telemetry", lambda: None)

    environment = selection.build_environment()

    assert [worker["worker_id"] for worker in environment["workers"]] == [
        "node-idle",
        "node-busy",
    ]
    assert environment["workers"][0]["idle_pct"] > environment["workers"][1]["idle_pct"]
    assert environment["capacity"]["online_nodes"] == 2
    assert environment["capacity"]["measured_nodes"] == 2
    assert environment["capacity"]["nodes_at_least_60_idle"] == 1
    assert "idle_pct_definition" in environment


def test_same_cpu_load_is_ranked_down_when_the_gpu_is_busy():
    task = _task()
    cpu_only = WorkerTelemetry(
        worker_id="cpu-only",
        workload_pct=20.0,
        ram_available_mb=7000.0,
        ram_total_mb=8000.0,
    )
    busy_gpu = WorkerTelemetry(
        worker_id="busy-gpu",
        workload_pct=20.0,
        ram_available_mb=7000.0,
        ram_total_mb=8000.0,
        gpu_util_pct=100.0,
        gpu_vram_free_mb=0.0,
        gpu_vram_mb=4000.0,
    )
    best = select_worker(task, [busy_gpu, cpu_only])
    assert best.worker_id == "cpu-only"
