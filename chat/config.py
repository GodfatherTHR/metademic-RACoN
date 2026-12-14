"""Configuration for the RACoN web chat service.

Every value can be overridden through the environment. The service also reads a
``chat.env`` file next to this module so the deployed unit keeps its secrets in one
mode-600 file instead of the systemd unit.
"""
from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

ENV_FILE = Path(__file__).resolve().parent / "chat.env"

DEFAULT_SERVER_MODEL = "llama3.2:1b-instruct-q4_K_M"

SYSTEM_PROMPT = (
    "You are RACoN, a private distributed AI network that pools several machines behind "
    "one endpoint. Answer the person directly and helpfully in plain language. Be concise "
    "unless they ask for detail. If you do not know something, say so instead of guessing."
)


def _load_env_file() -> None:
    if not ENV_FILE.is_file():
        return
    for raw in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


_load_env_file()


def _text(name: str, default: str) -> str:
    value = os.environ.get(name, "").strip()
    return value or default


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "").strip())
    except (TypeError, ValueError):
        return default


def _float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, "").strip())
    except (TypeError, ValueError):
        return default


@dataclass(frozen=True)
class Settings:
    host: str
    port: int
    coordinator_url: str
    coordinator_token: str
    ollama_url: str
    ollama_keep_alive: str
    server_model: str
    database_url: str
    postgres_container: str
    free_prompts: int
    session_ttl_days: int
    availability_timeout_s: float
    node_timeout_s: float
    node_queue_timeout_s: float
    ollama_timeout_s: float
    max_message_chars: int
    history_messages: int
    max_tokens: int
    temperature: float

    @property
    def cookie_name(self) -> str:
        return "racon_chat_session"


def load_settings() -> Settings:
    return Settings(
        # Bound to the Docker bridge address so the website container can proxy to it
        # through host.docker.internal while the LAN cannot reach the chat directly.
        host=_text("RACON_CHAT_HOST", "172.17.0.1"),
        port=_int("RACON_CHAT_PORT", 8080),
        coordinator_url=_text("RACON_CHAT_COORDINATOR_URL", "http://127.0.0.1:8765").rstrip("/"),
        coordinator_token=_text("RACON_CHAT_COORDINATOR_TOKEN", ""),
        ollama_url=_text("RACON_CHAT_OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/"),
        ollama_keep_alive=_text("RACON_CHAT_OLLAMA_KEEP_ALIVE", "30m"),
        server_model=_text("RACON_CHAT_SERVER_MODEL", DEFAULT_SERVER_MODEL),
        database_url=_text("RACON_CHAT_DATABASE_URL", ""),
        postgres_container=_text("RACON_CHAT_POSTGRES_CONTAINER", "racn-postgres"),
        free_prompts=max(0, _int("RACON_CHAT_FREE_PROMPTS", 3)),
        session_ttl_days=max(1, _int("RACON_CHAT_SESSION_TTL_DAYS", 30)),
        availability_timeout_s=_float("RACON_CHAT_AVAILABILITY_TIMEOUT", 2.0),
        node_timeout_s=_float("RACON_CHAT_NODE_TIMEOUT", 240.0),
        node_queue_timeout_s=_float("RACON_CHAT_NODE_QUEUE_TIMEOUT", 120.0),
        ollama_timeout_s=_float("RACON_CHAT_OLLAMA_TIMEOUT", 300.0),
        max_message_chars=_int("RACON_CHAT_MAX_MESSAGE_CHARS", 8000),
        history_messages=_int("RACON_CHAT_HISTORY_MESSAGES", 12),
        max_tokens=_int("RACON_CHAT_MAX_TOKENS", 1024),
        temperature=_float("RACON_CHAT_TEMPERATURE", 0.7),
    )


settings = load_settings()
