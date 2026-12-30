"""PostgreSQL storage for the RACoN web chat.

These tables are deliberately separate from the coordinator's own schema: the web chat is
a public-facing surface with its own users, sessions, conversations and messages, and it
must never be able to alter the orchestration tables it shares a database with.
"""
from __future__ import annotations

import logging
import os
import shutil
import subprocess
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Iterator, Optional

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
    func,
)
from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

from config import settings

logger = logging.getLogger("racon.chat.db")

_LOCK = threading.RLock()
_engine: Optional[Engine] = None
_factory: Optional[sessionmaker] = None
_engine_url: Optional[str] = None


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class Base(DeclarativeBase):
    pass


class WebChatUser(Base):
    """A person who signed up for the public web chat."""

    __tablename__ = "web_chat_users"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    email: Mapped[str] = mapped_column(String(255), nullable=False, unique=True, index=True)
    display_name: Mapped[str] = mapped_column(String(80), nullable=False, default="")
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    google_sub: Mapped[Optional[str]] = mapped_column(
        String(255), nullable=True, unique=True, index=True
    )
    avatar_url: Mapped[Optional[str]] = mapped_column(String(512), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    last_login_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class WebChatUserMemory(Base):
    """A durable fact or preference remembered for one signed-in user."""

    __tablename__ = "web_chat_user_memory"
    __table_args__ = (
        UniqueConstraint("user_id", "normalized", name="uq_web_chat_user_memory_user_norm"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("web_chat_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    content: Mapped[str] = mapped_column(Text, nullable=False)
    normalized: Mapped[str] = mapped_column(Text, nullable=False)
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="manual")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )


class WebChatSession(Base):
    """A browser session. Anonymous sessions carry the free-prompt allowance."""

    __tablename__ = "web_chat_sessions"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    user_id: Mapped[Optional[str]] = mapped_column(
        String(36), ForeignKey("web_chat_users.id", ondelete="CASCADE"), nullable=True, index=True
    )
    is_guest: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    prompts_used: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    last_seen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False)
    user_agent: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    ip_address: Mapped[str] = mapped_column(String(64), nullable=False, default="")


class WebChatConversation(Base):
    """One chat thread belonging to a user, or to a guest session before login."""

    __tablename__ = "web_chat_conversations"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    user_id: Mapped[Optional[str]] = mapped_column(
        String(36), ForeignKey("web_chat_users.id", ondelete="CASCADE"), nullable=True, index=True
    )
    session_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("web_chat_sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    title: Mapped[str] = mapped_column(String(160), nullable=False, default="New chat")
    preferred_node_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )


class WebChatConversationShare(Base):
    """Read-only share link for one authenticated user's conversation."""

    __tablename__ = "web_chat_conversation_shares"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    conversation_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("web_chat_conversations.id", ondelete="CASCADE"),
        nullable=False,
        unique=True,
        index=True,
    )
    owner_user_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("web_chat_users.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    token: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    recipient_email: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    view_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )
    last_viewed_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class WebChatMessage(Base):
    """One message in a conversation, with the surface that produced it."""

    __tablename__ = "web_chat_messages"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    conversation_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("web_chat_conversations.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    content: Mapped[str] = mapped_column(Text, nullable=False, default="")
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="user")
    model: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    node_id: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    duration_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    sources: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)
    rag_sources: Mapped[Optional[list]] = mapped_column(JSON, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )


class WebChatRagDocument(Base):
    """One private PDF uploaded by a web-chat user for their knowledge base."""

    __tablename__ = "web_chat_rag_documents"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("web_chat_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    filename: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    title: Mapped[str] = mapped_column(String(255), nullable=False, default="")
    size_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    page_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    chunk_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="ready")
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    sha256: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    embedding_model: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, onupdate=utcnow, nullable=False
    )


class WebChatRagChunk(Base):
    """One embedded passage from a user's private PDF, scoped to that user."""

    __tablename__ = "web_chat_rag_chunks"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    document_id: Mapped[str] = mapped_column(
        String(36),
        ForeignKey("web_chat_rag_documents.id", ondelete="CASCADE"),
        nullable=False,
        index=True,
    )
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("web_chat_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    chunk_index: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    page_start: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    page_end: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    content: Mapped[str] = mapped_column(Text, nullable=False)
    embedding: Mapped[list] = mapped_column(JSON, nullable=False)
    embedding_model: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )


class WebChatWebCache(Base):
    """Short-TTL cache of SearXNG search results for the web chat."""

    __tablename__ = "web_chat_web_cache"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    query_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    query: Mapped[str] = mapped_column(Text, nullable=False)
    sources: Mapped[list] = mapped_column(JSON, nullable=False)
    context: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    expires_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True, index=True
    )


class WebChatSemanticCache(Base):
    """A cached assistant answer keyed by the semantic embedding of the user prompt."""

    __tablename__ = "web_chat_semantic_cache"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    prompt_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    prompt: Mapped[str] = mapped_column(Text, nullable=False)
    normalized_prompt: Mapped[str] = mapped_column(Text, nullable=False)
    response: Mapped[str] = mapped_column(Text, nullable=False)
    embedding: Mapped[list] = mapped_column(JSON, nullable=False)
    embedding_model: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    source: Mapped[str] = mapped_column(String(16), nullable=False, default="server")
    model: Mapped[str] = mapped_column(String(128), nullable=False, default="")
    node_id: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    hit_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    last_hit_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    expires_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True, index=True
    )


class WebChatDeviceAuth(Base):
    """Short-lived device authorization request for a desktop sign-in."""

    __tablename__ = "web_chat_device_auth"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    device_code_hash: Mapped[str] = mapped_column(
        String(64), nullable=False, unique=True, index=True
    )
    user_code: Mapped[str] = mapped_column(String(16), nullable=False, unique=True, index=True)
    device_name: Mapped[str] = mapped_column(String(100), nullable=False, default="")
    platform: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    app_version: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    status: Mapped[str] = mapped_column(String(16), nullable=False, default="pending", index=True)
    user_id: Mapped[Optional[str]] = mapped_column(
        String(36), ForeignKey("web_chat_users.id", ondelete="CASCADE"), nullable=True, index=True
    )
    device_id: Mapped[Optional[str]] = mapped_column(String(36), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), nullable=False, index=True)
    approved_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    consumed_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    ip_address: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    user_agent: Mapped[str] = mapped_column(String(255), nullable=False, default="")


class WebChatDesktopDevice(Base):
    """A desktop app install linked to a signed-in RACoN account."""

    __tablename__ = "web_chat_desktop_devices"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    user_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("web_chat_users.id", ondelete="CASCADE"), nullable=False, index=True
    )
    device_name: Mapped[str] = mapped_column(String(100), nullable=False, default="")
    platform: Mapped[str] = mapped_column(String(64), nullable=False, default="")
    app_version: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    api_key_id: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    last_login_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=utcnow, nullable=False
    )
    revoked_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


def _postgres_credentials() -> dict[str, str]:
    return {
        "user": os.environ.get("POSTGRES_USER", "racon").strip() or "racon",
        "password": os.environ.get("POSTGRES_PASSWORD", ""),
        "database": os.environ.get("POSTGRES_DB", "racon").strip() or "racon",
        "port": os.environ.get("POSTGRES_PORT", "5432").strip() or "5432",
    }


def _container_ip(container: str) -> Optional[str]:
    """Ask Docker for the database container's address on its compose network.

    The coordinator's PostgreSQL publishes no host port, so the chat reaches it over the
    bridge. The address is resolved on demand instead of hard-coded because a recreate
    can move it.
    """
    if not shutil.which("docker"):
        return None
    try:
        result = subprocess.run(
            [
                "docker",
                "inspect",
                "-f",
                "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
                container,
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        logger.warning("Could not inspect %s: %s", container, exc)
        return None
    if result.returncode != 0:
        logger.warning("docker inspect %s failed: %s", container, result.stderr.strip())
        return None
    addresses = [item.strip() for item in result.stdout.split() if item.strip()]
    return addresses[0] if addresses else None


def build_database_url() -> str:
    if settings.database_url:
        return settings.database_url
    creds = _postgres_credentials()
    host = _container_ip(settings.postgres_container) or settings.postgres_container
    return (
        f"postgresql+psycopg2://{creds['user']}:{creds['password']}"
        f"@{host}:{creds['port']}/{creds['database']}"
    )


def _new_engine(url: str) -> Engine:
    return create_engine(
        url,
        future=True,
        pool_pre_ping=True,
        pool_recycle=1800,
        pool_size=5,
        max_overflow=10,
    )


def init_db() -> Engine:
    global _engine, _factory, _engine_url
    with _LOCK:
        url = build_database_url()
        _engine = _new_engine(url)
        _factory = sessionmaker(bind=_engine, autoflush=False, expire_on_commit=False)
        _engine_url = url
        Base.metadata.create_all(bind=_engine)
        with _engine.begin() as conn:
            conn.execute(
                text(
                    "ALTER TABLE web_chat_semantic_cache "
                    "ADD COLUMN IF NOT EXISTS embedding_model VARCHAR(64) NOT NULL DEFAULT ''"
                )
            )
            conn.execute(
                text(
                    "ALTER TABLE web_chat_messages "
                    "ADD COLUMN IF NOT EXISTS sources JSON"
                )
            )
            conn.execute(
                text(
                    "ALTER TABLE web_chat_messages "
                    "ADD COLUMN IF NOT EXISTS rag_sources JSON"
                )
            )
            conn.execute(
                text(
                    "ALTER TABLE web_chat_conversations "
                    "ADD COLUMN IF NOT EXISTS preferred_node_id VARCHAR(64)"
                )
            )
            conn.execute(
                text(
                    "ALTER TABLE web_chat_users "
                    "ADD COLUMN IF NOT EXISTS google_sub VARCHAR(255)"
                )
            )
            conn.execute(
                text(
                    "ALTER TABLE web_chat_users "
                    "ADD COLUMN IF NOT EXISTS avatar_url VARCHAR(512)"
                )
            )
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS ix_web_chat_users_google_sub "
                    "ON web_chat_users (google_sub)"
                )
            )
            conn.execute(
                text(
                    """
                    DO $$
                    BEGIN
                      IF to_regclass('public.api_keys') IS NOT NULL THEN
                        ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS user_id VARCHAR(36);
                        CREATE INDEX IF NOT EXISTS ix_api_keys_user_id ON api_keys (user_id);
                        IF NOT EXISTS (
                          SELECT 1 FROM pg_constraint WHERE conname = 'api_keys_user_id_fkey'
                        ) THEN
                          ALTER TABLE api_keys ADD CONSTRAINT api_keys_user_id_fkey
                            FOREIGN KEY (user_id) REFERENCES web_chat_users(id) ON DELETE CASCADE;
                        END IF;
                        CREATE UNIQUE INDEX IF NOT EXISTS uq_api_keys_user_active
                          ON api_keys (user_id)
                          WHERE user_id IS NOT NULL AND revoked_at IS NULL;
                      END IF;
                    END $$;
                    """
                )
            )
        safe = url.split("@")[-1]
        logger.info("Web chat database ready at %s", safe)
        return _engine


def _rebuild_engine() -> None:
    """Re-resolve the database address after a connection failure."""
    global _engine, _factory, _engine_url
    with _LOCK:
        url = build_database_url()
        if url == _engine_url and _engine is not None:
            return
        old = _engine
        _engine = _new_engine(url)
        _factory = sessionmaker(bind=_engine, autoflush=False, expire_on_commit=False)
        _engine_url = url
        if old is not None:
            old.dispose()
        logger.warning("Web chat database address re-resolved to %s", url.split("@")[-1])


@contextmanager
def session_scope() -> Iterator[Session]:
    """Yield a committed session, reconnecting first if the container address moved."""
    global _factory
    if _factory is None:
        init_db()
    assert _factory is not None
    session: Session = _factory()
    try:
        # Take the connection before the caller runs anything, so a database container
        # that was recreated at a new address is detected here and not mid-request.
        session.connection()
    except OperationalError as exc:
        logger.warning("Database connection failed (%s); re-resolving the host", exc)
        session.close()
        _rebuild_engine()
        assert _factory is not None
        session = _factory()
    try:
        yield session
        session.commit()
    except Exception:
        session.rollback()
        raise
    finally:
        session.close()


def new_expiry() -> datetime:
    return utcnow() + timedelta(days=settings.session_ttl_days)


def message_to_dict(message: WebChatMessage) -> dict[str, Any]:
    return {
        "id": message.id,
        "conversation_id": message.conversation_id,
        "role": message.role,
        "content": message.content,
        "source": message.source,
        "model": message.model,
        "node_id": message.node_id,
        "duration_ms": message.duration_ms,
        "sources": message.sources or [],
        "rag_sources": message.rag_sources or [],
        "created_at": message.created_at.isoformat() if message.created_at else None,
    }


def conversation_to_dict(conversation: WebChatConversation) -> dict[str, Any]:
    return {
        "id": conversation.id,
        "title": conversation.title,
        "created_at": conversation.created_at.isoformat() if conversation.created_at else None,
        "updated_at": conversation.updated_at.isoformat() if conversation.updated_at else None,
    }


__all__ = [
    "Base",
    "WebChatConversation",
    "WebChatConversationShare",
    "WebChatMessage",
    "WebChatRagChunk",
    "WebChatRagDocument",
    "WebChatSemanticCache",
    "WebChatWebCache",
    "WebChatSession",
    "WebChatUser",
    "WebChatUserMemory",
    "conversation_to_dict",
    "init_db",
    "message_to_dict",
    "new_expiry",
    "session_scope",
    "utcnow",
]
