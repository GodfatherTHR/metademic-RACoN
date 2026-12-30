"""Bridge routes for the public RACoN web chat.

The web chat runs as its own process on the server, so it cannot read this process's
in-memory node registry. These two routes expose exactly what it needs:

* ``GET  /api/v1/network/availability`` - which worker nodes are active *and* free.
* ``POST /api/v1/network/node-chat``     - stream one answer from one specific node.

Both sit under ``/api/v1``, so the existing token middleware protects them. Neither route
falls back to a coordinator-local model: when no node can answer, the web chat decides
that for itself and uses its own server model instead.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from contextlib import aclosing
from typing import Any, AsyncIterator, Optional

from fastapi import APIRouter
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field

from .coordinator_state import get_coordinator_state
from ..network.catalog import is_advertisable_model
from ..orchestration.capacity import node_capacity
from ..orchestration.executor import InProcessDispatcher
from ..orchestration.model_router import parse_parameter_count
from ..orchestration.timeouts import first_token_timeout

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/v1/network", tags=["Web Chat Bridge"])

#: A node whose last heartbeat is older than this is not "active".
ONLINE_WINDOW_SECONDS = 30.0
#: Only nodes advertising this feature can stream a chat answer.
STREAMING_FEATURE = "streaming_chat"
STREAM_TIMEOUT_SECONDS = float(os.environ.get("RACON_WEBCHAT_STREAM_TIMEOUT", "1800"))
#: The web chat waits at most this long for a node's first token before it falls back
#: to the server model. A node that is "free" but cannot actually start a stream must
#: not hold the visitor for the coordinator's full cold-load budget.
WEBCHAT_NODE_FIRST_TOKEN_SECONDS = float(
    os.environ.get("RACON_WEBCHAT_NODE_FIRST_TOKEN", "30")
)
KEEPALIVE_SECONDS = 15.0
MAX_TOKENS_CEILING = 4096
MAX_MESSAGES = 200
_SENTINEL = object()


def _servable_models(node: Any) -> list[str]:
    return [
        str(name).strip()
        for name in (getattr(node, "models", None) or [])
        if str(name).strip() and is_advertisable_model(str(name))
    ]


def _pick_model(node: Any) -> Optional[str]:
    """Prefer a model the node already has resident; otherwise the largest it serves.

    A warm model avoids the cold load that dominates a first answer, so it always wins.
    Between cold candidates the largest model is the better chat answer.
    """
    models = _servable_models(node)
    if not models:
        return None
    loaded = {
        str(name).strip().lower()
        for name in (getattr(node, "loaded_models", None) or [])
        if str(name).strip()
    }
    for name in models:
        if name.lower() in loaded:
            return name
    return max(models, key=lambda name: parse_parameter_count(name) or 0.0)


def _describe_node(
    node: Any,
    now: float,
    ledger_tasks: Optional[list[str]] = None,
    task_manager: Any = None,
) -> dict[str, Any]:
    age = max(0.0, now - float(getattr(node, "last_heartbeat", 0.0) or 0.0))
    approved = getattr(node.trust_state, "value", "") == "approved"
    online = approved and age <= ONLINE_WINDOW_SECONDS
    features = [str(item) for item in (getattr(node, "features", None) or [])]
    streaming = STREAMING_FEATURE in features
    slots = max(1, int(getattr(node, "slots", 1) or 1))
    active = {str(item) for item in (getattr(node, "active_tasks", None) or [])}
    if ledger_tasks:
        active.update(str(item) for item in ledger_tasks)
    # A worker heartbeat can keep a task id listed briefly after the coordinator
    # has cancelled it (e.g. web-chat first-token timeout); drop terminal ids so a
    # stale heartbeat does not keep an otherwise-free node marked busy forever.
    if task_manager is not None and active:
        for task_id in list(active):
            try:
                entry = task_manager.get_task(task_id)
            except Exception:
                entry = None
            if entry and str(entry.get("state") or "") in (
                "completed",
                "failed",
                "cancelled",
            ):
                active.discard(task_id)
    active = sorted(active)
    model = _pick_model(node)
    capacity = node_capacity(node)

    reason: Optional[str] = None
    if not approved:
        reason = "not approved"
    elif not online:
        reason = f"heartbeat is {age:.0f}s old"
    elif not streaming:
        reason = "does not advertise streaming chat"
    elif model is None:
        reason = "serves no chat model"
    elif len(active) >= slots:
        reason = f"busy ({len(active)}/{slots} slots in use)"

    return {
        "node_id": str(getattr(node, "node_id", "")),
        "trust_state": getattr(node.trust_state, "value", "unknown"),
        "online": online,
        "free": reason is None,
        "reason": reason,
        "heartbeat_age_s": round(age, 1),
        "streaming": streaming,
        "features": features,
        "voice_stt": "voice_stt" in features,
        "voice_tts": "voice_tts" in features,
        "slots": slots,
        "active_tasks": active,
        "idle_pct": capacity.idle_pct,
        "model": model,
        "models": _servable_models(node),
        "loaded_models": [
            str(name) for name in (getattr(node, "loaded_models", None) or []) if str(name)
        ],
    }


def _rank(entry: dict[str, Any]) -> tuple:
    """Free nodes first, then warm models, then the most idle and least loaded."""
    warm = bool(
        entry["model"]
        and entry["model"].lower() in {name.lower() for name in entry["loaded_models"]}
    )
    return (
        not entry["free"],
        not warm,
        -(entry["idle_pct"] if entry["idle_pct"] is not None else 0.0),
        len(entry["active_tasks"]),
        entry["node_id"],
    )


def _describe_nodes() -> list[dict[str, Any]]:
    try:
        state = get_coordinator_state()
        records = state.registry.list_nodes()
    except Exception as exc:  # pragma: no cover - availability must always answer
        logger.warning("Web chat availability could not read the registry: %s", exc)
        return []
    now = time.time()
    entries: list[dict[str, Any]] = []
    for node in records:
        ledger_tasks: list[str] = []
        try:
            ledger_tasks = state.tasks.busy_task_ids_for_node(str(node.node_id))
        except Exception:
            ledger_tasks = []
        entries.append(
            _describe_node(
                node,
                now,
                ledger_tasks,
                getattr(state, "tasks", None),
            )
        )
    return sorted(entries, key=_rank)


@router.get("/availability")
def network_availability() -> dict[str, Any]:
    """Report which worker nodes could answer a chat prompt right now."""
    nodes = _describe_nodes()
    free = [entry for entry in nodes if entry["free"]]
    return {
        "checked_at": time.time(),
        "window_seconds": ONLINE_WINDOW_SECONDS,
        "online_count": sum(1 for entry in nodes if entry["online"]),
        "free_count": len(free),
        "recommended": free[0] if free else None,
        "nodes": nodes,
    }


class NodeChatRequest(BaseModel):
    node_id: str = Field(..., min_length=1, max_length=64)
    model: Optional[str] = Field(default=None, max_length=128)
    messages: list[dict[str, Any]] = Field(..., min_length=1, max_length=MAX_MESSAGES)
    max_tokens: int = Field(default=1024, ge=1, le=MAX_TOKENS_CEILING)
    temperature: float = Field(default=0.7, ge=0.0, le=2.0)
    top_p: float = Field(default=0.95, ge=0.0, le=1.0)
    # Optional conversation key used by the web chat for sticky worker affinity and
    # llama.cpp prompt/KV-cache reuse across follow-up turns.
    conversation_id: Optional[str] = Field(default=None, max_length=64)
    # Caller identity stamped by the web chat for the admin live-routing view:
    # auth profile ("user" | "anonymous"), display label, public client IP.
    caller: Optional[dict[str, Any]] = None


def _frame(payload: dict[str, Any]) -> bytes:
    return f"data: {json.dumps(payload, separators=(',', ':'))}\n\n".encode("utf-8")


async def _node_sse(
    request: NodeChatRequest,
    model: str,
    loaded_models: Optional[list[str]] = None,
) -> AsyncIterator[bytes]:
    dispatcher = InProcessDispatcher()
    options = {
        "max_tokens": int(request.max_tokens),
        "temperature": float(request.temperature),
        "top_p": float(request.top_p),
    }
    queue: asyncio.Queue = asyncio.Queue()

    async def pump() -> None:
        try:
            async with aclosing(
                dispatcher.open_stream(
                    worker_id=request.node_id,
                    model_name=model,
                    messages=request.messages,
                    options=options,
                    timeout_s=STREAM_TIMEOUT_SECONDS,
                    # A warm model gets its short budget, a cold one gets the cap below so
                    # the chat falls back to the server model quickly instead of waiting
                    # through a minutes-long cold load.
                    first_token_timeout_s=min(
                        first_token_timeout(loaded_models or (), model),
                        WEBCHAT_NODE_FIRST_TOKEN_SECONDS,
                    ),
                )
            ) as stream:
                async for event in stream:
                    await queue.put(event)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - never end a stream silently
            logger.warning("Web chat node stream failed on %s: %s", request.node_id, exc)
            await queue.put({"event": "error", "error": f"{type(exc).__name__}: {exc}"})
        finally:
            await queue.put(_SENTINEL)

    task = asyncio.create_task(pump())
    try:
        yield _frame({"event": "started", "node_id": request.node_id, "model": model})
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), timeout=KEEPALIVE_SECONDS)
            except asyncio.TimeoutError:
                # A cold model load can be silent for a long time. Comment frames keep
                # nginx and the tunnel from closing an idle SSE connection.
                yield b": keepalive\n\n"
                continue
            if item is _SENTINEL:
                break
            kind = str(item.get("event") or "")
            if kind == "delta":
                delta = item.get("delta") or {}
                if delta.get("content"):
                    yield _frame({"event": "delta", "content": str(delta["content"])})
            elif kind == "done":
                result = item.get("result_data") or {}
                yield _frame(
                    {
                        "event": "done",
                        "node_id": request.node_id,
                        "model": model,
                        "finish_reason": result.get("finish_reason") or "stop",
                        "usage": result.get("usage") or {},
                        "execution_time_ms": item.get("execution_time_ms"),
                    }
                )
            elif kind == "error":
                yield _frame(
                    {
                        "event": "error",
                        "node_id": request.node_id,
                        "message": str(item.get("error") or "the node failed to answer"),
                    }
                )
        yield b"data: [DONE]\n\n"
    finally:
        task.cancel()


@router.post("/node-chat")
async def node_chat(request: NodeChatRequest):
    """Stream one chat answer from one specific worker node."""
    entry = next(
        (item for item in _describe_nodes() if item["node_id"] == request.node_id), None
    )
    if entry is None:
        return JSONResponse(
            status_code=404,
            content={
                "error": {
                    "code": "node_not_found",
                    "message": f"Node '{request.node_id}' is not registered with this coordinator",
                }
            },
        )
    if not entry["free"]:
        return JSONResponse(
            status_code=409,
            content={
                "error": {
                    "code": "node_unavailable",
                    "message": f"Node '{request.node_id}' cannot answer right now: {entry['reason']}",
                }
            },
        )
    model = (request.model or entry["model"] or "").strip()
    if not model or model.lower() not in {name.lower() for name in entry["models"]}:
        return JSONResponse(
            status_code=400,
            content={
                "error": {
                    "code": "model_not_served",
                    "message": f"Node '{request.node_id}' does not serve model '{model}'",
                }
            },
        )
    caller = request.caller or {}
    try:
        from ..storage.db import get_database

        get_database().log_routing_event(
            "webchat_dispatch",
            source="web-chat",
            target=request.node_id,
            state="dispatched",
            message=(
                f"Web chat → {request.node_id} ({model})"
                + (f" by {caller.get('label')}" if caller.get("label") else "")
            ),
            detail={
                "auth": str(caller.get("auth") or "anonymous"),
                "label": str(caller.get("label") or ""),
                "client_ip": str(caller.get("client_ip") or ""),
                "node_id": request.node_id,
                "model": model,
                "conversation_id": request.conversation_id or "",
                "surface": "web-chat",
            },
        )
    except Exception as exc:  # pragma: no cover - audit must never break a chat
        logger.debug("Webchat routing log failed: %s", exc)
    return StreamingResponse(
        _node_sse(request, model, loaded_models=entry.get("loaded_models")),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
