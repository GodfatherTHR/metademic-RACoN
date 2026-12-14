"""Deterministic gate skip and router decision cache."""
from __future__ import annotations

import asyncio

from backend.racon.agentic.decision_cache import DecisionCache
from backend.racon.agentic.schemas import AgentDecision
from backend.racon.agentic.service import AgenticService


class FakeSettings:
    TOGETHER_ENABLED = True
    TOGETHER_API_KEY = "test-key"
    TOGETHER_AGENT_MODEL = "agent-model"
    TOGETHER_TIMEOUT_S = 5.0
    TOGETHER_DECISION_MAX_TOKENS = 16
    TOGETHER_REASONING_EFFORT = "none"
    RACON_AGENTIC_LOCAL_FIRST = False


class CountingClient:
    def __init__(self, text: str = "chat") -> None:
        self.text = text
        self.calls = 0

    async def chat(self, *args, **kwargs):
        self.calls += 1
        return {
            "text": self.text,
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "reported": True},
        }


def test_simple_chat_skips_the_router_entirely():
    client = CountingClient()
    service = AgenticService(settings=FakeSettings(), client=client)
    decision = asyncio.run(
        service.prepare([{"role": "user", "content": "hello there"}])
    )
    assert decision.mode == "chat"
    assert decision.source == "gate"
    assert client.calls == 0


def test_explicit_todo_app_request_routes_to_task_on_first_turn():
    client = CountingClient("chat")
    service = AgenticService(settings=FakeSettings(), client=client)
    messages = [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "How can I help?"},
        {"role": "user", "content": "make a todo app using html css js"},
    ]
    assert asyncio.run(service.prepare(messages)).mode == "task"
    assert asyncio.run(service.prepare([*messages, {"role": "user", "content": "hi"}])).mode == "chat"
    assert asyncio.run(service.prepare([{"role": "user", "content": "show an example of how to make a todo app"}])).mode == "chat"
    assert client.calls == 0


def test_repeated_task_candidates_hit_the_cache():
    client = CountingClient("chat")
    service = AgenticService(settings=FakeSettings(), client=client)
    messages = [
        {"role": "user", "content": "refactor our repository and migrate its tests"}
    ]
    first = asyncio.run(service.prepare(messages))
    second = asyncio.run(service.prepare(messages))
    assert first.source == "minimax-router"
    assert second.cached is True
    assert client.calls == 1


def test_tool_loop_still_bypasses_the_gate_and_router():
    client = CountingClient()
    service = AgenticService(settings=FakeSettings(), client=client)
    decision = asyncio.run(
        service.prepare(
            [
                {"role": "user", "content": "build an app"},
                {"role": "tool", "content": "result"},
            ]
        )
    )
    assert decision.source == "tool-loop"
    assert client.calls == 0


def test_cache_expires_entries():
    class Clock:
        now = 0.0

        def __call__(self):
            return self.now

    clock = Clock()
    cache = DecisionCache(ttl_s=10.0, max_entries=4, clock=clock)
    decision = AgentDecision(
        mode="task",
        confidence=0.9,
        reason="router",
        source="minimax-router",
    )
    cache.put("key", decision)
    assert cache.get("key") is not None
    clock.now = 11.0
    assert cache.get("key") is None
