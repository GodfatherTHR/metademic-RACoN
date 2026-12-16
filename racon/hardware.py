"""Real hardware discovery using psutil and platform."""
import logging
import os
import platform
import subprocess
import threading
import time
from dataclasses import dataclass, field
from typing import Optional

import psutil

logger = logging.getLogger(__name__)


@dataclass
class GpuInfo:
    """GPU information. Values are None/Unavailable when not reliably measurable."""
    name: Optional[str] = None
    vendor: Optional[str] = None
    vram_total_mb: Optional[float] = None
    vram_used_mb: Optional[float] = None
    utilization_pct: Optional[float] = None
    supported: bool = False
    detection_method: str = "none"
    telemetry_method: str = "none"


@dataclass
class HardwareSnapshot:
    """A point-in-time snapshot of local hardware resources."""
    # CPU
    cpu_name: str = "Unknown"
    cpu_logical_count: int = 0
    cpu_physical_count: Optional[int] = None
    cpu_utilization_pct: float = 0.0
    cpu_freq_mhz: Optional[float] = None

    # Memory
    ram_total_mb: float = 0.0
    ram_available_mb: float = 0.0
    ram_used_mb: float = 0.0
    ram_utilization_pct: float = 0.0

    # Process
    process_memory_mb: float = 0.0

    # System
    os_name: str = "Unknown"
    os_version: str = "Unknown"
    os_architecture: str = "Unknown"
    python_version: str = "Unknown"

    # GPU
    gpu: GpuInfo = field(default_factory=GpuInfo)

    # Metadata
    discovery_errors: list[str] = field(default_factory=list)


def _no_window_flags() -> int:
    """CREATE_NO_WINDOW on Windows; no equivalent flag elsewhere."""
    return 0x08000000 if platform.system() == "Windows" else 0


def friendly_os_name() -> str:
    """Return a human-readable OS label instead of the raw kernel build string."""
    system = platform.system()
    if system == "Linux":
        try:
            with open("/etc/os-release", encoding="utf-8", errors="replace") as handle:
                for line in handle:
                    if line.startswith("PRETTY_NAME="):
                        return line.split("=", 1)[1].strip().strip('"')[:128]
        except OSError:
            pass
        return f"Linux {platform.release()}".strip()
    if system == "Windows":
        return f"Windows {platform.version()}".strip()
    if system == "Darwin":
        return f"macOS {platform.mac_ver()[0]}".strip()
    return f"{system} {platform.release()}".strip()


def _parse_cpuinfo_name(text: str) -> Optional[str]:
    for line in text.splitlines():
        if line.lower().startswith("model name"):
            return line.split(":", 1)[1].strip()
    return None


def _linux_cpu_name() -> Optional[str]:
    try:
        with open("/proc/cpuinfo", encoding="utf-8", errors="replace") as f:
            return _parse_cpuinfo_name(f.read())
    except OSError:
        return None


def _parse_lspci_gpu(text: str) -> Optional[str]:
    for line in text.splitlines():
        if any(k in line.lower() for k in ("vga compatible controller", "3d controller", "display controller")):
            return line.split(":", 2)[-1].strip()
    return None


def _linux_gpu_name() -> Optional[str]:
    try:
        result = subprocess.run(["lspci"], capture_output=True, text=True, timeout=15)
        if result.returncode == 0:
            return _parse_lspci_gpu(result.stdout)
    except Exception:
        pass
    return None


def get_cpu_name() -> str:
    """Attempt to get the CPU brand string."""
    try:
        if platform.system() == "Windows":
            import winreg
            key = winreg.OpenKey(
                winreg.HKEY_LOCAL_MACHINE,
                r"HARDWARE\DESCRIPTION\System\CentralProcessor\0"
            )
            name, _ = winreg.QueryValueEx(key, "ProcessorNameString")
            winreg.CloseKey(key)
            return name.strip()
    except Exception:
        pass
    if platform.system() == "Linux":
        name = _linux_cpu_name()
        if name:
            return name
    # Fallback
    return platform.processor() or "Unknown"


def _run_quiet(command: list[str], timeout: float = 5.0):
    try:
        return subprocess.run(
            command,
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=_no_window_flags(),
        )
    except Exception as exc:
        logger.debug("%s unavailable: %s", command[0], exc)
        return None


def _find_nested_value(data: object, needles: tuple[str, ...]) -> object:
    """Find the first mapping value whose key contains every needle."""
    if isinstance(data, dict):
        for key, value in data.items():
            lowered = str(key).lower()
            if all(needle in lowered for needle in needles):
                return value
        for value in data.values():
            found = _find_nested_value(value, needles)
            if found is not None:
                return found
    elif isinstance(data, list):
        for item in data:
            found = _find_nested_value(item, needles)
            if found is not None:
                return found
    return None


def _to_float(value: object) -> Optional[float]:
    if value is None:
        return None
    try:
        text = str(value).strip().replace("%", "")
        return float(text)
    except (TypeError, ValueError):
        return None


def _bytes_to_mb(value: object) -> Optional[float]:
    number = _to_float(value)
    if number is None:
        return None
    return round(number / (1024 * 1024), 1)


def _parse_rocm_smi(text: str) -> Optional[dict[str, Optional[float]]]:
    import json

    try:
        data = json.loads(text)
    except (TypeError, ValueError):
        return None
    utilization = _find_nested_value(data, ("gpu", "use"))
    total = _find_nested_value(data, ("vram", "total memory"))
    used = _find_nested_value(data, ("vram", "total used"))
    if utilization is None and total is None and used is None:
        return None
    return {
        "utilization_pct": _to_float(utilization),
        "vram_total_mb": _bytes_to_mb(total),
        "vram_used_mb": _bytes_to_mb(used),
    }


def _parse_intel_gpu_top(text: str) -> Optional[float]:
    import json

    try:
        data = json.loads(text)
    except (TypeError, ValueError):
        return None
    engines = data.get("engines") if isinstance(data, dict) else None
    if not isinstance(engines, dict):
        return None
    busy_values = [
        _to_float(item.get("busy"))
        for item in engines.values()
        if isinstance(item, dict)
    ]
    busy = [value for value in busy_values if value is not None]
    return max(busy) if busy else None


def _intel_vram_mb() -> tuple[Optional[float], Optional[float]]:
    """Read Intel VRAM counters from sysfs when the driver exposes them."""
    if platform.system() != "Linux":
        return None, None
    try:
        from pathlib import Path

        totals = list(Path("/sys/class/drm").glob("card*/device/mem_info_vram_total"))
        useds = list(Path("/sys/class/drm").glob("card*/device/mem_info_vram_used"))
        total = None
        used = None
        if totals:
            total = _bytes_to_mb(totals[0].read_text(encoding="utf-8").strip())
        if useds:
            used = _bytes_to_mb(useds[0].read_text(encoding="utf-8").strip())
        return total, used
    except Exception:
        return None, None


def _detect_nvidia() -> Optional[GpuInfo]:
    # pynvml (nvidia-ml-py) is cheaper than spawning nvidia-smi on every heartbeat.
    try:
        import pynvml  # type: ignore

        pynvml.nvmlInit()
        try:
            handle = pynvml.nvmlDeviceGetHandleByIndex(0)
            name = pynvml.nvmlDeviceGetName(handle)
            if isinstance(name, bytes):
                name = name.decode("utf-8", "replace")
            memory = pynvml.nvmlDeviceGetMemoryInfo(handle)
            utilization = pynvml.nvmlDeviceGetUtilizationRates(handle)
            return GpuInfo(
                name=str(name).strip() or "NVIDIA GPU",
                vendor="NVIDIA",
                vram_total_mb=round(float(memory.total) / (1024 * 1024), 1),
                vram_used_mb=round(float(memory.used) / (1024 * 1024), 1),
                utilization_pct=float(utilization.gpu),
                supported=True,
                detection_method="pynvml",
                telemetry_method="pynvml",
            )
        finally:
            pynvml.nvmlShutdown()
    except Exception as exc:
        logger.debug("pynvml telemetry unavailable: %s", exc)

    result = _run_quiet(
        [
            "nvidia-smi",
            "--query-gpu=name,memory.total,memory.used,utilization.gpu",
            "--format=csv,noheader,nounits",
        ]
    )
    if result is None or result.returncode != 0 or not result.stdout.strip():
        return None
    parts = result.stdout.strip().splitlines()[0].split(",")
    if len(parts) < 4:
        return None
    return GpuInfo(
        name=parts[0].strip(),
        vendor="NVIDIA",
        vram_total_mb=_to_float(parts[1]),
        vram_used_mb=_to_float(parts[2]),
        utilization_pct=_to_float(parts[3]),
        supported=True,
        detection_method="nvidia-smi",
        telemetry_method="nvidia-smi",
    )


def _detect_amd() -> Optional[GpuInfo]:
    result = _run_quiet(
        ["rocm-smi", "--showuse", "--showmeminfo", "vram", "--json"], timeout=6.0
    )
    if result is None or result.returncode != 0:
        return None
    parsed = _parse_rocm_smi(result.stdout)
    if not parsed:
        return None
    if (
        parsed.get("utilization_pct") is None
        and parsed.get("vram_total_mb") is None
        and parsed.get("vram_used_mb") is None
    ):
        return None
    name = _linux_gpu_name() if platform.system() == "Linux" else None
    return GpuInfo(
        name=name or "AMD GPU",
        vendor="AMD",
        vram_total_mb=parsed.get("vram_total_mb"),
        vram_used_mb=parsed.get("vram_used_mb"),
        utilization_pct=parsed.get("utilization_pct"),
        supported=True,
        detection_method="rocm-smi",
        telemetry_method="rocm-smi",
    )


def _detect_intel() -> Optional[GpuInfo]:
    if platform.system() != "Linux":
        return None
    result = _run_quiet(
        ["intel_gpu_top", "-J", "-s", "500", "-l", "1"], timeout=6.0
    )
    if result is None or result.returncode != 0:
        return None
    utilization = _parse_intel_gpu_top(result.stdout)
    if utilization is None:
        return None
    total, used = _intel_vram_mb()
    name = _linux_gpu_name()
    return GpuInfo(
        name=name or "Intel GPU",
        vendor="Intel",
        vram_total_mb=total,
        vram_used_mb=used,
        utilization_pct=utilization,
        supported=True,
        detection_method="intel_gpu_top",
        telemetry_method="intel_gpu_top",
    )


def detect_gpu() -> GpuInfo:
    """Detect GPU info using the first vendor tool that reports real telemetry.

    Missing tools and permission failures leave values as ``None``. They are never
    converted to zero, because a zero would tell the scheduler the GPU is idle.
    """
    for detector in (_detect_nvidia, _detect_amd, _detect_intel):
        try:
            gpu = detector()
        except Exception as exc:
            logger.debug("%s failed: %s", detector.__name__, exc)
            gpu = None
        if gpu is not None:
            return gpu

    gpu = GpuInfo()

    # Linux: lspci gives the GPU name; VRAM/utilization stay unavailable when no driver
    # tool reports them.
    if platform.system() == "Linux":
        name = _linux_gpu_name()
        if name:
            gpu.name = name
            gpu.detection_method = "lspci"
            lowered = name.lower()
            if "nvidia" in lowered:
                gpu.vendor = "NVIDIA"
            elif "amd" in lowered or "radeon" in lowered or "ati" in lowered:
                gpu.vendor = "AMD"
            elif "intel" in lowered:
                gpu.vendor = "Intel"
            return gpu

    # Windows WMI gives the adapter name and AdapterRAM (VRAM size in bytes).
    # Prefer the discrete adapter (largest AdapterRAM) over integrated graphics.
    # Utilization stays unavailable without vendor tools, so supported stays
    # False for telemetry purposes, but name + total VRAM are real measurements.
    if platform.system() == "Windows":
        result = _run_quiet(
            [
                "powershell",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-CimInstance Win32_VideoController "
                "| Sort-Object AdapterRAM -Descending "
                "| Select-Object -First 1 "
                "| ForEach-Object { \"$($_.Name)|$($_.AdapterRAM)\" }",
            ]
        )
        if result is not None and result.returncode == 0 and result.stdout.strip():
            line = result.stdout.strip().splitlines()[0].strip()
            name, _, ram = line.partition("|")
            gpu.name = name.strip() or None
            gpu.detection_method = "wmi"
            if ram.strip():
                try:
                    gpu.vram_total_mb = int(ram.strip()) / (1024 * 1024)
                except ValueError:
                    pass
            if gpu.name:
                lowered = gpu.name.lower()
                if "intel" in lowered:
                    gpu.vendor = "Intel"
                elif "amd" in lowered or "radeon" in lowered:
                    gpu.vendor = "AMD"
                elif "nvidia" in lowered:
                    gpu.vendor = "NVIDIA"
            return gpu

    return gpu


def discover_hardware() -> HardwareSnapshot:
    """Perform a full hardware discovery. Never raises; captures errors in the snapshot."""
    snap = HardwareSnapshot()

    # CPU
    try:
        snap.cpu_name = get_cpu_name()
    except Exception as e:
        snap.discovery_errors.append(f"CPU name: {e}")

    try:
        snap.cpu_logical_count = psutil.cpu_count(logical=True) or 0
        snap.cpu_physical_count = psutil.cpu_count(logical=False)
    except Exception as e:
        snap.discovery_errors.append(f"CPU count: {e}")

    try:
        snap.cpu_utilization_pct = psutil.cpu_percent(interval=0.1)
    except Exception as e:
        snap.discovery_errors.append(f"CPU util: {e}")

    try:
        freq = psutil.cpu_freq()
        if freq:
            snap.cpu_freq_mhz = freq.current
    except Exception as e:
        snap.discovery_errors.append(f"CPU freq: {e}")

    # Memory
    try:
        mem = psutil.virtual_memory()
        snap.ram_total_mb = mem.total / (1024 * 1024)
        snap.ram_available_mb = mem.available / (1024 * 1024)
        snap.ram_used_mb = mem.used / (1024 * 1024)
        snap.ram_utilization_pct = mem.percent
    except Exception as e:
        snap.discovery_errors.append(f"Memory: {e}")

    # Process memory
    try:
        proc = psutil.Process(os.getpid())
        snap.process_memory_mb = proc.memory_info().rss / (1024 * 1024)
    except Exception as e:
        snap.discovery_errors.append(f"Process memory: {e}")

    # System
    try:
        snap.os_name = friendly_os_name()
        snap.os_version = platform.release()
        snap.os_architecture = platform.machine()
        snap.python_version = platform.python_version()
    except Exception as e:
        snap.discovery_errors.append(f"System info: {e}")

    # GPU
    try:
        snap.gpu = detect_gpu()
    except Exception as e:
        snap.discovery_errors.append(f"GPU: {e}")

    if snap.discovery_errors:
        logger.warning("Hardware discovery issues: %s", snap.discovery_errors)

    return snap


_GPU_TELEMETRY_LOCK = threading.Lock()
_GPU_TELEMETRY_CACHE: dict = {}
_GPU_TELEMETRY_SAMPLED_AT = 0.0
_GPU_TELEMETRY_SUPPORTED = False


def _gpu_cache_ttl() -> float:
    raw = os.environ.get("RACON_GPU_SAMPLE_SECONDS", "").strip()
    try:
        return max(5.0, float(raw))
    except (TypeError, ValueError):
        # nvidia-smi is cheap; lspci/WMI fallback discovery is not. Sample a confirmed
        # NVIDIA device more often than a machine with no readable GPU telemetry.
        return 15.0 if _GPU_TELEMETRY_SUPPORTED else 60.0


def get_gpu_telemetry(force: bool = False) -> dict:
    """Return the latest readable GPU utilization and free VRAM.

    Values stay ``None`` when the platform cannot report them. This is the same
    non-fabrication rule as :func:`detect_gpu`: an integrated GPU is not reported as idle
    just because no driver exposes utilization.
    """
    global _GPU_TELEMETRY_CACHE, _GPU_TELEMETRY_SAMPLED_AT, _GPU_TELEMETRY_SUPPORTED

    with _GPU_TELEMETRY_LOCK:
        age = time.monotonic() - _GPU_TELEMETRY_SAMPLED_AT
        if _GPU_TELEMETRY_CACHE and not force and age < _gpu_cache_ttl():
            return dict(_GPU_TELEMETRY_CACHE)

    gpu = detect_gpu()
    vram_free = None
    if gpu.vram_total_mb is not None and gpu.vram_used_mb is not None:
        vram_free = max(0.0, float(gpu.vram_total_mb) - float(gpu.vram_used_mb))
    payload = {
        "supported": bool(gpu.supported),
        "name": gpu.name,
        "vendor": gpu.vendor,
        "utilization_pct": gpu.utilization_pct if gpu.supported else None,
        "vram_total_mb": gpu.vram_total_mb,
        "vram_used_mb": gpu.vram_used_mb if gpu.supported else None,
        "vram_free_mb": vram_free if gpu.supported else None,
        "detection_method": gpu.detection_method,
        "telemetry_method": gpu.telemetry_method,
        "sampled_at": time.time(),
    }

    with _GPU_TELEMETRY_LOCK:
        _GPU_TELEMETRY_CACHE = payload
        _GPU_TELEMETRY_SAMPLED_AT = time.monotonic()
        _GPU_TELEMETRY_SUPPORTED = bool(gpu.supported)
    return dict(payload)


def get_lightweight_update() -> dict:
    """Get the metrics that change frequently (CPU%, RAM%, GPU%), for periodic refresh."""
    result = {}
    try:
        result["cpu_utilization_pct"] = psutil.cpu_percent(interval=None)
    except Exception:
        result["cpu_utilization_pct"] = None
    try:
        mem = psutil.virtual_memory()
        result["ram_available_mb"] = mem.available / (1024 * 1024)
        result["ram_used_mb"] = mem.used / (1024 * 1024)
        result["ram_utilization_pct"] = mem.percent
    except Exception:
        result["ram_available_mb"] = None
        result["ram_used_mb"] = None
        result["ram_utilization_pct"] = None
    try:
        proc = psutil.Process(os.getpid())
        result["process_memory_mb"] = proc.memory_info().rss / (1024 * 1024)
    except Exception:
        result["process_memory_mb"] = None
    try:
        gpu = get_gpu_telemetry()
    except Exception as exc:  # telemetry must never break a heartbeat
        logger.debug("GPU telemetry unavailable: %s", exc)
        gpu = {}
    result["gpu_supported"] = bool(gpu.get("supported"))
    result["gpu_util_pct"] = gpu.get("utilization_pct")
    result["gpu_vram_free_mb"] = gpu.get("vram_free_mb")
    result["gpu_vram_total_mb"] = gpu.get("vram_total_mb")
    return result
