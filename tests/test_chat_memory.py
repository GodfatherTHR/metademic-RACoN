"""Tests for persistent per-user web chat memory extraction/formatting."""
import sys
import unittest
from pathlib import Path

CHAT_DIR = Path(__file__).resolve().parents[1] / "chat"
if str(CHAT_DIR) not in sys.path:
    sys.path.insert(0, str(CHAT_DIR))

import memory  # noqa: E402


class MemoryExtractionTests(unittest.TestCase):
    def test_explicit_remember(self):
        found = memory.extract_memory_candidates(
            "Remember that I prefer Python over JavaScript."
        )
        self.assertEqual(found[0][0], "I prefer Python over JavaScript")
        self.assertEqual(found[0][1], "remember")

    def test_explicit_remember_question_form(self):
        found = memory.extract_memory_candidates(
            "Can you remember that my favorite color is blue?"
        )
        self.assertIn("My favorite color is blue", [item[0] for item in found])

    def test_name_and_preferences(self):
        self.assertIn(
            "My name is Ada Lovelace",
            [item[0] for item in memory.extract_memory_candidates("My name is Ada Lovelace")],
        )
        self.assertIn(
            "I prefer concise answers",
            [item[0] for item in memory.extract_memory_candidates("I prefer concise answers")],
        )
        self.assertIn(
            "I use Linux and Neovim",
            [item[0] for item in memory.extract_memory_candidates("I use Linux and Neovim")],
        )

    def test_ordinary_prompts_are_not_captured(self):
        for prompt in (
            "What is the capital of France?",
            "tell me more",
            "Write a Python function that reverses a linked list",
            "I am sorry",
            "Explain photosynthesis",
        ):
            self.assertEqual(memory.extract_memory_candidates(prompt), [], prompt)

    def test_format_context_is_bounded(self):
        items = [{"content": f"Memory item {i}"} for i in range(1, 50)]
        context = memory.format_memory_context(items)
        self.assertIn("- Memory item 1", context)
        self.assertLessEqual(
            len(context), memory.settings.memory_max_context_chars + 20
        )


if __name__ == "__main__":
    unittest.main()
