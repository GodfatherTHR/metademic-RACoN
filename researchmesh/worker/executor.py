"""Docker execution for research tasks.

A task runs in an isolated container with CPU, memory, PID and GPU limits, a read-only
input mount and a writable output mount. Host directories, the Docker socket and the
provider's network namespace are never exposed.
"""
from __future__ import annotations

import hashlib
import os
import platform
import shutil
import subprocess
import threading
import time
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from researchmesh.protocol import TaskAssignment

LogCallback = Callable[[str, str], None]
_NO_WINDOW = 0x08000000 if platform.system() == "Windows" else 0


@dataclass
class ExecutionResult:
    exit_code: int | None
    error: str | None
    timed_out: bool
    cancelled: bool
    duration_s: float
    artifact_path: Path | None = None
    artifact_name: str | None = None
    artifact_sha256: str | None = None
    artifact_size: int = 0
    metrics: dict[str, Any] = field(default_factory=dict)


def build_docker_command(
    assignment: TaskAssignment,
    input_dir: Path,
    output_dir: Path,
    container_name: str,
) -> list[str]:
    resources = assignment.resources
    output_target = f"/workspace/{assignment.output_path}"
    command = [
        "docker",
        "run",
        "--rm",
        "--init",
        "--name",
        container_name,
        "--label",
        f"researchmesh.task={assignment.task_id}",
        "--workdir",
        "/workspace",
        "--security-opt",
        "no-new-privileges",
        "--cap-drop",
        "ALL",
        "--cap-add",
        "CHOWN",
        "--cap-add",
        "SETUID",
        "--cap-add",
        "SETGID",
        "--cap-add",
        "DAC_OVERRIDE",
        "--cap-add",
        "FOWNER",
        "--pids-limit",
        "512",
        "--cpus",
        f"{float(resources.cpu_cores):g}",
        "--memory",
        f"{int(resources.ram_mb)}m",
        "--memory-swap",
        f"{int(resources.ram_mb)}m",
        "--network",
        resources.network,
        "--mount",
        f"type=bind,source={Path(input_dir).resolve()},target=/workspace/input,readonly",
        "--mount",
        f"type=bind,source={Path(output_dir).resolve()},target={output_target}",
    ]
    if resources.gpu_count > 0:
        devices = ",".join(str(index) for index in range(resources.gpu_count))
        command.extend(["--gpus", f"device={devices}"])
    allow_root = os.environ.get("RESEARCHMESH_ALLOW_ROOT", "").lower() in (
        "1",
        "true",
        "yes",
    )
    if os.name == "posix" and not allow_root:
        try:
            command.extend(["--user", f"{os.getuid()}:{os.getgid()}"])
        except AttributeError:
            pass
    env = {
        "RMESH_TASK_ID": assignment.task_id,
        "RMESH_JOB_ID": assignment.job_id,
        "RMESH_INPUT_DIR": "/workspace/input",
        "RMESH_OUTPUT_DIR": output_target,
        **assignment.env,
    }
    if os.name == "posix":
        env.setdefault("HOME", "/tmp")
    for key in sorted(env):
        command.extend(["-e", f"{key}={env[key]}"])
    command.append(assignment.image)
    command.extend(assignment.command)
    return command


def collect_output(output_dir: Path, archive: Path) -> tuple[Path | None, int, str | None, int]:
    """Zip regular files under the output directory. Symlinks are skipped."""
    root = output_dir.resolve()
    files: list[Path] = []
    for path in sorted(output_dir.rglob("*")):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            path.resolve().relative_to(root)
        except ValueError:
            continue
        files.append(path)
    if not files:
        return None, 0, None, 0
    archive.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as handle:
        for path in files:
            handle.write(path, path.relative_to(output_dir))
    hasher = hashlib.sha256()
    with archive.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return archive, archive.stat().st_size, hasher.hexdigest(), len(files)


class DockerExecutor:
    def __init__(self, docker_bin: str = "docker") -> None:
        self.docker_bin = docker_bin

    def cleanup_orphans(self) -> int:
        """Remove task containers left behind by a previous agent process."""
        try:
            listed = subprocess.run(
                [self.docker_bin, "ps", "-aq", "--filter", "label=researchmesh.task"],
                capture_output=True,
                text=True,
                timeout=20,
                creationflags=_NO_WINDOW,
            )
        except (FileNotFoundError, OSError, subprocess.TimeoutExpired):
            return 0
        identifiers = [line.strip() for line in listed.stdout.splitlines() if line.strip()]
        removed = 0
        for identifier in identifiers:
            try:
                subprocess.run(
                    [self.docker_bin, "rm", "-f", identifier],
                    capture_output=True,
                    text=True,
                    timeout=20,
                    creationflags=_NO_WINDOW,
                )
                removed += 1
            except Exception:
                continue
        return removed

    def available(self) -> tuple[bool, str]:
        try:
            result = subprocess.run(
                [self.docker_bin, "version", "--format", "{{.Server.Version}}"],
                capture_output=True,
                text=True,
                timeout=10,
                creationflags=_NO_WINDOW,
            )
        except (FileNotFoundError, OSError, subprocess.TimeoutExpired) as exc:
            return False, str(exc)
        if result.returncode != 0:
            return False, result.stderr.strip() or "docker is not running"
        return True, result.stdout.strip()

    def run(
        self,
        assignment: TaskAssignment,
        task_dir: Path,
        log_cb: LogCallback,
        cancel_event: threading.Event,
    ) -> ExecutionResult:
        input_dir = task_dir / "input"
        output_dir = task_dir / "output"
        input_dir.mkdir(parents=True, exist_ok=True)
        output_dir.mkdir(parents=True, exist_ok=True)
        container_name = _container_name(assignment.task_id, assignment.attempt)
        archive = task_dir / f"{_safe_name(assignment.task_name)}-output.zip"
        command = build_docker_command(assignment, input_dir, output_dir, container_name)
        log_cb("system", f"Starting container {container_name} from {assignment.image}\n")

        started = time.monotonic()
        timed_out = False
        cancelled = False
        process: subprocess.Popen[str] | None = None
        try:
            process = subprocess.Popen(
                command,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                creationflags=_NO_WINDOW,
            )
        except (FileNotFoundError, OSError) as exc:
            return ExecutionResult(
                exit_code=None,
                error=f"could not start Docker: {exc}",
                timed_out=False,
                cancelled=False,
                duration_s=time.monotonic() - started,
            )

        pumps = [
            threading.Thread(
                target=_pump, args=(process.stdout, "stdout", log_cb), daemon=True
            ),
            threading.Thread(
                target=_pump, args=(process.stderr, "stderr", log_cb), daemon=True
            ),
        ]
        for thread in pumps:
            thread.start()

        deadline = started + float(assignment.timeout_s)
        try:
            while process.poll() is None:
                if cancel_event.is_set():
                    cancelled = True
                    self._kill(container_name)
                    break
                if time.monotonic() > deadline:
                    timed_out = True
                    self._kill(container_name)
                    break
                time.sleep(0.2)
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)
        finally:
            for thread in pumps:
                thread.join(timeout=5)
            self._remove(container_name)

        duration = time.monotonic() - started
        exit_code = process.returncode
        error: str | None = None
        if timed_out:
            error = f"timeout after {assignment.timeout_s:.0f}s"
        elif cancelled:
            error = "cancelled by server"
        elif exit_code != 0:
            error = f"container exited with code {exit_code}"

        artifact_path, size, sha256, file_count = collect_output(output_dir, archive)
        if artifact_path is not None:
            log_cb("system", f"Collected {file_count} output files ({size} bytes)\n")
        return ExecutionResult(
            exit_code=exit_code,
            error=error,
            timed_out=timed_out,
            cancelled=cancelled,
            duration_s=duration,
            artifact_path=artifact_path,
            artifact_name=artifact_path.name if artifact_path else None,
            artifact_sha256=sha256,
            artifact_size=size,
            metrics={
                "engine": "docker",
                "duration_s": round(duration, 3),
                "exit_code": exit_code,
                "timed_out": timed_out,
                "cancelled": cancelled,
                "output_files": file_count,
            },
        )

    def _kill(self, container_name: str) -> None:
        try:
            subprocess.run(
                [self.docker_bin, "kill", "-s", "KILL", container_name],
                capture_output=True,
                text=True,
                timeout=20,
                creationflags=_NO_WINDOW,
            )
        except Exception:
            pass

    def _remove(self, container_name: str) -> None:
        try:
            subprocess.run(
                [self.docker_bin, "rm", "-f", container_name],
                capture_output=True,
                text=True,
                timeout=20,
                creationflags=_NO_WINDOW,
            )
        except Exception:
            pass


def _pump(stream: Any, name: str, log_cb: LogCallback) -> None:
    if stream is None:
        return
    try:
        for line in stream:
            if line:
                log_cb(name, line)
    except Exception:
        return


def _container_name(task_id: str, attempt: int) -> str:
    safe = "".join(char if char.isalnum() else "-" for char in task_id)[:40]
    return f"rmesh-{safe}-{attempt}"


def _safe_name(value: str) -> str:
    cleaned = "".join(
        char if char.isalnum() or char in ("-", "_") else "-" for char in value
    ).strip("-")
    return cleaned[:60] or "task"


def clean_task_dir(task_dir: Path) -> None:
    if task_dir.exists():
        shutil.rmtree(task_dir, ignore_errors=True)
    task_dir.mkdir(parents=True, exist_ok=True)
