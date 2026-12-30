"""Tests for sticky conversation→worker routing in the web chat engine."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

CHAT_DIR = Path(__file__).resolve().parents[1] / "chat"
if str(CHAT_DIR) not in sys.path:
    sys.path.insert(0, str(CHAT_DIR))

import engine as chat_engine  # noqa: E402


def _node(node_id: str, *, idle: float = 10.0, free: bool = True, slots: int = 1):
    return {
        "node_id": node_id,
        "online": True,
        "free": free,
        "model": "test-model",
        "models": ["test-model"],
        "loaded_models": ["test-model"],
        "slots": slots,
        "active_tasks": [],
        "idle_pct": idle,
    }


async def _collect(stream):
    return [event async for event in stream]


def test_follow_up_turn_prefers_same_worker_and_explicit_preference_wins(monkeypatch):
    chat_engine._conversation_affinity.clear()
    chat_engine._node_queues.clear()
    chat_engine._no_answer_until.clear()
    calls: list[tuple[str, str | None]] = []

    async def fake_serve(node, token, messages, caller=None, conversation_id=None):
        calls.append((node["node_id"], conversation_id))
        try:
            yield {"type": "delta", "content": "ok"}
            yield {"type": "done", "finish_reason": "stop"}
        finally:
            await chat_engine._release_node_slot(node["node_id"], token)

    monkeypatch.setattr(chat_engine, "_serve_node", fake_serve)

    node_a_first = _node("node-a", idle=99.0)
    node_b_first = _node("node-b", idle=0.0)
    node_a_busy = _node("node-a", idle=0.0)
    node_b_high = _node("node-b", idle=99.0)

    async def availability_busy_a():
        return {"free_count": 2, "nodes": [node_b_high, node_a_busy]}

    # First turn on a new conversation initially chooses the higher-ranked free node.
    async def availability_first():
        return {"free_count": 2, "nodes": [node_b_first, node_a_first]}

    monkeypatch.setattr(chat_engine, "check_availability", availability_first)
    asyncio.run(
        _collect(
            chat_engine.stream_answer(
                [{"role": "user", "content": "turn 1"}], conversation_id="conv-1"
            )
        )
    )
    assert calls[-1] == ("node-a", "conv-1")
    assert chat_engine._conversation_affinity["conv-1"] == "node-a"

    # Even when node-b is now the better-ranked free node, the follow-up stays sticky.
    monkeypatch.setattr(chat_engine, "check_availability", availability_busy_a)
    asyncio.run(
        _collect(
            chat_engine.stream_answer(
                [{"role": "user", "content": "turn 2"}], conversation_id="conv-1"
            )
        )
    )
    assert calls[-1] == ("node-a", "conv-1")

    # A different conversation is not sticky and uses the best-ranked node.
    asyncio.run(
        _collect(
            chat_engine.stream_answer(
                [{"role": "user", "content": "new chat"}], conversation_id="conv-2"
            )
        )
    )
    assert calls[-1] == ("node-b", "conv-2")

    # A persisted preference from the DB wins over both ranking and the in-memory map.
    asyncio.run(
        _collect(
            chat_engine.stream_answer(
                [{"role": "user", "content": "resume"}],
                conversation_id="conv-1",
                preferred_node_id="node-b",
            )
        )
    )
    assert calls[-1] == ("node-b", "conv-1")
    chat_engine._conversation_affinity.clear()
    chat_engine._node_queues.clear()
