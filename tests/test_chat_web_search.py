"""Tests for the web chat SearXNG search trigger and context builder."""
import os
import sys
import unittest
from pathlib import Path

CHAT_DIR = Path(__file__).resolve().parents[1] / "chat"
if str(CHAT_DIR) not in sys.path:
    sys.path.insert(0, str(CHAT_DIR))
for candidate in (CHAT_DIR / "models" / "fastembed", Path("/opt/racon/chat/models/fastembed")):
    if candidate.exists():
        os.environ.setdefault("RACON_CHAT_SEMANTIC_EMBEDDING_CACHE_DIR", str(candidate))
        break
os.environ.setdefault("RACON_CHAT_SEMANTIC_EMBEDDING_OFFLINE", "true")

import web_search as ws  # noqa: E402


class WebSearchTests(unittest.TestCase):
    def test_modes(self):
        prompt = "What is the latest Python version?"
        self.assertTrue(ws.should_search(prompt, "on"))
        self.assertFalse(ws.should_search(prompt, "off"))
        self.assertTrue(ws.should_search(prompt, "auto"))

    def test_auto_skips_code_creative_greetings_and_followups(self):
        for prompt in (
            "Write a Python function that reverses a linked list",
            "Draft a short release note for a new version",
            "hello",
            "tell me more",
            "Summarize this article",
            "how does it work?",
        ):
            self.assertFalse(ws.should_search(prompt, "auto"), prompt)

    def test_auto_triggers_informational_prompts(self):
        for prompt in (
            "What is RACoN?",
            "Explain photosynthesis",
            "latest news about artificial intelligence",
            "Compare local and distributed inference for me",
        ):
            self.assertTrue(ws.should_search(prompt, "auto"), prompt)

    def test_build_context_respects_budget(self):
        sources = [
            {
                "index": i,
                "title": f"Title {i}",
                "url": f"https://example.com/{i}",
                "snippet": "x" * 900,
                "engine": "test",
            }
            for i in range(1, 6)
        ]
        context = ws.build_web_context("test query", sources)
        self.assertIn("[1] Title 1", context)
        self.assertIn("https://example.com/1", context)
        self.assertLessEqual(len(context), ws.settings.web_search_context_max_chars + 120)


if __name__ == "__main__":
    unittest.main()
