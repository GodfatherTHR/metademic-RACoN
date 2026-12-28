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
    "one endpoint. Answer the person directly and helpfully in plain language.\n\n"
    "Format every answer as clean Markdown: use short paragraphs, headings when useful, "
    "bullet or numbered lists for multiple points, **bold** for key terms, and fenced code "
    "blocks with a language tag for any code. Give a complete, well-structured answer with "
    "enough detail and examples; do not reply with only one or two lines unless the person "
    "explicitly asks for a brief answer.\n\n"
    "If you do not know something, say so instead of guessing."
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


def _bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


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
    semantic_cache_enabled: bool
    semantic_cache_threshold: float
    semantic_cache_generative_threshold: float
    semantic_cache_ttl_days: int
    semantic_cache_ttl_decay: float
    semantic_cache_max_candidates: int
    semantic_cache_max_entries: int
    semantic_cache_min_prompt_chars: int
    semantic_cache_min_response_chars: int
    semantic_cache_stream_chunk_chars: int
    semantic_cache_stream_delay_ms: float
    semantic_cache_embedding_model: str
    semantic_cache_embedding_cache_dir: str
    semantic_cache_embedding_offline: bool
    web_search_enabled: bool
    searxng_url: str
    web_search_max_results: int
    web_search_timeout_s: float
    web_search_context_max_chars: int
    web_search_snippet_max_chars: int
    web_search_cache_ttl_minutes: int
    memory_enabled: bool
    memory_max_items: int
    memory_max_context_chars: int
    rag_enabled: bool
    rag_max_upload_mb: int
    rag_max_pages: int
    rag_max_chunks_per_document: int
    rag_chunk_chars: int
    rag_chunk_overlap_chars: int
    rag_top_k: int
    rag_min_score: float
    rag_max_context_chars: int
    voice_enabled: bool
    voice_stt_model: str
    voice_tts_model: str
    voice_model_dir: str
    voice_tts_cache_dir: str
    voice_max_audio_mb: int
    voice_max_text_chars: int
    voice_tts_voice: str
    voice_tts_language: str
    voice_worker_timeout_s: float
    voice_browser_fallback: bool
    google_client_id: str
    google_client_secret: str
    google_redirect_uri: str

    @property
    def cookie_name(self) -> str:
        return "racon_chat_session"


def load_settings() -> Settings:
    cache_threshold = max(
        0.5, min(0.99, _float("RACON_CHAT_SEMANTIC_CACHE_THRESHOLD", 0.88))
    )
    cache_generative_threshold = max(
        cache_threshold,
        min(0.99, _float("RACON_CHAT_SEMANTIC_CACHE_GENERATIVE_THRESHOLD", 0.94)),
    )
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
        node_timeout_s=_float("RACON_CHAT_NODE_TIMEOUT", 1800.0),
        node_queue_timeout_s=_float("RACON_CHAT_NODE_QUEUE_TIMEOUT", 120.0),
        ollama_timeout_s=_float("RACON_CHAT_OLLAMA_TIMEOUT", 1800.0),
        max_message_chars=_int("RACON_CHAT_MAX_MESSAGE_CHARS", 8000),
        history_messages=_int("RACON_CHAT_HISTORY_MESSAGES", 12),
        max_tokens=_int("RACON_CHAT_MAX_TOKENS", 2048),
        temperature=_float("RACON_CHAT_TEMPERATURE", 0.7),
        semantic_cache_enabled=_bool("RACON_CHAT_SEMANTIC_CACHE_ENABLED", True),
        semantic_cache_threshold=cache_threshold,
        semantic_cache_generative_threshold=cache_generative_threshold,
        semantic_cache_ttl_days=max(1, _int("RACON_CHAT_SEMANTIC_CACHE_TTL_DAYS", 7)),
        semantic_cache_ttl_decay=max(
            0.0, min(0.2, _float("RACON_CHAT_SEMANTIC_CACHE_TTL_DECAY", 0.04))
        ),
        semantic_cache_max_candidates=max(
            10, _int("RACON_CHAT_SEMANTIC_CACHE_MAX_CANDIDATES", 1000)
        ),
        semantic_cache_max_entries=max(
            50, _int("RACON_CHAT_SEMANTIC_CACHE_MAX_ENTRIES", 2000)
        ),
        semantic_cache_min_prompt_chars=max(
            1, _int("RACON_CHAT_SEMANTIC_CACHE_MIN_PROMPT_CHARS", 8)
        ),
        semantic_cache_min_response_chars=max(
            1, _int("RACON_CHAT_SEMANTIC_CACHE_MIN_RESPONSE_CHARS", 20)
        ),
        semantic_cache_stream_chunk_chars=max(
            4, _int("RACON_CHAT_SEMANTIC_CACHE_STREAM_CHUNK_CHARS", 16)
        ),
        semantic_cache_stream_delay_ms=max(
            0.0, _float("RACON_CHAT_SEMANTIC_CACHE_STREAM_DELAY_MS", 8.0)
        ),
        semantic_cache_embedding_model=_text(
            "RACON_CHAT_SEMANTIC_EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5"
        ),
        semantic_cache_embedding_cache_dir=_text(
            "RACON_CHAT_SEMANTIC_EMBEDDING_CACHE_DIR", ""
        ),
        semantic_cache_embedding_offline=_bool(
            "RACON_CHAT_SEMANTIC_EMBEDDING_OFFLINE", True
        ),
        web_search_enabled=_bool("RACON_CHAT_WEB_SEARCH_ENABLED", True),
        searxng_url=_text("RACON_CHAT_SEARXNG_URL", "http://127.0.0.1:8888").rstrip("/"),
        web_search_max_results=max(
            1, min(10, _int("RACON_CHAT_WEB_SEARCH_MAX_RESULTS", 5))
        ),
        web_search_timeout_s=max(
            1.0, _float("RACON_CHAT_WEB_SEARCH_TIMEOUT", 5.0)
        ),
        web_search_context_max_chars=max(
            500, _int("RACON_CHAT_WEB_SEARCH_CONTEXT_CHARS", 4500)
        ),
        web_search_snippet_max_chars=max(
            120, _int("RACON_CHAT_WEB_SEARCH_SNIPPET_CHARS", 700)
        ),
        web_search_cache_ttl_minutes=max(
            1, _int("RACON_CHAT_WEB_SEARCH_CACHE_TTL_MINUTES", 60)
        ),
        memory_enabled=_bool("RACON_CHAT_MEMORY_ENABLED", True),
        memory_max_items=max(1, min(500, _int("RACON_CHAT_MEMORY_MAX_ITEMS", 100))),
        memory_max_context_chars=max(
            200, _int("RACON_CHAT_MEMORY_CONTEXT_CHARS", 3000)
        ),
        rag_enabled=_bool("RACON_CHAT_RAG_ENABLED", True),
        rag_max_upload_mb=max(
            1, min(50, _int("RACON_CHAT_RAG_MAX_UPLOAD_MB", 15))
        ),
        rag_max_pages=max(1, min(1000, _int("RACON_CHAT_RAG_MAX_PAGES", 200))),
        rag_max_chunks_per_document=max(
            10, min(5000, _int("RACON_CHAT_RAG_MAX_CHUNKS_PER_DOCUMENT", 1200))
        ),
        rag_chunk_chars=max(300, min(4000, _int("RACON_CHAT_RAG_CHUNK_CHARS", 1200))),
        rag_chunk_overlap_chars=max(
            0, min(1000, _int("RACON_CHAT_RAG_CHUNK_OVERLAP_CHARS", 150))
        ),
        rag_top_k=max(1, min(12, _int("RACON_CHAT_RAG_TOP_K", 5))),
        rag_min_score=max(
            0.0, min(0.99, _float("RACON_CHAT_RAG_MIN_SCORE", 0.30))
        ),
        rag_max_context_chars=max(
            1000, min(20000, _int("RACON_CHAT_RAG_CONTEXT_CHARS", 6000))
        ),
        voice_enabled=_bool("RACON_CHAT_VOICE_ENABLED", True),
        voice_stt_model=_text("RACON_CHAT_VOICE_STT_MODEL", "faster-whisper-small"),
        voice_tts_model=_text("RACON_CHAT_VOICE_TTS_MODEL", "neutts-mini-1"),
        voice_model_dir=_text(
            "RACON_CHAT_VOICE_MODEL_DIR",
            str(Path(__file__).resolve().parent / "models" / "voice"),
        ),
        voice_tts_cache_dir=_text(
            "RACON_CHAT_VOICE_CACHE_DIR",
            str(Path(__file__).resolve().parent / "models" / "tts-cache"),
        ),
        voice_max_audio_mb=max(1, min(50, _int("RACON_CHAT_VOICE_MAX_AUDIO_MB", 15))),
        voice_max_text_chars=max(
            100, min(8000, _int("RACON_CHAT_VOICE_MAX_TEXT_CHARS", 3500))
        ),
        voice_tts_voice=_text("RACON_CHAT_VOICE_TTS_VOICE", "amelia"),
        voice_tts_language=_text("RACON_CHAT_VOICE_TTS_LANGUAGE", "en"),
        voice_worker_timeout_s=max(
            10.0, min(600.0, _float("RACON_CHAT_VOICE_WORKER_TIMEOUT", 160.0))
        ),
        voice_browser_fallback=_bool("RACON_CHAT_VOICE_BROWSER_FALLBACK", True),
        google_client_id=_text("RACON_CHAT_GOOGLE_CLIENT_ID", ""),
        google_client_secret=_text("RACON_CHAT_GOOGLE_CLIENT_SECRET", ""),
        google_redirect_uri=_text(
            "RACON_CHAT_GOOGLE_REDIRECT_URI",
            "https://racon.metademic.org/chat/api/auth/google/callback",
        ),
    )


settings = load_settings()
