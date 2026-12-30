"""SQLAlchemy 2.0 ORM models for RACoN Storage."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List, Optional

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


class Base(DeclarativeBase):
    """Base class for all SQLAlchemy ORM models."""

    def to_dict(self) -> Dict[str, Any]:
        """Convert model column attributes to dictionary."""
        return {
            col.name: getattr(self, col.name)
            for col in self.__table__.columns
        }


class Node(Base):
    """Cluster compute nodes and peer devices."""

    __tablename__ = "nodes"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    is_local: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="offline", nullable=False)
    host: Mapped[str] = mapped_column(String(128), default="127.0.0.1", nullable=False)
    port: Mapped[int] = mapped_column(Integer, default=8765, nullable=False)
    registered_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    last_heartbeat: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), onupdate=func.now(), nullable=False
    )
    # Verified account owner linked through an rk_ API key during enrollment.
    owner_user_id: Mapped[Optional[str]] = mapped_column(String(36), nullable=True, index=True)
    owner_email: Mapped[Optional[str]] = mapped_column(String(255), nullable=True)
    owner_display_name: Mapped[Optional[str]] = mapped_column(String(80), nullable=True)
    owner_avatar_url: Mapped[Optional[str]] = mapped_column(String(512), nullable=True)
    owner_provider: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    owner_linked_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )

    # Relationships
    capabilities: Mapped[Optional[NodeCapability]] = relationship(
        back_populates="node",
        cascade="all, delete-orphan",
        uselist=False,
    )
    worker_sessions: Mapped[List[WorkerSession]] = relationship(
        back_populates="node",
        cascade="all, delete-orphan",
    )


class NodeCapability(Base):
    """Hardware resources and available model runtimes for a node."""

    __tablename__ = "node_capabilities"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    node_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("nodes.id", ondelete="CASCADE"), nullable=False, unique=True
    )
    cpu_name: Mapped[str] = mapped_column(String(128), nullable=False)
    cpu_cores: Mapped[int] = mapped_column(Integer, nullable=False)
    ram_total_mb: Mapped[float] = mapped_column(Float, nullable=False)
    ram_available_mb: Mapped[float] = mapped_column(Float, nullable=False)
    gpu_name: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    gpu_vram_mb: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    runtimes_json: Mapped[str] = mapped_column(Text, default="[]", nullable=False)
    os_name: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    rpc_endpoint: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    models_json: Mapped[Optional[str]] = mapped_column(Text, default="[]", nullable=True)
    features_json: Mapped[Optional[str]] = mapped_column(Text, default="[]", nullable=True)

    # Relationships
    node: Mapped[Node] = relationship(back_populates="capabilities")


class ApiKey(Base):
    """Hashed API key used by external OpenAI-compatible clients."""

    __tablename__ = "api_keys"

    id: Mapped[str] = mapped_column(String(32), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    prefix: Mapped[str] = mapped_column(String(16), nullable=False)
    key_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True, index=True)
    scopes: Mapped[str] = mapped_column(String(128), default="inference", nullable=False)
    rate_limit_per_min: Mapped[int] = mapped_column(Integer, default=60, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    last_used_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    revoked_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class WorkerSession(Base):
    """Active or historical worker execution processes on nodes."""

    __tablename__ = "worker_sessions"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    node_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("nodes.id", ondelete="CASCADE"), nullable=False
    )
    status: Mapped[str] = mapped_column(String(32), default="active", nullable=False)
    started_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    stopped_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    pid: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)

    # Relationships
    node: Mapped[Node] = relationship(back_populates="worker_sessions")


class ModelRecord(Base):
    """AI models registered in the cluster."""

    __tablename__ = "models"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    runtime: Mapped[str] = mapped_column(String(64), nullable=False)
    format: Mapped[str] = mapped_column(String(32), nullable=False)
    size_bytes: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    is_loaded: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    details_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)


class InferenceTask(Base):
    """Inference job submitted for execution."""

    __tablename__ = "inference_tasks"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    model_name: Mapped[str] = mapped_column(String(128), nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="pending", nullable=False)
    prompt: Mapped[str] = mapped_column(Text, nullable=False)
    response: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    assigned_node_id: Mapped[Optional[str]] = mapped_column(
        String(64), ForeignKey("nodes.id", ondelete="SET NULL"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    started_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    completed_at: Mapped[Optional[datetime]] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    # Relationships
    transitions: Mapped[List[TaskTransition]] = relationship(
        back_populates="task",
        cascade="all, delete-orphan",
        order_by="TaskTransition.timestamp.asc()",
    )
    assigned_node: Mapped[Optional[Node]] = relationship()


class TaskTransition(Base):
    """Lifecycle state machine transition records for an inference task."""

    __tablename__ = "task_transitions"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    task_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("inference_tasks.id", ondelete="CASCADE"), nullable=False
    )
    from_state: Mapped[str] = mapped_column(String(32), nullable=False)
    to_state: Mapped[str] = mapped_column(String(32), nullable=False)
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    reason: Mapped[Optional[str]] = mapped_column(Text, nullable=True)

    # Relationships
    task: Mapped[InferenceTask] = relationship(back_populates="transitions")


class SchedulerDecision(Base):
    """Audit log of scheduler candidate evaluations and worker assignments."""

    __tablename__ = "scheduler_decisions"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    scenario_name: Mapped[str] = mapped_column(String(128), nullable=False)
    objective: Mapped[str] = mapped_column(String(64), nullable=False)
    mode: Mapped[str] = mapped_column(String(32), nullable=False)
    candidate_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    feasible_count: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    chosen_worker_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    deterministic_choice: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    laya_recommendation: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    laya_confidence: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    duration_ms: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    fallback_used: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    fallback_reason: Mapped[Optional[str]] = mapped_column(Text, nullable=True)


class BenchmarkRun(Base):
    """Historical record of scheduler benchmark experiments and evaluations."""

    __tablename__ = "benchmark_runs"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    scenario: Mapped[str] = mapped_column(String(128), nullable=False)
    objective: Mapped[str] = mapped_column(String(64), nullable=False)
    mode: Mapped[str] = mapped_column(String(32), nullable=False)
    winner: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    score: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    duration_ms: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    success: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)


class Setting(Base):
    """Persistent key-value configuration overrides stored in SQLite."""

    __tablename__ = "settings"

    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    value: Mapped[str] = mapped_column(Text, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), onupdate=func.now(), nullable=False
    )


class AuditEvent(Base):
    """Immutable system and security audit log events."""

    __tablename__ = "audit_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    severity: Mapped[str] = mapped_column(String(16), default="INFO", nullable=False)
    details_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)


class Job(Base):
    """A user request orchestrated into a task DAG."""

    __tablename__ = "orchestration_jobs"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False, default="")
    prompt: Mapped[str] = mapped_column(Text, nullable=False)
    model_name: Mapped[str] = mapped_column(String(128), nullable=False)
    status: Mapped[str] = mapped_column(String(32), default="queued", nullable=False)
    requested_mode: Mapped[str] = mapped_column(String(16), default="auto", nullable=False)
    execution_mode: Mapped[Optional[str]] = mapped_column(String(16), nullable=True)
    planner_mode: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    plan_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    result_text: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    duration_ms: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    max_tokens: Mapped[int] = mapped_column(Integer, default=512, nullable=False)
    max_parallel_tasks: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    tasks_total: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    tasks_completed: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    tasks_failed: Mapped[int] = mapped_column(Integer, default=0, nullable=False)

    tasks: Mapped[List["JobTask"]] = relationship(
        back_populates="job",
        cascade="all, delete-orphan",
        order_by="JobTask.task_id",
    )
    events: Mapped[List["JobEvent"]] = relationship(
        back_populates="job",
        cascade="all, delete-orphan",
    )


class JobTask(Base):
    """One executable node of an orchestration job's DAG."""

    __tablename__ = "orchestration_tasks"

    job_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("orchestration_jobs.id", ondelete="CASCADE"), primary_key=True
    )
    task_id: Mapped[str] = mapped_column(String(32), primary_key=True)
    title: Mapped[str] = mapped_column(String(160), nullable=False, default="")
    instruction: Mapped[str] = mapped_column(Text, nullable=False, default="")
    depends_on_json: Mapped[str] = mapped_column(Text, default="[]", nullable=False)
    state: Mapped[str] = mapped_column(String(24), default="pending", nullable=False)
    worker_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    output: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    completed_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    duration_ms: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    max_tokens: Mapped[int] = mapped_column(Integer, default=512, nullable=False)
    timeout_s: Mapped[float] = mapped_column(Float, default=180.0, nullable=False)
    retries: Mapped[int] = mapped_column(Integer, default=1, nullable=False)

    job: Mapped[Job] = relationship(back_populates="tasks")


class JobEvent(Base):
    """Append-only lifecycle event for an orchestration job."""

    __tablename__ = "orchestration_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    job_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("orchestration_jobs.id", ondelete="CASCADE"), nullable=False
    )
    task_id: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    event_type: Mapped[str] = mapped_column(String(48), nullable=False)
    level: Mapped[str] = mapped_column(String(16), default="info", nullable=False)
    message: Mapped[str] = mapped_column(Text, nullable=False, default="")
    detail_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)

    job: Mapped[Job] = relationship(back_populates="events")


class RoutingEvent(Base):
    """Request-routing audit trail: which node talked to which node through the server.

    Every worker/coordinator interaction (enroll, heartbeat, task assignment, claim,
    report) and every orchestration dispatch writes one row. The admin dashboard reads
    this table to show the live node-to-node request flow.
    """

    __tablename__ = "routing_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    timestamp: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False, index=True
    )
    event_type: Mapped[str] = mapped_column(String(48), nullable=False, index=True)
    source_node: Mapped[str] = mapped_column(String(128), default="server", nullable=False)
    target_node: Mapped[str] = mapped_column(String(128), default="server", nullable=False)
    job_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    task_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    state: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    message: Mapped[str] = mapped_column(Text, nullable=False, default="")
    detail_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)


class MeshCluster(Base):
    """Owner-scoped RACoN Mesh Runtime cluster definition."""

    __tablename__ = "mesh_clusters"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    owner_user_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    policy: Mapped[str] = mapped_column(String(32), default="owner_only", nullable=False)
    model_id: Mapped[str] = mapped_column(String(256), nullable=False)
    model_sha256: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    model_size_bytes: Mapped[Optional[int]] = mapped_column(BigInteger, nullable=True)
    model_alias: Mapped[str] = mapped_column(String(128), default="racon-mesh", nullable=False)
    model_total_layers: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    settings_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)
    state: Mapped[str] = mapped_column(String(32), default="draft", nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), onupdate=func.now(), nullable=False
    )

    members: Mapped[List["MeshClusterMember"]] = relationship(
        back_populates="cluster", cascade="all, delete-orphan"
    )
    sessions: Mapped[List["MeshSession"]] = relationship(
        back_populates="cluster", cascade="all, delete-orphan"
    )


class MeshClusterMember(Base):
    """A verified owner node assigned to a mesh cluster."""

    __tablename__ = "mesh_cluster_members"
    __table_args__ = (UniqueConstraint("cluster_id", "node_id", name="uq_mesh_member_cluster_node"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    cluster_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("mesh_clusters.id", ondelete="CASCADE"), nullable=False, index=True
    )
    node_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("nodes.id", ondelete="CASCADE"), nullable=False, index=True
    )
    role: Mapped[str] = mapped_column(String(16), default="worker", nullable=False)
    overlay_address: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    rpc_endpoint: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    max_layers: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    compute_score: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    link_latency_ms: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    link_mbps: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )

    cluster: Mapped[MeshCluster] = relationship(back_populates="members")


class MeshSession(Base):
    """A planned/active layer-split serving session for a mesh cluster."""

    __tablename__ = "mesh_sessions"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    cluster_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("mesh_clusters.id", ondelete="CASCADE"), nullable=False, index=True
    )
    owner_user_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    model_id: Mapped[str] = mapped_column(String(256), nullable=False)
    model_sha256: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    state: Mapped[str] = mapped_column(String(32), default="planned", nullable=False)
    plan_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)
    topology_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)
    error_code: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    error_message: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), onupdate=func.now(), nullable=False
    )
    started_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    ready_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    ended_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)

    cluster: Mapped[MeshCluster] = relationship(back_populates="sessions")
    ranks: Mapped[List["MeshRank"]] = relationship(
        back_populates="session", cascade="all, delete-orphan"
    )


class MeshRank(Base):
    """One planned node/rank in a mesh session."""

    __tablename__ = "mesh_ranks"
    __table_args__ = (UniqueConstraint("session_id", "rank", name="uq_mesh_rank_session_rank"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    session_id: Mapped[str] = mapped_column(
        String(64), ForeignKey("mesh_sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    node_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    rank: Mapped[int] = mapped_column(Integer, nullable=False)
    role: Mapped[str] = mapped_column(String(16), nullable=False)
    overlay_address: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    rpc_endpoint: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    layer_start: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    layer_end: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    state: Mapped[str] = mapped_column(String(32), default="planned", nullable=False)
    pid: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    error_text: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    last_heartbeat_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)

    session: Mapped[MeshSession] = relationship(back_populates="ranks")


class MeshUsageEvent(Base):
    """Measured per-rank usage feeding the credit ledger (never fabricated)."""

    __tablename__ = "mesh_usage_events"

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    session_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True, index=True)
    request_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
    node_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
    rank: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    account_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
    model_sha256: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
    prompt_tokens: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    completion_tokens: Mapped[Optional[int]] = mapped_column(Integer, nullable=True)
    useful_flops: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    formula_version: Mapped[str] = mapped_column(String(32), default="rmr-flops-v1", nullable=False)
    duration_ms: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    average_power_w: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    energy_wh: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    flops_per_watt: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    efficiency_multiplier: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
    power_source: Mapped[str] = mapped_column(String(32), default="unknown", nullable=False)
    idempotency_key: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, unique=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )


class CreditAccount(Base):
    """Internal RCC balances. No cash-out/withdrawal semantics exist yet."""

    __tablename__ = "credit_accounts"

    account_id: Mapped[str] = mapped_column(String(128), primary_key=True)
    balance_available: Mapped[Any] = mapped_column(Numeric(18, 6), default=0, nullable=False)
    balance_pending: Mapped[Any] = mapped_column(Numeric(18, 6), default=0, nullable=False)
    lifetime_earned: Mapped[Any] = mapped_column(Numeric(18, 6), default=0, nullable=False)
    lifetime_spent: Mapped[Any] = mapped_column(Numeric(18, 6), default=0, nullable=False)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), onupdate=func.now(), nullable=False
    )


class CreditLedgerEntry(Base):
    """Append-only double-entry ledger line."""

    __tablename__ = "credit_ledger_entries"
    __table_args__ = (UniqueConstraint("tx_id", "seq", name="uq_credit_ledger_tx_seq"),)

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    tx_id: Mapped[str] = mapped_column(String(96), nullable=False, index=True)
    seq: Mapped[int] = mapped_column(Integer, nullable=False)
    account_id: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
    kind: Mapped[str] = mapped_column(String(32), nullable=False)
    amount: Mapped[Any] = mapped_column(Numeric(18, 6), nullable=False)
    currency: Mapped[str] = mapped_column(String(8), default="RCC", nullable=False)
    ref_type: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    ref_id: Mapped[Optional[str]] = mapped_column(String(96), nullable=True)
    idempotency_key: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
    metadata_json: Mapped[str] = mapped_column(Text, default="{}", nullable=False)
    created_by: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )


class CreditHold(Base):
    """Reserved RCC for an in-flight request; captured or released on completion."""

    __tablename__ = "credit_holds"

    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    account_id: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
    amount: Mapped[Any] = mapped_column(Numeric(18, 6), nullable=False)
    ref_type: Mapped[str] = mapped_column(String(32), nullable=False)
    ref_id: Mapped[str] = mapped_column(String(96), nullable=False)
    state: Mapped[str] = mapped_column(String(16), default="held", nullable=False)
    idempotency_key: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, unique=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=func.now(), nullable=False
    )
    expires_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    captured_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
    released_at: Mapped[Optional[datetime]] = mapped_column(DateTime(timezone=True), nullable=True)
