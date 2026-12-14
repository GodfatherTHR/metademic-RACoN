"""Vendor GPU telemetry parsers that must never invent a value."""
from __future__ import annotations

import racon.hardware as hardware


def test_rocm_smi_parser_reads_utilization_and_vram():
    payload = """
    {
      "card0": {
        "GPU use (%)": "37",
        "VRAM Total Memory (B)": "8589934592",
        "VRAM Total Used Memory (B)": "4294967296"
      }
    }
    """
    parsed = hardware._parse_rocm_smi(payload)
    assert parsed is not None
    assert parsed["utilization_pct"] == 37.0
    assert parsed["vram_total_mb"] == 8192.0
    assert parsed["vram_used_mb"] == 4096.0


def test_rocm_smi_parser_returns_none_for_unrelated_json():
    assert hardware._parse_rocm_smi('{"card0": {"Fan speed": "20"}}') is None
    assert hardware._parse_rocm_smi("not json") is None


def test_intel_gpu_top_parser_takes_the_busiest_engine():
    payload = """
    {"engines": {"Render/3D/0": {"busy": 12.5}, "Video/0": {"busy": 41.0}}}
    """
    assert hardware._parse_intel_gpu_top(payload) == 41.0
    assert hardware._parse_intel_gpu_top("{}") is None


def test_detect_gpu_keeps_values_none_when_no_tool_reports(monkeypatch):
    monkeypatch.setattr(hardware, "_detect_nvidia", lambda: None)
    monkeypatch.setattr(hardware, "_detect_amd", lambda: None)
    monkeypatch.setattr(hardware, "_detect_intel", lambda: None)
    monkeypatch.setattr(hardware.platform, "system", lambda: "Unknown")
    gpu = hardware.detect_gpu()
    assert gpu.supported is False
    assert gpu.utilization_pct is None
    assert gpu.vram_used_mb is None


def test_detect_gpu_uses_first_vendor_with_real_telemetry(monkeypatch):
    amd = hardware.GpuInfo(
        name="AMD Radeon",
        vendor="AMD",
        vram_total_mb=8192.0,
        vram_used_mb=1024.0,
        utilization_pct=25.0,
        supported=True,
        detection_method="rocm-smi",
        telemetry_method="rocm-smi",
    )
    monkeypatch.setattr(hardware, "_detect_nvidia", lambda: None)
    monkeypatch.setattr(hardware, "_detect_amd", lambda: amd)
    monkeypatch.setattr(hardware, "_detect_intel", lambda: None)
    assert hardware.detect_gpu().vendor == "AMD"


def test_unreadable_telemetry_payload_stays_none(monkeypatch):
    gpu = hardware.GpuInfo(name="Intel UHD", vendor="Intel", supported=False)
    monkeypatch.setattr(hardware, "detect_gpu", lambda: gpu)
    payload = hardware.get_gpu_telemetry(force=True)
    assert payload["supported"] is False
    assert payload["utilization_pct"] is None
    assert payload["vram_free_mb"] is None
