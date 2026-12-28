"""Coordinator Node Registry & Trust State Machine.

Tracks worker nodes, cryptographic public keys, capabilities, heartbeats,
and enforces operator trust approval (ADR-009).
"""
from __future__ import annotations

import logging
import secrets
import threading
import time
from typing import Dict, List, Optional
from pydantic import BaseModel, Field

from protocols import (
    TrustState,
    NodeRole,
    HardwareCapabilities,
    EnrollmentRequest,
    EnrollmentResponse,
    HeartbeatMessage,
    HeartbeatAck,
    verify_signature,
    load_public_key_from_hex,
)

logger = logging.getLogger(__name__)

#: Session lifetime. A live worker renews this every heartbeat, so a long generation can
#: keep posting progress without the token expiring mid-stream.
SESSION_TTL_SECONDS = 15 * 60


class NodeRecord(BaseModel):
    node_id: str
    public_key_hex: str
    role: NodeRole
    trust_state: TrustState = TrustState.PENDING
    capabilities: HardwareCapabilities
    registered_at: float = Field(default_factory=time.time)
    last_heartbeat: float = Field(default_factory=time.time)
    session_token: Optional[str] = None
    session_token_expiry: Optional[float] = None
    cpu_util_pct: float = 0.0
    ram_available_mb: float = 0.0
    gpu_util_pct: Optional[float] = None
    gpu_vram_free_mb: Optional[float] = None
    active_tasks: List[str] = Field(default_factory=list)
    models: List[str] = Field(default_factory=list)
    features: List[str] = Field(default_factory=list)
    #: Models the worker reports as already loaded. These avoid a model swap when the
    #: scheduler has a choice between otherwise similar nodes.
    loaded_models: List[str] = Field(default_factory=list)
    #: How many tasks this node can run at once. The reservation ledger enforces it.
    slots: int = 1
    #: Worker runtime counters, surfaced in metrics and diagnostics.
    supervisor_restarts: int = 0
    model_swaps: int = 0
    runtime_reported_at: Optional[float] = None
    #: Verified account owner linked at enrollment through an rk_ API key.
    owner_user_id: Optional[str] = None
    owner_email: Optional[str] = None
    owner_display_name: Optional[str] = None
    owner_avatar_url: Optional[str] = None
    owner_provider: Optional[str] = None
    owner_linked_at: Optional[float] = None


class NodeRegistry:
    def __init__(self, coordinator_public_key_hex: str) -> None:
        self.coordinator_public_key_hex = coordinator_public_key_hex
        self._lock = threading.Lock()
        self._nodes: Dict[str, NodeRecord] = {}  # node_id -> NodeRecord

    def register_node(
        self,
        request: EnrollmentRequest,
        is_invite_valid: bool,
        auto_approve: bool = False,
        owner: Optional[Dict[str, str]] = None,
    ) -> EnrollmentResponse:
        """Process an enrollment request. Verifies worker signature and assigns trust state."""
        # 1. Verify worker Ed25519 signature
        try:
            worker_pub = load_public_key_from_hex(request.public_key_hex)
            if not verify_signature(worker_pub, request.payload_bytes(), request.signature):
                return EnrollmentResponse(
                    status="rejected",
                    node_id=request.node_id,
                    trust_state=TrustState.REVOKED,
                    coordinator_public_key=self.coordinator_public_key_hex,
                    message="Cryptographic signature verification failed.",
                )
        except Exception as e:
            return EnrollmentResponse(
                status="rejected",
                node_id=request.node_id,
                trust_state=TrustState.REVOKED,
                coordinator_public_key=self.coordinator_public_key_hex,
                message=f"Invalid public key format: {e}",
            )

        # 2. Verify invite code validity
        if not is_invite_valid:
            return EnrollmentResponse(
                status="rejected",
                node_id=request.node_id,
                trust_state=TrustState.REVOKED,
                coordinator_public_key=self.coordinator_public_key_hex,
                message="Invite code is invalid, expired, or already consumed.",
            )

        # 3. Determine initial trust state. Re-enrollment must not silently reset an
        # operator decision: an approved node stays approved, a pending node stays pending,
        # and a revoked identity cannot rejoin with the public join code.
        now = time.time()
        with self._lock:
            trust_state = TrustState.APPROVED if auto_approve else TrustState.PENDING
            previous = self._nodes.get(request.node_id)
            if previous is not None:
                if previous.trust_state == TrustState.REVOKED:
                    logger.warning("Rejected re-enrollment for revoked node %s", request.node_id)
                    return EnrollmentResponse(
                        status="rejected",
                        node_id=request.node_id,
                        trust_state=TrustState.REVOKED,
                        coordinator_public_key=self.coordinator_public_key_hex,
                        message="This node identity has been revoked by the operator.",
                    )
                if previous.trust_state == TrustState.APPROVED:
                    trust_state = TrustState.APPROVED
                elif previous.trust_state == TrustState.PENDING:
                    trust_state = TrustState.PENDING

            # Re-enrollment is idempotent for a live node with the same key. Rotating
            # the session token on every re-enroll makes two legitimate worker instances
            # (for example a service and an interactive CLI) invalidate each other in a
            # tight 401 -> re-enroll loop and floods /tasks/progress with stale tokens.
            # Keep the existing token while valid and preserve live runtime state too.
            # This whole decision+store is under one lock so concurrent re-enrolls
            # receive the same token instead of each minting a newer one.
            reuse_previous = (
                previous is not None
                and previous.public_key_hex == request.public_key_hex
                and bool(previous.session_token)
                and (
                    previous.session_token_expiry is None
                    or previous.session_token_expiry > now
                )
            )
            owner_fields: Dict[str, object] = {}
            if owner and owner.get("user_id"):
                owner_fields = {
                    "owner_user_id": str(owner.get("user_id") or "")[:36],
                    "owner_email": str(owner.get("email") or "")[:255],
                    "owner_display_name": str(owner.get("display_name") or "")[:80],
                    "owner_avatar_url": str(owner.get("avatar_url") or "")[:512],
                    "owner_provider": str(owner.get("provider") or "api_key")[:32],
                    "owner_linked_at": now,
                }
            elif previous is not None:
                owner_fields = {
                    "owner_user_id": previous.owner_user_id,
                    "owner_email": previous.owner_email,
                    "owner_display_name": previous.owner_display_name,
                    "owner_avatar_url": previous.owner_avatar_url,
                    "owner_provider": previous.owner_provider,
                    "owner_linked_at": previous.owner_linked_at,
                }
            if reuse_previous and previous is not None:
                token = str(previous.session_token)
                token_expiry = float(
                    previous.session_token_expiry or (now + SESSION_TTL_SECONDS)
                )
                record = NodeRecord(
                    node_id=request.node_id,
                    public_key_hex=request.public_key_hex,
                    role=request.role,
                    trust_state=trust_state,
                    capabilities=request.capabilities,
                    registered_at=previous.registered_at,
                    last_heartbeat=now,
                    session_token=token,
                    session_token_expiry=token_expiry,
                    cpu_util_pct=previous.cpu_util_pct,
                    ram_available_mb=request.capabilities.ram_available_mb,
                    gpu_util_pct=previous.gpu_util_pct,
                    gpu_vram_free_mb=previous.gpu_vram_free_mb,
                    active_tasks=list(previous.active_tasks),
                    models=list(request.models) or list(previous.models),
                    features=list(request.features) or list(previous.features),
                    loaded_models=list(previous.loaded_models),
                    slots=int(previous.slots),
                    supervisor_restarts=previous.supervisor_restarts,
                    model_swaps=previous.model_swaps,
                    runtime_reported_at=previous.runtime_reported_at,
                    **owner_fields,
                )
            else:
                token = secrets.token_urlsafe(32)
                token_expiry = now + SESSION_TTL_SECONDS
                record = NodeRecord(
                    node_id=request.node_id,
                    public_key_hex=request.public_key_hex,
                    role=request.role,
                    trust_state=trust_state,
                    capabilities=request.capabilities,
                    registered_at=now,
                    last_heartbeat=now,
                    session_token=token,
                    session_token_expiry=token_expiry,
                    ram_available_mb=request.capabilities.ram_available_mb,
                    models=list(request.models),
                    features=list(request.features),
                    **owner_fields,
                )
            if owner and owner.get("user_id") and (
                previous is None or previous.owner_user_id != owner_fields.get("owner_user_id")
            ):
                logger.info(
                    "Node %s linked to account %s",
                    request.node_id,
                    owner_fields.get("owner_email") or owner_fields.get("owner_user_id"),
                )

            self._nodes[request.node_id] = record

        msg = (
            "Enrollment accepted. Node is approved for task execution."
            if trust_state == TrustState.APPROVED
            else "Enrollment received. Node is pending operator approval."
        )

        return EnrollmentResponse(
            status="approved" if trust_state == TrustState.APPROVED else "pending",
            node_id=request.node_id,
            trust_state=trust_state,
            session_token=token,
            token_expiry=token_expiry,
            coordinator_public_key=self.coordinator_public_key_hex,
            message=msg,
        )

    def record_heartbeat(
        self,
        message: HeartbeatMessage,
        known_active_tasks: Optional[List[str]] = None,
    ) -> HeartbeatAck:
        """Process periodic heartbeat from an enrolled worker.

        ``known_active_tasks`` are tasks the coordinator's own ledger still sees as
        running on this node. They are merged with the worker-reported list so a
        duplicate or stale worker process reporting an empty list cannot mark a busy
        node free and make availability flap.
        """
        with self._lock:
            record = self._nodes.get(message.node_id)
            if not record:
                return HeartbeatAck(node_id=message.node_id, status="error", commands=["re_enroll"])

            if record.trust_state == TrustState.REVOKED:
                return HeartbeatAck(node_id=message.node_id, status="revoked", commands=["terminate"])

            # Verify signature
            try:
                worker_pub = load_public_key_from_hex(record.public_key_hex)
                if not verify_signature(worker_pub, message.payload_bytes(), message.signature):
                    return HeartbeatAck(node_id=message.node_id, status="error", commands=["auth_failure"])
            except Exception:
                return HeartbeatAck(node_id=message.node_id, status="error", commands=["auth_failure"])

            # Update telemetry & freshness. The signed heartbeat also proves the worker
            # identity, so renew its session token: without this a worker stayed "online"
            # while its token expired, and every /tasks/progress post returned 401. The
            # gateway then reported "worker did not produce a token within 90s".
            now = time.time()
            record.last_heartbeat = now
            record.cpu_util_pct = message.cpu_util_pct
            record.ram_available_mb = message.ram_available_mb
            active = {str(item) for item in (message.active_tasks or [])}
            if known_active_tasks:
                active.update(str(item) for item in known_active_tasks)
            record.active_tasks = sorted(active)
            # Refresh the routing inventory so a model installed or removed after
            # enrollment is visible to the network gateway on the next heartbeat.
            if message.models_reported:
                record.models = list(message.models)
            if message.gpu_reported:
                record.gpu_util_pct = message.gpu_util_pct
                record.gpu_vram_free_mb = message.gpu_vram_free_mb
            if message.runtime_reported:
                record.loaded_models = list(message.loaded_models)
                record.slots = int(message.slots)
                record.supervisor_restarts = int(message.supervisor_restarts)
                record.model_swaps = int(message.model_swaps)
                record.runtime_reported_at = now
            if record.session_token:
                record.session_token_expiry = now + SESSION_TTL_SECONDS
            if record.trust_state == TrustState.OFFLINE:
                record.trust_state = TrustState.APPROVED

            return HeartbeatAck(node_id=message.node_id, status="ok", commands=[])

    def approve_node(self, node_id: str) -> bool:
        """Approve a pending node for task participation."""
        with self._lock:
            record = self._nodes.get(node_id)
            if record and record.trust_state in (TrustState.PENDING, TrustState.RESTRICTED):
                record.trust_state = TrustState.APPROVED
                logger.info("Node %s approved by operator", node_id)
                return True
            return False

    def revoke_node(self, node_id: str) -> bool:
        """Revoke a node immediately."""
        with self._lock:
            record = self._nodes.get(node_id)
            if record:
                record.trust_state = TrustState.REVOKED
                record.session_token = None
                record.loaded_models = []
                logger.warning("Node %s revoked by operator", node_id)
                return True
            return False

    def check_stale_heartbeats(self, timeout_s: float = 30.0) -> list[str]:
        """Detect nodes with stale heartbeats and mark them OFFLINE."""
        now = time.time()
        stale_nodes = []
        with self._lock:
            for node_id, record in self._nodes.items():
                if record.trust_state == TrustState.APPROVED:
                    if (now - record.last_heartbeat) > timeout_s:
                        record.trust_state = TrustState.OFFLINE
                        record.loaded_models = []
                        stale_nodes.append(node_id)
        return stale_nodes

    def release_task(self, node_id: str, task_id: str) -> None:
        """Remove a completed task from a node's live active-task list immediately."""
        with self._lock:
            record = self._nodes.get(node_id)
            if record is not None and task_id in record.active_tasks:
                record.active_tasks = [
                    item for item in record.active_tasks if item != task_id
                ]

    def authenticate_session(self, node_id: str, token: str) -> bool:
        """Verify that a node has a valid, non-expired session token and is approved."""
        with self._lock:
            record = self._nodes.get(node_id)
            if not record:
                return False
            if record.trust_state != TrustState.APPROVED:
                return False
            if not record.session_token or record.session_token != token:
                return False
            if record.session_token_expiry and time.time() > record.session_token_expiry:
                return False
            return True

    def get_node(self, node_id: str) -> Optional[NodeRecord]:
        with self._lock:
            record = self._nodes.get(node_id)
            return record.model_copy() if record else None

    def list_nodes(self) -> List[NodeRecord]:
        with self._lock:
            return [rec.model_copy() for rec in self._nodes.values()]
