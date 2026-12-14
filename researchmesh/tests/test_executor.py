from __future__ import annotations

import threading
import time
import zipfile
from pathlib import Path

import pytest

from researchmesh.protocol import TaskAssignment, TaskResources
from researchmesh.worker.executor import DockerExecutor, build_docker_command, collect_output


def _assignment(**overrides) -> TaskAssignment:
    values = {
        "task_id": "task_0123456789abcdef",
        "job_id": "job_0123456789abcdef",
        "job_name": "test job",
        "task_name": "hello",
        "image": "python:3.11-slim",
        "command": ["python", "-c", "print('hello')"],
        "env": {"MY_VAR": "value"},
        "resources": TaskResources(
            cpu_cores=1, ram_mb=512, gpu_count=0, network="none"
        ),
        "timeout_s": 60.0,
        "attempt": 1,
        "max_attempts": 1,
        "inputs": [],
        "output_path": "output",
        "lease_expires_at": time.time() + 120,
        "coordinator_signature": "0" * 128,
    }
    values.update(overrides)
    return TaskAssignment(**values)


def test_command_contains_isolation_and_limits(tmp_path: Path) -> None:
    assignment = _assignment()
    command = build_docker_command(
        assignment, tmp_path / "input", tmp_path / "output", "rmesh-test-1"
    )
    assert command[:3] == ["docker", "run", "--rm"]
    assert "--security-opt" in command
    assert "no-new-privileges" in command
    assert "--cap-drop" in command
    assert "--cpus" in command
    assert command[command.index("--cpus") + 1] == "1"
    assert command[command.index("--memory") + 1] == "512m"
    assert command[command.index("--network") + 1] == "none"
    assert "--gpus" not in command
    assert "MY_VAR=value" in command
    assert "RMESH_TASK_ID=task_0123456789abcdef" in command
    assert any("target=/workspace/input,readonly" in part for part in command)
    assert any("target=/workspace/output" in part for part in command)
    assert command[-4] == "python:3.11-slim"
    assert command[-3:] == ["python", "-c", "print('hello')"]


def test_gpu_command_requests_devices(tmp_path: Path) -> None:
    assignment = _assignment(
        resources=TaskResources(cpu_cores=2, ram_mb=4096, gpu_count=2, gpu_vram_mb=16000)
    )
    command = build_docker_command(assignment, tmp_path / "in", tmp_path / "out", "rmesh-gpu")
    assert command[command.index("--gpus") + 1] == "device=0,1"


def test_output_path_is_mounted_and_exported(tmp_path: Path) -> None:
    assignment = _assignment(output_path="results")
    command = build_docker_command(assignment, tmp_path / "in", tmp_path / "out", "rmesh-out")
    assert any("target=/workspace/results" in part for part in command)
    assert "RMESH_OUTPUT_DIR=/workspace/results" in command


def test_collect_output_skips_empty_directory(tmp_path: Path) -> None:
    output = tmp_path / "output"
    output.mkdir()
    assert collect_output(output, tmp_path / "archive.zip")[0] is None


@pytest.mark.skipif(
    not DockerExecutor().available()[0], reason="Docker is not available on this machine"
)
def test_real_container_execution(tmp_path: Path) -> None:
    assignment = _assignment(
        command=[
            "python",
            "-c",
            "from pathlib import Path; "
            "Path('/workspace/output/result.txt').write_text('researchmesh-ok'); "
            "print('hello from container')",
        ],
        timeout_s=120.0,
    )
    logs: list[tuple[str, str]] = []
    result = DockerExecutor().run(
        assignment, tmp_path / "task", lambda stream, line: logs.append((stream, line)), threading.Event()
    )
    assert result.error is None, f"{result.error}\n{''.join(line for _, line in logs)}"
    assert result.exit_code == 0
    assert result.artifact_path is not None
    assert result.artifact_sha256
    assert result.artifact_size > 0
    assert "hello from container" in "".join(line for _, line in logs)
    with zipfile.ZipFile(result.artifact_path) as archive:
        assert archive.read("result.txt") == b"researchmesh-ok"


@pytest.mark.skipif(
    not DockerExecutor().available()[0], reason="Docker is not available on this machine"
)
def test_real_container_timeout(tmp_path: Path) -> None:
    assignment = _assignment(
        command=["python", "-c", "import time; time.sleep(30)"],
        timeout_s=2.0,
        task_name="timeout",
    )
    result = DockerExecutor().run(
        assignment, tmp_path / "task", lambda stream, line: None, threading.Event()
    )
    assert result.timed_out is True
    assert result.error is not None
    assert "timeout" in result.error
