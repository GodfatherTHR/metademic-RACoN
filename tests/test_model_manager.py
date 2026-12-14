"""Tests for local model storage: verification, disk guards and deletion rules."""
from __future__ import annotations

import asyncio
import hashlib
import json
from pathlib import Path

import httpx
import pytest

from racon.models.catalog import CatalogEntry, ModelFile, build_catalog, find_entry
from racon.models.manager import (
    InsufficientDiskSpaceError,
    ModelManager,
    ModelStorageError,
    ModelVerificationError,
    UntrustedSourceError,
)


@pytest.fixture(autouse=True)
def _isolated_model_storage(tmp_path, monkeypatch):
    """Never scan the checkout or depend on the host disk in this module."""
    monkeypatch.setattr(ModelManager, "_search_roots", lambda self: [self.models_dir])
    monkeypatch.setattr(ModelManager, "disk_free_mb", lambda self: 100_000.0)


def _write_gguf(path: Path, payload: bytes = b"GGUF" + b"\x00" * 64) -> bytes:
    path.write_bytes(payload)
    return hashlib.sha256(payload).hexdigest()


def test_install_from_path_copies_into_managed_dir(tmp_path):
    source = tmp_path / "incoming" / "model.gguf"
    source.parent.mkdir()
    _write_gguf(source)

    manager = ModelManager(tmp_path / "store")
    result = manager.install_from_path(source)

    assert result.verified is False
    assert result.model.path.parent == (tmp_path / "store").resolve()
    assert result.model.size_bytes == source.stat().st_size
    assert source.exists()  # copy, not move


def test_install_from_path_verifies_supplied_digest(tmp_path):
    source = tmp_path / "model.gguf"
    _write_gguf(source)
    manager = ModelManager(tmp_path / "store")

    with pytest.raises(ModelVerificationError):
        manager.install_from_path(source, expected_sha256="0" * 64)


def test_install_rejects_non_gguf(tmp_path):
    bad = tmp_path / "model.bin"
    bad.write_text("not a model")
    manager = ModelManager(tmp_path / "store")
    with pytest.raises(ModelStorageError):
        manager.install_from_path(bad)


def test_disk_guard_blocks_install(tmp_path, monkeypatch):
    source = tmp_path / "model.gguf"
    _write_gguf(source)
    manager = ModelManager(tmp_path / "store")

    monkeypatch.setattr(manager, "disk_free_mb", lambda: 10.0)
    with pytest.raises(InsufficientDiskSpaceError):
        manager.install_from_path(source)


def _entry(url: str, sha: str | None = None) -> CatalogEntry:
    return CatalogEntry(
        id="test-model",
        display_name="Test",
        runtime="llama_cpp",
        files=[ModelFile(filename="test.gguf", url=url, sha256=sha)],
    )


def test_download_refuses_plain_http(tmp_path):
    manager = ModelManager(tmp_path / "store")
    with pytest.raises(UntrustedSourceError):
        asyncio.run(manager.download(_entry("http://example.com/test.gguf", "a" * 64)))


def test_download_refuses_unverified_artifact(tmp_path):
    manager = ModelManager(tmp_path / "store")
    with pytest.raises(UntrustedSourceError):
        asyncio.run(manager.download(_entry("https://example.com/test.gguf", None)))


def test_download_verifies_sha256_and_rejects_mismatch(tmp_path):
    payload = b"GGUF" + b"\x01" * 128

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=payload)

    manager = ModelManager(tmp_path / "store")
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    with pytest.raises(ModelVerificationError):
        asyncio.run(
            manager.download(_entry("https://example.com/test.gguf", "b" * 64), client=client)
        )
    assert not (tmp_path / "store" / "test.gguf").exists()


def test_download_writes_verified_file(tmp_path):
    payload = b"GGUF" + b"\x02" * 128
    digest = hashlib.sha256(payload).hexdigest()
    progress: list[tuple[int, int | None]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=payload, headers={"Content-Length": str(len(payload))})

    manager = ModelManager(tmp_path / "store")
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    result = asyncio.run(
        manager.download(
            _entry("https://example.com/test.gguf", digest),
            client=client,
            progress=lambda done, total: progress.append((done, total)),
        )
    )

    assert result.verified is True
    assert result.model.path.read_bytes() == payload
    assert progress and progress[-1][0] == len(payload)


def test_delete_refuses_files_outside_the_managed_directory(tmp_path, monkeypatch):
    external = tmp_path / "elsewhere" / "outside.gguf"
    external.parent.mkdir()
    _write_gguf(external)

    manager = ModelManager(tmp_path / "store")
    monkeypatch.setattr(manager, "installed", lambda: [])
    monkeypatch.setattr(manager, "find_installed", lambda _mid: type("M", (), {"path": external})())

    with pytest.raises(ModelStorageError):
        manager.delete("outside")


def test_estimate_uses_gguf_header_geometry(tmp_path):
    # Minimal GGUF header: magic, version, tensor_count=0, kv_count=0
    import struct

    header = b"GGUF" + struct.pack("<I", 3) + struct.pack("<Q", 0) + struct.pack("<Q", 0)
    model = tmp_path / "tiny.gguf"
    model.write_bytes(header + b"\x00" * (2 * 1024 * 1024))

    manager = ModelManager(tmp_path / "store")
    estimate = manager.estimate(str(model))
    assert estimate["weights_mb"] > 0
    # A header without attention geometry must not invent a KV-cache figure.
    assert estimate["kv_cache_mb"] is None
    assert estimate["confident"] is False


def test_catalog_seeds_and_operator_override(tmp_path):
    operator = tmp_path / "catalog.json"
    operator.write_text(
        """[{"id":"ops-model","runtime":"llama_cpp","files":[{"filename":"ops.gguf"}]}]""",
        encoding="utf-8",
    )
    entries = build_catalog(operator)
    assert find_entry(entries, "gemma-3-1b-racon") is not None
    assert find_entry(entries, "ops-model") is not None
    assert find_entry(entries, "ops-model").source == "operator"


def test_catalog_ignores_malformed_operator_file(tmp_path):
    operator = tmp_path / "catalog.json"
    operator.write_text("{not json", encoding="utf-8")
    entries = build_catalog(operator)
    assert find_entry(entries, "gemma-3-1b-racon") is not None


def test_download_installs_vision_projector_and_sidecar(tmp_path):
    model_payload = b"GGUF" + b"\x05" * 128
    mmproj_payload = b"GGUF" + b"\x06" * 128

    def handler(request: httpx.Request) -> httpx.Response:
        name = request.url.path.rsplit("/", 1)[-1]
        payload = mmproj_payload if name.startswith("mmproj") else model_payload
        return httpx.Response(200, content=payload, headers={"Content-Length": str(len(payload))})

    entry = CatalogEntry(
        id="vision-model",
        display_name="Vision model",
        runtime="llama_cpp",
        files=[
            ModelFile(
                filename="vision.gguf",
                url="https://example.com/vision.gguf",
                sha256=hashlib.sha256(model_payload).hexdigest(),
                size_bytes=len(model_payload),
            ),
            ModelFile(
                filename="mmproj-vision.gguf",
                url="https://example.com/mmproj-vision.gguf",
                sha256=hashlib.sha256(mmproj_payload).hexdigest(),
                size_bytes=len(mmproj_payload),
                role="mmproj",
            ),
        ],
    )
    store = tmp_path / "store"
    manager = ModelManager(store)
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    result = asyncio.run(manager.download(entry, client=client))

    assert result.verified is True
    assert (store / "vision.gguf").read_bytes() == model_payload
    assert (store / "mmproj-vision.gguf").read_bytes() == mmproj_payload
    sidecar = json.loads((store / "vision.gguf.racon.json").read_text(encoding="utf-8"))
    assert sidecar["mmproj"] == "mmproj-vision.gguf"
    assert [model.filename for model in manager.installed()] == ["vision.gguf"]


def test_scan_skips_vision_projector_files(tmp_path, monkeypatch):
    _write_gguf(tmp_path / "model.gguf")
    _write_gguf(tmp_path / "mmproj-model.gguf")
    manager = ModelManager(tmp_path)
    monkeypatch.setattr(manager, "_search_roots", lambda: [tmp_path])
    assert [model.filename for model in manager.installed()] == ["model.gguf"]


def test_gated_model_requires_an_hf_token(tmp_path, monkeypatch):
    import racon.models.manager as manager_module

    monkeypatch.setattr(manager_module, "huggingface_token", lambda: None)
    entry = CatalogEntry(
        id="gated-model",
        display_name="Gated",
        runtime="llama_cpp",
        requires_auth=True,
        repo_id="owner/repo",
        files=[
            ModelFile(
                filename="gated.gguf",
                url="https://huggingface.co/owner/repo/resolve/main/gated.gguf",
                size_bytes=64,
            )
        ],
    )
    with pytest.raises(UntrustedSourceError) as exc:
        asyncio.run(ModelManager(tmp_path / "store").download(entry))
    assert "HF_TOKEN" in str(exc.value)
