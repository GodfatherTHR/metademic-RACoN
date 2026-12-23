"""Guard web-chat toggle defaults: Web, Docs and Speak start Off and only enable on click."""
from __future__ import annotations

from pathlib import Path

CHAT_STATIC = Path(__file__).resolve().parents[1] / "chat" / "static"


def test_toggle_markup_defaults_off():
    html = (CHAT_STATIC / "chat.html").read_text(encoding="utf-8")
    assert "id=\"web-toggle\"" in html and "Web: Off" in html
    assert "id=\"rag-toggle\"" in html and "Docs: Off" in html
    assert "id=\"voice-output-toggle\"" in html and "Speak: Off" in html
    assert "Web: Auto" not in html
    assert "Docs: Auto" not in html


def test_toggle_js_starts_off_without_persisted_state():
    script = (CHAT_STATIC / "chat.js").read_text(encoding="utf-8")
    assert 'webMode: "off"' in script
    assert 'ragMode: "off"' in script
    assert 'applyWebMode("off")' in script
    assert 'applyRagMode("off")' in script
    assert "applyVoiceOutputMode(false)" in script
    assert "racon_web_mode" not in script
    assert "racon_rag_mode" not in script
    assert "racon_voice_output" not in script
    assert 'WEB_MODES = ["off", "on"]' in script
    assert 'RAG_MODES = ["off", "on"]' in script
