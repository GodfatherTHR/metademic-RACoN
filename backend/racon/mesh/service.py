"""Database-backed coordinator service for mesh clusters, planning and credits.

v1 scope:
- owner-only clusters: every member node must have ``owner_user_id`` equal to the cluster owner;
- deterministic planning creates a ``planned`` session with rank layer windows;
- credits are internal RCC booked in a double-entry ledger with idempotent transactions;
- no real-money withdrawal, no automatic transfer to workers yet.
"""
from __future__ import annotations

import ipaddress
import json
import secrets
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from typing import Any, Iterable, Mapping, Optional, Sequence

from backend.racon.storage.db import session_scope
from backend.racon.storage.models import (
    CreditAccount,
    CreditHold,
    CreditLedgerEntry,
    MeshCluster,
    MeshClusterMember,
    MeshRank,
    MeshSession,
    MeshUsageEvent,
    Node,
)
from racon.mesh.credits import (
    DEFAULT_CREDIT_POLICY,
    CreditPolicy,
    RankUsage,
    build_reward_transaction,
    credit_reward,
)
from racon.mesh.planner import HEAD as PLAN_HEAD
from racon.mesh.planner import MeshDevice, plan_mesh_layers


class MeshError(ValueError):
    """Invalid mesh request or state."""


class MeshPermissionError(PermissionError):
    """Caller does not own the cluster/node."""


class MeshNotFoundError(LookupError):
    """Cluster, session, node or account was not found."""


class InsufficientCreditsError(MeshError):
    """Requester balance is below the charge while balance enforcement is enabled."""


_TERMINAL_SESSION_STATES = {"failed", "cancelled", "ended", "stopped"}
_TRUE = {"1", "true", "yes", "on"}
_MAX_AMOUNT = Decimal("1000000000")
_QUANT = Decimal("0.000001")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(10)}"


def _json_loads(raw: Optional[str], default: Any) -> Any:
    if not raw:
        return default
    try:
        return json.loads(raw)
    except (TypeError, ValueError):
        return default


def _json_dumps(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _iso(value: Optional[datetime]) -> Optional[str]:
    return value.isoformat() if value is not None else None


def _dec(value: Any) -> Decimal:
    if value is None:
        return Decimal("0")
    return Decimal(str(value))


def _money(value: Any) -> str:
    return str(_dec(value).quantize(_QUANT))


def _quantize(value: Decimal) -> Decimal:
    return value.quantize(_QUANT)


def mesh_feature_enabled() -> bool:
    import os

    return str(os.environ.get("RACON_MESH_ENABLED", "")).strip().lower() in _TRUE


# -- endpoint safety --------------------------------------------------------

_PRIVATE_V4 = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("100.64.0.0/10"),  # Tailscale/WireGuard CGNAT
    ipaddress.ip_network("169.254.0.0/16"),
)
_PRIVATE_V6 = (
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)


def is_private_or_loopback_host(host: str) -> bool:
    value = str(host or "").strip().lower()
    if not value:
        return False
    if value in ("localhost", "::1"):
        return True
    raw = value[1:-1] if value.startswith("[") and value.endswith("]") else value
    try:
        address = ipaddress.ip_address(raw)
    except ValueError:
        return False
    if address.is_loopback:
        return True
    if address.version == 4:
        return any(address in network for network in _PRIVATE_V4)
    return any(address in network for network in _PRIVATE_V6)


def normalize_rpc_endpoint(value: Optional[str]) -> str:
    raw = str(value or "").strip()
    if not raw:
        raise MeshError("RPC endpoint is required (private host:port).")
    if raw.startswith("["):
        end = raw.find("]")
        if end < 0 or end + 1 >= len(raw) or raw[end + 1] != ":":
            raise MeshError(f"Invalid RPC endpoint: {raw}")
        host = raw[1:end]
        port_text = raw[end + 2:]
    else:
        if ":" not in raw:
            raise MeshError(f"Invalid RPC endpoint: {raw}")
        host, port_text = raw.rsplit(":", 1)
    if not host or not port_text.isdigit():
        raise MeshError(f"Invalid RPC endpoint: {raw}")
    port = int(port_text)
    if not 1 <= port <= 65535:
        raise MeshError(f"Invalid RPC endpoint port: {raw}")
    if not is_private_or_loopback_host(host):
        raise MeshError(
            f"RPC endpoint {host} is not a private LAN/Tailscale/loopback address; "
            "RPC must never be exposed on the public internet."
        )
    return f"[{host}]:{port}" if ":" in host else f"{host}:{port}"


# -- serializers ------------------------------------------------------------

def _member_dict(row: MeshClusterMember, node: Optional[Node] = None) -> dict[str, Any]:
    return {
        "id": row.id,
        "cluster_id": row.cluster_id,
        "node_id": row.node_id,
        "node_name": node.name if node is not None else None,
        "role": row.role,
        "overlay_address": row.overlay_address,
        "rpc_endpoint": row.rpc_endpoint,
        "max_layers": row.max_layers,
        "compute_score": row.compute_score,
        "link_latency_ms": row.link_latency_ms,
        "link_mbps": row.link_mbps,
    }


def _cluster_dict(row: MeshCluster, session: Any = None) -> dict[str, Any]:
    data = {
        "id": row.id,
        "owner_user_id": row.owner_user_id,
        "name": row.name,
        "policy": row.policy,
        "state": row.state,
        "model": {
            "id": row.model_id,
            "sha256": row.model_sha256,
            "size_bytes": row.model_size_bytes,
            "alias": row.model_alias,
            "total_layers": row.model_total_layers,
        },
        "settings": _json_loads(row.settings_json, {}),
        "created_at": _iso(row.created_at),
        "updated_at": _iso(row.updated_at),
    }
    if session is not None:
        members = (
            session.query(MeshClusterMember)
            .filter(MeshClusterMember.cluster_id == row.id)
            .order_by(MeshClusterMember.id)
            .all()
        )
        data["members"] = [
            _member_dict(member, session.get(Node, member.node_id)) for member in members
        ]
    return data


def _rank_dict(row: MeshRank) -> dict[str, Any]:
    return {
        "id": row.id,
        "node_id": row.node_id,
        "rank": row.rank,
        "role": row.role,
        "overlay_address": row.overlay_address,
        "rpc_endpoint": row.rpc_endpoint,
        "layer_start": row.layer_start,
        "layer_end": row.layer_end,
        "state": row.state,
        "pid": row.pid,
        "error_text": row.error_text,
        "last_heartbeat_at": _iso(row.last_heartbeat_at),
    }


def _session_dict(row: MeshSession, session: Any = None) -> dict[str, Any]:
    data = {
        "id": row.id,
        "cluster_id": row.cluster_id,
        "owner_user_id": row.owner_user_id,
        "model_id": row.model_id,
        "model_sha256": row.model_sha256,
        "state": row.state,
        "plan": _json_loads(row.plan_json, {}),
        "topology": _json_loads(row.topology_json, {}),
        "error_code": row.error_code,
        "error_message": row.error_message,
        "created_at": _iso(row.created_at),
        "updated_at": _iso(row.updated_at),
        "started_at": _iso(row.started_at),
        "ready_at": _iso(row.ready_at),
        "ended_at": _iso(row.ended_at),
    }
    if session is not None:
        ranks = (
            session.query(MeshRank)
            .filter(MeshRank.session_id == row.id)
            .order_by(MeshRank.rank)
            .all()
        )
        data["ranks"] = [_rank_dict(rank) for rank in ranks]
    return data


def _account_dict(row: Optional[CreditAccount], account_id: str) -> dict[str, Any]:
    if row is None:
        return {
            "account_id": account_id,
            "balance_available": _money(0),
            "balance_pending": _money(0),
            "lifetime_earned": _money(0),
            "lifetime_spent": _money(0),
        }
    return {
        "account_id": row.account_id,
        "balance_available": _money(row.balance_available),
        "balance_pending": _money(row.balance_pending),
        "lifetime_earned": _money(row.lifetime_earned),
        "lifetime_spent": _money(row.lifetime_spent),
    }


def _ledger_dict(row: CreditLedgerEntry) -> dict[str, Any]:
    return {
        "id": row.id,
        "tx_id": row.tx_id,
        "seq": row.seq,
        "account_id": row.account_id,
        "kind": row.kind,
        "amount": _money(row.amount),
        "currency": row.currency,
        "ref_type": row.ref_type,
        "ref_id": row.ref_id,
        "idempotency_key": row.idempotency_key,
        "metadata": _json_loads(row.metadata_json, {}),
        "created_by": row.created_by,
        "created_at": _iso(row.created_at),
    }


def _usage_dict(row: MeshUsageEvent) -> dict[str, Any]:
    return {
        "id": row.id,
        "session_id": row.session_id,
        "request_id": row.request_id,
        "node_id": row.node_id,
        "rank": row.rank,
        "account_id": row.account_id,
        "model_sha256": row.model_sha256,
        "prompt_tokens": row.prompt_tokens,
        "completion_tokens": row.completion_tokens,
        "useful_flops": row.useful_flops,
        "formula_version": row.formula_version,
        "duration_ms": row.duration_ms,
        "average_power_w": row.average_power_w,
        "energy_wh": row.energy_wh,
        "flops_per_watt": row.flops_per_watt,
        "efficiency_multiplier": row.efficiency_multiplier,
        "power_source": row.power_source,
        "created_at": _iso(row.created_at),
    }


# -- cluster CRUD -----------------------------------------------------------

def create_cluster(
    *,
    owner_user_id: str,
    name: str,
    model_id: str,
    model_sha256: Optional[str] = None,
    model_size_bytes: Optional[int] = None,
    model_alias: str = "racon-mesh",
    model_total_layers: Optional[int] = None,
    policy: str = "owner_only",
    settings: Optional[Mapping[str, Any]] = None,
) -> dict[str, Any]:
    owner = str(owner_user_id or "").strip()
    if not owner:
        raise MeshError("owner_user_id is required.")
    name_text = str(name or "").strip()[:128]
    model_text = str(model_id or "").strip()[:256]
    if not name_text:
        raise MeshError("Cluster name is required.")
    if not model_text:
        raise MeshError("model_id is required.")
    if policy != "owner_only":
        raise MeshError(
            f"Cluster policy '{policy}' is not enabled in v1; use 'owner_only'."
        )
    if model_size_bytes is not None and int(model_size_bytes) < 0:
        raise MeshError("model_size_bytes must be non-negative.")
    if model_total_layers is not None and int(model_total_layers) <= 0:
        raise MeshError("model_total_layers must be positive.")
    if model_sha256 and len(str(model_sha256)) != 64:
        raise MeshError("model_sha256 must be a 64-character hex digest.")
    with session_scope() as session:
        row = MeshCluster(
            id=_id("mesh"),
            owner_user_id=owner[:64],
            name=name_text,
            policy="owner_only",
            model_id=model_text,
            model_sha256=str(model_sha256).lower() if model_sha256 else None,
            model_size_bytes=int(model_size_bytes) if model_size_bytes is not None else None,
            model_alias=(str(model_alias or "racon-mesh").strip()[:128] or "racon-mesh"),
            model_total_layers=int(model_total_layers) if model_total_layers is not None else None,
            settings_json=_json_dumps(dict(settings or {})),
            state="draft",
        )
        session.add(row)
        session.flush()
        return _cluster_dict(row, session)


def get_cluster(cluster_id: str, owner_user_id: Optional[str] = None) -> Optional[dict[str, Any]]:
    with session_scope() as session:
        row = session.get(MeshCluster, cluster_id)
        if row is None:
            return None
        if owner_user_id is not None and str(owner_user_id) != row.owner_user_id:
            raise MeshPermissionError("Cluster belongs to another owner.")
        return _cluster_dict(row, session)


def list_clusters(owner_user_id: Optional[str] = None) -> list[dict[str, Any]]:
    with session_scope() as session:
        query = session.query(MeshCluster).order_by(MeshCluster.created_at.desc())
        if owner_user_id is not None:
            query = query.filter(MeshCluster.owner_user_id == str(owner_user_id))
        return [_cluster_dict(row) for row in query.all()]


def _release_node_from_other_clusters(session: Any, node_id: str, target_cluster: MeshCluster) -> None:
    """Detach a verified node from older/stale mesh clusters before adding it here.

    A node may only be active in one cluster. Moving between the same owner's
    clusters is allowed when no session is serving; stale memberships left in
    another owner's cluster after node ownership changed are released.
    """
    others = (
        session.query(MeshClusterMember)
        .filter(
            MeshClusterMember.node_id == node_id,
            MeshClusterMember.cluster_id != target_cluster.id,
        )
        .all()
    )
    for other in others:
        other_cluster = session.get(MeshCluster, other.cluster_id)
        if other_cluster is None:
            session.delete(other)
            continue
        active = (
            session.query(MeshSession)
            .filter(
                MeshSession.cluster_id == other.cluster_id,
                MeshSession.state.in_(("starting", "running", "ready")),
            )
            .order_by(MeshSession.created_at.desc())
            .first()
        )
        if active is not None and other_cluster.owner_user_id == target_cluster.owner_user_id:
            raise MeshError(
                f"Node '{node_id}' is serving mesh cluster '{other.cluster_id}'. "
                "Stop that mesh session before moving the node to another cluster."
            )
        if active is not None:
            now = _now()
            active.state = "stopped"
            active.ended_at = now
            active.error_code = "node_ownership_changed"
            active.error_message = f"Node '{node_id}' is now owned by another account."
            for rank in session.query(MeshRank).filter(MeshRank.session_id == active.id).all():
                if rank.state not in ("failed", "stopped"):
                    rank.state = "stopped"
        session.delete(other)
        session.flush()
        remaining = (
            session.query(MeshClusterMember).filter_by(cluster_id=other.cluster_id).count()
        )
        if remaining == 0:
            other_cluster.state = "draft"
        planned_sessions = (
            session.query(MeshSession)
            .filter(
                MeshSession.cluster_id == other.cluster_id,
                MeshSession.state == "planned",
            )
            .all()
        )
        for planned in planned_sessions:
            planned.state = "cancelled"
            planned.ended_at = _now()
            planned.error_code = "membership_changed"
            planned.error_message = f"Node '{node_id}' moved to another mesh cluster."
            for rank in session.query(MeshRank).filter(MeshRank.session_id == planned.id).all():
                rank.state = "cancelled"


def add_cluster_member(
    cluster_id: str,
    *,
    node_id: str,
    role: str = "worker",
    overlay_address: Optional[str] = None,
    rpc_endpoint: Optional[str] = None,
    max_layers: Optional[int] = None,
    compute_score: Optional[float] = None,
    link_latency_ms: Optional[float] = None,
    link_mbps: Optional[float] = None,
) -> dict[str, Any]:
    role_text = str(role or "worker").strip().lower()
    if role_text not in ("head", "worker"):
        raise MeshError("role must be 'head' or 'worker'.")
    if max_layers is not None and (not isinstance(max_layers, int) or max_layers < 0):
        raise MeshError("max_layers must be a non-negative integer.")
    if compute_score is not None and float(compute_score) <= 0:
        raise MeshError("compute_score must be positive.")
    if link_latency_ms is not None and float(link_latency_ms) < 0:
        raise MeshError("link_latency_ms must be non-negative.")
    if link_mbps is not None and float(link_mbps) <= 0:
        raise MeshError("link_mbps must be positive.")

    with session_scope() as session:
        cluster = session.get(MeshCluster, cluster_id)
        if cluster is None:
            raise MeshNotFoundError(f"Mesh cluster '{cluster_id}' not found.")
        node = session.get(Node, node_id)
        if node is None:
            raise MeshNotFoundError(f"Node '{node_id}' not found.")
        if cluster.policy == "owner_only":
            if not node.owner_user_id or node.owner_user_id != cluster.owner_user_id:
                raise MeshPermissionError(
                    f"Node '{node_id}' is not verifiably owned by the cluster owner. "
                    "Sign in on that worker and reconnect it before adding it to a mesh cluster."
                )
        _release_node_from_other_clusters(session, node_id, cluster)
        existing = (
            session.query(MeshClusterMember)
            .filter_by(cluster_id=cluster_id, node_id=node_id)
            .one_or_none()
        )
        resolved_endpoint = rpc_endpoint
        if not resolved_endpoint and node.capabilities is not None:
            resolved_endpoint = node.capabilities.rpc_endpoint
        if role_text == "worker":
            if not resolved_endpoint:
                raise MeshError(
                    f"Worker node '{node_id}' has no private rpc_endpoint; enable mesh on the worker "
                    "and advertise RACON_MESH_RPC_ENDPOINT first."
                )
            resolved_endpoint = normalize_rpc_endpoint(resolved_endpoint)
        elif resolved_endpoint:
            resolved_endpoint = normalize_rpc_endpoint(resolved_endpoint)
        if overlay_address:
            raw_overlay = str(overlay_address).strip()
            host = raw_overlay.split(":", 1)[0].strip("[]")
            if not is_private_or_loopback_host(host):
                raise MeshError(
                    f"overlay_address '{overlay_address}' must be a private/Tailscale/loopback address."
                )
        if role_text == "head":
            existing_head = (
                session.query(MeshClusterMember)
                .filter(
                    MeshClusterMember.cluster_id == cluster_id,
                    MeshClusterMember.role == "head",
                    MeshClusterMember.node_id != node_id,
                )
                .first()
            )
            if existing_head is not None:
                raise MeshError("Cluster already has a head member.")
        if existing is not None:
            existing.role = role_text
            existing.overlay_address = overlay_address or existing.overlay_address
            existing.rpc_endpoint = resolved_endpoint or existing.rpc_endpoint
            existing.max_layers = max_layers if max_layers is not None else existing.max_layers
            existing.compute_score = (
                float(compute_score) if compute_score is not None else existing.compute_score
            )
            existing.link_latency_ms = (
                float(link_latency_ms)
                if link_latency_ms is not None
                else existing.link_latency_ms
            )
            existing.link_mbps = float(link_mbps) if link_mbps is not None else existing.link_mbps
            member = existing
        else:
            member = MeshClusterMember(
                cluster_id=cluster_id,
                node_id=node_id,
                role=role_text,
                overlay_address=overlay_address,
                rpc_endpoint=resolved_endpoint,
                max_layers=max_layers,
                compute_score=float(compute_score) if compute_score is not None else None,
                link_latency_ms=float(link_latency_ms) if link_latency_ms is not None else None,
                link_mbps=float(link_mbps) if link_mbps is not None else None,
            )
            session.add(member)
        cluster.state = "ready"
        session.flush()
        return _member_dict(member, node)


def remove_cluster_member(cluster_id: str, node_id: str) -> bool:
    with session_scope() as session:
        cluster = session.get(MeshCluster, cluster_id)
        if cluster is None:
            raise MeshNotFoundError(f"Mesh cluster '{cluster_id}' not found.")
        member = (
            session.query(MeshClusterMember)
            .filter_by(cluster_id=cluster_id, node_id=node_id)
            .one_or_none()
        )
        if member is None:
            return False
        session.delete(member)
        session.flush()
        remaining = (
            session.query(MeshClusterMember).filter_by(cluster_id=cluster_id).count()
        )
        if remaining == 0:
            cluster.state = "draft"
        return True


# -- planning / sessions ----------------------------------------------------

def _member_device(member: MeshClusterMember, node: Optional[Node], role: str) -> MeshDevice:
    caps = node.capabilities if node is not None else None
    memory_free = 0.0
    if caps is not None:
        ram_available = float(caps.ram_available_mb or 0.0)
        ram_total = float(caps.ram_total_mb or 0.0)
        # Fall back to half of total RAM only for the dry-run planner when a node has not
        # reported fresh free memory; live launches still preflight measured free memory.
        usable_ram = ram_available if ram_available > 0 else max(ram_total * 0.5, 0.0)
        gpu_vram = float(caps.gpu_vram_mb or 0.0)
        memory_free = usable_ram + gpu_vram
    compute = member.compute_score
    if compute is None:
        cores = float(caps.cpu_cores or 1) if caps is not None else 1.0
        vram = float(caps.gpu_vram_mb or 0.0) if caps is not None else 0.0
        compute = max(0.1, (cores / 8.0) + (vram / 8192.0))
    return MeshDevice(
        node_id=member.node_id,
        role=role,
        memory_free_mb=memory_free,
        compute_score=float(compute),
        max_layers=member.max_layers,
        link_latency_ms=member.link_latency_ms,
        link_mbps=member.link_mbps,
    )


def plan_cluster_session(
    cluster_id: str,
    *,
    model_total_layers: Optional[int] = None,
    bytes_per_layer_mb: Optional[float] = None,
    split_policy: str = "auto",
    memory_fraction: float = 0.7,
    min_worker_layers: int = 2,
    max_worker_layers: int = 0,
    max_link_latency_ms: Optional[float] = 50.0,
    load_window_s: float = 300.0,
    layer_overrides: Optional[Mapping[str, int]] = None,
) -> dict[str, Any]:
    with session_scope() as session:
        cluster = session.get(MeshCluster, cluster_id)
        if cluster is None:
            raise MeshNotFoundError(f"Mesh cluster '{cluster_id}' not found.")
        members = (
            session.query(MeshClusterMember)
            .filter(MeshClusterMember.cluster_id == cluster_id)
            .order_by(MeshClusterMember.id)
            .all()
        )
        if not members:
            raise MeshError("Cluster has no members; add at least one verified owner node.")

        total_layers = model_total_layers if model_total_layers is not None else cluster.model_total_layers
        if total_layers is None or int(total_layers) <= 0:
            raise MeshError(
                "model_total_layers is required (set it on the cluster or pass it to plan)."
            )
        total_layers = int(total_layers)
        if bytes_per_layer_mb is None:
            if not cluster.model_size_bytes or int(cluster.model_size_bytes) <= 0:
                raise MeshError(
                    "bytes_per_layer_mb is required when the cluster has no model_size_bytes."
                )
            bytes_per_layer_mb = (
                float(cluster.model_size_bytes) / (1024 * 1024) / total_layers
            )
        bytes_per_layer_mb = float(bytes_per_layer_mb)
        if bytes_per_layer_mb <= 0:
            raise MeshError("bytes_per_layer_mb must be positive.")

        head_member = next((m for m in members if m.role == "head"), None) or members[0]
        worker_members = [m for m in members if m.node_id != head_member.node_id]
        head_node = session.get(Node, head_member.node_id)
        if head_node is None:
            raise MeshNotFoundError(f"Head node '{head_member.node_id}' not found.")
        head_device = _member_device(head_member, head_node, "head")

        worker_devices: list[MeshDevice] = []
        endpoints: dict[str, Optional[str]] = {}
        for member in worker_members:
            node = session.get(Node, member.node_id)
            if node is None:
                raise MeshNotFoundError(f"Node '{member.node_id}' not found.")
            live_endpoint = (
                node.capabilities.rpc_endpoint if node.capabilities is not None else None
            )
            if node.capabilities is not None and not live_endpoint:
                raise MeshError(
                    f"Worker node '{member.node_id}' is not sharing mesh RPC right now. "
                    "On that computer open RACoN Desktop → Mesh and turn on \"Share this computer\", "
                    "then wait for the node to reconnect and re-plan the session."
                )
            endpoint = live_endpoint or member.rpc_endpoint
            if not endpoint:
                raise MeshError(
                    f"Worker node '{member.node_id}' has no private rpc_endpoint; "
                    "enable mesh on that worker first."
                )
            endpoints[member.node_id] = normalize_rpc_endpoint(endpoint)
            worker_devices.append(_member_device(member, node, "worker"))

        plan = plan_mesh_layers(
            total_layers,
            head_device,
            worker_devices,
            bytes_per_layer_mb,
            memory_fraction=float(memory_fraction),
            min_worker_layers=int(min_worker_layers),
            max_worker_layers=int(max_worker_layers),
            split_policy=split_policy,
            max_link_latency_ms=max_link_latency_ms,
            load_window_s=float(load_window_s),
            layer_overrides=dict(layer_overrides) if layer_overrides else None,
        )

        session_row = MeshSession(
            id=_id("msess"),
            cluster_id=cluster.id,
            owner_user_id=cluster.owner_user_id,
            model_id=cluster.model_id,
            model_sha256=cluster.model_sha256,
            state="planned",
            plan_json=_json_dumps(
                {
                    **plan.to_dict(),
                    "bytes_per_layer_mb": bytes_per_layer_mb,
                    "model_total_layers": total_layers,
                }
            ),
            topology_json=_json_dumps(
                {
                    "head_node_id": head_member.node_id,
                    "workers": [
                        {
                            "node_id": node_id,
                            "rpc_endpoint": endpoints.get(node_id),
                            "overlay_address": next(
                                (m.overlay_address for m in worker_members if m.node_id == node_id),
                                None,
                            ),
                        }
                        for node_id in plan.device_order
                    ],
                    "dropped": [
                        {"node_id": node_id, "reason": reason}
                        for node_id, reason in plan.dropped
                    ],
                }
            ),
        )
        session.add(session_row)
        session.flush()

        assignment_by_device = {a.device: a for a in plan.assignments}
        head_assignment = assignment_by_device.get(PLAN_HEAD)
        member_by_node = {m.node_id: m for m in members}
        head_row = MeshRank(
            session_id=session_row.id,
            node_id=head_member.node_id,
            rank=0,
            role="head",
            overlay_address=head_member.overlay_address,
            rpc_endpoint=head_member.rpc_endpoint or None,
            layer_start=head_assignment.layer_start if head_assignment else None,
            layer_end=head_assignment.layer_end if head_assignment else None,
            state="planned",
        )
        session.add(head_row)
        for index, node_id in enumerate(plan.device_order, start=1):
            assignment = assignment_by_device.get(node_id)
            member = member_by_node.get(node_id)
            if assignment is None or member is None:
                continue
            session.add(
                MeshRank(
                    session_id=session_row.id,
                    node_id=node_id,
                    rank=index,
                    role="worker",
                    overlay_address=member.overlay_address,
                    rpc_endpoint=endpoints.get(node_id),
                    layer_start=assignment.layer_start,
                    layer_end=assignment.layer_end,
                    state="planned",
                )
            )
        cluster.state = "planned"
        session.flush()
        return _session_dict(session_row, session)


def get_session(session_id: str, owner_user_id: Optional[str] = None) -> Optional[dict[str, Any]]:
    with session_scope() as session:
        row = session.get(MeshSession, session_id)
        if row is None:
            return None
        if owner_user_id is not None and str(owner_user_id) != row.owner_user_id:
            raise MeshPermissionError("Session belongs to another owner.")
        return _session_dict(row, session)


def cancel_session(session_id: str, owner_user_id: Optional[str] = None) -> dict[str, Any]:
    with session_scope() as session:
        row = session.get(MeshSession, session_id)
        if row is None:
            raise MeshNotFoundError(f"Mesh session '{session_id}' not found.")
        if owner_user_id is not None and str(owner_user_id) != row.owner_user_id:
            raise MeshPermissionError("Session belongs to another owner.")
        if row.state in _TERMINAL_SESSION_STATES:
            return _session_dict(row, session)
        now = _now()
        row.state = "cancelled"
        row.ended_at = now
        ranks = (
            session.query(MeshRank)
            .filter(MeshRank.session_id == session_id)
            .all()
        )
        for rank in ranks:
            if rank.state not in ("failed", "stopped"):
                rank.state = "cancelled"
        session.flush()
        return _session_dict(row, session)


def list_sessions(cluster_id: str, owner_user_id: Optional[str] = None) -> list[dict[str, Any]]:
    with session_scope() as session:
        cluster = session.get(MeshCluster, cluster_id)
        if cluster is None:
            raise MeshNotFoundError(f"Mesh cluster '{cluster_id}' not found.")
        if owner_user_id is not None and str(owner_user_id) != cluster.owner_user_id:
            raise MeshPermissionError("Cluster belongs to another owner.")
        rows = (
            session.query(MeshSession)
            .filter(MeshSession.cluster_id == cluster_id)
            .order_by(MeshSession.created_at.desc())
            .limit(20)
            .all()
        )
        return [_session_dict(row, session) for row in rows]


def start_session(session_id: str, owner_user_id: Optional[str] = None) -> dict[str, Any]:
    with session_scope() as session:
        row = session.get(MeshSession, session_id)
        if row is None:
            raise MeshNotFoundError(f"Mesh session '{session_id}' not found.")
        if owner_user_id is not None and str(owner_user_id) != row.owner_user_id:
            raise MeshPermissionError("Session belongs to another owner.")
        if row.state in _TERMINAL_SESSION_STATES:
            raise MeshError(f"Mesh session '{session_id}' is {row.state} and cannot be started.")
        if row.state in ("running", "ready"):
            return _session_dict(row, session)
        now = _now()
        row.state = "running"
        if row.started_at is None:
            row.started_at = now
        ranks = session.query(MeshRank).filter(MeshRank.session_id == session_id).all()
        for rank in ranks:
            if rank.state == "planned":
                rank.state = "running"
        session.flush()
        return _session_dict(row, session)


def stop_session(
    session_id: str,
    owner_user_id: Optional[str] = None,
    error_message: Optional[str] = None,
) -> dict[str, Any]:
    with session_scope() as session:
        row = session.get(MeshSession, session_id)
        if row is None:
            raise MeshNotFoundError(f"Mesh session '{session_id}' not found.")
        if owner_user_id is not None and str(owner_user_id) != row.owner_user_id:
            raise MeshPermissionError("Session belongs to another owner.")
        if row.state in _TERMINAL_SESSION_STATES:
            return _session_dict(row, session)
        now = _now()
        failed = bool(error_message)
        row.state = "failed" if failed else "stopped"
        row.ended_at = now
        if failed:
            row.error_code = "launch_or_runtime_error"
            row.error_message = str(error_message)[:1024]
        ranks = session.query(MeshRank).filter(MeshRank.session_id == session_id).all()
        for rank in ranks:
            if rank.state not in ("failed", "stopped"):
                rank.state = "failed" if failed else "stopped"
        session.flush()
        return _session_dict(row, session)


# -- credits ----------------------------------------------------------------

def _get_or_create_account(session: Any, account_id: str) -> CreditAccount:
    account_text = str(account_id or "").strip()
    if not account_text:
        raise MeshError("account_id is required.")
    if len(account_text) > 128:
        raise MeshError("account_id is too long (max 128).")
    row = session.get(CreditAccount, account_text)
    if row is None:
        row = CreditAccount(
            account_id=account_text,
            balance_available=Decimal("0"),
            balance_pending=Decimal("0"),
            lifetime_earned=Decimal("0"),
            lifetime_spent=Decimal("0"),
        )
        session.add(row)
        session.flush()
    return row


def _existing_tx(session: Any, tx_id: str) -> Optional[list[CreditLedgerEntry]]:
    rows = (
        session.query(CreditLedgerEntry)
        .filter(CreditLedgerEntry.tx_id == tx_id)
        .order_by(CreditLedgerEntry.seq)
        .all()
    )
    return rows or None


def _validate_amount(amount: Any, label: str = "amount") -> Decimal:
    try:
        value = Decimal(str(amount)).quantize(_QUANT)
    except Exception as exc:  # noqa: BLE001
        raise MeshError(f"{label} must be a decimal number.") from exc
    if not value.is_finite():
        raise MeshError(f"{label} must be finite.")
    if value <= 0:
        raise MeshError(f"{label} must be positive.")
    if value > _MAX_AMOUNT:
        raise MeshError(f"{label} exceeds the allowed maximum.")
    return value


def _write_ledger_lines(
    session: Any,
    *,
    tx_id: str,
    lines: Sequence[Mapping[str, Any]],
    idempotency_key: Optional[str],
    created_by: Optional[str],
    ref_type: Optional[str] = None,
    ref_id: Optional[str] = None,
) -> list[CreditLedgerEntry]:
    rows: list[CreditLedgerEntry] = []
    for seq, line in enumerate(lines):
        row = CreditLedgerEntry(
            tx_id=tx_id,
            seq=seq,
            account_id=str(line["account_id"]),
            kind=str(line["kind"]),
            amount=_dec(line["amount"]).quantize(_QUANT),
            currency=str(line.get("currency", "RCC")),
            ref_type=ref_type,
            ref_id=ref_id,
            idempotency_key=idempotency_key,
            metadata_json=_json_dumps(dict(line.get("metadata") or {})),
            created_by=created_by,
        )
        session.add(row)
        rows.append(row)
    session.flush()
    return rows


def grant_credits(
    account_id: str,
    amount: Any,
    *,
    idempotency_key: Optional[str] = None,
    note: str = "",
    created_by: Optional[str] = None,
) -> dict[str, Any]:
    value = _validate_amount(amount, "amount")
    key = str(idempotency_key or "").strip() or _id("grant")
    if len(key) > 96:
        raise MeshError("idempotency_key is too long.")
    tx_id = f"tx_grant_{key}"
    with session_scope() as session:
        existing = _existing_tx(session, tx_id)
        if existing is not None:
            return {
                "tx_id": tx_id,
                "duplicate": True,
                "lines": [_ledger_dict(row) for row in existing],
                "account": _account_dict(session.get(CreditAccount, account_id), account_id),
            }
        account = _get_or_create_account(session, account_id)
        lines = [
            {
                "account_id": "treasury:mint",
                "kind": "mint",
                "amount": -value,
                "metadata": {"note": str(note or "")[:512]},
            },
            {
                "account_id": account.account_id,
                "kind": "grant",
                "amount": value,
                "metadata": {"note": str(note or "")[:512]},
            },
        ]
        rows = _write_ledger_lines(
            session,
            tx_id=tx_id,
            lines=lines,
            idempotency_key=key,
            created_by=created_by,
            ref_type="credit_grant",
            ref_id=key,
        )
        account.balance_available = _dec(account.balance_available) + value
        account.lifetime_earned = _dec(account.lifetime_earned) + value
        account.updated_at = _now()
        session.flush()
        return {
            "tx_id": tx_id,
            "duplicate": False,
            "lines": [_ledger_dict(row) for row in rows],
            "account": _account_dict(account, account_id),
        }


def get_account(account_id: str) -> dict[str, Any]:
    with session_scope() as session:
        row = session.get(CreditAccount, account_id)
        return _account_dict(row, account_id)


def list_ledger(account_id: str, limit: int = 100) -> list[dict[str, Any]]:
    bounded = max(1, min(int(limit), 500))
    with session_scope() as session:
        rows = (
            session.query(CreditLedgerEntry)
            .filter(CreditLedgerEntry.account_id == account_id)
            .order_by(CreditLedgerEntry.id.desc())
            .limit(bounded)
            .all()
        )
        return [_ledger_dict(row) for row in rows]


def rank_usage_from_dict(data: Mapping[str, Any]) -> RankUsage:
    return RankUsage(
        node_id=str(data.get("node_id") or ""),
        account_id=str(data.get("account_id") or ""),
        prompt_tokens=data.get("prompt_tokens"),
        completion_tokens=data.get("completion_tokens"),
        active_parameters_b=data.get("active_parameters_b"),
        layer_start=data.get("layer_start"),
        layer_end=data.get("layer_end"),
        total_layers=data.get("total_layers"),
        duration_ms=data.get("duration_ms"),
        average_power_w=data.get("average_power_w"),
        power_source=str(data.get("power_source") or "unknown"),
    )


def _hold_dict(row: CreditHold) -> dict[str, Any]:
    return {
        "id": row.id,
        "account_id": row.account_id,
        "amount": _money(row.amount),
        "ref_type": row.ref_type,
        "ref_id": row.ref_id,
        "state": row.state,
        "idempotency_key": row.idempotency_key,
        "created_at": _iso(row.created_at),
        "expires_at": _iso(row.expires_at),
        "captured_at": _iso(row.captured_at),
        "released_at": _iso(row.released_at),
    }


def hold_credits(
    account_id: str,
    amount: Any,
    *,
    ref_type: str,
    ref_id: str,
    idempotency_key: Optional[str] = None,
    ttl_seconds: int = 300,
    enforce_balance: bool = True,
) -> dict[str, Any]:
    """Reserve RCC for an in-flight request by removing it from available balance."""
    value = _validate_amount(amount, "amount")
    ref_type_text = str(ref_type or "").strip()[:32]
    ref_id_text = str(ref_id or "").strip()[:96]
    if not ref_type_text or not ref_id_text:
        raise MeshError("ref_type and ref_id are required.")
    ttl = int(ttl_seconds)
    if ttl < 1 or ttl > 86400:
        raise MeshError("ttl_seconds must be between 1 and 86400.")
    key = str(idempotency_key or "").strip() or None
    with session_scope() as session:
        if key:
            existing = (
                session.query(CreditHold)
                .filter(CreditHold.idempotency_key == key)
                .one_or_none()
            )
            if existing is not None:
                account = session.get(CreditAccount, existing.account_id)
                return {
                    "duplicate": True,
                    "hold": _hold_dict(existing),
                    "account": _account_dict(account, existing.account_id),
                }
        account = _get_or_create_account(session, account_id)
        available = _dec(account.balance_available)
        if enforce_balance and available < value:
            raise InsufficientCreditsError(
                f"Account '{account.account_id}' has {_money(available)} available RCC; hold requires {_money(value)}."
            )
        now = _now()
        row = CreditHold(
            id=_id("hold"),
            account_id=account.account_id,
            amount=value,
            ref_type=ref_type_text,
            ref_id=ref_id_text,
            state="held",
            idempotency_key=key,
            created_at=now,
            expires_at=now + timedelta(seconds=ttl),
        )
        session.add(row)
        account.balance_available = available - value
        account.updated_at = now
        session.flush()
        return {
            "duplicate": False,
            "hold": _hold_dict(row),
            "account": _account_dict(account, account.account_id),
        }


def release_hold(hold_id: str) -> dict[str, Any]:
    with session_scope() as session:
        row = session.get(CreditHold, hold_id)
        if row is None:
            raise MeshNotFoundError(f"Credit hold '{hold_id}' not found.")
        account = _get_or_create_account(session, row.account_id)
        if row.state == "released":
            return {
                "duplicate": True,
                "hold": _hold_dict(row),
                "account": _account_dict(account, row.account_id),
            }
        if row.state == "captured":
            raise MeshError(f"Credit hold '{hold_id}' was already captured and cannot be released.")
        now = _now()
        row.state = "released"
        row.released_at = now
        account.balance_available = _dec(account.balance_available) + _dec(row.amount)
        account.updated_at = now
        session.flush()
        return {
            "duplicate": False,
            "hold": _hold_dict(row),
            "account": _account_dict(account, row.account_id),
        }


def capture_hold(
    hold_id: str,
    *,
    note: str = "",
    created_by: Optional[str] = None,
) -> dict[str, Any]:
    with session_scope() as session:
        row = session.get(CreditHold, hold_id)
        if row is None:
            raise MeshNotFoundError(f"Credit hold '{hold_id}' not found.")
        account = _get_or_create_account(session, row.account_id)
        if row.state == "captured":
            return {
                "duplicate": True,
                "hold": _hold_dict(row),
                "account": _account_dict(account, row.account_id),
                "tx_id": f"tx_hold_{hold_id}",
                "lines": [],
            }
        if row.state == "released":
            raise MeshError(f"Credit hold '{hold_id}' was already released and cannot be captured.")
        value = _dec(row.amount)
        now = _now()
        row.state = "captured"
        row.captured_at = now
        account.lifetime_spent = _dec(account.lifetime_spent) + value
        account.updated_at = now
        tx_id = f"tx_hold_{hold_id}"
        lines = [
            {
                "account_id": account.account_id,
                "kind": "charge",
                "amount": -value,
                "metadata": {"note": str(note or "")[:512], "hold_id": hold_id},
            },
            {
                "account_id": "platform:unassigned",
                "kind": "capture",
                "amount": value,
                "metadata": {"note": str(note or "")[:512], "hold_id": hold_id},
            },
        ]
        existing = _existing_tx(session, tx_id)
        if existing is not None:
            ledger_rows = existing
        else:
            ledger_rows = _write_ledger_lines(
                session,
                tx_id=tx_id,
                lines=lines,
                idempotency_key=f"hold:{hold_id}",
                created_by=created_by,
                ref_type="credit_hold",
                ref_id=hold_id,
            )
        session.flush()
        return {
            "duplicate": False,
            "hold": _hold_dict(row),
            "account": _account_dict(account, row.account_id),
            "tx_id": tx_id,
            "lines": [_ledger_dict(line) for line in ledger_rows],
        }


def list_holds(account_id: str, limit: int = 100) -> list[dict[str, Any]]:
    bounded = max(1, min(int(limit), 500))
    with session_scope() as session:
        rows = (
            session.query(CreditHold)
            .filter(CreditHold.account_id == account_id)
            .order_by(CreditHold.id.desc())
            .limit(bounded)
            .all()
        )
        return [_hold_dict(row) for row in rows]


def preview_credit_transaction(
    requester_account_id: str,
    rank_usages: Sequence[Mapping[str, Any] | RankUsage],
    *,
    policy: CreditPolicy = DEFAULT_CREDIT_POLICY,
    platform_account_id: str = "platform:fees",
) -> dict[str, Any]:
    if not str(requester_account_id or "").strip():
        raise MeshError("requester_account_id is required.")
    usages = [
        usage if isinstance(usage, RankUsage) else rank_usage_from_dict(usage)
        for usage in rank_usages
    ]
    lines, rewards = build_reward_transaction(
        requester_account_id=str(requester_account_id),
        rank_usages=usages,
        policy=policy,
        platform_account_id=platform_account_id,
    )
    return {
        "requester_account_id": str(requester_account_id),
        "lines": [
            {
                "account_id": line.account_id,
                "kind": line.kind,
                "amount": _money(line.amount),
                "currency": line.currency,
                "metadata": dict(line.metadata),
            }
            for line in lines
        ],
        "rewards": [reward.to_dict() for reward in rewards],
    }


def apply_reward_transaction(
    requester_account_id: str,
    rank_usages: Sequence[Mapping[str, Any] | RankUsage],
    *,
    idempotency_key: str,
    policy: CreditPolicy = DEFAULT_CREDIT_POLICY,
    enforce_balance: bool = False,
    platform_account_id: str = "platform:fees",
    created_by: Optional[str] = None,
) -> dict[str, Any]:
    key = str(idempotency_key or "").strip()
    if not key:
        raise MeshError("idempotency_key is required.")
    if len(key) > 96:
        raise MeshError("idempotency_key is too long.")
    requester = str(requester_account_id or "").strip()
    if not requester:
        raise MeshError("requester_account_id is required.")
    usages = [
        usage if isinstance(usage, RankUsage) else rank_usage_from_dict(usage)
        for usage in rank_usages
    ]
    preview = build_reward_transaction(
        requester_account_id=requester,
        rank_usages=usages,
        policy=policy,
        platform_account_id=platform_account_id,
    )
    lines, rewards = preview
    tx_id = f"tx_reward_{key}"
    with session_scope() as session:
        existing = _existing_tx(session, tx_id)
        if existing is not None:
            return {
                "tx_id": tx_id,
                "duplicate": True,
                "lines": [_ledger_dict(row) for row in existing],
                "rewards": [reward.to_dict() for reward in rewards],
            }
        if not lines:
            return {
                "tx_id": tx_id,
                "duplicate": False,
                "lines": [],
                "rewards": [reward.to_dict() for reward in rewards],
            }
        # Validate balance before writing anything when enforcement is enabled.
        requester_row = session.get(CreditAccount, requester)
        available = _dec(requester_row.balance_available) if requester_row is not None else Decimal("0")
        charge_total = sum(
            (-_dec(line.amount) for line in lines if line.kind == "charge"),
            Decimal("0"),
        )
        if enforce_balance and available < charge_total:
            raise InsufficientCreditsError(
                f"Account '{requester}' has {_money(available)} available RCC but this request requires {_money(charge_total)}."
            )
        rows = _write_ledger_lines(
            session,
            tx_id=tx_id,
            lines=[
                {
                    "account_id": line.account_id,
                    "kind": line.kind,
                    "amount": line.amount,
                    "currency": line.currency,
                    "metadata": dict(line.metadata),
                }
                for line in lines
            ],
            idempotency_key=key,
            created_by=created_by,
            ref_type="mesh_request",
            ref_id=key,
        )
        for line in lines:
            account = _get_or_create_account(session, line.account_id)
            amount = _dec(line.amount).quantize(_QUANT)
            if line.kind == "charge":
                account.balance_available = _dec(account.balance_available) + amount
                account.lifetime_spent = _dec(account.lifetime_spent) + (-amount)
            elif line.kind == "reward_pending":
                account.balance_pending = _dec(account.balance_pending) + amount
                account.lifetime_earned = _dec(account.lifetime_earned) + amount
            elif line.kind == "fee":
                account.balance_available = _dec(account.balance_available) + amount
                account.lifetime_earned = _dec(account.lifetime_earned) + amount
            else:
                account.balance_available = _dec(account.balance_available) + amount
            account.updated_at = _now()
        session.flush()
        return {
            "tx_id": tx_id,
            "duplicate": False,
            "lines": [_ledger_dict(row) for row in rows],
            "rewards": [reward.to_dict() for reward in rewards],
        }


def record_usage_event(
    *,
    node_id: str,
    prompt_tokens: Optional[int] = None,
    completion_tokens: Optional[int] = None,
    active_parameters_b: Optional[float] = None,
    session_id: Optional[str] = None,
    request_id: Optional[str] = None,
    rank: Optional[int] = None,
    account_id: Optional[str] = None,
    model_sha256: Optional[str] = None,
    layer_start: Optional[int] = None,
    layer_end: Optional[int] = None,
    total_layers: Optional[int] = None,
    duration_ms: Optional[float] = None,
    average_power_w: Optional[float] = None,
    power_source: str = "unknown",
    idempotency_key: Optional[str] = None,
) -> dict[str, Any]:
    if not str(node_id or "").strip():
        raise MeshError("node_id is required.")
    key = str(idempotency_key or "").strip() or None
    with session_scope() as session:
        if key:
            existing = (
                session.query(MeshUsageEvent)
                .filter(MeshUsageEvent.idempotency_key == key)
                .one_or_none()
            )
            if existing is not None:
                return _usage_dict(existing)
        reward = credit_reward(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            active_parameters_b=active_parameters_b,
            layer_start=layer_start,
            layer_end=layer_end,
            total_layers=total_layers,
            duration_ms=duration_ms,
            average_power_w=average_power_w,
            power_source=power_source,
            policy=DEFAULT_CREDIT_POLICY,
        )
        row = MeshUsageEvent(
            session_id=session_id,
            request_id=request_id,
            node_id=str(node_id),
            rank=rank,
            account_id=account_id,
            model_sha256=model_sha256,
            prompt_tokens=int(prompt_tokens) if prompt_tokens is not None else None,
            completion_tokens=int(completion_tokens) if completion_tokens is not None else None,
            useful_flops=reward.useful_flops,
            formula_version=reward.formula_version,
            duration_ms=float(duration_ms) if duration_ms is not None else None,
            average_power_w=float(average_power_w) if average_power_w is not None else None,
            energy_wh=reward.energy_wh,
            flops_per_watt=reward.flops_per_watt,
            efficiency_multiplier=reward.efficiency_multiplier,
            power_source=str(power_source or "unknown")[:32],
            idempotency_key=key,
        )
        session.add(row)
        session.flush()
        return _usage_dict(row)
