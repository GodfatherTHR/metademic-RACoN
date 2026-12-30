"""RACoN Mesh Runtime (RMR) planning, cluster and credit endpoints.

Feature-flagged by ``RACON_MESH_ENABLED=true`` for state-changing cluster/credit operations.
Pure planning/preview endpoints remain available for UI dry-runs.
"""
from __future__ import annotations

from decimal import Decimal
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from backend.racon.mesh import service as mesh
from racon.mesh.credits import DEFAULT_CREDIT_POLICY
from racon.mesh.planner import MeshDevice, plan_mesh_layers

router = APIRouter(tags=["Mesh"])


def _require_enabled() -> None:
    if not mesh.mesh_feature_enabled():
        raise HTTPException(
            status_code=503,
            detail="RACoN Mesh Runtime is disabled. Set RACON_MESH_ENABLED=true to enable it.",
        )


class DeviceInput(BaseModel):
    node_id: str = Field(min_length=1, max_length=64)
    role: str = Field(default="worker", max_length=16)
    memory_free_mb: float = Field(ge=0)
    compute_score: float = Field(default=1.0, gt=0)
    max_layers: Optional[int] = Field(default=None, ge=0)
    link_latency_ms: Optional[float] = Field(default=None, ge=0)
    link_mbps: Optional[float] = Field(default=None, gt=0)
    link_cap_layers: Optional[int] = Field(default=None, ge=0)


class MeshPlanRequest(BaseModel):
    total_layers: int = Field(gt=0)
    bytes_per_layer_mb: float = Field(gt=0)
    head: DeviceInput
    workers: list[DeviceInput] = Field(default_factory=list)
    split_policy: str = Field(default="auto")
    memory_fraction: float = Field(default=0.7, gt=0, le=1)
    min_worker_layers: int = Field(default=2, ge=1)
    max_worker_layers: int = Field(default=0, ge=0)
    max_link_latency_ms: Optional[float] = Field(default=50.0, gt=0)
    load_window_s: float = Field(default=300.0, gt=0)
    layer_overrides: Optional[dict[str, int]] = None


class CreateClusterRequest(BaseModel):
    owner_user_id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=128)
    model_id: str = Field(min_length=1, max_length=256)
    model_sha256: Optional[str] = Field(default=None, max_length=64)
    model_size_bytes: Optional[int] = Field(default=None, ge=0)
    model_alias: str = Field(default="racon-mesh", max_length=128)
    model_total_layers: Optional[int] = Field(default=None, gt=0)
    policy: str = Field(default="owner_only", max_length=32)
    settings: dict[str, Any] = Field(default_factory=dict)


class AddMemberRequest(BaseModel):
    node_id: str = Field(min_length=1, max_length=64)
    role: str = Field(default="worker", max_length=16)
    overlay_address: Optional[str] = Field(default=None, max_length=128)
    rpc_endpoint: Optional[str] = Field(default=None, max_length=128)
    max_layers: Optional[int] = Field(default=None, ge=0)
    compute_score: Optional[float] = Field(default=None, gt=0)
    link_latency_ms: Optional[float] = Field(default=None, ge=0)
    link_mbps: Optional[float] = Field(default=None, gt=0)


class PlanClusterRequest(BaseModel):
    model_total_layers: Optional[int] = Field(default=None, gt=0)
    bytes_per_layer_mb: Optional[float] = Field(default=None, gt=0)
    split_policy: str = Field(default="auto")
    memory_fraction: float = Field(default=0.7, gt=0, le=1)
    min_worker_layers: int = Field(default=2, ge=1)
    max_worker_layers: int = Field(default=0, ge=0)
    max_link_latency_ms: Optional[float] = Field(default=50.0, gt=0)
    load_window_s: float = Field(default=300.0, gt=0)
    layer_overrides: Optional[dict[str, int]] = None


class StopSessionRequest(BaseModel):
    error_message: Optional[str] = Field(default=None, max_length=1024)


class RankUsageInput(BaseModel):
    node_id: str = Field(min_length=1, max_length=64)
    account_id: str = Field(min_length=1, max_length=128)
    prompt_tokens: Optional[int] = Field(default=None, ge=0)
    completion_tokens: Optional[int] = Field(default=None, ge=0)
    active_parameters_b: Optional[float] = Field(default=None, gt=0)
    layer_start: Optional[int] = Field(default=None, ge=0)
    layer_end: Optional[int] = Field(default=None, ge=0)
    total_layers: Optional[int] = Field(default=None, gt=0)
    duration_ms: Optional[float] = Field(default=None, ge=0)
    average_power_w: Optional[float] = Field(default=None, gt=0)
    power_source: str = Field(default="unknown", max_length=32)


class CreditPreviewRequest(BaseModel):
    requester_account_id: str = Field(min_length=1, max_length=128)
    rank_usages: list[RankUsageInput] = Field(default_factory=list)
    platform_account_id: str = Field(default="platform:fees", max_length=128)


class GrantRequest(BaseModel):
    amount: Decimal = Field(gt=0)
    idempotency_key: Optional[str] = Field(default=None, max_length=96)
    note: str = Field(default="", max_length=512)


class CreditTransactionRequest(BaseModel):
    requester_account_id: str = Field(min_length=1, max_length=128)
    idempotency_key: str = Field(min_length=1, max_length=96)
    rank_usages: list[RankUsageInput] = Field(default_factory=list)
    enforce_balance: bool = Field(default=False)
    platform_account_id: str = Field(default="platform:fees", max_length=128)


class CreditHoldRequest(BaseModel):
    amount: Decimal = Field(gt=0)
    ref_type: str = Field(min_length=1, max_length=32)
    ref_id: str = Field(min_length=1, max_length=96)
    idempotency_key: Optional[str] = Field(default=None, max_length=128)
    ttl_seconds: int = Field(default=300, ge=1, le=86400)
    enforce_balance: bool = Field(default=True)


class UsageEventRequest(BaseModel):
    node_id: str = Field(min_length=1, max_length=64)
    session_id: Optional[str] = Field(default=None, max_length=64)
    request_id: Optional[str] = Field(default=None, max_length=128)
    rank: Optional[int] = Field(default=None, ge=0)
    account_id: Optional[str] = Field(default=None, max_length=128)
    model_sha256: Optional[str] = Field(default=None, max_length=64)
    prompt_tokens: Optional[int] = Field(default=None, ge=0)
    completion_tokens: Optional[int] = Field(default=None, ge=0)
    active_parameters_b: Optional[float] = Field(default=None, gt=0)
    layer_start: Optional[int] = Field(default=None, ge=0)
    layer_end: Optional[int] = Field(default=None, ge=0)
    total_layers: Optional[int] = Field(default=None, gt=0)
    duration_ms: Optional[float] = Field(default=None, ge=0)
    average_power_w: Optional[float] = Field(default=None, gt=0)
    power_source: str = Field(default="unknown", max_length=32)
    idempotency_key: Optional[str] = Field(default=None, max_length=128)


def _raise_http(exc: Exception) -> None:
    if isinstance(exc, mesh.MeshNotFoundError):
        raise HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, mesh.MeshPermissionError):
        raise HTTPException(status_code=403, detail=str(exc))
    if isinstance(exc, mesh.InsufficientCreditsError):
        raise HTTPException(status_code=402, detail=str(exc))
    if isinstance(exc, (mesh.MeshError, ValueError)):
        raise HTTPException(status_code=400, detail=str(exc))
    raise exc


def _to_device(device: DeviceInput, *, role: Optional[str] = None) -> MeshDevice:
    return MeshDevice(
        node_id=device.node_id,
        role=role or device.role,
        memory_free_mb=float(device.memory_free_mb),
        compute_score=float(device.compute_score),
        max_layers=device.max_layers,
        link_latency_ms=device.link_latency_ms,
        link_mbps=device.link_mbps,
        link_cap_layers=device.link_cap_layers,
    )


@router.get("/api/v1/mesh/status")
def mesh_status() -> dict[str, Any]:
    return {
        "enabled": mesh.mesh_feature_enabled(),
        "runtime": "RACoN Mesh Runtime (llama.cpp RPC)",
        "backend": "llm llama.cpp rpc-server + llama-server --rpc -sm layer",
        "planner": "racon.mesh.planner",
        "credits": {
            "formula_version": "rmr-flops-v1",
            "currency": "RCC",
            "base_rate_per_tflop": str(DEFAULT_CREDIT_POLICY.base_rate_per_tflop),
            "reference_flops_per_watt": DEFAULT_CREDIT_POLICY.reference_flops_per_watt,
            "efficiency_exponent": DEFAULT_CREDIT_POLICY.efficiency_exponent,
            "min_efficiency_multiplier": DEFAULT_CREDIT_POLICY.min_efficiency_multiplier,
            "max_efficiency_multiplier": DEFAULT_CREDIT_POLICY.max_efficiency_multiplier,
            "platform_fee_pct": str(DEFAULT_CREDIT_POLICY.platform_fee_pct),
            "cash_out": False,
        },
    }


@router.post("/api/v1/mesh/plan")
def mesh_plan(request: MeshPlanRequest) -> dict[str, Any]:
    try:
        plan = plan_mesh_layers(
            request.total_layers,
            _to_device(request.head, role="head"),
            [_to_device(worker) for worker in request.workers],
            request.bytes_per_layer_mb,
            memory_fraction=request.memory_fraction,
            min_worker_layers=request.min_worker_layers,
            max_worker_layers=request.max_worker_layers,
            split_policy=request.split_policy,
            max_link_latency_ms=request.max_link_latency_ms,
            load_window_s=request.load_window_s,
            layer_overrides=request.layer_overrides,
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)
    return plan.to_dict()


@router.post("/api/v1/mesh/clusters", dependencies=[Depends(_require_enabled)])
def create_mesh_cluster(request: CreateClusterRequest) -> dict[str, Any]:
    try:
        return mesh.create_cluster(
            owner_user_id=request.owner_user_id,
            name=request.name,
            model_id=request.model_id,
            model_sha256=request.model_sha256,
            model_size_bytes=request.model_size_bytes,
            model_alias=request.model_alias,
            model_total_layers=request.model_total_layers,
            policy=request.policy,
            settings=request.settings,
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.get("/api/v1/mesh/clusters")
def list_mesh_clusters(owner_user_id: Optional[str] = Query(default=None)) -> dict[str, Any]:
    return {"clusters": mesh.list_clusters(owner_user_id)}


@router.get("/api/v1/mesh/clusters/{cluster_id}")
def get_mesh_cluster(
    cluster_id: str, owner_user_id: Optional[str] = Query(default=None)
) -> dict[str, Any]:
    try:
        cluster = mesh.get_cluster(cluster_id, owner_user_id)
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)
    if cluster is None:
        raise HTTPException(status_code=404, detail=f"Mesh cluster '{cluster_id}' not found.")
    return cluster


@router.post("/api/v1/mesh/clusters/{cluster_id}/members", dependencies=[Depends(_require_enabled)])
def add_mesh_member(cluster_id: str, request: AddMemberRequest) -> dict[str, Any]:
    try:
        return mesh.add_cluster_member(
            cluster_id,
            node_id=request.node_id,
            role=request.role,
            overlay_address=request.overlay_address,
            rpc_endpoint=request.rpc_endpoint,
            max_layers=request.max_layers,
            compute_score=request.compute_score,
            link_latency_ms=request.link_latency_ms,
            link_mbps=request.link_mbps,
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.delete(
    "/api/v1/mesh/clusters/{cluster_id}/members/{node_id}",
    dependencies=[Depends(_require_enabled)],
)
def remove_mesh_member(cluster_id: str, node_id: str) -> dict[str, Any]:
    try:
        removed = mesh.remove_cluster_member(cluster_id, node_id)
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)
    if not removed:
        raise HTTPException(status_code=404, detail=f"Node '{node_id}' is not a member of '{cluster_id}'.")
    return {"cluster_id": cluster_id, "node_id": node_id, "removed": True}


@router.post("/api/v1/mesh/clusters/{cluster_id}/plan", dependencies=[Depends(_require_enabled)])
def plan_mesh_cluster(cluster_id: str, request: PlanClusterRequest) -> dict[str, Any]:
    try:
        return mesh.plan_cluster_session(
            cluster_id,
            model_total_layers=request.model_total_layers,
            bytes_per_layer_mb=request.bytes_per_layer_mb,
            split_policy=request.split_policy,
            memory_fraction=request.memory_fraction,
            min_worker_layers=request.min_worker_layers,
            max_worker_layers=request.max_worker_layers,
            max_link_latency_ms=request.max_link_latency_ms,
            load_window_s=request.load_window_s,
            layer_overrides=request.layer_overrides,
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.get("/api/v1/mesh/clusters/{cluster_id}/sessions")
def list_mesh_cluster_sessions(
    cluster_id: str, owner_user_id: Optional[str] = Query(default=None)
) -> dict[str, Any]:
    try:
        sessions = mesh.list_sessions(cluster_id, owner_user_id)
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)
    return {"cluster_id": cluster_id, "sessions": sessions}


@router.post("/api/v1/mesh/sessions/{session_id}/start", dependencies=[Depends(_require_enabled)])
def start_mesh_session(session_id: str, owner_user_id: Optional[str] = Query(default=None)) -> dict[str, Any]:
    try:
        return mesh.start_session(session_id, owner_user_id)
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.post("/api/v1/mesh/sessions/{session_id}/stop", dependencies=[Depends(_require_enabled)])
def stop_mesh_session(
    session_id: str,
    request: Optional[StopSessionRequest] = None,
    owner_user_id: Optional[str] = Query(default=None),
) -> dict[str, Any]:
    try:
        return mesh.stop_session(
            session_id,
            owner_user_id,
            error_message=request.error_message if request is not None else None,
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.get("/api/v1/mesh/sessions/{session_id}")
def get_mesh_session(
    session_id: str, owner_user_id: Optional[str] = Query(default=None)
) -> dict[str, Any]:
    try:
        session = mesh.get_session(session_id, owner_user_id)
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)
    if session is None:
        raise HTTPException(status_code=404, detail=f"Mesh session '{session_id}' not found.")
    return session


@router.post("/api/v1/mesh/sessions/{session_id}/cancel", dependencies=[Depends(_require_enabled)])
def cancel_mesh_session(session_id: str, owner_user_id: Optional[str] = Query(default=None)) -> dict[str, Any]:
    try:
        return mesh.cancel_session(session_id, owner_user_id)
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.get("/api/v1/mesh/credits/{account_id}")
def get_mesh_credit_account(account_id: str, limit: int = Query(default=100, ge=1, le=500)) -> dict[str, Any]:
    return {
        "account": mesh.get_account(account_id),
        "ledger": mesh.list_ledger(account_id, limit=limit),
    }


@router.get("/api/v1/mesh/credits/{account_id}/holds")
def list_mesh_credit_holds(account_id: str, limit: int = Query(default=100, ge=1, le=500)) -> dict[str, Any]:
    return {"account_id": account_id, "holds": mesh.list_holds(account_id, limit=limit)}


@router.post("/api/v1/mesh/credits/{account_id}/holds", dependencies=[Depends(_require_enabled)])
def hold_mesh_credits(account_id: str, request: CreditHoldRequest) -> dict[str, Any]:
    try:
        return mesh.hold_credits(
            account_id,
            request.amount,
            ref_type=request.ref_type,
            ref_id=request.ref_id,
            idempotency_key=request.idempotency_key,
            ttl_seconds=request.ttl_seconds,
            enforce_balance=request.enforce_balance,
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.post("/api/v1/mesh/credits/holds/{hold_id}/release", dependencies=[Depends(_require_enabled)])
def release_mesh_credit_hold(hold_id: str) -> dict[str, Any]:
    try:
        return mesh.release_hold(hold_id)
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.post("/api/v1/mesh/credits/holds/{hold_id}/capture", dependencies=[Depends(_require_enabled)])
def capture_mesh_credit_hold(hold_id: str) -> dict[str, Any]:
    try:
        return mesh.capture_hold(hold_id, created_by="admin")
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.post("/api/v1/mesh/credits/preview")
def preview_mesh_credits(request: CreditPreviewRequest) -> dict[str, Any]:
    try:
        return mesh.preview_credit_transaction(
            request.requester_account_id,
            [usage.model_dump() for usage in request.rank_usages],
            platform_account_id=request.platform_account_id,
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.post(
    "/api/v1/admin/mesh/credits/{account_id}/grant",
    dependencies=[Depends(_require_enabled)],
)
def grant_mesh_credits(account_id: str, request: GrantRequest) -> dict[str, Any]:
    try:
        return mesh.grant_credits(
            account_id,
            request.amount,
            idempotency_key=request.idempotency_key,
            note=request.note,
            created_by="admin",
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.post("/api/v1/admin/mesh/credits/transactions", dependencies=[Depends(_require_enabled)])
def apply_mesh_credit_transaction(request: CreditTransactionRequest) -> dict[str, Any]:
    try:
        return mesh.apply_reward_transaction(
            request.requester_account_id,
            [usage.model_dump() for usage in request.rank_usages],
            idempotency_key=request.idempotency_key,
            enforce_balance=request.enforce_balance,
            platform_account_id=request.platform_account_id,
            created_by="admin",
        )
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)


@router.post("/api/v1/admin/mesh/usage-events", dependencies=[Depends(_require_enabled)])
def record_mesh_usage_event(request: UsageEventRequest) -> dict[str, Any]:
    try:
        return mesh.record_usage_event(**request.model_dump())
    except Exception as exc:  # noqa: BLE001
        _raise_http(exc)
