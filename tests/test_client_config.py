"""Tests for the installer-seeded client connection file."""

from __future__ import annotations

import json
import sys

from racon.client_config import load_client_config, write_client_config


def _isolate(monkeypatch, tmp_path):
    monkeypatch.setattr(
        "racon.client_config.user_data_dir", lambda *args, **kwargs: str(tmp_path / "userdata")
    )
    # A developer checkout has a real .env; the tests must not inherit its token.
    monkeypatch.setattr("racon.client_config.load_dotenv", lambda *args, **kwargs: {})
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "localappdata"))
    monkeypatch.delenv("RACON_DATA_DIR", raising=False)
    monkeypatch.delenv("RACON_PUBLIC_URL", raising=False)
    monkeypatch.delenv("RACON_API_BASE", raising=False)
    monkeypatch.delenv("RACON_CLIENT_TOKEN", raising=False)
    monkeypatch.delenv("CLIENT_TOKEN", raising=False)


def test_write_and_load_client_config(monkeypatch, tmp_path):
    _isolate(monkeypatch, tmp_path)
    target = tmp_path / "client.json"
    monkeypatch.setenv("RACON_CLIENT_CONFIG", str(target))

    write_client_config(
        "https://racon.example/", "rk_client_test", path=target,
        coordinator_url="https://racon.example/",
    )
    config = load_client_config()

    assert config.api_base == "https://racon.example"
    assert config.auth_token == "rk_client_test"
    assert config.coordinator_url == "https://racon.example"
    assert config.source == str(target)
    assert json.loads(target.read_text(encoding="utf-8")) == {
        "api_base": "https://racon.example",
        "auth_token": "rk_client_test",
        "coordinator_url": "https://racon.example",
    }


def test_environment_fallback_when_no_file_exists(monkeypatch, tmp_path):
    _isolate(monkeypatch, tmp_path)
    monkeypatch.setenv("RACON_CLIENT_CONFIG", str(tmp_path / "missing.json"))
    monkeypatch.setenv("RACON_PUBLIC_URL", "https://env.example/")
    monkeypatch.setenv("RACON_CLIENT_TOKEN", "rk_client_env")

    config = load_client_config()

    assert config.api_base == "https://env.example"
    assert config.auth_token == "rk_client_env"
    assert config.source == "environment"


def test_pyinstaller_bundle_config_is_found(monkeypatch, tmp_path):
    _isolate(monkeypatch, tmp_path)
    bundle = tmp_path / "bundle"
    bundle.mkdir()
    (bundle / "client.json").write_text(
        json.dumps({"api_base": "https://bundle.example", "auth_token": "rk_bundle"}),
        encoding="utf-8",
    )
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setenv("RACON_CLIENT_CONFIG", str(tmp_path / "missing.json"))

    config = load_client_config()

    assert config.api_base == "https://bundle.example"
    assert config.auth_token == "rk_bundle"


def test_coordinator_url_is_parsed_from_client_json(monkeypatch, tmp_path):
    _isolate(monkeypatch, tmp_path)
    target = tmp_path / "client.json"
    monkeypatch.setenv("RACON_CLIENT_CONFIG", str(target))
    target.write_text(
        json.dumps(
            {
                "api_base": "https://racon.example",
                "auth_token": "tok",
                "coordinator_url": "https://coord.example/",
            }
        ),
        encoding="utf-8",
    )

    config = load_client_config()

    assert config.coordinator_url == "https://coord.example"
    assert config.to_dict()["coordinator_url"] == "https://coord.example"


def test_missing_config_is_reported_as_unconfigured(monkeypatch, tmp_path):
    _isolate(monkeypatch, tmp_path)
    monkeypatch.setenv("RACON_CLIENT_CONFIG", str(tmp_path / "missing.json"))
    monkeypatch.chdir(tmp_path)

    config = load_client_config()

    assert config.configured is False
