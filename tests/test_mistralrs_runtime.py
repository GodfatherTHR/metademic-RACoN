"""Contract tests for the mistral.rs fallback adapter.

The SDK itself is optional and is never imported here. These tests cover registration,
local GGUF discovery, and the honest unavailable state.
"""

from __future__ import annotations

import asyncio
import sys
import types

from racon.runtime import mistralrs as mistralrs_module
from racon.runtime.registry import create_runtime, runtime_capabilities


def test_registry_exposes_mistralrs(tmp_path):
    runtime = create_runtime(
        "mistralrs",
        models_dir=tmp_path,
        mistralrs_model="Qwen/Qwen2.5-0.5B-Instruct",
        mistralrs_quant="4",
    )

    assert runtime.name == "mistralrs"
    assert runtime.default_model == "Qwen/Qwen2.5-0.5B-Instruct"
    assert runtime.in_situ_quant == "4"

    capabilities = runtime_capabilities("mistralrs")
    assert capabilities["streaming"] is True
    assert capabilities["supports_gguf"] is True
    assert capabilities["requires_explicit_load"] is True


def test_lists_local_gguf_and_skips_projectors(tmp_path):
    model = tmp_path / "qwen-test.gguf"
    model.write_bytes(b"gguf")
    projector = tmp_path / "mmproj-qwen-test.gguf"
    projector.write_bytes(b"gguf")

    runtime = mistralrs_module.MistralRsRuntime(models_dir=tmp_path)
    models = asyncio.run(runtime.list_models())

    ids = {item.id for item in models}
    assert "qwen-test" in ids
    assert "mmproj-qwen-test" not in ids


def test_unknown_local_name_uses_the_configured_hub_model(tmp_path):
    runtime = mistralrs_module.MistralRsRuntime(
        model_id="Qwen/Qwen2.5-0.5B-Instruct",
        models_dir=tmp_path,
    )

    kind, identifier, local = runtime._resolve_target("gemma-3-1b-racon")

    assert kind == "plain"
    assert identifier == "Qwen/Qwen2.5-0.5B-Instruct"
    assert local is None


def test_hub_repo_id_is_kept(tmp_path):
    runtime = mistralrs_module.MistralRsRuntime(models_dir=tmp_path)

    kind, identifier, local = runtime._resolve_target("Qwen/Qwen2.5-0.5B-Instruct")

    assert kind == "plain"
    assert identifier == "Qwen/Qwen2.5-0.5B-Instruct"
    assert local is None


def test_health_reports_a_missing_sdk(monkeypatch, tmp_path):
    monkeypatch.setattr(mistralrs_module, "mistralrs_available", lambda: False)
    runtime = mistralrs_module.MistralRsRuntime(models_dir=tmp_path)

    health = asyncio.run(runtime.health())

    assert health.available is False
    assert "not installed" in health.detail
    assert health.load_state == "unavailable"


def test_load_without_sdk_raises_a_runtime_error(monkeypatch, tmp_path):
    monkeypatch.setattr(mistralrs_module, "mistralrs_available", lambda: False)
    runtime = mistralrs_module.MistralRsRuntime(models_dir=tmp_path)

    try:
        asyncio.run(runtime.load("qwen-test"))
    except mistralrs_module.RuntimeUnavailableError as exc:
        assert "mistralrs" in exc.message
    else:  # pragma: no cover - the assertion below is the failure path
        raise AssertionError("load should fail when the SDK is missing")


def _fake_sdk(monkeypatch, runner):
    class Which:
        class Plain:
            def __init__(self, **kwargs):
                self.kwargs = kwargs

        class GGUF(Plain):
            pass

    module = types.ModuleType("mistralrs")
    module.Runner = runner
    module.Which = Which
    monkeypatch.setitem(sys.modules, "mistralrs", module)
    mistralrs_module._RUNNER_KEY_CACHE.clear()
    return module


def test_runner_drops_unsupported_max_model_len(monkeypatch):
    calls = []

    class RejectingRunner:
        def __new__(cls, which=None, **kwargs):
            calls.append(dict(kwargs))
            if "max_model_len" in kwargs:
                raise TypeError(
                    "Runner.__new__() got an unexpected keyword argument 'max_model_len'"
                )
            return object.__new__(cls)

    _fake_sdk(monkeypatch, RejectingRunner)
    runtime = mistralrs_module.MistralRsRuntime(
        model_id="Qwen/Qwen2.5-0.5B-Instruct",
        context_size=4096,
        in_situ_quant=None,
    )

    runner = runtime._build_runner("plain", "Qwen/Qwen2.5-0.5B-Instruct", None)

    assert isinstance(runner, RejectingRunner)
    assert calls[0]["max_model_len"] == 4096
    assert "max_model_len" not in calls[1]
    assert calls[1]["max_seqs"] == 1


def test_runner_passes_context_when_supported(monkeypatch):
    calls = []

    class AcceptingRunner:
        def __new__(cls, which=None, **kwargs):
            calls.append(dict(kwargs))
            return object.__new__(cls)

    _fake_sdk(monkeypatch, AcceptingRunner)
    runtime = mistralrs_module.MistralRsRuntime(
        model_id="Qwen/Qwen2.5-0.5B-Instruct",
        context_size=3072,
        in_situ_quant=None,
    )

    runtime._build_runner("plain", "Qwen/Qwen2.5-0.5B-Instruct", None)

    assert calls[0]["max_model_len"] == 3072
    assert calls[0]["max_seqs"] == 1


def test_runner_uses_older_max_num_seqs_alias(monkeypatch):
    calls = []

    class AliasRunner:
        def __new__(cls, which=None, **kwargs):
            calls.append(dict(kwargs))
            if "max_seqs" in kwargs:
                raise TypeError(
                    "Runner.__new__() got an unexpected keyword argument 'max_seqs'"
                )
            return object.__new__(cls)

    _fake_sdk(monkeypatch, AliasRunner)
    runtime = mistralrs_module.MistralRsRuntime(
        model_id="Qwen/Qwen2.5-0.5B-Instruct",
        context_size=2048,
        in_situ_quant=None,
    )

    runtime._build_runner("plain", "Qwen/Qwen2.5-0.5B-Instruct", None)

    assert "max_seqs" in calls[0]
    assert "max_seqs" not in calls[-1]
    assert calls[-1]["max_num_seqs"] == 1


def test_probe_reports_sdk_signature_without_loading(monkeypatch):
    class TinyRunner:
        def __init__(self, which, max_seqs=32):
            self.which = which

    _fake_sdk(monkeypatch, TinyRunner)
    runtime = mistralrs_module.MistralRsRuntime()

    probe = runtime.probe()

    assert probe["ok"] is True
    assert probe["version"] == mistralrs_module.sdk_version()
    assert probe["kwargs"] == ["max_seqs"]
    assert probe["error"] == ""


def test_probe_reports_import_failure(monkeypatch):
    monkeypatch.setitem(sys.modules, "mistralrs", None)
    runtime = mistralrs_module.MistralRsRuntime()

    probe = runtime.probe()

    assert probe["ok"] is False
    assert probe["error"]


def test_health_includes_sdk_and_runner_details(monkeypatch, tmp_path):
    class TinyRunner:
        def __init__(self, which, max_seqs=32):
            self.which = which

    _fake_sdk(monkeypatch, TinyRunner)
    monkeypatch.setattr(mistralrs_module, "mistralrs_available", lambda: True)
    runtime = mistralrs_module.MistralRsRuntime(models_dir=tmp_path)

    health = asyncio.run(runtime.health())

    assert health.available is True
    assert health.extra["sdk_version"] == mistralrs_module.sdk_version()
    assert health.extra["runner_kwargs"] == ["max_seqs"]
    assert health.extra["probe_error"] == ""
