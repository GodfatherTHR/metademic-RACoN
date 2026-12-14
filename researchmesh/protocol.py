"""Versioned wire protocol shared by the ResearchMesh server and worker agent.

All signed messages are canonical JSON with the signature field removed. Signatures are
Ed25519, using RACoN's existing ``protocols.crypto`` primitives.
"""
from __future__ import annotations

import json
import re
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from protocols.crypto import canonicalize_json

PROTOCOL_VERSION = "1.0"

TASK_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
ENV_KEY_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
ARTIFACT_ID_RE = re.compile(r"^art_[a-f0-9]{16}$")

TaskStatus = Literal[
    "queued",
    "running",
    "completed",
    "failed",
    "cancelled",
]
JobStatus = Literal[
    "queued",
    "running",
    "cancelling",
    "completed",
    "partial",
    "failed",
    "cancelled",
]
NetworkMode = Literal["none", "bridge"]


class TaskResources(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cpu_cores: float = Field(1.0, gt=0, le=256)
    ram_mb: int = Field(512, ge=64, le=1_048_576)
    gpu_count: int = Field(0, ge=0, le=8)
    gpu_vram_mb: int = Field(0, ge=0, le=1_048_576)
    network: NetworkMode = "none"


class TaskSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(..., min_length=1, max_length=64)
    image: str = Field(..., min_length=1, max_length=255)
    command: list[str] = Field(default_factory=list, max_length=128)
    env: dict[str, str] = Field(default_factory=dict)
    resources: TaskResources = Field(default_factory=TaskResources)
    timeout_s: float = Field(3600.0, ge=10.0, le=604_800.0)
    max_attempts: int = Field(1, ge=1, le=10)
    retry_on_failure: bool = False
    depends_on: list[str] = Field(default_factory=list, max_length=32)
    inputs: list[str] = Field(default_factory=list, max_length=64)
    output_path: str = Field("output", min_length=1, max_length=64)

    @field_validator("name")
    @classmethod
    def _valid_name(cls, value: str) -> str:
        if not TASK_NAME_RE.match(value):
            raise ValueError("task names may contain letters, digits, dot, dash and underscore")
        return value

    @field_validator("command")
    @classmethod
    def _valid_command(cls, value: list[str]) -> list[str]:
        for part in value:
            if not isinstance(part, str) or len(part) > 4096:
                raise ValueError("each command argument must be a string of at most 4096 chars")
        return value

    @field_validator("env")
    @classmethod
    def _valid_env(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > 64:
            raise ValueError("at most 64 environment variables are allowed")
        for key, item in value.items():
            if not ENV_KEY_RE.match(key):
                raise ValueError(f"invalid environment variable name: {key!r}")
            if len(item) > 8192:
                raise ValueError(f"environment variable {key} is too large")
        return value

    @field_validator("inputs")
    @classmethod
    def _valid_inputs(cls, value: list[str]) -> list[str]:
        for item in value:
            if not ARTIFACT_ID_RE.match(item):
                raise ValueError(f"invalid artifact id: {item!r}")
        return value

    @field_validator("output_path")
    @classmethod
    def _valid_output_path(cls, value: str) -> str:
        if value in (".", "..") or "/" in value or "\\" in value:
            raise ValueError("output_path must be a single directory name")
        return value


class JobSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(..., min_length=1, max_length=120)
    description: str = Field("", max_length=2000)
    priority: int = Field(0, ge=-100, le=100)
    max_credits: float = Field(10.0, gt=0, le=1_000_000)
    tasks: list[TaskSpec] = Field(..., min_length=1, max_length=32)

    @model_validator(mode="after")
    def _validate_graph(self) -> "JobSpec":
        names = [task.name for task in self.tasks]
        if len(names) != len(set(names)):
            raise ValueError("task names must be unique inside a job")
        known = set(names)
        for task in self.tasks:
            if task.name in task.depends_on:
                raise ValueError(f"task {task.name!r} cannot depend on itself")
            missing = [dep for dep in task.depends_on if dep not in known]
            if missing:
                raise ValueError(f"task {task.name!r} depends on unknown tasks: {missing}")
        self._topological_order()
        return self

    def _topological_order(self) -> list[TaskSpec]:
        by_name = {task.name: task for task in self.tasks}
        indegree = {task.name: 0 for task in self.tasks}
        children: dict[str, list[str]] = {task.name: [] for task in self.tasks}
        for task in self.tasks:
            for dep in task.depends_on:
                indegree[task.name] += 1
                children[dep].append(task.name)
        ready = sorted(name for name, count in indegree.items() if count == 0)
        order: list[str] = []
        while ready:
            name = ready.pop(0)
            order.append(name)
            for child in sorted(children[name]):
                indegree[child] -= 1
                if indegree[child] == 0:
                    ready.append(child)
            ready.sort()
        if len(order) != len(self.tasks):
            raise ValueError("task dependencies contain a cycle")
        return [by_name[name] for name in order]


class NodeCapabilities(BaseModel):
    model_config = ConfigDict(extra="ignore")

    cpu_name: str = "Unknown"
    cpu_cores: int = Field(1, ge=1, le=1024)
    ram_total_mb: float = Field(0.0, ge=0)
    ram_available_mb: float = Field(0.0, ge=0)
    gpu_name: str = ""
    gpu_count: int = Field(0, ge=0, le=16)
    gpu_vram_mb: float = Field(0.0, ge=0)
    gpu_util_pct: float | None = None
    os_name: str = ""
    docker_version: str = ""
    docker_available: bool = False
    gpu_docker: bool = False
    disk_free_mb: float = Field(0.0, ge=0)


class WorkerEnrollRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    node_name: str = Field(..., min_length=1, max_length=120)
    public_key_hex: str = Field(..., pattern=r"^[a-f0-9]{64}$")
    invite_code: str = Field(..., min_length=1, max_length=200)
    capabilities: NodeCapabilities
    allow_network: bool = True
    max_concurrent_tasks: int = Field(1, ge=1, le=4)
    protocol_version: str = PROTOCOL_VERSION
    signature: str = Field(..., pattern=r"^[a-f0-9]{128}$")

    def payload_bytes(self) -> bytes:
        return canonicalize_json(self.model_dump(mode="json", exclude={"signature"}))


class WorkerEnrollResponse(BaseModel):
    node_id: str
    node_token: str
    coordinator_public_key: str
    trust_state: Literal["pending", "approved", "revoked"]
    server_version: str
    heartbeat_interval_s: int = 5


class WorkerHeartbeat(BaseModel):
    model_config = ConfigDict(extra="forbid")

    node_id: str = Field(..., min_length=1, max_length=80)
    timestamp: float
    nonce: str = Field(..., min_length=8, max_length=80)
    cpu_util_pct: float = Field(0.0, ge=0, le=100)
    ram_available_mb: float = Field(0.0, ge=0)
    gpu_util_pct: float | None = Field(None, ge=0, le=100)
    active_task_id: str | None = Field(None, max_length=80)
    signature: str = Field(..., pattern=r"^[a-f0-9]{128}$")

    def payload_bytes(self) -> bytes:
        return canonicalize_json(self.model_dump(mode="json", exclude={"signature"}))


class WorkerHeartbeatAck(BaseModel):
    status: Literal["ok", "revoked", "unknown"]
    server_time: float
    cancel_tasks: list[str] = Field(default_factory=list)
    commands: list[str] = Field(default_factory=list)


class ArtifactRef(BaseModel):
    id: str
    name: str
    sha256: str
    size_bytes: int


class TaskAssignment(BaseModel):
    task_id: str
    job_id: str
    job_name: str
    task_name: str
    image: str
    command: list[str]
    env: dict[str, str]
    resources: TaskResources
    timeout_s: float
    attempt: int
    max_attempts: int
    inputs: list[ArtifactRef]
    output_path: str
    lease_expires_at: float
    coordinator_signature: str

    def payload_bytes(self) -> bytes:
        return canonicalize_json(
            self.model_dump(mode="json", exclude={"coordinator_signature"})
        )


class TaskClaimResponse(BaseModel):
    task: TaskAssignment | None = None
    poll_after_s: float = 3.0


class LogChunk(BaseModel):
    model_config = ConfigDict(extra="forbid")

    seq: int = Field(..., ge=0)
    stream: Literal["stdout", "stderr", "system"]
    chunk: str = Field(..., max_length=16_000)


class TaskLogRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(..., min_length=1, max_length=80)
    chunks: list[LogChunk] = Field(..., min_length=1, max_length=200)

    @model_validator(mode="after")
    def _bounded_size(self) -> "TaskLogRequest":
        total = sum(len(chunk.chunk.encode("utf-8")) for chunk in self.chunks)
        if total > 1_000_000:
            raise ValueError("log batch exceeds the 1 MB request cap")
        return self


class TaskResultRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: str = Field(..., min_length=1, max_length=80)
    node_id: str = Field(..., min_length=1, max_length=80)
    status: Literal["completed", "failed", "cancelled"]
    exit_code: int | None = None
    error: str | None = Field(None, max_length=8000)
    output_artifact_id: str | None = None
    metrics: dict[str, Any] = Field(default_factory=dict)
    signature: str = Field(..., pattern=r"^[a-f0-9]{128}$")

    @field_validator("metrics")
    @classmethod
    def _bounded_metrics(cls, value: dict[str, Any]) -> dict[str, Any]:
        encoded = json.dumps(value, default=str, separators=(",", ":"))
        if len(encoded.encode("utf-8")) > 16_384:
            raise ValueError("metrics must be smaller than 16 KB")
        return value

    def payload_bytes(self) -> bytes:
        return canonicalize_json(self.model_dump(mode="json", exclude={"signature"}))


class ArtifactUploadResponse(BaseModel):
    id: str
    name: str
    sha256: str
    size_bytes: int


class CreateKeyRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=120)
    scopes: list[Literal["submit", "read", "admin"]] = Field(
        default_factory=lambda: ["submit", "read"]
    )
    credits: float = Field(0.0, ge=0, le=1_000_000)

    @field_validator("scopes")
    @classmethod
    def _dedupe_scopes(cls, value: list[str]) -> list[str]:
        if not value:
            raise ValueError("at least one scope is required")
        return sorted(set(value))


class GrantCreditsRequest(BaseModel):
    amount: float = Field(..., gt=0, le=1_000_000)
    note: str = Field("", max_length=500)


class NodeTrustRequest(BaseModel):
    status: Literal["approved", "revoked"]
