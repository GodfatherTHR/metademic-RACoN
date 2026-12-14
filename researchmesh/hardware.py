"""Provider hardware inspection.

CPU, RAM and the primary GPU come from RACoN's existing probe. ResearchMesh adds what
container workloads need: all GPUs, Docker availability, the NVIDIA container runtime
and free disk. Nothing is inferred when a tool cannot report it.
"""
from __future__ import annotations

import json
import logging
import platform
import shutil
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from racon.hardware import discover_hardware

logger = logging.getLogger(__name__)

_NO_WINDOW = 0x08000000 if platform.system() == "Windows" else 0


def _run(args: list[str], timeout: float = 8.0) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run(
            args,
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=_NO_WINDOW,
        )
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired):
        return None


def _docker_info() -> tuple[str, bool, bool]:
    """Return (server version, available, nvidia runtime present)."""
    version = _run(["docker", "version", "--format", "{{.Server.Version}}"])
    if version is None or version.returncode != 0 or not version.stdout.strip():
        return "", False, False
    runtimes = _run(["docker", "info", "--format", "{{json .Runtimes}}"])
    gpu_runtime = False
    if runtimes is not None and runtimes.returncode == 0:
        try:
            names = json.loads(runtimes.stdout)
            gpu_runtime = isinstance(names, dict) and "nvidia" in names
        except (json.JSONDecodeError, TypeError):
            gpu_runtime = False
    return version.stdout.strip(), True, gpu_runtime


def _nvidia_gpus() -> tuple[str, int, float, float | None]:
    result = _run(
        [
            "nvidia-smi",
            "--query-gpu=name,memory.total,utilization.gpu",
            "--format=csv,noheader,nounits",
        ]
    )
    if result is None or result.returncode != 0 or not result.stdout.strip():
        return "", 0, 0.0, None
    names: list[str] = []
    total_vram = 0.0
    utils: list[float] = []
    for line in result.stdout.strip().splitlines():
        parts = [part.strip() for part in line.split(",")]
        if len(parts) < 3:
            continue
        names.append(parts[0])
        try:
            total_vram += float(parts[1])
        except ValueError:
            pass
        try:
            utils.append(float(parts[2]))
        except ValueError:
            pass
    if not names:
        return "", 0, 0.0, None
    name = names[0] if len(set(names)) == 1 else f"{names[0]} x{len(names)}"
    utilization = sum(utils) / len(utils) if utils else None
    return name, len(names), total_vram, utilization


@dataclass
class NodeInspection:
    cpu_name: str
    cpu_cores: int
    ram_total_mb: float
    ram_available_mb: float
    gpu_name: str
    gpu_count: int
    gpu_vram_mb: float
    gpu_util_pct: float | None
    os_name: str
    docker_version: str
    docker_available: bool
    gpu_docker: bool
    disk_free_mb: float
    errors: list[str] = field(default_factory=list)

    def capabilities(self) -> dict:
        return {
            "cpu_name": self.cpu_name,
            "cpu_cores": self.cpu_cores,
            "ram_total_mb": round(self.ram_total_mb, 1),
            "ram_available_mb": round(self.ram_available_mb, 1),
            "gpu_name": self.gpu_name,
            "gpu_count": self.gpu_count,
            "gpu_vram_mb": round(self.gpu_vram_mb, 1),
            "gpu_util_pct": self.gpu_util_pct,
            "os_name": self.os_name,
            "docker_version": self.docker_version,
            "docker_available": self.docker_available,
            "gpu_docker": self.gpu_docker,
            "disk_free_mb": round(self.disk_free_mb, 1),
        }


def inspect_node(data_dir: Path | None = None) -> NodeInspection:
    snap = discover_hardware()
    errors = list(snap.discovery_errors)

    gpu_name, gpu_count, gpu_vram, gpu_util = _nvidia_gpus()
    if gpu_count == 0 and snap.gpu.supported and (snap.gpu.vram_total_mb or 0) > 0:
        gpu_name = snap.gpu.name or ""
        gpu_count = 1
        gpu_vram = float(snap.gpu.vram_total_mb or 0)
        gpu_util = snap.gpu.utilization_pct
    docker_version, docker_available, gpu_docker = _docker_info()
    if not docker_available:
        errors.append("Docker is not reachable; this provider cannot accept tasks")

    probe_dir = data_dir or Path.home()
    try:
        disk_free = shutil.disk_usage(probe_dir).free / (1024 * 1024)
    except OSError:
        disk_free = 0.0

    return NodeInspection(
        cpu_name=snap.cpu_name,
        cpu_cores=max(1, snap.cpu_logical_count or 1),
        ram_total_mb=snap.ram_total_mb,
        ram_available_mb=snap.ram_available_mb,
        gpu_name=gpu_name,
        gpu_count=gpu_count,
        gpu_vram_mb=gpu_vram,
        gpu_util_pct=gpu_util,
        os_name=snap.os_name,
        docker_version=docker_version,
        docker_available=docker_available,
        gpu_docker=gpu_docker,
        disk_free_mb=disk_free,
        errors=errors,
    )


def live_metrics() -> dict:
    snap = discover_hardware()
    gpu_name, gpu_count, _, gpu_util = _nvidia_gpus()
    return {
        "cpu_util_pct": snap.cpu_utilization_pct,
        "ram_available_mb": snap.ram_available_mb,
        "gpu_util_pct": gpu_util,
        "gpu_count": gpu_count,
        "gpu_name": gpu_name,
    }
