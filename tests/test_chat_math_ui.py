"""Guard web-chat math rendering and mobile topbar UI assets."""
from __future__ import annotations

from pathlib import Path

CHAT_STATIC = Path(__file__).resolve().parents[1] / "chat" / "static"


def test_chat_loads_bundled_katex_before_chat_script():
    html = (CHAT_STATIC / "chat.html").read_text(encoding="utf-8")
    assert '/chat/assets/katex/katex.min.css' in html
    assert '/chat/assets/katex/katex.min.js' in html
    assert 'chat.js?v=1.25' in html
    assert html.index("katex.min.js") < html.index("chat.js?v=1.25")
    assert (CHAT_STATIC / "katex" / "katex.min.js").is_file()
    assert (CHAT_STATIC / "katex" / "katex.min.css").is_file()
    assert any((CHAT_STATIC / "katex" / "fonts").glob("KaTeX_*.woff2"))


def test_chat_js_protects_math_and_uses_katex():
    script = (CHAT_STATIC / "chat.js").read_text(encoding="utf-8")
    assert "function protectMath" in script
    assert "function restoreMath" in script
    assert "function renderKatex" in script
    assert "function preparePartialMath" in script
    assert "function renderPlainTextWithMath" in script
    assert "function renderStreamingMarkdown" in script
    assert "katex.renderToString" in script
    assert "RACONMATH" in script
    assert "renderMarkdownCore" in script
    assert "renderStreamingMarkdown(pending.content)" in script
    assert "body.innerHTML = renderMarkdown(pending.content)" in script


def test_mobile_chat_topbar_wraps_actions_instead_of_overflowing():
    css = (CHAT_STATIC / "chat.css").read_text(encoding="utf-8")
    assert "@media (max-width: 860px)" in css
    assert ".topbar-actions {" in css
    assert "flex: 1 0 100%" in css
    assert "flex-wrap: wrap" in css
    assert ".math-block" in css
