"""Tests for the web-chat node availability helper."""
from __future__ import annotations

import time
from types import SimpleNamespace

from backend.racon.api import routes_webchat


class FakeTasks:
    def __init__(self, states):
        self.states = states

    def get_task(self, task_id):
        state = self.states.get(task_id)
        return {"state": state} if state else None


def _node(**overrides):
    values = {
        "node_id": "node-test",
        "last_heartbeat": time.time(),
        "trust_state": SimpleNamespace(value="approved"),
        "features": ["streaming_chat"],
        "slots": 1,
        "active_tasks": [],
        "models": ["qwen2.5:0.5b"],
        "loaded_models": [],
        "capabilities": None,
        "cpu_util_pct": 10.0,
    }
    values.update(overrides)
    return SimpleNamespace(**values)


def test_cancelled_task_in_worker_heartbeat_does_not_keep_node_busy():
    node = _node(active_tasks=["task-cancelled"])
    entry = routes_webchat._describe_node(
        node,
        time.time(),
        ledger_tasks=[],
        task_manager=FakeTasks({"task-cancelled": "cancelled"}),
    )
    assert entry["active_tasks"] == []
    assert entry["free"] is True
    assert entry["reason"] is None


def test_live_running_task_still_marks_node_busy():
    node = _node(active_tasks=["task-running"])
    entry = routes_webchat._describe_node(
        node,
        time.time(),
        ledger_tasks=[],
        task_manager=FakeTasks({"task-running": "running"}),
    )
    assert entry["active_tasks"] == ["task-running"]
    assert entry["free"] is False
    assert "busy" in entry["reason"]
