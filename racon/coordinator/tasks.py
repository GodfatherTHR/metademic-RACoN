"""Coordinator Task Dispatcher & State Machine.

Signs task envelopes using the coordinator's Ed25519 private key.
Verifies worker signatures on returned task results (ADR-007, Section 7).
"""
from __future__ import annotations

import logging
import secrets
import threading
import time
from typing import Any, Dict, List, Optional
from cryptography.hazmat.primitives.asymmetric import ed25519

from protocols import (
    TaskType,
    TaskState,
    DataClass,
    TaskEnvelope,
    TaskResultEnvelope,
    TaskCancelMessage,
    sign_message,
    verify_signature,
    load_public_key_from_hex,
)
from racon.coordinator.leases import cancel_ttl_seconds, get_lease_ledger

logger = logging.getLogger(__name__)


class TaskRecord:
    def __init__(self, envelope: TaskEnvelope) -> None:
        self.envelope = envelope
        self.state: TaskState = TaskState.ASSIGNED
        self.created_at: float = time.time()
        self.started_at: Optional[float] = None
        self.completed_at: Optional[float] = None
        self.result_data: Optional[Dict[str, Any]] = None
        self.duration_ms: float = 0.0
        self.error: Optional[str] = None
        self.worker_signature: Optional[str] = None
        self.progress: List[Dict[str, Any]] = []
        self.last_progress_seq: int = -1


class TaskManager:
    def __init__(self, coordinator_private_key: ed25519.Ed25519PrivateKey) -> None:
        self._private_key = coordinator_private_key
        self._public_key = coordinator_private_key.public_key()
        self._lock = threading.Lock()
        self._tasks: Dict[str, TaskRecord] = {}  # task_id -> TaskRecord
        self._idempotency_cache: Dict[str, str] = {}  # idempotency_key -> task_id
        #: Signed cancellations waiting for the assigned worker to pull them.
        self._cancel_messages: Dict[str, tuple[TaskCancelMessage, float]] = {}

    def create_task(
        self,
        node_id: str,
        task_type: TaskType,
        model_name: str,
        parameters: Dict[str, Any],
        idempotency_key: Optional[str] = None,
        expiry_seconds: float = 60.0,
    ) -> TaskEnvelope:
        """Create and cryptographically sign a task envelope assigned to a specific node."""
        if not idempotency_key:
            idempotency_key = secrets.token_hex(16)

        with self._lock:
            if idempotency_key in self._idempotency_cache:
                existing_task_id = self._idempotency_cache[idempotency_key]
                return self._tasks[existing_task_id].envelope

        task_id = f"task-{secrets.token_hex(8)}"
        # Integral seconds keep the signed float canonical across Python and JS workers.
        expiry = float(int(time.time()) + int(expiry_seconds))

        # Construct canonical payload for coordinator signature
        from protocols.crypto import canonicalize_json
        payload = canonicalize_json({
            "task_id": task_id,
            "node_id": node_id,
            "task_type": task_type.value,
            "model_name": model_name,
            "parameters": parameters,
            "data_class": DataClass.PUBLIC.value,
            "expiry": expiry,
            "idempotency_key": idempotency_key,
        })

        sig_hex = sign_message(self._private_key, payload)

        envelope = TaskEnvelope(
            task_id=task_id,
            node_id=node_id,
            task_type=task_type,
            model_name=model_name,
            parameters=parameters,
            data_class=DataClass.PUBLIC,
            expiry=expiry,
            idempotency_key=idempotency_key,
            coordinator_signature=sig_hex,
        )

        record = TaskRecord(envelope)
        with self._lock:
            self._tasks[task_id] = record
            self._idempotency_cache[idempotency_key] = task_id

        logger.info("Created signed task %s for worker %s (type=%s)", task_id, node_id, task_type.value)
        return envelope

    def record_result(self, result: TaskResultEnvelope, worker_public_key_hex: str) -> bool:
        """Record completed task results after verifying worker signature."""
        # 1. Verify worker signature
        try:
            worker_pub = load_public_key_from_hex(worker_public_key_hex)
            if not verify_signature(worker_pub, result.payload_bytes(), result.worker_signature):
                logger.error("Task result signature verification failed for task %s", result.task_id)
                return False
        except Exception as e:
            logger.error("Failed to parse worker public key: %s", e)
            return False

        with self._lock:
            record = self._tasks.get(result.task_id)
            if not record:
                logger.warning("Received result for unknown task %s", result.task_id)
                return False

            # A result may only come from the node the task was assigned to.
            if result.node_id != record.envelope.node_id:
                logger.error(
                    "Task %s was assigned to %s but %s reported a result",
                    result.task_id,
                    record.envelope.node_id,
                    result.node_id,
                )
                return False

            if record.state in (TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELLED):
                logger.info(
                    "Acknowledging late result for task %s already in terminal state %s (reported %s)",
                    result.task_id,
                    record.state.value,
                    result.status.value,
                )
                self._cancel_messages.pop(result.task_id, None)
                try:
                    get_lease_ledger().release_task(result.task_id)
                except Exception:
                    pass
                return True

            record.state = result.status
            record.completed_at = time.time()
            record.result_data = result.result_data
            record.duration_ms = result.execution_time_ms
            record.error = result.error
            record.worker_signature = result.worker_signature
            self._cancel_messages.pop(result.task_id, None)

        try:
            get_lease_ledger().release_task(result.task_id)
        except Exception:
            pass

        logger.info("Recorded task %s status=%s in %.2f ms", result.task_id, result.status.value, result.execution_time_ms)
        return True

    def record_progress(
        self,
        node_id: str,
        task_id: str,
        seq: int,
        delta: Dict[str, Any],
        finish_reason: Optional[str] = None,
    ) -> bool:
        """Store one streamed delta. Rejects duplicate/out-of-order sequences."""
        with self._lock:
            record = self._tasks.get(task_id)
            if record is None:
                return False
            if record.envelope.node_id != node_id:
                logger.warning("Progress for %s came from the wrong node %s", task_id, node_id)
                return False
            if record.state in (TaskState.COMPLETED, TaskState.FAILED, TaskState.CANCELLED):
                return False
            if seq <= record.last_progress_seq:
                return False
            record.last_progress_seq = int(seq)
            record.progress.append(
                {
                    "seq": int(seq),
                    "delta": dict(delta or {}),
                    "finish_reason": finish_reason,
                    "timestamp": time.time(),
                }
            )
            if len(record.progress) > 2048:
                del record.progress[: len(record.progress) - 2048]
            return True

    def get_progress(self, task_id: str, after_seq: int = -1) -> List[Dict[str, Any]]:
        with self._lock:
            record = self._tasks.get(task_id)
            if record is None:
                return []
            return [item for item in record.progress if int(item.get("seq", -1)) > after_seq]

    def claim_task(self, node_id: str) -> Optional[dict]:
        """Atomically hand one assigned task to a worker and mark it running.

        This is the only transition into ``RUNNING``. A task is delivered once: a second
        claim observes state ``running`` and receives nothing.
        """
        now = time.time()
        with self._lock:
            for record in self._tasks.values():
                if record.envelope.node_id != node_id or record.state != TaskState.ASSIGNED:
                    continue
                if record.envelope.expiry and now > record.envelope.expiry:
                    record.state = TaskState.FAILED
                    record.error = "Task expired before a worker claimed it."
                    record.completed_at = now
                    logger.warning("Task %s expired unclaimed", record.envelope.task_id)
                    continue
                record.state = TaskState.RUNNING
                record.started_at = now
                logger.info("Task %s claimed by %s", record.envelope.task_id, node_id)
                return self._record_to_dict(record)
        return None

    def cancel_task(self, task_id: str, reason: str = "Operator cancelled") -> Optional[TaskCancelMessage]:
        """Cancel a pending or running task and queue a signed cancellation message.

        The task is marked cancelled immediately so no worker can claim it. The signed
        message stays available to the assigned worker for ``RACON_CANCEL_TTL_S`` so a
        generation already running can abort quickly.
        """
        with self._lock:
            record = self._tasks.get(task_id)
            if not record:
                return None
            if record.state in (TaskState.COMPLETED, TaskState.FAILED):
                return None
            record.state = TaskState.CANCELLED
            record.error = reason
            record.completed_at = time.time()
            node_id = record.envelope.node_id

        # Sign cancellation message
        from protocols.crypto import canonicalize_json
        now = float(int(time.time()))
        payload = canonicalize_json({
            "task_id": task_id,
            "node_id": node_id,
            "reason": reason,
            "timestamp": now,
        })
        sig = sign_message(self._private_key, payload)
        message = TaskCancelMessage(
            task_id=task_id,
            node_id=node_id,
            reason=reason,
            timestamp=now,
            coordinator_signature=sig,
        )
        with self._lock:
            self._cancel_messages[task_id] = (
                message,
                time.time() + cancel_ttl_seconds(),
            )

        try:
            get_lease_ledger().release_task(task_id)
        except Exception:
            pass
        return message

    def pending_cancellations(self, node_id: str) -> List[TaskCancelMessage]:
        """Return signed cancellations this node still needs to process."""
        now = time.time()
        with self._lock:
            expired = [
                task_id
                for task_id, (_, expires_at) in self._cancel_messages.items()
                if expires_at <= now
            ]
            for task_id in expired:
                self._cancel_messages.pop(task_id, None)
            return [
                message
                for message, _ in self._cancel_messages.values()
                if message.node_id == node_id
            ]

    def cancel_job(self, job_id: str, reason: str = "Job cancelled") -> int:
        """Cancel every non-terminal task whose envelope belongs to an orchestration job."""
        with self._lock:
            task_ids = [
                task_id
                for task_id, record in self._tasks.items()
                if str((record.envelope.parameters or {}).get("job_id") or "") == job_id
                and record.state not in (TaskState.COMPLETED, TaskState.FAILED)
            ]
        cancelled = 0
        for task_id in task_ids:
            if self.cancel_task(task_id, reason) is not None:
                cancelled += 1
        return cancelled

    def queue_depth(self) -> int:
        """Tasks assigned but not yet claimed or finished."""
        with self._lock:
            return sum(
                1 for record in self._tasks.values() if record.state == TaskState.ASSIGNED
            )

    def active_task_ids_for_node(self, node_id: str) -> List[str]:
        """Task ids currently marked RUNNING on the given node in the coordinator ledger."""
        with self._lock:
            return [
                task_id
                for task_id, record in self._tasks.items()
                if record.envelope.node_id == node_id
                and record.state == TaskState.RUNNING
            ]

    def busy_task_ids_for_node(self, node_id: str) -> List[str]:
        """Task ids that should mark the node busy right now.

        Includes RUNNING tasks plus unexpired ASSIGNED tasks so availability updates
        immediately on dispatch instead of waiting for the worker's next heartbeat.
        """
        now = time.time()
        with self._lock:
            out: List[str] = []
            for task_id, record in self._tasks.items():
                if record.envelope.node_id != node_id:
                    continue
                if record.state == TaskState.RUNNING:
                    out.append(task_id)
                elif record.state == TaskState.ASSIGNED and (
                    not record.envelope.expiry or record.envelope.expiry > now
                ):
                    out.append(task_id)
            return out

    def counts_by_state(self) -> Dict[str, int]:
        with self._lock:
            counts: Dict[str, int] = {}
            for record in self._tasks.values():
                key = record.state.value
                counts[key] = counts.get(key, 0) + 1
            return counts

    def get_task(self, task_id: str) -> Optional[dict]:
        with self._lock:
            record = self._tasks.get(task_id)
            if not record:
                return None
            return self._record_to_dict(record)

    @staticmethod
    def _record_to_dict(record: TaskRecord) -> dict:
        envelope = record.envelope
        return {
            "task_id": envelope.task_id,
            "node_id": envelope.node_id,
            "task_type": envelope.task_type.value,
            "model_name": envelope.model_name,
            "parameters": envelope.parameters,
            "data_class": envelope.data_class.value,
            "expiry": envelope.expiry,
            "idempotency_key": envelope.idempotency_key,
            "coordinator_signature": envelope.coordinator_signature,
            "job_id": (envelope.parameters or {}).get("job_id"),
            "state": record.state.value,
            "duration_ms": record.duration_ms,
            "result_data": record.result_data,
            "error": record.error,
            "created_at": record.created_at,
            "started_at": record.started_at,
            "completed_at": record.completed_at,
        }

    def list_tasks(self) -> List[dict]:
        with self._lock:
            return [
                {
                    "task_id": r.envelope.task_id,
                    "node_id": r.envelope.node_id,
                    "task_type": r.envelope.task_type.value,
                    "model_name": r.envelope.model_name,
                    "job_id": (r.envelope.parameters or {}).get("job_id"),
                    "state": r.state.value,
                    "duration_ms": r.duration_ms,
                    "error": r.error,
                    "created_at": r.created_at,
                    "completed_at": r.completed_at,
                }
                for r in self._tasks.values()
            ]
