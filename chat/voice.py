"""Local server-side STT/TTS fallback for the RACoN web chat voice feature.

Primary routing prefers active workers serving `faster-whisper-small` / `neutts-mini-1`
through the coordinator voice bridge. This module is only used when no matching worker is
available/free: it loads the same two models from `RACON_CHAT_VOICE_MODEL_DIR` with
`faster-whisper` and `neutts` (NeuTTS Mini 1, CPU-only C runtime) and produces text or WAV.
"""
from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import logging
import os
import tempfile
import threading
import wave
from collections import OrderedDict
from pathlib import Path
from typing import Any, Optional

import numpy as np

from config import settings

logger = logging.getLogger("racon.chat.voice")

STT_REQUIRED_FILES = ("config.json", "model.bin", "tokenizer.json", "vocabulary.txt")
TTS_REQUIRED_FILES = ("neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf")

_TTS_CACHE_MAX_ENTRIES = 128
_TTS_CACHE_MAX_BYTES = 128 * 1024 * 1024
_TTS_CACHE_DISK_FILE_LIMIT = 512
_TTS_CACHE_MEMORY: "OrderedDict[str, dict[str, Any]]" = OrderedDict()
_TTS_CACHE_MEMORY_BYTES = 0
_TTS_CACHE_LOCK = threading.RLock()

_LOCK = threading.RLock()
_STT_MODEL: Any = None
_TTS_MODEL: Any = None
_STT_LOADED_FOR = ""
_TTS_LOADED_FOR = ""


class VoiceError(RuntimeError):
    """User-facing voice model/runtime error."""


def model_root() -> Path:
    return Path(settings.voice_model_dir).expanduser().resolve()


def stt_model_dir() -> Path:
    return model_root() / settings.voice_stt_model


def tts_model_dir() -> Path:
    return model_root() / settings.voice_tts_model


def tts_cache_directory() -> Path:
    """Directory for generated TTS audio; shared across requests and restarts."""
    configured = str(getattr(settings, "voice_tts_cache_dir", "") or "").strip()
    if configured:
        return Path(configured).expanduser()
    return model_root().parent / "tts-cache"


def tts_cache_key(
    text: str,
    voice: Optional[str] = None,
    language: Optional[str] = None,
) -> str:
    """Stable content key so identical speech text is synthesized only once."""
    cleaned = " ".join(str(text or "").split()).strip()
    if len(cleaned) > settings.voice_max_text_chars:
        cleaned = cleaned[: settings.voice_max_text_chars].rstrip()
    speaker = (voice or settings.voice_tts_voice or "amelia").strip()[:80]
    lang = (language or settings.voice_tts_language or "en").strip()[:16]
    raw = f"v1\n{settings.voice_tts_model}\n{speaker}\n{lang}\n{cleaned}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _remember_tts_memory(key: str, entry: dict[str, Any]) -> None:
    global _TTS_CACHE_MEMORY_BYTES
    audio = entry.get("audio") or b""
    size = len(audio)
    if size > _TTS_CACHE_MAX_BYTES:
        return
    previous = _TTS_CACHE_MEMORY.pop(key, None)
    if previous is not None:
        _TTS_CACHE_MEMORY_BYTES -= len(previous.get("audio") or b"")
    _TTS_CACHE_MEMORY[key] = entry
    _TTS_CACHE_MEMORY_BYTES += size
    while _TTS_CACHE_MEMORY and (
        len(_TTS_CACHE_MEMORY) > _TTS_CACHE_MAX_ENTRIES
        or _TTS_CACHE_MEMORY_BYTES > _TTS_CACHE_MAX_BYTES
    ):
        _, removed = _TTS_CACHE_MEMORY.popitem(last=False)
        _TTS_CACHE_MEMORY_BYTES -= len(removed.get("audio") or b"")


def _normalize_tts_entry(entry: dict[str, Any]) -> dict[str, Any]:
    return {
        "audio": bytes(entry.get("audio") or b""),
        "content_type": str(entry.get("content_type") or entry.get("mime") or "audio/wav"),
        "source": str(entry.get("source") or "server"),
        "node_id": str(entry.get("node_id") or ""),
        "model": str(entry.get("model") or settings.voice_tts_model),
    }


def tts_cache_get(key: str) -> Optional[dict[str, Any]]:
    """Return cached audio for a key from memory, then disk (warmed into memory)."""
    if not key:
        return None
    with _TTS_CACHE_LOCK:
        memory_entry = _TTS_CACHE_MEMORY.get(key)
        if memory_entry is not None:
            _TTS_CACHE_MEMORY.move_to_end(key)
            return dict(memory_entry)
    directory = tts_cache_directory()
    audio_path = directory / f"{key}.audio"
    meta_path = directory / f"{key}.json"
    try:
        if not audio_path.is_file() or not meta_path.is_file():
            return None
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        audio = audio_path.read_bytes()
        if not audio:
            return None
        entry = _normalize_tts_entry({
            "audio": audio,
            "content_type": meta.get("content_type"),
            "source": meta.get("source") or "cache",
            "node_id": meta.get("node_id"),
            "model": meta.get("model"),
        })
    except Exception as exc:  # noqa: BLE001 - corrupt/unreadable cache falls back to synthesis
        logger.debug("TTS disk cache read failed for %s: %s", key, exc)
        return None
    with _TTS_CACHE_LOCK:
        _remember_tts_memory(key, entry)
    return dict(entry)


def _prune_tts_disk_cache(directory: Path) -> None:
    try:
        files = sorted(
            directory.glob("*.audio"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
    except OSError:
        return
    for index, path in enumerate(files):
        if index < _TTS_CACHE_DISK_FILE_LIMIT:
            continue
        try:
            path.unlink()
        except OSError:
            pass
        try:
            (directory / f"{path.stem}.json").unlink()
        except OSError:
            pass


def tts_cache_put(key: str, entry: dict[str, Any]) -> None:
    """Store generated audio in the memory LRU and best-effort disk cache."""
    if not key:
        return
    normalized = _normalize_tts_entry(entry)
    if not normalized["audio"]:
        return
    with _TTS_CACHE_LOCK:
        _remember_tts_memory(key, normalized)
        directory = tts_cache_directory()
        try:
            directory.mkdir(parents=True, exist_ok=True)
            suffix = f"{os.getpid()}.{threading.get_ident()}"
            audio_tmp = directory / f".{key}.{suffix}.audio.tmp"
            meta_tmp = directory / f".{key}.{suffix}.json.tmp"
            audio_tmp.write_bytes(normalized["audio"])
            meta_tmp.write_text(
                json.dumps(
                    {
                        "content_type": normalized["content_type"],
                        "source": normalized["source"],
                        "node_id": normalized["node_id"],
                        "model": normalized["model"],
                    }
                ),
                encoding="utf-8",
            )
            os.replace(audio_tmp, directory / f"{key}.audio")
            os.replace(meta_tmp, directory / f"{key}.json")
            _prune_tts_disk_cache(directory)
        except OSError as exc:  # noqa: BLE001 - cache disk write failure must not break TTS
            logger.debug("TTS disk cache write failed for %s: %s", key, exc)
            for temp_path in (audio_tmp, meta_tmp) if "audio_tmp" in locals() else ():
                try:
                    temp_path.unlink()
                except OSError:
                    pass


def reset_tts_cache(clear_disk: bool = False) -> None:
    """Test helper: clear in-memory TTS cache (optionally delete disk entries)."""
    global _TTS_CACHE_MEMORY_BYTES
    with _TTS_CACHE_LOCK:
        _TTS_CACHE_MEMORY.clear()
        _TTS_CACHE_MEMORY_BYTES = 0
        if clear_disk:
            directory = tts_cache_directory()
            for pattern in ("*.audio", "*.json"):
                for path in directory.glob(pattern):
                    try:
                        path.unlink()
                    except OSError:
                        pass


def tts_cache_stats() -> dict[str, Any]:
    with _TTS_CACHE_LOCK:
        return {
            "directory": str(tts_cache_directory()),
            "memory_entries": len(_TTS_CACHE_MEMORY),
            "memory_bytes": _TTS_CACHE_MEMORY_BYTES,
        }


def _module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except Exception:
        return False


def _missing_files(directory: Path, names: tuple[str, ...]) -> list[str]:
    return [name for name in names if not (directory / name).is_file()]


def status() -> dict[str, Any]:
    """Report configured models, installed files and Python package availability."""
    stt_dir = stt_model_dir()
    tts_dir = tts_model_dir()
    stt_missing = _missing_files(stt_dir, STT_REQUIRED_FILES)
    tts_missing = _missing_files(tts_dir, TTS_REQUIRED_FILES)
    stt_pkg = _module_available("faster_whisper")
    tts_pkg = _module_available("neutts")
    stt_available = settings.voice_enabled and stt_pkg and not stt_missing
    tts_available = settings.voice_enabled and tts_pkg and not tts_missing
    return {
        "enabled": settings.voice_enabled,
        "model_dir": str(model_root()),
        "stt": {
            "model": settings.voice_stt_model,
            "directory": str(stt_dir),
            "installed": not stt_missing,
            "missing_files": stt_missing,
            "package_installed": stt_pkg,
            "available": stt_available,
        },
        "tts": {
            "model": settings.voice_tts_model,
            "directory": str(tts_dir),
            "installed": not tts_missing,
            "missing_files": tts_missing,
            "package_installed": tts_pkg,
            "available": tts_available,
        },
        "browser_fallback": settings.voice_browser_fallback,
    }


def split_tts_text(text: str, max_chars: int = 300) -> list[str]:
    """Split long text at sentence/word boundaries (NeuTTS Mini 1 caps ~30s per call)."""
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
            pos = window.rfind(separator)
            if pos >= max_chars // 3:
                cut = pos + len(separator)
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


def pcm16_wav_bytes(samples: Any, sample_rate: int = 24000) -> bytes:
    """Convert float32 mono [-1,1] samples into a standard 16-bit PCM WAV."""
    array = np.asarray(samples, dtype=np.float32).reshape(-1)
    if array.size == 0:
        return b""
    clipped = np.clip(array, -1.0, 1.0)
    pcm = (clipped * 32767.0).astype("<i2").tobytes()
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(int(sample_rate))
        wav.writeframes(pcm)
    return buffer.getvalue()


def _load_stt() -> Any:
    global _STT_MODEL, _STT_LOADED_FOR
    if not settings.voice_enabled:
        raise VoiceError("Voice chat is disabled on this server.")
    directory = stt_model_dir()
    missing = _missing_files(directory, STT_REQUIRED_FILES)
    if missing:
        raise VoiceError(
            f"Server STT model {settings.voice_stt_model} is not installed "
            f"(missing: {', '.join(missing)}). Run: python chat/voice_setup.py --model stt"
        )
    if _STT_MODEL is not None and _STT_LOADED_FOR == str(directory):
        return _STT_MODEL
    try:
        from faster_whisper import WhisperModel
    except Exception as exc:  # noqa: BLE001
        raise VoiceError(
            "faster-whisper is not installed for the chat service. "
            "Install chat requirements and restart racon-chat.service."
        ) from exc
    try:
        _STT_MODEL = WhisperModel(str(directory), device="cpu", compute_type="int8")
        _STT_LOADED_FOR = str(directory)
        logger.info("Server STT model loaded from %s", directory)
        return _STT_MODEL
    except Exception as exc:  # noqa: BLE001
        raise VoiceError(f"Could not load server STT model {settings.voice_stt_model}: {exc}") from exc


def _load_tts() -> Any:
    global _TTS_MODEL, _TTS_LOADED_FOR
    if not settings.voice_enabled:
        raise VoiceError("Voice chat is disabled on this server.")
    directory = tts_model_dir()
    missing = _missing_files(directory, TTS_REQUIRED_FILES)
    if missing:
        raise VoiceError(
            f"Server TTS model {settings.voice_tts_model} is not installed "
            f"(missing: {', '.join(missing)}). Accept the NeuTTS Mini 1 license on Hugging "
            "Face, set HF_TOKEN, and run: python chat/voice_setup.py --model tts"
        )
    if _TTS_MODEL is not None and _TTS_LOADED_FOR == str(directory):
        return _TTS_MODEL
    try:
        os.environ.setdefault("NEUTTS_TELEMETRY", "0")
        from neutts import NeuTTSMini
    except Exception as exc:  # noqa: BLE001
        raise VoiceError(
            "neutts is not installed for the chat service. "
            "Install chat requirements and restart racon-chat.service."
        ) from exc
    try:
        _TTS_MODEL = NeuTTSMini(
            backbone_repo=str(directory),
            language=settings.voice_tts_language or "en",
            watermark=False,
            telemetry=False,
        )
        _TTS_LOADED_FOR = str(directory)
        logger.info("Server TTS model loaded from %s", directory)
        return _TTS_MODEL
    except Exception as exc:  # noqa: BLE001
        raise VoiceError(
            f"Could not load server TTS model {settings.voice_tts_model}: {exc}. "
            "NeuTTS Mini 1 requires AVX2 on Intel/AMD CPUs; if this host lacks it, run a "
            "voice-capable worker instead."
        ) from exc


def transcribe_audio(
    data: bytes,
    mime: str = "audio/webm",
    language: Optional[str] = None,
) -> dict[str, Any]:
    """Transcribe one audio upload with the server's faster-whisper-small model."""
    if not data:
        raise VoiceError("Audio upload is empty.")
    suffix = {
        "audio/webm": ".webm",
        "audio/ogg": ".ogg",
        "audio/wav": ".wav",
        "audio/x-wav": ".wav",
        "audio/mpeg": ".mp3",
        "audio/mp4": ".m4a",
        "audio/m4a": ".m4a",
        "audio/flac": ".flac",
    }.get((mime or "").lower().split(";")[0].strip(), ".webm")
    temp_path = ""
    try:
        with tempfile.NamedTemporaryFile(prefix="racon-voice-", suffix=suffix, delete=False) as handle:
            handle.write(data)
            temp_path = handle.name
        with _LOCK:
            model = _load_stt()
            segments, info = model.transcribe(
                temp_path,
                beam_size=1,
                vad_filter=True,
                language=(language or None),
            )
            text = " ".join(str(segment.text or "").strip() for segment in segments).strip()
        return {
            "text": text,
            "language": str(getattr(info, "language", "") or ""),
            "duration_s": float(getattr(info, "duration", 0.0) or 0.0),
            "model": settings.voice_stt_model,
        }
    except VoiceError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise VoiceError(f"Speech transcription failed: {exc}") from exc
    finally:
        if temp_path:
            try:
                os.unlink(temp_path)
            except OSError:
                pass


def synthesize_speech(
    text: str,
    voice: Optional[str] = None,
    language: Optional[str] = None,
) -> dict[str, Any]:
    """Synthesize text with the server's NeuTTS Mini 1 model into a WAV payload."""
    cleaned = " ".join(str(text or "").split()).strip()
    if not cleaned:
        raise VoiceError("No text to synthesize.")
    if len(cleaned) > settings.voice_max_text_chars:
        cleaned = cleaned[: settings.voice_max_text_chars].rstrip()
    lang = (language or settings.voice_tts_language or "en").strip()[:16]
    speaker = (voice or settings.voice_tts_voice or "amelia").strip()[:80]
    chunks = split_tts_text(cleaned, max_chars=300)
    if not chunks:
        raise VoiceError("No text to synthesize.")
    try:
        with _LOCK:
            tts = _load_tts()
            parts: list[np.ndarray] = []
            sample_rate = int(getattr(tts, "sample_rate", 24000) or 24000)
            for chunk in chunks:
                wav = tts.infer(chunk, speaker=speaker or None, language=lang)
                array = np.asarray(wav, dtype=np.float32).reshape(-1)
                if array.size:
                    parts.append(array)
        if not parts:
            raise VoiceError("The TTS model produced no audio.")
        samples = np.concatenate(parts)
        audio = pcm16_wav_bytes(samples, sample_rate)
        return {
            "audio": audio,
            "mime": "audio/wav",
            "duration_s": round(float(samples.size) / float(sample_rate), 3),
            "sample_rate": sample_rate,
            "voice": speaker,
            "language": lang,
            "model": settings.voice_tts_model,
        }
    except VoiceError:
        raise
    except Exception as exc:  # noqa: BLE001
        raise VoiceError(
            f"Speech synthesis failed: {exc}. NeuTTS Mini 1 requires AVX2 on Intel/AMD CPUs."
        ) from exc


def warmup() -> dict[str, Any]:
    """Background-load any installed server voice models so the first request is fast."""
    loaded: dict[str, Any] = {"stt": False, "tts": False}
    if not settings.voice_enabled:
        return loaded
    if not _missing_files(stt_model_dir(), STT_REQUIRED_FILES):
        try:
            with _LOCK:
                _load_stt()
            loaded["stt"] = True
        except Exception as exc:  # noqa: BLE001
            logger.warning("Server STT warmup failed: %s", exc)
    if not _missing_files(tts_model_dir(), TTS_REQUIRED_FILES):
        try:
            with _LOCK:
                _load_tts()
            loaded["tts"] = True
        except Exception as exc:  # noqa: BLE001
            logger.warning("Server TTS warmup failed: %s", exc)
    return loaded


def reset_models() -> None:
    """Test helper: drop cached models so next call reloads from disk."""
    global _STT_MODEL, _TTS_MODEL, _STT_LOADED_FOR, _TTS_LOADED_FOR
    with _LOCK:
        _STT_MODEL = None
        _TTS_MODEL = None
        _STT_LOADED_FOR = ""
        _TTS_LOADED_FOR = ""
