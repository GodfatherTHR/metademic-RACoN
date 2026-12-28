#!/usr/bin/env python3
"""RACoN CLI worker voice runtime for faster-whisper-small and NeuTTS Mini 1.

Invoked by the Node worker (`voice.mjs`) with explicit local model directories. All
diagnostics go to stderr/stdout; structured results are written to an output file so
library banners cannot corrupt JSON parsing.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import wave
from pathlib import Path


def _fail(message: str, code: int = 1) -> None:
    print(f"VOICE_ERROR: {message}", file=sys.stderr)
    raise SystemExit(code)


def _split_tts_text(text: str, max_chars: int = 300) -> list[str]:
    cleaned = " ".join(str(text or "").split()).strip()
    if not cleaned:
        return []
    if len(cleaned) <= max_chars:
        return [cleaned]
    chunks: list[str] = []
    remaining = cleaned
    while len(remaining) > max_chars:
        window = remaining[:max_chars]
        cut = -1
        for separator in (". ", "! ", "? ", "; ", ", ", " "):
            position = window.rfind(separator)
            if position >= max_chars // 3:
                cut = position + len(separator)
                break
        if cut <= 0:
            cut = max_chars
        piece = remaining[:cut].strip()
        if piece:
            chunks.append(piece)
        remaining = remaining[cut:].strip()
    if remaining:
        chunks.append(remaining)
    return chunks


def transcribe(model_dir: str, input_path: str, language: str = "") -> dict:
    directory = Path(model_dir)
    if not (directory / "model.bin").is_file():
        _fail(f"faster-whisper model not found in {directory} (missing model.bin)")
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:  # noqa: BLE001
        _fail(
            "faster-whisper is not installed for the voice runtime. "
            f"Run 'racon-cli voice setup'. ({exc})"
        )
    try:
        model = WhisperModel(str(directory), device="cpu", compute_type="int8")
        segments, info = model.transcribe(
            input_path,
            beam_size=1,
            vad_filter=True,
            language=(language or None),
        )
        text = " ".join(str(segment.text or "").strip() for segment in segments).strip()
        return {
            "text": text,
            "language": str(getattr(info, "language", "") or ""),
            "duration_s": float(getattr(info, "duration", 0.0) or 0.0),
        }
    except Exception as exc:  # noqa: BLE001
        _fail(f"Speech transcription failed: {exc}")
        return {}


def synthesize(model_dir: str, text: str, voice: str = "", language: str = "en", output_wav: str = "") -> dict:
    directory = Path(model_dir)
    if not (directory / "neutts-backbone-q8_0.gguf").is_file():
        _fail(f"NeuTTS Mini 1 model not found in {directory}")
    chunks = _split_tts_text(text)
    if not chunks:
        _fail("No text to synthesize.")
    try:
        import numpy as np
        os.environ.setdefault("NEUTTS_TELEMETRY", "0")
        from neutts import NeuTTSMini
    except Exception as exc:  # noqa: BLE001
        _fail(
            "neutts is not installed for the voice runtime. Run 'racon-cli voice setup'. "
            f"({exc})"
        )
    try:
        tts = NeuTTSMini(
            backbone_repo=str(directory),
            language=(language or "en"),
            watermark=False,
            telemetry=False,
        )
        parts = []
        sample_rate = int(getattr(tts, "sample_rate", 24000) or 24000)
        speaker = (voice or "amelia").strip() or "amelia"
        for chunk in chunks:
            wav = tts.infer(chunk, speaker=speaker, language=(language or "en"))
            array = np.asarray(wav, dtype=np.float32).reshape(-1)
            if array.size:
                parts.append(array)
        if not parts:
            _fail("The TTS model produced no audio.")
        samples = np.concatenate(parts)
        pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
        with wave.open(str(output_wav), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(sample_rate)
            handle.writeframes(pcm)
        return {
            "duration_s": round(float(samples.size) / float(sample_rate), 3),
            "sample_rate": sample_rate,
            "voice": speaker,
            "language": language or "en",
        }
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001
        _fail(
            f"Speech synthesis failed: {exc}. NeuTTS Mini 1 requires AVX2 on Intel/AMD CPUs."
        )
        return {}


def main() -> int:
    parser = argparse.ArgumentParser(description="RACoN voice runtime")
    parser.add_argument("action", choices=["transcribe", "speak"])
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--input", default="")
    parser.add_argument("--output", default="")
    parser.add_argument("--text-file", default="")
    parser.add_argument("--output-wav", default="")
    parser.add_argument("--meta-output", default="")
    parser.add_argument("--voice", default="")
    parser.add_argument("--language", default="")
    args = parser.parse_args()

    try:
        if args.action == "transcribe":
            result = transcribe(args.model_dir, args.input, args.language)
            target = args.output
        else:
            text = Path(args.text_file).read_text(encoding="utf-8") if args.text_file else ""
            result = synthesize(
                args.model_dir,
                text,
                voice=args.voice,
                language=args.language or "en",
                output_wav=args.output_wav,
            )
            target = args.meta_output
        if target:
            Path(target).write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        else:
            print(json.dumps(result, ensure_ascii=False))
        return 0
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001
        _fail(str(exc))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
