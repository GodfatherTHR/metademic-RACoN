#!/usr/bin/env python3
"""Download the server-fallback voice models into RACON_CHAT_VOICE_MODEL_DIR.

Usage:
    python chat/voice_setup.py --model all
    python chat/voice_setup.py --model stt
    HF_TOKEN=hf_... python chat/voice_setup.py --model tts

faster-whisper-small is public (Systran/faster-whisper-small). NeuTTS Mini 1 is gated on
Hugging Face: accept its license at https://huggingface.co/neuphonic/neutts-mini-1 and
provide a read token via HF_TOKEN / HUGGING_FACE_HUB_TOKEN or --token.
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

CHAT_DIR = Path(__file__).resolve().parent
if str(CHAT_DIR) not in sys.path:
    sys.path.insert(0, str(CHAT_DIR))

import voice  # noqa: E402


def _cpu_has_avx2() -> bool:
    try:
        text = Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="ignore")
        for line in text.splitlines():
            if line.lower().startswith("flags"):
                return " avx2 " in f" {line.lower()} "
    except OSError:
        pass
    return True  # unknown platform (e.g. Windows/macOS): do not warn falsely


def _download(repo_id: str, target: Path, patterns: list[str], token: str | None) -> Path:
    try:
        from huggingface_hub import snapshot_download
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(
            "huggingface_hub is not installed. Install chat/requirements.txt first."
        ) from exc
    target.mkdir(parents=True, exist_ok=True)
    print(f"Downloading {repo_id} -> {target}")
    snapshot_download(
        repo_id=repo_id,
        local_dir=str(target),
        allow_patterns=patterns,
        token=token or None,
    )
    return target


def main() -> int:
    parser = argparse.ArgumentParser(description="Download RACoN server-fallback voice models")
    parser.add_argument("--model", choices=["all", "stt", "tts"], default="all")
    parser.add_argument("--model-dir", default=str(voice.model_root()))
    parser.add_argument("--token", default="")
    args = parser.parse_args()

    token = args.token or os.environ.get("HF_TOKEN") or os.environ.get("HUGGING_FACE_HUB_TOKEN") or ""
    base = Path(args.model_dir).expanduser().resolve()
    want_stt = args.model in ("all", "stt")
    want_tts = args.model in ("all", "tts")

    if want_stt:
        _download(
            "Systran/faster-whisper-small",
            base / voice.settings.voice_stt_model,
            ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"],
            token or None,
        )
    if want_tts:
        if not _cpu_has_avx2():
            print(
                "WARNING: this CPU does not advertise AVX2; NeuTTS Mini 1 requires AVX2 "
                "on Intel/AMD. The model may fail to load on this host.",
                file=sys.stderr,
            )
        if not token:
            print(
                "NeuTTS Mini 1 is gated on Hugging Face. Accept the license at "
                "https://huggingface.co/neuphonic/neutts-mini-1 and set HF_TOKEN (or pass "
                "--token). Skipping TTS download.",
                file=sys.stderr,
            )
            return 2 if args.model == "tts" else 0
        _download(
            "neuphonic/neutts-mini-1",
            base / voice.settings.voice_tts_model,
            [
                "config.json",
                "SHA256SUMS",
                "neutts-backbone-q8_0.gguf",
                "neutts-decoder-q8_0.gguf",
            ],
            token,
        )
    print("Voice model setup finished. Model root:", base)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
