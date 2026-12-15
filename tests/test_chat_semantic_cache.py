"""Tests for the web chat semantic cache (embeddings, guardrails, cacheability)."""
import os
import sys
import unittest
from pathlib import Path

CHAT_DIR = Path(__file__).resolve().parents[1] / "chat"
if str(CHAT_DIR) not in sys.path:
    sys.path.insert(0, str(CHAT_DIR))

# Prefer a local copy of the embedding model; fall back to the live server's cache.
for candidate in (CHAT_DIR / "models" / "fastembed", Path("/opt/racon/chat/models/fastembed")):
    if candidate.exists():
        os.environ.setdefault("RACON_CHAT_SEMANTIC_EMBEDDING_CACHE_DIR", str(candidate))
        break
os.environ.setdefault("RACON_CHAT_SEMANTIC_EMBEDDING_OFFLINE", "true")

import semantic_cache as sc  # noqa: E402


def score(left: str, right: str) -> float:
    return sc.similarity(sc.embed_text(left), sc.embed_text(right))


class SemanticCacheTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sc.warmup()

    def test_normalization(self):
        self.assertEqual(sc.normalize_text("  What is RACoN?!  "), "what is racon")

    def test_embedding_is_deterministic(self):
        first = sc.embed_text("What is RACoN?")
        second = sc.embed_text("What is RACoN?")
        self.assertEqual(first, second)

    def test_followups_and_context_prompts_are_not_cacheable(self):
        for prompt in (
            "tell me more",
            "Tell me more",
            "explain more",
            "more details",
            "continue",
            "go on",
            "what else",
            "what about Germany?",
            "summarize this article",
            "how does it work?",
            "tell me more about it",
        ):
            self.assertFalse(sc.is_cacheable_prompt(prompt), prompt)

    def test_self_contained_prompts_are_cacheable(self):
        for prompt in (
            "What is RACoN?",
            "Explain what RACoN does in two sentences",
            "Write a Python function that reverses a linked list",
            "Compare local and distributed inference for me",
            "How do I reset my password",
        ):
            self.assertTrue(sc.is_cacheable_prompt(prompt), prompt)

    def test_guardrails_detect_meaning_changes(self):
        for left, right in (
            ("Sort array ascending", "Sort array descending"),
            ("Increase the timeout to 30 seconds", "Decrease the timeout to 30 seconds"),
            ("Enable cache for admins", "Disable cache for admins"),
            ("How do I install RACoN on Ubuntu?", "How do I uninstall RACoN on Ubuntu?"),
            ("What is 1000 words on ML Ops?", "What is 500 words on ML Ops?"),
            ("Give me 3 examples of caching", "Give me 5 examples of caching"),
            ("Answer yes", "Answer no"),
            ("What is the capital of France?", "What is the capital of Germany?"),
            ("Convert 10 dollars to euros", "Convert 10 dollars to yen"),
            ("Translate hello to French", "Translate hello to Spanish"),
        ):
            self.assertTrue(sc.queries_conflict(left, right), f"{left} vs {right}")

    def test_guardrails_allow_true_paraphrases(self):
        for left, right in (
            ("What is RACoN?", "Tell me about RACoN"),
            ("How do I install RACoN on Ubuntu?", "How to set up RACoN on Linux?"),
            ("How do I reset my password?", "How can I change my password?"),
            ("Compare local and distributed inference for me",
             "What is the difference between local and distributed inference?"),
        ):
            self.assertFalse(sc.queries_conflict(left, right), f"{left} vs {right}")

    def test_embedding_model_quality_if_available(self):
        name, dims = sc.embedding_model_info()
        if name == sc.LEXICAL_MODEL_ID:
            self.skipTest("local BGE embedding model not available")
        self.assertEqual(dims, 384)

        positives = [
            ("What is RACoN?", "Tell me about RACoN"),
            ("What is RACoN?", "How does RACoN work?"),
            ("Write a Python function that reverses a linked list",
             "How do I reverse a linked list in Python?"),
            ("Compare local and distributed inference for me",
             "What is the difference between local and distributed inference?"),
            ("Explain photosynthesis", "How does photosynthesis work?"),
            ("How do I reset my password", "How can I change my password?"),
            ("What is rocket science?", "Explain rocket science"),
            ("How do I install RACoN on Ubuntu?", "How to set up RACoN on Linux?"),
            ("What does the RACoN scheduler do?", "Explain the RACoN scheduling system"),
        ]
        for left, right in positives:
            similarity = score(left, right)
            threshold = max(sc._prompt_threshold(left), sc._prompt_threshold(right))
            self.assertGreaterEqual(similarity, threshold, f"{left} vs {right}: {similarity}")
            self.assertFalse(sc.queries_conflict(left, right), f"{left} vs {right}")

        negatives = [
            ("What is RACoN?", "What is the capital of France?"),
            ("Explain photosynthesis", "Explain rocket science"),
            ("Write a Python function that reverses a linked list",
             "Write a Python function that sorts a list"),
            ("Sort array ascending", "Sort array descending"),
            ("What is 1000 words on ML Ops?", "What is 500 words on ML Ops?"),
            ("Increase the timeout to 30 seconds", "Decrease the timeout to 30 seconds"),
            ("How do I reverse a string in Python?", "How do I reverse a list in Python?"),
            ("Translate hello to French", "Translate hello to Spanish"),
            ("Write a haiku about cats", "Write a poem about my cat Whiskers"),
        ]
        for left, right in negatives:
            similarity = score(left, right)
            threshold = max(sc._prompt_threshold(left), sc._prompt_threshold(right))
            would_hit = similarity >= threshold and not sc.queries_conflict(left, right)
            self.assertFalse(would_hit, f"{left} vs {right}: {similarity}")


if __name__ == "__main__":
    unittest.main()
