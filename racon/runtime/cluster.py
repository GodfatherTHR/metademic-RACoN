"""Runtime adapter for the coordinator-owned layer-RPC head.

The head is an ordinary ``llama-server`` with a private API key. This adapter exposes it
through the same :class:`InferenceRuntime` contract as llama.cpp, Ollama and mistral.rs, so
the gateway, the deterministic dispatcher and the agentic dispatcher can serve a split model
without knowing that RPC is involved.
"""
from __future__ import annotations

import json
import logging
import time
from typing import Any, AsyncIterator, Optional

import httpx

from racon.runtime.base import InferenceRuntime
from racon.runtime.types import (
    ChatChunk,
    ChatMessage,
    ChatResult,
    ChatUsage,
    GenerationOptions,
    ModelInfo,
    ModelNotFoundError,
    RuntimeHealth,
    RuntimeUnavailableError,
)

logger = logging.getLogger(__name__)


def _content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            str(part.get("text") or "")
            for part in content
            if isinstance(part, dict)
        )
    return ""


class ClusterRuntime(InferenceRuntime):
    """OpenAI-compatible client for the layer-RPC head."""

    name = "cluster"
    requires_explicit_load = False

    def __init__(
        self,
        base_url: str,
        api_key: str,
        model_alias: str,
        *,
        timeout_s: float = 300.0,
    ) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.model_alias = model_alias
        self._timeout_s = float(timeout_s)
        self._client: Optional[httpx.AsyncClient] = None
        self._active_response: Optional[httpx.Response] = None
        self._cancelled = False

    # -- lifecycle ---------------------------------------------------------

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                base_url=self.base_url,
                headers={"Authorization": f"Bearer {self.api_key}"},
                timeout=httpx.Timeout(self._timeout_s, connect=10.0),
            )
        return self._client

    @property
    def loaded_model(self) -> Optional[str]:
        return self.model_alias

    @property
    def is_running(self) -> bool:
        return True

    async def aclose(self) -> None:
        response = self._active_response
        self._active_response = None
        if response is not None:
            try:
                await response.aclose()
            except Exception:
                pass
        if self._client is not None:
            try:
                await self._client.aclose()
            except Exception:
                pass
            self._client = None

    async def cancel(self) -> bool:
        self._cancelled = True
        response = self._active_response
        if response is None:
            return False
        try:
            await response.aclose()
        except Exception:
            pass
        self._active_response = None
        return True

    # -- discovery ---------------------------------------------------------

    async def available(self) -> bool:
        try:
            response = await self._get_client().get("/health", timeout=3.0)
            return response.status_code == 200
        except Exception:
            return False

    async def list_models(self) -> list[ModelInfo]:
        return [
            ModelInfo(
                id=self.model_alias,
                runtime=self.name,
                display_name=self.model_alias,
                loaded=await self.available(),
            )
        ]

    async def health(self) -> RuntimeHealth:
        ok = await self.available()
        return RuntimeHealth(
            runtime=self.name,
            available=ok,
            detail="" if ok else f"head at {self.base_url} is not healthy",
            models=[self.model_alias] if ok else [],
            load_state="ready" if ok else "unavailable",
            extra={"head": self.base_url, "model": self.model_alias},
        )

    async def load(self, model: str) -> None:
        if (model or "").strip() and model.strip() != self.model_alias:
            raise ModelNotFoundError(
                f"The cluster head serves only '{self.model_alias}', not '{model}'"
            )
        if not await self.available():
            raise RuntimeUnavailableError(
                f"The cluster head at {self.base_url} is not healthy"
            )

    async def unload(self, model: Optional[str] = None) -> None:
        return None

    # -- generation --------------------------------------------------------

    def _payload(
        self, messages: list[ChatMessage], options: GenerationOptions, *, stream: bool
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "model": self.model_alias,
            "messages": [message.to_dict() for message in messages],
            "max_tokens": int(options.max_tokens),
            "temperature": float(options.temperature),
            "top_p": float(options.top_p),
            "stream": stream,
        }
        if options.stop:
            payload["stop"] = list(options.stop)
        if options.seed is not None:
            payload["seed"] = options.seed
        if options.tools:
            payload["tools"] = options.tools
        if options.tool_choice is not None:
            payload["tool_choice"] = options.tool_choice
        if options.parallel_tool_calls is not None:
            payload["parallel_tool_calls"] = options.parallel_tool_calls
        if options.response_format:
            payload["response_format"] = options.response_format
        if options.presence_penalty is not None:
            payload["presence_penalty"] = options.presence_penalty
        if options.frequency_penalty is not None:
            payload["frequency_penalty"] = options.frequency_penalty
        return payload

    @staticmethod
    def _usage(data: dict[str, Any]) -> ChatUsage:
        raw = data.get("usage") if isinstance(data, dict) else None
        if not isinstance(raw, dict):
            return ChatUsage(reported=False)
        return ChatUsage(
            prompt_tokens=int(raw.get("prompt_tokens") or 0),
            completion_tokens=int(raw.get("completion_tokens") or 0),
            reported=True,
        )

    async def chat(
        self, messages: list[ChatMessage], options: GenerationOptions
    ) -> ChatResult:
        self._cancelled = False
        started = time.monotonic()
        first_delta_at: Optional[float] = None
        payload = self._payload(messages, options, stream=False)
        try:
            response = await self._get_client().post(
                "/v1/chat/completions", json=payload
            )
            response.raise_for_status()
            data = response.json()
        except httpx.HTTPStatusError as exc:
            raise RuntimeUnavailableError(
                f"Cluster head returned HTTP {exc.response.status_code}: "
                f"{exc.response.text[:512]}"
            ) from exc
        except httpx.HTTPError as exc:
            raise RuntimeUnavailableError(f"Cluster head unreachable: {exc}") from exc

        choice = (data.get("choices") or [{}])[0]
        message = choice.get("message") or {}
        text = _content_text(message.get("content"))
        tool_calls = message.get("tool_calls") or None
        duration_ms = (time.monotonic() - started) * 1000.0
        return ChatResult(
            text=text,
            model=str(data.get("model") or self.model_alias),
            runtime=self.name,
            usage=self._usage(data),
            time_to_first_token_ms=first_delta_at,
            duration_ms=duration_ms,
            finish_reason=choice.get("finish_reason"),
            tool_calls=tool_calls,
        )

    async def chat_stream(
        self, messages: list[ChatMessage], options: GenerationOptions
    ) -> AsyncIterator[ChatChunk]:
        self._cancelled = False
        started = time.monotonic()
        first_delta_at: Optional[float] = None
        payload = self._payload(messages, options, stream=True)
        usage = ChatUsage(reported=False)
        finish_reason: Optional[str] = None
        tool_calls: list[dict[str, Any]] = []
        try:
            async with self._get_client().stream(
                "POST", "/v1/chat/completions", json=payload
            ) as response:
                self._active_response = response
                if response.status_code != 200:
                    body = (await response.aread()).decode("utf-8", "replace")[:1024]
                    raise RuntimeUnavailableError(
                        f"Cluster head returned HTTP {response.status_code}: {body}"
                    )
                async for line in response.aiter_lines():
                    if self._cancelled:
                        break
                    text = line.strip()
                    if not text or text.startswith(":"):
                        continue
                    if text.startswith("data:"):
                        text = text[5:].strip()
                    if text == "[DONE]":
                        break
                    try:
                        data = json.loads(text)
                    except json.JSONDecodeError:
                        continue
                    if isinstance(data, dict) and data.get("usage"):
                        usage = self._usage(data)
                    choices = data.get("choices") or []
                    if not choices:
                        continue
                    choice = choices[0] or {}
                    delta = choice.get("delta") or {}
                    content = delta.get("content")
                    calls = delta.get("tool_calls")
                    if content:
                        if first_delta_at is None:
                            first_delta_at = (time.monotonic() - started) * 1000.0
                    if calls:
                        tool_calls.extend(calls)
                        if first_delta_at is None:
                            first_delta_at = (time.monotonic() - started) * 1000.0
                    if choice.get("finish_reason"):
                        finish_reason = str(choice["finish_reason"])
                    if content or calls:
                        yield ChatChunk(
                            delta=str(content or ""),
                            tool_calls=calls,
                            role=delta.get("role"),
                        )
        except httpx.HTTPError as exc:
            raise RuntimeUnavailableError(f"Cluster head stream failed: {exc}") from exc
        finally:
            self._active_response = None

        if self._cancelled:
            from racon.runtime.types import InferenceCancelledError

            raise InferenceCancelledError("Cluster generation cancelled")
        yield ChatChunk(
            done=True,
            finish_reason=finish_reason or ("tool_calls" if tool_calls else "stop"),
            usage=usage,
        )
