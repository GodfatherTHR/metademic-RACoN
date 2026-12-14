"""ResearchMesh provider agent.

The agent only makes outbound HTTP connections. It enrolls an Ed25519 identity, polls for
work, runs each task in Docker, streams logs in batches, uploads outputs and reports a
signed result. A task is executed only if the coordinator signature verifies.
"""
from __future__ import annotations

import hashlib
import json
import logging
import queue
import secrets
import shutil
import threading
import time
from pathlib import Path
from typing import Any

import httpx

from protocols.crypto import (
    generate_keypair,
    load_private_key_from_bytes,
    load_public_key_from_hex,
    private_key_to_bytes,
    public_key_to_hex,
    sign_message,
    verify_signature,
)
from researchmesh.config import get_data_dir
from researchmesh.hardware import inspect_node, live_metrics
from researchmesh.protocol import (
    LogChunk,
    NodeCapabilities,
    PROTOCOL_VERSION,
    TaskAssignment,
    TaskLogRequest,
    TaskResultRequest,
    WorkerEnrollRequest,
    WorkerEnrollResponse,
    WorkerHeartbeat,
)
from researchmesh.version import __version__

from .executor import DockerExecutor, clean_task_dir

logger = logging.getLogger(__name__)

MAX_INPUT_BYTES = 4 * 1024 * 1024 * 1024
LOG_CHUNK_LIMIT = 16_000
LOG_BATCH_SIZE = 40


def worker_dir(data_dir: Path | str | None = None) -> Path:
    root = Path(data_dir) if data_dir else get_data_dir()
    return root / "worker"


def load_or_create_key(data_dir: Path | str | None = None) -> tuple[Any, str]:
    directory = worker_dir(data_dir)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / "worker_key.bin"
    if path.exists():
        private = load_private_key_from_bytes(path.read_bytes())
        return private, public_key_to_hex(private.public_key())
    private, _public = generate_keypair()
    path.write_bytes(private_key_to_bytes(private))
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return private, public_key_to_hex(private.public_key())


def config_path(data_dir: Path | str | None = None) -> Path:
    return worker_dir(data_dir) / "worker.json"


def load_worker_config(data_dir: Path | str | None = None) -> dict[str, Any] | None:
    path = config_path(data_dir)
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return None


def save_worker_config(data_dir: Path | str | None, config: dict[str, Any]) -> None:
    path = config_path(data_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(config, indent=2), encoding="utf-8")
    try:
        temp.chmod(0o600)
    except OSError:
        pass
    temp.replace(path)


def _error_message(response: httpx.Response) -> str:
    try:
        payload = response.json()
        error = payload.get("error")
        if isinstance(error, dict):
            return str(error.get("message") or error)
        return str(error or payload)
    except Exception:
        return response.text.strip()[:500] or response.reason_phrase


def _normalise_server(server_url: str) -> str:
    url = server_url.strip().rstrip("/")
    for suffix in ("/worker/v1", "/api/v1"):
        if url.endswith(suffix):
            url = url[: -len(suffix)]
    return url


def enroll(
    *,
    server_url: str,
    invite_code: str,
    name: str,
    data_dir: Path | str | None = None,
    allow_network: bool = True,
    max_concurrent_tasks: int = 1,
) -> dict[str, Any]:
    base = _normalise_server(server_url)
    private, public_hex = load_or_create_key(data_dir)
    inspection = inspect_node(Path(data_dir) if data_dir else get_data_dir())
    request = WorkerEnrollRequest(
        node_name=name,
        public_key_hex=public_hex,
        invite_code=invite_code,
        capabilities=NodeCapabilities(**inspection.capabilities()),
        allow_network=allow_network,
        max_concurrent_tasks=max_concurrent_tasks,
        protocol_version=PROTOCOL_VERSION,
        signature="0" * 128,
    )
    request.signature = sign_message(private, request.payload_bytes())
    try:
        with httpx.Client(timeout=30.0) as client:
            response = client.post(f"{base}/worker/v1/enroll", json=request.model_dump())
    except httpx.HTTPError as exc:
        raise RuntimeError(f"Could not reach the server at {base}: {exc}") from exc
    if response.status_code != 200:
        raise RuntimeError(
            f"Enrollment failed (HTTP {response.status_code}): {_error_message(response)}"
        )
    enrolled = WorkerEnrollResponse(**response.json())
    config = {
        "server_url": base,
        "node_id": enrolled.node_id,
        "node_token": enrolled.node_token,
        "name": name,
        "coordinator_public_key": enrolled.coordinator_public_key,
        "trust_state": enrolled.trust_state,
        "allow_network": allow_network,
        "max_concurrent_tasks": max_concurrent_tasks,
        "docker_available": inspection.docker_available,
        "docker_version": inspection.docker_version,
        "gpu_docker": inspection.gpu_docker,
        "enrolled_at": time.time(),
        "agent_version": __version__,
    }
    save_worker_config(data_dir, config)
    return config


class _LogStreamer:
    def __init__(self, agent: "WorkerAgent", task_id: str) -> None:
        self.agent = agent
        self.task_id = task_id
        self.queue: queue.Queue[tuple[int, str, str]] = queue.Queue(maxsize=20_000)
        self.stop_event = threading.Event()
        self.thread = threading.Thread(
            target=self._loop, daemon=True, name=f"rmesh-logs-{task_id[-8:]}"
        )
        self._seq = 0
        self._seq_lock = threading.Lock()
        self.dropped = 0

    def start(self) -> None:
        self.thread.start()

    def log(self, stream: str, text: str) -> None:
        if not text:
            return
        for start in range(0, len(text), LOG_CHUNK_LIMIT):
            piece = text[start : start + LOG_CHUNK_LIMIT]
            with self._seq_lock:
                seq = self._seq
                self._seq += 1
            try:
                self.queue.put_nowait((seq, stream, piece))
            except queue.Full:
                self.dropped += 1
                return
        if stream == "system":
            logger.info("%s", text.rstrip())

    def stop(self) -> None:
        self.stop_event.set()
        self.thread.join(timeout=15)

    def _loop(self) -> None:
        batch: list[tuple[int, str, str]] = []
        last_flush = time.monotonic()
        while True:
            timeout = 0.4
            try:
                item = self.queue.get(timeout=timeout)
                batch.append(item)
            except queue.Empty:
                pass
            now = time.monotonic()
            if batch and (len(batch) >= LOG_BATCH_SIZE or now - last_flush >= 0.5):
                self._flush(batch)
                batch = []
                last_flush = now
            if self.stop_event.is_set() and self.queue.empty() and not batch:
                break
        if batch:
            self._flush(batch)
        if self.dropped:
            logger.warning("Dropped %s log chunks for %s", self.dropped, self.task_id)

    def _flush(self, batch: list[tuple[int, str, str]]) -> None:
        chunks = [
            LogChunk(seq=seq, stream=stream, chunk=text)
            for seq, stream, text in batch
        ]
        payload = TaskLogRequest(task_id=self.task_id, chunks=chunks).model_dump(mode="json")
        url = f"{self.agent.base_url}/worker/v1/tasks/{self.task_id}/logs"
        for attempt in range(3):
            try:
                response = self.agent.client.post(url, json=payload, timeout=30.0)
                if response.status_code == 200:
                    return
                if 400 <= response.status_code < 500:
                    logger.warning(
                        "Log upload rejected for %s (HTTP %s): %s",
                        self.task_id,
                        response.status_code,
                        _error_message(response),
                    )
                    return
            except httpx.HTTPError as exc:
                logger.debug("Log upload failed for %s: %s", self.task_id, exc)
            time.sleep(0.5 * (attempt + 1))
        logger.warning("Dropped a log batch for %s after retries", self.task_id)


class WorkerAgent:
    def __init__(
        self,
        config: dict[str, Any],
        data_dir: Path | str | None = None,
        executor: DockerExecutor | None = None,
        keep_work: bool = False,
    ) -> None:
        self.config = config
        self.base_url = _normalise_server(str(config["server_url"]))
        self.node_id = str(config["node_id"])
        self.token = str(config["node_token"])
        self.worker_root = worker_dir(data_dir)
        self.work_root = self.worker_root / "work"
        self.work_root.mkdir(parents=True, exist_ok=True)
        self.private, _public = load_or_create_key(data_dir)
        self.coordinator_public = load_public_key_from_hex(config["coordinator_public_key"])
        self.executor = executor or DockerExecutor()
        self.keep_work = keep_work
        self.client = httpx.Client(
            timeout=httpx.Timeout(30.0, connect=10.0),
            headers={"Authorization": f"Bearer {self.token}"},
        )
        self.stop_event = threading.Event()
        self.cancel_event = threading.Event()
        self._active_task_id: str | None = None
        self._cancel_requested: set[str] = set()
        self._lock = threading.Lock()
        self._heartbeat_thread: threading.Thread | None = None
        self._pending_logged_at = 0.0
        self.heartbeat_interval = 5.0

    def run(self, poll_interval: float = 2.0) -> None:
        ready, detail = self.executor.available()
        if not ready:
            raise RuntimeError(
                f"Docker is required to run tasks but is unavailable: {detail}"
            )
        removed = self.executor.cleanup_orphans()
        if removed:
            logger.warning("Removed %s orphaned task container(s)", removed)
        logger.info(
            "Provider %s connected to %s (Docker %s)",
            self.node_id,
            self.base_url,
            detail,
        )
        self._heartbeat_thread = threading.Thread(
            target=self._heartbeat_loop, daemon=True, name="rmesh-heartbeat"
        )
        self._heartbeat_thread.start()
        try:
            while not self.stop_event.is_set():
                try:
                    self.run_once()
                except Exception:
                    logger.exception("Task loop error")
                self.stop_event.wait(poll_interval)
        finally:
            self.stop_event.set()
            self.cancel_event.set()
            if self._heartbeat_thread:
                self._heartbeat_thread.join(timeout=10)
            self.client.close()

    def run_once(self) -> bool:
        with self._lock:
            if self._active_task_id:
                return False
        try:
            response = self.client.post(
                f"{self.base_url}/worker/v1/tasks/claim", timeout=30.0
            )
        except httpx.HTTPError as exc:
            logger.warning("Claim failed: %s", exc)
            return False
        if response.status_code == 401:
            logger.error("Provider token rejected. Re-enroll this machine.")
            self.stop_event.set()
            return False
        if response.status_code == 403:
            message = _error_message(response)
            now = time.monotonic()
            if "pending" in message.lower() or "approval" in message.lower():
                if now - self._pending_logged_at > 60:
                    logger.info("Waiting for operator approval: %s", message)
                    self._pending_logged_at = now
            else:
                logger.error("Claim rejected: %s", message)
                if "revoked" in message.lower():
                    self.stop_event.set()
            return False
        if response.status_code != 200:
            logger.warning("Claim returned HTTP %s: %s", response.status_code, _error_message(response))
            return False
        payload = response.json()
        if not payload.get("task"):
            return False
        try:
            assignment = TaskAssignment.model_validate(payload["task"])
        except Exception as exc:
            logger.error("Invalid task assignment: %s", exc)
            return False
        if not verify_signature(
            self.coordinator_public,
            assignment.payload_bytes(),
            assignment.coordinator_signature,
        ):
            logger.error("Rejected task %s: coordinator signature is invalid", assignment.task_id)
            self._report_result(
                assignment,
                status="failed",
                exit_code=None,
                error="task assignment signature could not be verified",
                artifact_id=None,
                metrics={"engine": "none", "rejected": True},
            )
            return False
        self._execute(assignment)
        return True

    def _execute(self, assignment: TaskAssignment) -> None:
        with self._lock:
            self._active_task_id = assignment.task_id
            cancelled = assignment.task_id in self._cancel_requested
            self._cancel_requested.discard(assignment.task_id)
        self.cancel_event.clear()
        if cancelled:
            self.cancel_event.set()
        task_dir = self.work_root / assignment.task_id
        streamer = _LogStreamer(self, assignment.task_id)
        streamer.start()
        try:
            free_bytes = shutil.disk_usage(self.work_root).free
            if free_bytes < 2 * 1024 * 1024 * 1024:
                raise RuntimeError("provider has less than 2 GB free disk space")
            clean_task_dir(task_dir)
            streamer.log(
                "system",
                f"Task {assignment.task_name} attempt {assignment.attempt}/{assignment.max_attempts}\n",
            )
            streamer.log(
                "system",
                f"Resources: {assignment.resources.cpu_cores} CPU, "
                f"{assignment.resources.ram_mb} MB RAM, "
                f"{assignment.resources.gpu_count} GPU, network={assignment.resources.network}\n",
            )
            self._download_inputs(assignment, task_dir / "input", streamer)
            result = self.executor.run(
                assignment, task_dir, streamer.log, self.cancel_event
            )
            artifact_id = None
            if result.artifact_path is not None and result.artifact_sha256:
                streamer.log(
                    "system",
                    f"Uploading output {result.artifact_name} "
                    f"({result.artifact_size} bytes)\n",
                )
                artifact_id = self._upload_artifact(
                    assignment.task_id,
                    result.artifact_path,
                    result.artifact_sha256,
                    result.artifact_name or "output.zip",
                )
            status = "completed"
            if result.cancelled:
                status = "cancelled"
            elif result.error:
                status = "failed"
            streamer.log(
                "system",
                f"Finished with exit code {result.exit_code} in {result.duration_s:.1f}s\n",
            )
            streamer.stop()
            self._report_result(
                assignment,
                status=status,
                exit_code=result.exit_code,
                error=result.error,
                artifact_id=artifact_id,
                metrics={**result.metrics, "agent_version": __version__},
            )
            logger.info(
                "Task %s %s in %.1fs", assignment.task_name, status, result.duration_s
            )
        except Exception as exc:
            logger.exception("Execution failed for %s", assignment.task_id)
            streamer.log("system", f"Agent error: {type(exc).__name__}: {exc}\n")
            streamer.stop()
            self._report_result(
                assignment,
                status="failed",
                exit_code=None,
                error=f"{type(exc).__name__}: {exc}",
                artifact_id=None,
                metrics={"engine": "docker", "agent_error": True},
            )
        finally:
            if not self.keep_work:
                shutil.rmtree(task_dir, ignore_errors=True)
            with self._lock:
                self._active_task_id = None
            self.cancel_event.clear()

    def _download_inputs(
        self, assignment: TaskAssignment, input_dir: Path, streamer: _LogStreamer
    ) -> None:
        input_dir.mkdir(parents=True, exist_ok=True)
        for index, ref in enumerate(assignment.inputs):
            name = Path(ref.name).name or f"input-{index}"
            destination = input_dir / name
            if destination.exists():
                destination = input_dir / f"{ref.id[-8:]}-{name}"
            url = f"{self.base_url}/worker/v1/artifacts/{ref.id}"
            hasher = hashlib.sha256()
            size = 0
            temp = destination.with_suffix(destination.suffix + ".part")
            with self.client.stream("GET", url, timeout=httpx.Timeout(600.0, connect=15.0)) as response:
                if response.status_code != 200:
                    raise RuntimeError(
                        f"input {ref.id} download failed (HTTP {response.status_code})"
                    )
                with temp.open("wb") as handle:
                    for chunk in response.iter_bytes(1024 * 1024):
                        size += len(chunk)
                        if size > MAX_INPUT_BYTES:
                            raise RuntimeError(f"input {ref.id} exceeds the local size cap")
                        hasher.update(chunk)
                        handle.write(chunk)
            if hasher.hexdigest() != ref.sha256:
                temp.unlink(missing_ok=True)
                raise RuntimeError(f"input {ref.id} failed sha256 verification")
            temp.replace(destination)
            streamer.log(
                "system",
                f"Downloaded input {name} ({size} bytes)\n",
            )

    def _upload_artifact(
        self, task_id: str, path: Path, sha256: str, name: str
    ) -> str | None:
        url = f"{self.base_url}/worker/v1/tasks/{task_id}/artifact"
        for attempt in range(4):
            try:
                with path.open("rb") as handle:
                    response = self.client.post(
                        url,
                        files={"file": (name, handle, "application/zip")},
                        data={"sha256": sha256, "name": name},
                        timeout=httpx.Timeout(900.0, connect=30.0),
                    )
                if response.status_code == 200:
                    return response.json().get("id")
                if response.status_code == 409:
                    logger.warning("Artifact rejected: %s", _error_message(response))
                    return None
                logger.warning(
                    "Artifact upload HTTP %s: %s",
                    response.status_code,
                    _error_message(response),
                )
            except httpx.HTTPError as exc:
                logger.warning("Artifact upload failed: %s", exc)
            time.sleep(1.0 * (attempt + 1))
        return None

    def _report_result(
        self,
        assignment: TaskAssignment,
        *,
        status: str,
        exit_code: int | None,
        error: str | None,
        artifact_id: str | None,
        metrics: dict[str, Any],
    ) -> bool:
        payload = TaskResultRequest(
            task_id=assignment.task_id,
            node_id=self.node_id,
            status=status,
            exit_code=exit_code,
            error=error,
            output_artifact_id=artifact_id,
            metrics=metrics,
            signature="0" * 128,
        )
        payload.signature = sign_message(self.private, payload.payload_bytes())
        url = f"{self.base_url}/worker/v1/tasks/{assignment.task_id}/result"
        delays = [0.5, 1.0, 2.0, 5.0, 10.0]
        for attempt, delay in enumerate(delays):
            try:
                response = self.client.post(url, json=payload.model_dump(mode="json"), timeout=30.0)
                if response.status_code == 200:
                    return True
                if response.status_code == 409:
                    logger.error("Result rejected: %s", _error_message(response))
                    return False
                logger.warning(
                    "Result upload HTTP %s: %s",
                    response.status_code,
                    _error_message(response),
                )
            except httpx.HTTPError as exc:
                logger.warning("Result upload failed: %s", exc)
            if attempt < len(delays) - 1:
                time.sleep(delay)
        logger.error("Could not report task %s: %s", assignment.task_id, error)
        return False

    def _heartbeat_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                self._heartbeat_once()
            except Exception as exc:
                logger.debug("Heartbeat error: %s", exc)
            self.stop_event.wait(self.heartbeat_interval)

    def _heartbeat_once(self) -> None:
        metrics = live_metrics()
        with self._lock:
            active = self._active_task_id
        message = WorkerHeartbeat(
            node_id=self.node_id,
            timestamp=time.time(),
            nonce=secrets.token_hex(16),
            cpu_util_pct=float(metrics.get("cpu_util_pct") or 0.0),
            ram_available_mb=float(metrics.get("ram_available_mb") or 0.0),
            gpu_util_pct=metrics.get("gpu_util_pct"),
            active_task_id=active,
            signature="0" * 128,
        )
        message.signature = sign_message(self.private, message.payload_bytes())
        response = self.client.post(
            f"{self.base_url}/worker/v1/heartbeat",
            json=message.model_dump(mode="json"),
            timeout=15.0,
        )
        if response.status_code == 401:
            logger.error("Heartbeat rejected; the provider token is no longer valid.")
            self.stop_event.set()
            return
        if response.status_code != 200:
            logger.warning(
                "Heartbeat HTTP %s: %s",
                response.status_code,
                _error_message(response),
            )
            return
        payload = response.json()
        if payload.get("status") == "revoked":
            logger.error("This provider has been revoked by the operator.")
            self.stop_event.set()
            return
        for task_id in payload.get("cancel_tasks") or []:
            with self._lock:
                self._cancel_requested.add(task_id)
                if task_id == self._active_task_id:
                    logger.info("Cancellation requested for %s", task_id)
                    self.cancel_event.set()

    def stop(self) -> None:
        self.stop_event.set()
        self.cancel_event.set()
