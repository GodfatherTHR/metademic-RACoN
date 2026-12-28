"""Typed versioned protocol schemas for RACoN coordinator-worker communication.

Enforces strict size limits, field boundaries, and cryptographic verification
per RACoN Detailed Architecture v1.0 and Production Master Plan.
"""
from __future__ import annotations

import time
from enum import Enum
from typing import Any, Dict, List, Optional
from pydantic import BaseModel, Field, field_validator

PROTOCOL_VERSION = "1.0.0"
MIN_SUPPORTED_VERSION = "1.0.0"

# Size limits (in bytes)
MAX_ENVELOPE_BYTES = 65536     # 64 KB for control messages
MAX_RESULT_BYTES = 262144      # 256 KB for task results
MAX_HEARTBEAT_BYTES = 8192     # 8 KB for heartbeats
MAX_STRING_FIELD_LENGTH = 4096


class NodeRole(str, Enum):
    CONTRIBUTOR = "contributor"
    REQUESTER = "requester"
    BOTH = "both"


class TrustState(str, Enum):
    PENDING = "pending"
    APPROVED = "approved"
    RESTRICTED = "restricted"
    REVOKED = "revoked"
    OFFLINE = "offline"


class TaskType(str, Enum):
    TEXT_COMPLETION = "text_completion"
    CHAT_COMPLETION = "chat_completion"
    EMBEDDING = "embedding"
    BENCHMARK_PROBE = "benchmark_probe"
    DISTRIBUTED_INFERENCE = "distributed_inference"
    SHARD_VERIFICATION = "shard_verification"
    AUDIO_TRANSCRIPTION = "audio_transcription"
    SPEECH_SYNTHESIS = "speech_synthesis"


class TaskState(str, Enum):
    QUEUED = "queued"
    VALIDATING = "validating"
    ASSIGNED = "assigned"
    RUNNING = "running"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class DataClass(str, Enum):
    PUBLIC = "public"


class HardwareCapabilities(BaseModel):
    cpu_name: str = Field(..., max_length=256)
    cpu_cores: int = Field(..., ge=1, le=512)
    ram_total_mb: float = Field(..., gt=0)
    ram_available_mb: float = Field(..., ge=0)
    gpu_name: Optional[str] = Field(None, max_length=256)
    gpu_vram_mb: Optional[float] = Field(None, ge=0)
    runtimes: List[str] = Field(default_factory=list, max_length=16)
    os_name: str = Field(..., max_length=128)
    is_simulated: bool = False
    rpc_endpoint: Optional[str] = Field(None, max_length=128)
    assigned_shards: List[str] = Field(default_factory=list, max_length=64)


class EnrollmentRequest(BaseModel):
    node_id: str = Field(..., min_length=8, max_length=64)
    public_key_hex: str = Field(..., min_length=64, max_length=64)
    invite_code: str = Field(..., min_length=6, max_length=64)
    role: NodeRole = NodeRole.CONTRIBUTOR
    capabilities: HardwareCapabilities
    protocol_version: str = Field(default=PROTOCOL_VERSION, max_length=16)
    timestamp: float = Field(default_factory=time.time)
    # Model inventory is telemetry, not an identity claim. It is added to the signed
    # payload only when present, so 1.1 agents (empty lists) keep their original signature.
    models: List[str] = Field(default_factory=list, max_length=64)
    features: List[str] = Field(default_factory=list, max_length=16)
    # Optional account credential (an rk_ API key) used to identify the worker's owner.
    # It is deliberately outside the signed payload so older agents and coordinators keep
    # the exact same signature semantics; the coordinator verifies the key against the
    # account tables before linking an owner to the node.
    account_token: Optional[str] = Field(None, max_length=256)
    signature: str = Field(..., min_length=128, max_length=128)

    def payload_bytes(self) -> bytes:
        from protocols.crypto import canonicalize_json
        data = {
            "node_id": self.node_id,
            "public_key_hex": self.public_key_hex,
            "invite_code": self.invite_code,
            "role": self.role.value,
            "capabilities": self.capabilities.model_dump(),
            "protocol_version": self.protocol_version,
            "timestamp": self.timestamp,
        }
        if self.models:
            data["models"] = list(self.models)
        if self.features:
            data["features"] = list(self.features)
        return canonicalize_json(data)


class EnrollmentResponse(BaseModel):
    status: str = Field(..., max_length=32)  # "approved", "pending", "rejected"
    node_id: str
    trust_state: TrustState
    session_token: Optional[str] = Field(None, max_length=256)
    token_expiry: Optional[float] = None
    coordinator_public_key: str = Field(..., min_length=64, max_length=64)
    message: str = Field(..., max_length=512)
    # Issued once at enrollment so the node can call the public gateway without manual setup.
    gateway_key: Optional[str] = Field(None, max_length=128)


class HeartbeatMessage(BaseModel):
    node_id: str = Field(..., min_length=8, max_length=64)
    timestamp: float = Field(default_factory=time.time)
    nonce: str = Field(..., min_length=16, max_length=64)
    cpu_util_pct: float = Field(..., ge=0.0, le=100.0)
    ram_available_mb: float = Field(..., ge=0.0)
    active_tasks: List[str] = Field(default_factory=list, max_length=64)
    # Live model inventory. ``models_reported`` distinguishes "the worker has no models"
    # from "this agent does not report inventory"; only reported heartbeats are added to
    # the signed payload, so older agents keep their original signature.
    models: List[str] = Field(default_factory=list, max_length=64)
    models_reported: bool = False
    # Live GPU telemetry. ``gpu_reported`` follows the same version-compatibility rule as
    # ``models_reported``: only reported samples enter the signed payload, so agents
    # without GPU visibility keep their original signature.
    gpu_reported: bool = False
    gpu_util_pct: Optional[float] = Field(None, ge=0.0, le=100.0)
    gpu_vram_free_mb: Optional[float] = Field(None, ge=0.0)
    # Runtime state: already loaded models, task slots, supervisor restarts and model
    # swaps. ``runtime_reported`` keeps the signed payload backward compatible: agents
    # that do not report runtime state keep their original signature.
    runtime_reported: bool = False
    loaded_models: List[str] = Field(default_factory=list, max_length=8)
    slots: int = Field(default=1, ge=1, le=64)
    supervisor_restarts: int = Field(default=0, ge=0)
    model_swaps: int = Field(default=0, ge=0)
    signature: str = Field(..., min_length=128, max_length=128)

    def payload_bytes(self) -> bytes:
        from protocols.crypto import canonicalize_json
        data = {
            "node_id": self.node_id,
            "timestamp": self.timestamp,
            "nonce": self.nonce,
            "cpu_util_pct": self.cpu_util_pct,
            "ram_available_mb": self.ram_available_mb,
            "active_tasks": sorted(self.active_tasks),
        }
        if self.models_reported:
            data["models"] = list(self.models)
            data["models_reported"] = True
        if self.gpu_reported:
            data["gpu_util_pct"] = self.gpu_util_pct
            data["gpu_vram_free_mb"] = self.gpu_vram_free_mb
            data["gpu_reported"] = True
        if self.runtime_reported:
            data["runtime_reported"] = True
            data["loaded_models"] = list(self.loaded_models)
            data["slots"] = int(self.slots)
            data["supervisor_restarts"] = int(self.supervisor_restarts)
            data["model_swaps"] = int(self.model_swaps)
        return canonicalize_json(data)


class HeartbeatAck(BaseModel):
    node_id: str
    coordinator_time: float = Field(default_factory=time.time)
    status: str = "ok"
    commands: List[str] = Field(default_factory=list, max_length=16)


class TaskEnvelope(BaseModel):
    task_id: str = Field(..., min_length=8, max_length=64)
    node_id: str = Field(..., min_length=8, max_length=64)
    task_type: TaskType
    model_name: str = Field(..., max_length=128)
    parameters: Dict[str, Any] = Field(default_factory=dict)
    data_class: DataClass = DataClass.PUBLIC
    expiry: float
    idempotency_key: str = Field(..., min_length=16, max_length=64)
    coordinator_signature: str = Field(..., min_length=128, max_length=128)

    def payload_bytes(self) -> bytes:
        from protocols.crypto import canonicalize_json
        data = {
            "task_id": self.task_id,
            "node_id": self.node_id,
            "task_type": self.task_type.value,
            "model_name": self.model_name,
            "parameters": self.parameters,
            "data_class": self.data_class.value,
            "expiry": self.expiry,
            "idempotency_key": self.idempotency_key,
        }
        return canonicalize_json(data)


class TaskResultEnvelope(BaseModel):
    task_id: str = Field(..., min_length=8, max_length=64)
    node_id: str = Field(..., min_length=8, max_length=64)
    status: TaskState
    result_data: Dict[str, Any] = Field(default_factory=dict)
    execution_time_ms: float = Field(..., ge=0.0)
    error: Optional[str] = Field(None, max_length=1024)
    worker_signature: str = Field(..., min_length=128, max_length=128)

    def payload_bytes(self) -> bytes:
        from protocols.crypto import canonicalize_json
        data = {
            "task_id": self.task_id,
            "node_id": self.node_id,
            "status": self.status.value,
            "result_data": self.result_data,
            "execution_time_ms": self.execution_time_ms,
            "error": self.error,
        }
        return canonicalize_json(data)


class TaskProgressMessage(BaseModel):
    """A streamed delta from a worker for an in-flight chat task.

    Progress batches are authenticated by the session token and the assigned node id. The
    terminal result is still signed by the worker; progress is a latency optimisation.
    """

    node_id: str = Field(..., min_length=8, max_length=64)
    task_id: str = Field(..., min_length=8, max_length=64)
    # Empty/short tokens are accepted at schema level so the route can answer 401
    # (session invalid) instead of 422 and let older workers re-enroll cleanly.
    session_token: str = Field(default="", max_length=256)
    seq: int = Field(..., ge=0)
    delta: Dict[str, Any] = Field(default_factory=dict)
    finish_reason: Optional[str] = Field(None, max_length=64)
    timestamp: float = Field(default_factory=time.time)

    @field_validator("delta", mode="before")
    @classmethod
    def _coerce_delta(cls, value: Any) -> Dict[str, Any]:
        if value is None:
            return {}
        if isinstance(value, str):
            return {"content": value}
        return value


class TaskCancelMessage(BaseModel):
    task_id: str = Field(..., min_length=8, max_length=64)
    node_id: str = Field(..., min_length=8, max_length=64)
    reason: str = Field(..., max_length=256)
    timestamp: float = Field(default_factory=time.time)
    coordinator_signature: str = Field(..., min_length=128, max_length=128)

    def payload_bytes(self) -> bytes:
        from protocols.crypto import canonicalize_json
        data = {
            "task_id": self.task_id,
            "node_id": self.node_id,
            "reason": self.reason,
            "timestamp": self.timestamp,
        }
        return canonicalize_json(data)
