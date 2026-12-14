"""mistral.rs runtime adapter.

This is the local fallback for machines where ``llama-server`` is missing or Ollama is
not running. It uses the in-process mistral.rs Python SDK, loads a GGUF file already in
the RACoN model store when one exists, and otherwise accepts a Hugging Face model id.

The SDK is imported lazily: a machine that never selects this runtime pays no import
cost, and a release build that could not bundle the wheel still starts normally.

Reference: https://docs.mistralrs.dev/guides/python/getting-started/
"""

from __future__ import annotations

import asyncio
import gc
import importlib.util
import inspect
import logging
import os
import re
import threading
import time
from importlib import metadata
from pathlib import Path
from typing import Any, AsyncIterator, Optional

from racon.models.catalog import is_mmproj_file
from racon.runtime.base import InferenceRuntime
from racon.runtime.types import (
    ChatChunk,
    ChatMessage,
    ChatResult,
    ChatUsage,
    GenerationOptions,
    InferenceCancelledError,
    InferenceExecutionError,
    ModelInfo,
    ModelNotFoundError,
    ModelNotLoadedError,
    RuntimeHealth,
    RuntimeUnavailableError,
)

logger = logging.getLogger(__name__)

DEFAULT_MODEL = os.environ.get("RACON_MISTRALRS_MODEL", "Qwen/Qwen2.5-0.5B-Instruct")
DEFAULT_QUANT = os.environ.get("RACON_MISTRALRS_QUANT", "4")
DEFAULT_CONTEXT_SIZE = 8192


def mistralrs_available() -> bool:
    """Cheap availability probe that does not initialise the Rust engine."""
    try:
        return importlib.util.find_spec("mistralrs") is not None
    except (ImportError, ValueError):
        return False


def sdk_version() -> str:
    """Return the installed mistral.rs wheel version, or an empty string."""
    try:
        return metadata.version("mistralrs")
    except Exception:
        return ""


def _unexpected_keyword(message: str) -> Optional[str]:
    match = re.search(r"unexpected keyword argument '([^']+)'", message or "")
    return match.group(1) if match else None


def _accepts_var_kwargs(parameters: dict[str, inspect.Parameter]) -> bool:
    return any(
        parameter.kind == inspect.Parameter.VAR_KEYWORD
        for parameter in parameters.values()
    )


def _runner_parameters(target: Any) -> Optional[dict[str, inspect.Parameter]]:
    """Read a pyo3 constructor signature when the SDK exposes one."""
    for candidate in (target, getattr(target, "__new__", None)):
        if candidate is None:
            continue
        try:
            signature = inspect.signature(candidate)
        except (TypeError, ValueError):
            continue
        return dict(signature.parameters)
    return None


def _supported_kwargs(target: Any, desired: dict[str, Any]) -> Optional[set[str]]:
    parameters = _runner_parameters(target)
    if parameters is None or _accepts_var_kwargs(parameters):
        return None
    return {name for name in desired if name in parameters}


_RUNNER_KEY_CACHE: dict[str, set[str]] = {}


def _cached_runner_keys(version: str) -> Optional[set[str]]:
    return _RUNNER_KEY_CACHE.get(version)


def _remember_runner_keys(version: str, keys: set[str]) -> None:
    if version:
        _RUNNER_KEY_CACHE[version] = set(keys)


def _usage_from(value: Any) -> ChatUsage:
    if value is None:
        return ChatUsage(reported=False)
    prompt = getattr(value, "prompt_tokens", None)
    completion = getattr(value, "completion_tokens", None)
    if prompt is None and completion is None:
        return ChatUsage(reported=False)
    try:
        return ChatUsage(
            prompt_tokens=int(prompt or 0),
            completion_tokens=int(completion or 0),
        )
    except (TypeError, ValueError):
        return ChatUsage(reported=False)


class MistralRsRuntime(InferenceRuntime):
    """In-process mistral.rs engine for one model at a time."""

    name = "mistralrs"
    requires_explicit_load = True

    def __init__(
        self,
        model_id: Optional[str] = None,
        *,
        models_dir: Optional[Path] = None,
        search_dirs: Optional[list[Path]] = None,
        context_size: int = DEFAULT_CONTEXT_SIZE,
        n_gpu_layers: int = 0,
        in_situ_quant: Optional[str] = None,
        tokenizer_model_id: Optional[str] = None,
    ) -> None:
        self.default_model = model_id or DEFAULT_MODEL
        self.models_dir = Path(models_dir) if models_dir else None
        self.search_dirs = [Path(p) for p in (search_dirs or [])]
        self.context_size = max(512, int(context_size or DEFAULT_CONTEXT_SIZE))
        self.n_gpu_layers = n_gpu_layers
        self.in_situ_quant = (
            in_situ_quant
            if in_situ_quant is not None
            else os.environ.get("RACON_MISTRALRS_QUANT", DEFAULT_QUANT) or None
        )
        self.tokenizer_model_id = tokenizer_model_id or os.environ.get(
            "RACON_MISTRALRS_TOKENIZER", ""
        ).strip() or None
        self._runner: Any = None
        self._loaded_model: Optional[str] = None
        self._load_lock = asyncio.Lock()
        self._generation_lock = asyncio.Lock()
        self._cancelled = False
        self._last_error: Optional[str] = None

    # -- discovery ---------------------------------------------------------

    @property
    def loaded_model(self) -> Optional[str]:
        return self._loaded_model

    @property
    def is_running(self) -> bool:
        return self._runner is not None

    async def available(self) -> bool:
        return mistralrs_available()

    def _scan_models(self) -> list[ModelInfo]:
        roots = [root for root in ([self.models_dir] + self.search_dirs) if root is not None]
        found: dict[str, ModelInfo] = {}
        for root in roots:
            if not root.is_dir():
                continue
            for path in sorted(root.rglob("*.gguf")):
                if not path.is_file() or is_mmproj_file(path):
                    continue
                key = str(path.resolve())
                if key in found:
                    continue
                found[key] = ModelInfo(
                    id=path.stem,
                    runtime=self.name,
                    display_name=path.stem,
                    size_bytes=path.stat().st_size,
                    context_length=self.context_size,
                    loaded=self._loaded_model == key,
                    path=str(path),
                )
        return list(found.values())

    async def list_models(self) -> list[ModelInfo]:
        return await asyncio.to_thread(self._scan_models)

    async def health(self) -> RuntimeHealth:
        available = await self.available()
        models = [m.id for m in await self.list_models()] if available else []
        probe = self.probe() if available else {
            "ok": False,
            "version": sdk_version(),
            "kwargs": [],
            "error": "The mistralrs Python package is not installed in this build.",
        }
        return RuntimeHealth(
            runtime=self.name,
            available=available,
            detail=(
                ""
                if available
                else "The mistralrs Python package is not installed in this build."
            ),
            models=models,
            load_state="ready" if self.is_running else ("unloaded" if available else "unavailable"),
            extra={
                "model": self._loaded_model,
                "default_model": self.default_model,
                "context_size": self.context_size,
                "in_situ_quant": self.in_situ_quant,
                "last_error": self._last_error,
                "sdk_version": probe.get("version") or "",
                "runner_kwargs": probe.get("kwargs") or [],
                "probe_error": probe.get("error") or "",
            },
        )

    # -- lifecycle ---------------------------------------------------------

    def _find_local_gguf(self, model: str) -> Optional[Path]:
        candidate = Path(model).expanduser()
        if candidate.is_file() and candidate.suffix.lower() == ".gguf":
            return candidate
        roots = [root for root in ([self.models_dir] + self.search_dirs) if root is not None]
        for root in roots:
            if not root.is_dir():
                continue
            for path in root.rglob("*.gguf"):
                if is_mmproj_file(path):
                    continue
                if path.stem == model or path.name == model:
                    return path
        return None

    def _resolve_target(self, model: str) -> tuple[str, str, Optional[Path]]:
        """Return ``(kind, identifier, local_path)`` for a requested model."""
        requested = (model or "").strip()
        local = self._find_local_gguf(requested) if requested else None
        if local is not None:
            return "gguf", local.stem, local
        if requested and Path(requested).expanduser().is_dir():
            return "plain", str(Path(requested).expanduser()), None
        # Only a Hugging Face repo id is a valid plain-model identifier. A catalog
        # nickname such as "gemma-3-1b-racon" has no weights behind it, so the fallback
        # uses the configured small model instead of inventing a Hub download.
        if requested and "/" in requested and requested.lower() not in ("auto", "default", "racon"):
            return "plain", requested, None
        return "plain", self.default_model, None

    def _runner_options(self, kind: str) -> dict[str, Any]:
        options: dict[str, Any] = {
            "max_seqs": 1,
            "max_model_len": int(self.context_size),
        }
        if kind == "plain" and self.in_situ_quant:
            options["in_situ_quant"] = self.in_situ_quant
        return options

    @staticmethod
    def _options_from_cache(
        desired: dict[str, Any], accepted: set[str]
    ) -> dict[str, Any]:
        options = {name: value for name, value in desired.items() if name in accepted}
        if "max_seqs" not in accepted and "max_num_seqs" in accepted:
            options["max_num_seqs"] = desired["max_seqs"]
        return options

    def _instantiate_runner(
        self,
        runner_cls: Any,
        which: Any,
        desired: dict[str, Any],
        version: str,
        kind: str,
    ) -> Any:
        aliases = {"max_seqs": "max_num_seqs"}
        cache_key = f"{version}:{kind}"
        cached = _cached_runner_keys(cache_key)
        if cached is not None:
            kwargs = self._options_from_cache(desired, cached)
        else:
            supported = _supported_kwargs(runner_cls, desired)
            kwargs = (
                {name: value for name, value in desired.items() if name in supported}
                if supported is not None
                else dict(desired)
            )

        dropped: set[str] = set()
        for _ in range(len(desired) + 3):
            try:
                runner = runner_cls(which=which, **kwargs)
            except TypeError as exc:
                message = str(exc)
                name = _unexpected_keyword(message)
                if name and name in kwargs:
                    value = kwargs.pop(name)
                    dropped.add(name)
                    alias = aliases.get(name)
                    if alias and alias not in kwargs:
                        kwargs[alias] = value
                    logger.info(
                        "mistral.rs %s rejected Runner option '%s'; retrying with %s",
                        version or "unknown",
                        name,
                        sorted(kwargs),
                    )
                    continue
                raise RuntimeError(
                    self._runner_error(message, version, desired, kwargs)
                ) from exc
            _remember_runner_keys(cache_key, set(kwargs))
            logger.info(
                "mistral.rs %s accepted Runner options %s%s",
                version or "unknown",
                sorted(kwargs),
                f" (dropped {sorted(dropped)})" if dropped else "",
            )
            return runner
        raise RuntimeError(
            self._runner_error(
                "Runner option probing did not converge",
                version,
                desired,
                kwargs,
            )
        )

    @staticmethod
    def _runner_error(
        message: str,
        version: str,
        desired: dict[str, Any],
        attempted: dict[str, Any],
    ) -> str:
        return (
            f"mistral.rs {version or '(unknown version)'} rejected the Runner "
            f"options {sorted(desired)}; attempted {sorted(attempted)}. "
            f"Error: {message}. Reinstall RACoN or run "
            "pip install --upgrade \"mistralrs>=0.9.5,<0.10\" in the app environment."
        )

    def _build_runner(self, kind: str, identifier: str, local_path: Optional[Path]) -> Any:
        from mistralrs import Runner, Which

        version = sdk_version()
        if kind == "gguf" and local_path is not None:
            gguf_kwargs: dict[str, Any] = {
                "quantized_model_id": str(local_path.parent),
                "quantized_filename": local_path.name,
            }
            if self.tokenizer_model_id:
                gguf_kwargs["tok_model_id"] = self.tokenizer_model_id
            try:
                which = Which.GGUF(**gguf_kwargs)
            except TypeError as exc:
                if "tok_model_id" in gguf_kwargs:
                    gguf_kwargs.pop("tok_model_id")
                    which = Which.GGUF(**gguf_kwargs)
                else:
                    raise RuntimeError(
                        f"mistral.rs {version or '(unknown version)'} rejected "
                        f"Which.GGUF options {sorted(gguf_kwargs)}: {exc}"
                    ) from exc
        else:
            which = Which.Plain(model_id=identifier)
        return self._instantiate_runner(
            Runner, which, self._runner_options(kind), version, kind
        )

    def probe(self) -> dict[str, Any]:
        """Check SDK import and Runner signature without loading weights."""
        version = sdk_version()
        try:
            from mistralrs import Runner
        except Exception as exc:
            return {
                "ok": False,
                "version": version,
                "kwargs": [],
                "error": f"{type(exc).__name__}: {exc}",
            }
        desired = self._runner_options("plain")
        supported = _supported_kwargs(Runner, desired)
        cached = _cached_runner_keys(f"{version}:plain")
        if supported is not None:
            kwargs = sorted(name for name in desired if name in supported)
        elif cached is not None:
            kwargs = sorted(self._options_from_cache(desired, cached))
        else:
            kwargs = sorted(desired)
        return {
            "ok": True,
            "version": version,
            "kwargs": kwargs,
            "error": "",
        }

    async def load(self, model: str) -> None:
        if not await self.available():
            raise RuntimeUnavailableError(
                "The mistralrs Python package is not installed. "
                "Install the fallback runtime with 'pip install mistralrs'.",
                {"runtime": self.name},
            )
        kind, identifier, local_path = await asyncio.to_thread(self._resolve_target, model)
        key = str(local_path) if local_path is not None else identifier
        async with self._load_lock:
            if self._runner is not None and self._loaded_model == key:
                return
            await self.unload()
            started = time.monotonic()
            try:
                self._runner = await asyncio.to_thread(
                    self._build_runner, kind, identifier, local_path
                )
            except Exception as exc:
                self._last_error = f"{type(exc).__name__}: {exc}"
                raise RuntimeUnavailableError(
                    f"mistral.rs could not load '{identifier}': {exc}",
                    {"runtime": self.name, "model": identifier},
                ) from exc
            self._loaded_model = key
            self._last_error = None
            logger.info(
                "mistral.rs loaded %s in %.1fs", identifier, time.monotonic() - started
            )

    async def unload(self, model: Optional[str] = None) -> None:
        runner = self._runner
        self._runner = None
        self._loaded_model = None
        if runner is not None:
            try:
                await asyncio.to_thread(runner.unload_model, None)
            except Exception:
                logger.debug("mistral.rs unload_model failed", exc_info=True)
        await asyncio.to_thread(gc.collect)

    async def cancel(self) -> bool:
        self._cancelled = True
        return self._runner is not None

    async def aclose(self) -> None:
        await self.unload()

    def _ensure_loaded(self) -> Any:
        if self._runner is None:
            raise ModelNotLoadedError(
                "No model is loaded in mistral.rs",
                {"last_error": self._last_error},
            )
        return self._runner

    # -- generation --------------------------------------------------------

    def _request(self, messages: list[ChatMessage], options: GenerationOptions, stream: bool) -> Any:
        from mistralrs import ChatCompletionRequest

        payload = [message.to_dict() for message in messages]
        kwargs: dict[str, Any] = {
            "model": "default",
            "messages": payload,
            "max_tokens": options.max_tokens,
            "temperature": options.temperature,
            "top_p": options.top_p,
            "stream": stream,
        }
        if options.stop:
            kwargs["stop_seqs"] = options.stop
        return ChatCompletionRequest(**kwargs)

    @staticmethod
    def _content_from_choice(choice: Any) -> str:
        message = getattr(choice, "message", None)
        if message is None:
            return ""
        return getattr(message, "content", None) or ""

    async def chat(self, messages: list[ChatMessage], options: GenerationOptions) -> ChatResult:
        self._ensure_loaded()
        self._cancelled = False
        started = time.monotonic()
        request = self._request(messages, options, stream=False)
        try:
            async with self._generation_lock:
                response = await asyncio.to_thread(
                    self._runner.send_chat_completion_request, request
                )
        except Exception as exc:
            raise InferenceExecutionError(
                f"mistral.rs generation failed: {exc}",
                {"runtime": self.name, "model": options.model},
            ) from exc

        choices = getattr(response, "choices", None) or []
        if not choices:
            raise InferenceExecutionError(
                "mistral.rs returned no completion choices",
                {"runtime": self.name, "model": options.model},
            )
        text = self._content_from_choice(choices[0])
        return ChatResult(
            text=text,
            model=str(getattr(response, "model", None) or options.model),
            runtime=self.name,
            usage=_usage_from(getattr(response, "usage", None)),
            duration_ms=(time.monotonic() - started) * 1000.0,
            finish_reason=getattr(choices[0], "finish_reason", None),
        )

    async def chat_stream(
        self, messages: list[ChatMessage], options: GenerationOptions
    ) -> AsyncIterator[ChatChunk]:
        self._ensure_loaded()
        self._cancelled = False
        request = self._request(messages, options, stream=True)
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()

        def worker() -> None:
            try:
                stream = self._runner.send_chat_completion_request(request)
                for chunk in stream:
                    if self._cancelled:
                        break
                    loop.call_soon_threadsafe(queue.put_nowait, ("chunk", chunk))
                loop.call_soon_threadsafe(queue.put_nowait, ("done", None))
            except Exception as exc:  # surfaced to the async consumer
                loop.call_soon_threadsafe(queue.put_nowait, ("error", exc))

        thread = threading.Thread(target=worker, name="racon-mistralrs", daemon=True)
        thread.start()

        usage = ChatUsage(reported=False)
        finish_reason: Optional[str] = None
        saw_terminal = False
        try:
            async with self._generation_lock:
                while True:
                    kind, value = await queue.get()
                    if kind == "error":
                        raise InferenceExecutionError(
                            f"mistral.rs streaming failed: {value}",
                            {"runtime": self.name, "model": options.model},
                        ) from value
                    if kind == "done":
                        break
                    if self._cancelled:
                        raise InferenceCancelledError("Generation cancelled by caller")

                    choices = getattr(value, "choices", None) or []
                    if not choices:
                        continue
                    choice = choices[0]
                    delta_obj = getattr(choice, "delta", None)
                    delta = getattr(delta_obj, "content", None) or "" if delta_obj is not None else ""
                    chunk_usage = getattr(value, "usage", None)
                    if chunk_usage is not None:
                        usage = _usage_from(chunk_usage)
                    if getattr(choice, "finish_reason", None):
                        finish_reason = choice.finish_reason
                        saw_terminal = True
                    if delta:
                        yield ChatChunk(delta=delta)
            if not saw_terminal:
                finish_reason = finish_reason or "stop"
            yield ChatChunk(done=True, finish_reason=finish_reason or "stop", usage=usage)
        finally:
            self._cancelled = False


def mistralrs_probe(*, context_size: int = DEFAULT_CONTEXT_SIZE) -> dict[str, Any]:
    """Probe the installed SDK without constructing a model."""
    return MistralRsRuntime(context_size=context_size).probe()
