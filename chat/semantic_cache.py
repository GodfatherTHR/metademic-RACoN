"""Production semantic response cache for the RACoN web chat.

Lookup order:
1. Exact normalized-prompt match (fast, zero correctness risk).
2. Semantic match using a local sentence-embedding model (BGE-small-en-v1.5 via
   fastembed/ONNX), with calibrated thresholds, conflict guardrails, TTL/freshness
   decay, and a lexical hashed-embedding fallback if the model is unavailable.

Only self-contained prompts are eligible; follow-ups and context-dependent prompts
("tell me more", "this article", "how does it work") are rejected. Error/poisoned
responses are never stored. Existing rows are migrated to the active embedding model
at startup.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import logging
import math
import os
import re
import threading
import unicodedata
import uuid
from datetime import timedelta
from pathlib import Path
from typing import Any, Optional

import numpy as np
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError

from config import settings
from db import WebChatSemanticCache, session_scope, utcnow

logger = logging.getLogger("racon.chat.semantic_cache")

# ------------------------------------------------------------------ lexical fallback

EMBEDDING_DIM = 512
WORD_WEIGHT = 0.82
CHAR_WEIGHT = 0.18
LEXICAL_MODEL_ID = "lexical-v1"

STOPWORDS = set(
    """a an the is are was were be been being to of in on at for and or but with that this
    it as by from can could would should do does did please me my i you your we our they
    their he she them there here about into than then so if not no yes just really very
    some any what who how why when where which tell between
    write create make generate draft compose build explain describe define summarize summary
    overview outline show give provide compare comparison contrast difference differences
    versus vs using utilize use""".split()
)

_SYNONYM_GROUPS = {
    "change": ("change", "reset", "modify", "update", "alter", "adjust"),
    "fix": ("fix", "repair", "debug", "solve", "resolve"),
    "quick": ("quick", "fast", "faster", "quickly", "speed", "rapid"),
    "error": ("error", "bug", "issue", "problem", "failure", "crash"),
    "remove": ("remove", "delete", "erase", "drop", "clear"),
    "start": ("start", "begin", "launch"),
    "stop": ("stop", "end", "finish", "terminate"),
    "answer": ("answer", "response", "reply"),
    "example": ("example", "sample"),
    "info": ("info", "information", "details"),
    "reverse": ("reverse", "reverses", "reversing", "reversed"),
    "sort": ("sort", "sorts", "sorting", "sorted"),
}
SYNONYMS: dict[str, str] = {}
for _canonical, _members in _SYNONYM_GROUPS.items():
    for _member in _members:
        SYNONYMS[_member] = _canonical

FOLLOWUP_PHRASES = {
    "tell me more",
    "more",
    "more details",
    "more detail",
    "more info",
    "more information",
    "tell me more about it",
    "give me more",
    "give me details",
    "say more",
    "explain more",
    "go on",
    "go deeper",
    "keep going",
    "continue",
    "next",
    "what else",
    "elaborate",
    "can you elaborate",
    "and",
    "what about",
    "how about",
}

FOLLOWUP_TOKENS = {
    "more",
    "detail",
    "else",
    "next",
    "continu",
    "continue",
    "continuation",
    "elaborate",
    "further",
    "additional",
    "another",
    "again",
    "go",
    "on",
    "ok",
    "okay",
    "thank",
    "thanks",
    "please",
    "yes",
    "no",
    "keep",
    "going",
    "deeper",
}

# Words that make a prompt depend on previous conversation turns. Any occurrence
# rejects cache lookup/store (except "that", which is usually a relative pronoun).
_ANAPHORA_TOKENS = {
    "it",
    "its",
    "this",
    "these",
    "those",
    "they",
    "them",
    "their",
    "above",
    "previous",
    "earlier",
    "aforementioned",
    "former",
    "latter",
}

_CONTEXT_FOLLOWUP_WORDS = {
    "more",
    "else",
    "next",
    "continue",
    "continuation",
    "elaborate",
    "again",
    "another",
    "further",
    "additional",
    "deeper",
    "going",
    "keep",
}

_FOLLOWUP_PREFIXES = ("what about ", "how about ", "and ", "but ", "so ")

# ------------------------------------------------------------------ model + config


def _default_cache_dir() -> str:
    return str(Path(__file__).resolve().parent / "models" / "fastembed")


_MODEL = None
_MODEL_LOCK = threading.Lock()
_MODEL_LOAD_LOCK = threading.Lock()
_MODEL_CHECKED = False
_MODEL_NAME = LEXICAL_MODEL_ID
_MODEL_DIM = EMBEDDING_DIM * 2
_INFER_LOCK = threading.Lock()


def _ensure_embedder() -> None:
    global _MODEL, _MODEL_CHECKED, _MODEL_NAME, _MODEL_DIM
    if _MODEL_CHECKED:
        return
    with _MODEL_LOAD_LOCK:
        if _MODEL_CHECKED:
            return
        _MODEL_CHECKED = True
        cache_dir = settings.semantic_cache_embedding_cache_dir or _default_cache_dir()
        model_name = settings.semantic_cache_embedding_model or "BAAI/bge-small-en-v1.5"
        try:
            try:
                Path(cache_dir).mkdir(parents=True, exist_ok=True)
            except OSError:
                pass
            if settings.semantic_cache_embedding_offline:
                os.environ.setdefault("HF_HUB_OFFLINE", "1")
            from fastembed import TextEmbedding

            model = TextEmbedding(model_name=model_name, cache_dir=cache_dir)
            probe = next(iter(model.embed(["warmup"])))
            _MODEL = model
            _MODEL_NAME = model_name.split("/")[-1]
            _MODEL_DIM = int(len(probe))
            logger.info(
                "Semantic cache embedder ready: %s (%d dims, cache=%s)",
                _MODEL_NAME,
                _MODEL_DIM,
                cache_dir,
            )
        except Exception as exc:  # noqa: BLE001 - fallback must keep chat alive
            logger.warning(
                "Embedding model %s unavailable (%s); using lexical fallback",
                model_name,
                exc,
            )
            _MODEL = None
            _MODEL_NAME = LEXICAL_MODEL_ID
            _MODEL_DIM = EMBEDDING_DIM * 2


def embedding_model_info() -> tuple[str, int]:
    _ensure_embedder()
    return _MODEL_NAME, _MODEL_DIM


def warmup() -> dict[str, Any]:
    name, dim = embedding_model_info()
    return {"model": name, "dims": dim}


# ------------------------------------------------------------------ text processing


def _stem(word: str) -> str:
    if len(word) > 4 and word.endswith("ies"):
        word = word[:-3] + "y"
    elif len(word) > 5 and word.endswith("es"):
        word = word[:-2]
    elif len(word) > 4 and word.endswith("s") and not word.endswith(("ss", "us")):
        word = word[:-1]
    if len(word) > 5 and word.endswith("ing"):
        word = word[:-3]
    elif len(word) > 4 and word.endswith("ed"):
        word = word[:-2]
    if len(word) > 4 and word.endswith("e"):
        word = word[:-1]
    return word


_SYNONYMS_STEMMED = {
    _stem(key): _stem(value) for key, value in SYNONYMS.items() if key != value
}


def normalize_text(text: str) -> str:
    value = unicodedata.normalize("NFKC", text or "").lower()
    value = re.sub(r"[\W_]+", " ", value, flags=re.UNICODE)
    return " ".join(value.split())


def _canonical_token(word: str) -> str:
    word = SYNONYMS.get(word, word)
    word = _stem(word)
    word = _SYNONYMS_STEMMED.get(word, word)
    return word


def semantic_tokens(normalized: str) -> list[str]:
    tokens: list[str] = []
    for word in normalized.split():
        if word in STOPWORDS:
            continue
        canonical = _canonical_token(word)
        if canonical and canonical not in STOPWORDS:
            tokens.append(canonical)
    return tokens


def is_cacheable_prompt(prompt: str) -> bool:
    """Reject empty, too-short, follow-up and context-dependent prompts."""
    normalized = normalize_text(prompt)
    if len(normalized) < settings.semantic_cache_min_prompt_chars:
        return False
    if normalized in FOLLOWUP_PHRASES:
        return False
    if normalized.startswith(_FOLLOWUP_PREFIXES):
        return False
    raw_words = normalized.split()
    raw_set = set(raw_words)
    stemmed_words = {_stem(word) for word in raw_set}
    if raw_set & _ANAPHORA_TOKENS:
        return False
    if (raw_set | stemmed_words) & _CONTEXT_FOLLOWUP_WORDS:
        return False
    tokens = semantic_tokens(normalized)
    if not tokens:
        return False
    if all(token in FOLLOWUP_TOKENS for token in tokens):
        return False
    return True


# ------------------------------------------------------------------ embeddings


def _hash_feature(feature: str, weight: float, vector: list[float]) -> None:
    digest = hashlib.blake2b(feature.encode("utf-8"), digest_size=8).digest()
    index = int.from_bytes(digest[:4], "big") % EMBEDDING_DIM
    sign = 1.0 if digest[4] & 1 else -1.0
    vector[index] += sign * weight


def _l2_normalize(vector: list[float]) -> list[float]:
    norm = math.sqrt(sum(value * value for value in vector))
    if norm <= 0.0:
        return vector
    return [value / norm for value in vector]


def _lexical_embed(text: str) -> list[float]:
    normalized = normalize_text(text)
    tokens = semantic_tokens(normalized)

    word_vector = [0.0] * EMBEDDING_DIM
    for token in tokens:
        _hash_feature(f"w:{token}", 1.0, word_vector)
    for left, right in zip(tokens, tokens[1:]):
        _hash_feature(f"b:{left}_{right}", 0.6, word_vector)

    char_vector = [0.0] * EMBEDDING_DIM
    padded = f" {normalized} "
    for index in range(max(0, len(padded) - 2)):
        gram = padded[index : index + 3]
        if " " not in gram:
            _hash_feature(f"c:{gram}", 1.0, char_vector)

    word_vector = _l2_normalize(word_vector)
    char_vector = _l2_normalize(char_vector)
    combined = word_vector + char_vector
    return [round(value, 6) for value in combined]


def embed_text(text: str) -> list[float]:
    """Return an L2-normalized embedding from the local model (or lexical fallback)."""
    _ensure_embedder()
    if _MODEL is not None:
        try:
            with _INFER_LOCK:
                vector = np.asarray(
                    next(iter(_MODEL.embed([(text or " ").strip() or " "]))),
                    dtype=np.float32,
                )
            norm = float(np.linalg.norm(vector))
            if norm > 0:
                vector = vector / norm
            return [round(float(value), 6) for value in vector]
        except Exception as exc:  # noqa: BLE001 - never fail a chat on embedding
            logger.warning("Embedding call failed (%s); using lexical fallback", exc)
    return _lexical_embed(text)


def similarity(left: list[float], right: list[float]) -> float:
    if not left or not right or len(left) != len(right):
        return 0.0
    a = np.asarray(left, dtype=np.float32)
    b = np.asarray(right, dtype=np.float32)
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom <= 0.0:
        return 0.0
    return float(np.dot(a, b) / denom)


# ------------------------------------------------------------------ guardrails

_NUMBER_WORDS = {
    "zero": 0,
    "one": 1,
    "two": 2,
    "three": 3,
    "four": 4,
    "five": 5,
    "six": 6,
    "seven": 7,
    "eight": 8,
    "nine": 9,
    "ten": 10,
    "eleven": 11,
    "twelve": 12,
    "thirteen": 13,
    "fourteen": 14,
    "fifteen": 15,
    "sixteen": 16,
    "seventeen": 17,
    "eighteen": 18,
    "nineteen": 19,
    "twenty": 20,
    "thirty": 30,
    "forty": 40,
    "fifty": 50,
    "sixty": 60,
    "seventy": 70,
    "eighty": 80,
    "ninety": 90,
    "hundred": 100,
    "thousand": 1000,
    "million": 1000000,
    "billion": 1000000000,
}

_NEGATION_WORDS = {
    "not",
    "no",
    "never",
    "without",
    "none",
    "nobody",
    "nothing",
    "neither",
    "nor",
    "cannot",
    "cant",
    "dont",
    "doesnt",
    "didnt",
    "isnt",
    "arent",
    "wasnt",
    "werent",
    "wont",
    "wouldnt",
    "couldnt",
    "shouldnt",
    "hasnt",
    "havent",
    "hadnt",
    "mustnt",
}

_OPPOSITE_PAIRS = [
    ("increase", "decrease"),
    ("enable", "disable"),
    ("install", "uninstall"),
    ("ascending", "descending"),
    ("asc", "desc"),
    ("yes", "no"),
    ("true", "false"),
    ("on", "off"),
    ("open", "close"),
    ("add", "remove"),
    ("include", "exclude"),
    ("allow", "deny"),
    ("start", "stop"),
    ("begin", "end"),
    ("first", "last"),
    ("before", "after"),
    ("above", "below"),
    ("left", "right"),
    ("up", "down"),
    ("more", "less"),
    ("fast", "slow"),
    ("faster", "slower"),
    ("fastest", "slowest"),
    ("large", "small"),
    ("largest", "smallest"),
    ("min", "max"),
    ("minimum", "maximum"),
    ("import", "export"),
    ("upload", "download"),
    ("push", "pull"),
    ("lock", "unlock"),
    ("encrypt", "decrypt"),
    ("mount", "unmount"),
    ("connect", "disconnect"),
    ("accept", "reject"),
    ("success", "fail"),
    ("valid", "invalid"),
    ("public", "private"),
    ("local", "remote"),
    ("always", "never"),
    ("all", "none"),
    ("same", "different"),
    ("old", "new"),
    ("cheap", "expensive"),
]

_ENTITY_ALIASES = {
    "ubuntu": "linux",
    "kubuntu": "linux",
    "xubuntu": "linux",
    "lubuntu": "linux",
    "linux": "linux",
    "postgresql": "postgres",
    "postgres": "postgres",
    "python3": "python",
    "javascript": "javascript",
    "js": "javascript",
    "typescript": "typescript",
    "ts": "typescript",
    "kubernetes": "kubernetes",
    "k8s": "kubernetes",
    "macos": "macos",
    "osx": "macos",
    "win": "windows",
    "win32": "windows",
    "win64": "windows",
    "windows": "windows",
}

_COMMON_CAPITALIZED = {
    "what",
    "who",
    "where",
    "when",
    "why",
    "how",
    "which",
    "can",
    "could",
    "would",
    "should",
    "will",
    "please",
    "tell",
    "give",
    "show",
    "list",
    "explain",
    "describe",
    "define",
    "compare",
    "draft",
    "summarize",
    "summary",
    "create",
    "make",
    "build",
    "generate",
    "compose",
    "outline",
    "write",
    "translate",
    "convert",
    "sort",
    "reverse",
    "install",
    "uninstall",
    "enable",
    "disable",
    "name",
    "find",
    "calculate",
    "compute",
    "solve",
    "fix",
    "is",
    "are",
    "do",
    "does",
    "the",
    "a",
    "an",
    "i",
    "if",
    "in",
    "on",
    "at",
    "for",
    "to",
    "use",
    "using",
    "provide",
    "what's",
}

_CATEGORY_GROUPS = [
    {
        _stem(word)
        for word in (
            "dollar",
            "dollars",
            "usd",
            "euro",
            "euros",
            "eur",
            "yen",
            "jpy",
            "pound",
            "pounds",
            "gbp",
            "rupee",
            "rupees",
            "inr",
            "taka",
            "bdt",
            "yuan",
            "cny",
            "rmb",
            "franc",
            "francs",
            "won",
            "krw",
        )
    },
    {
        _stem(word)
        for word in (
            "english",
            "french",
            "spanish",
            "german",
            "chinese",
            "japanese",
            "hindi",
            "bengali",
            "arabic",
            "russian",
            "portuguese",
            "italian",
            "korean",
            "turkish",
            "urdu",
        )
    },
]

_GENERATIVE_MARKERS = {
    _stem(word)
    for word in (
        "write",
        "writing",
        "code",
        "coding",
        "function",
        "script",
        "program",
        "class",
        "method",
        "algorithm",
        "sql",
        "regex",
        "poem",
        "haiku",
        "story",
        "essay",
        "paper",
        "letter",
        "email",
        "draft",
        "compose",
        "implement",
        "refactor",
        "debug",
        "translate",
        "convert",
        "sort",
        "reverse",
        "summarize",
        "summary",
        "outline",
        "recipe",
        "article",
        "generate",
        "create",
    )
} | {
    "write",
    "writing",
    "code",
    "coding",
    "function",
    "script",
    "program",
    "sql",
    "regex",
    "poem",
    "haiku",
    "story",
    "essay",
    "paper",
    "draft",
    "translate",
    "convert",
    "sort",
    "reverse",
    "summarize",
    "summary",
    "article",
}

_POISON_PREFIXES = (
    "[llm error]",
    "error:",
    "traceback (most recent call last)",
    "the server model could not answer",
    "the chat failed:",
    "the node stopped answering:",
)


def _conflict_words(text: str) -> list[str]:
    raw = unicodedata.normalize("NFKC", text or "").lower()
    raw = raw.replace("'", "").replace("’", "")
    return re.findall(r"[a-z0-9]+", raw)


def _extract_numbers(text: str) -> set[str]:
    raw = unicodedata.normalize("NFKC", text or "").lower().replace(",", "")
    found: set[str] = set()
    for match in re.findall(r"\d+(?:\.\d+)?", raw):
        try:
            number = float(match)
            found.add(str(int(number)) if number.is_integer() else str(number))
        except ValueError:
            continue
    for word in re.findall(r"[a-z]+", raw.replace("'", "").replace("’", "")):
        if word in _NUMBER_WORDS:
            found.add(str(_NUMBER_WORDS[word]))
    return found


def _extract_entities(text: str) -> set[str]:
    found: set[str] = set()
    source = text or ""
    first_offset = len(source) - len(source.lstrip())
    for match in re.finditer(r"\b[A-Z][A-Za-z0-9_+.-]*\b", source):
        token = match.group(0).strip(".-")
        low = token.lower()
        if not low or low in _COMMON_CAPITALIZED:
            continue
        # A plain TitleCase first word is usually just sentence casing.
        if (
            match.start() == first_offset
            and re.fullmatch(r"[A-Z][a-z]+", token)
            and low not in _ENTITY_ALIASES
        ):
            continue
        low = _ENTITY_ALIASES.get(low, low)
        if len(low) >= 2:
            found.add(low)
    return found


def _is_generative_prompt(prompt: str) -> bool:
    normalized = normalize_text(prompt)
    words = normalized.split()
    if any(word in _GENERATIVE_MARKERS for word in words):
        return True
    return any(_stem(word) in _GENERATIVE_MARKERS for word in words)


def queries_conflict(query: str, cached_prompt: str) -> bool:
    """Return True when two prompts must not share an answer despite similarity.

    Catches negation flips, number/quantity changes, opposite intents, entity
    substitutions, and currency/language swaps that embedding similarity alone can
    score too highly.
    """
    q_words = _conflict_words(query)
    c_words = _conflict_words(cached_prompt)
    q_stems = {_stem(word) for word in q_words}
    c_stems = {_stem(word) for word in c_words}

    # Negation presence differs.
    if bool(set(q_words) & _NEGATION_WORDS) != bool(set(c_words) & _NEGATION_WORDS):
        return True

    # Any numeric quantity must match exactly (e.g. 1000 words vs 500 words).
    if _extract_numbers(query) != _extract_numbers(cached_prompt):
        return True

    # Opposite intent words / direction swaps.
    for left, right in _OPPOSITE_PAIRS:
        a, b = _stem(left), _stem(right)
        if a == b:
            continue
        if (a in q_stems and b in c_stems) or (b in q_stems and a in c_stems):
            return True

    # Proper-noun/entity swaps (France vs Germany, Ubuntu vs Linux mapped equal).
    q_entities = _extract_entities(query)
    c_entities = _extract_entities(cached_prompt)
    if q_entities and c_entities and q_entities != c_entities:
        return True

    # Currency or language swaps (lowercase as well as capitalized forms).
    for group in _CATEGORY_GROUPS:
        q_group = q_stems & group
        c_group = c_stems & group
        if q_group and c_group and q_group != c_group:
            return True

    return False


def _is_poisoned_response(response: str) -> bool:
    cleaned = (response or "").strip()
    if len(cleaned) < settings.semantic_cache_min_response_chars:
        return True
    lowered = cleaned.lower()
    return lowered.startswith(_POISON_PREFIXES)


def _prompt_threshold(prompt: str) -> float:
    if _is_generative_prompt(prompt):
        return settings.semantic_cache_generative_threshold
    return settings.semantic_cache_threshold


# ------------------------------------------------------------------ persistence helpers


def prompt_hash(normalized: str) -> str:
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()


def _freshness(row: WebChatSemanticCache, now: Any) -> float:
    if row.expires_at is None:
        return 1.0
    created = row.created_at or now
    total = (row.expires_at - created).total_seconds()
    if total <= 0:
        return 0.0
    remaining = (row.expires_at - now).total_seconds()
    return max(0.0, min(1.0, remaining / total))


def _row_payload(
    row: WebChatSemanticCache,
    score: float,
    *,
    freshness: float = 1.0,
    confidence: Optional[float] = None,
    path: str = "semantic",
    threshold: Optional[float] = None,
) -> dict[str, Any]:
    if confidence is None:
        confidence = 0.85 * score + 0.15 * freshness
    return {
        "id": row.id,
        "prompt": row.prompt,
        "response": row.response,
        "source": row.source,
        "model": row.model,
        "node_id": row.node_id,
        "similarity": round(float(score), 4),
        "freshness": round(float(freshness), 4),
        "confidence": round(float(confidence), 4),
        "threshold": threshold,
        "path": path,
        "embedding_model": row.embedding_model,
        "hit_count": int(row.hit_count or 0),
    }


def _active_filter(now: Any):
    return or_(
        WebChatSemanticCache.expires_at.is_(None),
        WebChatSemanticCache.expires_at > now,
    )


def lookup(prompt: str) -> Optional[dict[str, Any]]:
    if not settings.semantic_cache_enabled:
        return None
    if not is_cacheable_prompt(prompt):
        logger.debug("Semantic cache skip: prompt not cacheable")
        return None
    normalized = normalize_text(prompt)
    digest = prompt_hash(normalized)
    now = utcnow()

    # 1. Exact normalized match: zero semantic risk.
    with session_scope() as db:
        exact = db.execute(
            select(WebChatSemanticCache)
            .where(WebChatSemanticCache.prompt_hash == digest)
            .where(_active_filter(now))
        ).scalar_one_or_none()
        if exact is not None:
            freshness = _freshness(exact, now)
            exact.hit_count = int(exact.hit_count or 0) + 1
            exact.last_hit_at = now
            logger.info(
                "Semantic cache hit (path=exact, chars=%d)", len(exact.response or "")
            )
            return _row_payload(
                exact, 1.0, freshness=freshness, confidence=1.0, path="exact"
            )

    # 2. Semantic match against active entries from the same embedding model.
    model_name, model_dim = embedding_model_info()
    query_vector = embed_text(prompt)
    q = np.asarray(query_vector, dtype=np.float32)
    q_norm = float(np.linalg.norm(q)) or 1.0

    with session_scope() as db:
        candidates = db.execute(
            select(WebChatSemanticCache)
            .where(_active_filter(now))
            .where(WebChatSemanticCache.embedding_model == model_name)
            .order_by(
                WebChatSemanticCache.last_hit_at.desc().nulls_last(),
                WebChatSemanticCache.created_at.desc(),
            )
            .limit(settings.semantic_cache_max_candidates)
        ).scalars().all()
        if not candidates:
            return None

        rows: list[WebChatSemanticCache] = []
        vectors: list[list[float]] = []
        for row in candidates:
            vector = row.embedding
            if isinstance(vector, list) and len(vector) == model_dim:
                rows.append(row)
                vectors.append(vector)
        if not vectors:
            return None

        matrix = np.asarray(vectors, dtype=np.float32)
        norms = np.linalg.norm(matrix, axis=1)
        norms[norms == 0.0] = 1.0
        scores = (matrix @ q) / (norms * q_norm)
        order = np.argsort(-scores)

        for raw_index in order[:20]:
            index = int(raw_index)
            row = rows[index]
            score = float(scores[index])
            freshness = _freshness(row, now)
            base_threshold = max(_prompt_threshold(prompt), _prompt_threshold(row.prompt))
            effective_threshold = base_threshold + (
                1.0 - freshness
            ) * settings.semantic_cache_ttl_decay
            if score < effective_threshold:
                break
            if queries_conflict(prompt, row.prompt):
                logger.info(
                    "Semantic cache rejected conflicting match: %.3f | %r vs %r",
                    score,
                    prompt[:80],
                    row.prompt[:80],
                )
                continue
            confidence = 0.85 * score + 0.15 * freshness
            row.hit_count = int(row.hit_count or 0) + 1
            row.last_hit_at = now
            logger.info(
                "Semantic cache hit (path=semantic, similarity=%.3f, confidence=%.3f, model=%s, chars=%d)",
                score,
                confidence,
                model_name,
                len(row.response or ""),
            )
            return _row_payload(
                row,
                score,
                freshness=freshness,
                confidence=confidence,
                path="semantic",
                threshold=round(effective_threshold, 4),
            )

    logger.debug("Semantic cache miss for %r", prompt[:100])
    return None


def store(
    prompt: str,
    response: str,
    source: str = "server",
    model: str = "",
    node_id: str = "",
) -> Optional[str]:
    if not settings.semantic_cache_enabled:
        return None
    if not is_cacheable_prompt(prompt):
        return None
    cleaned = (response or "").strip()
    if _is_poisoned_response(cleaned):
        return None

    normalized = normalize_text(prompt)
    digest = prompt_hash(normalized)
    model_name, _dim = embedding_model_info()
    vector = embed_text(prompt)
    now = utcnow()
    expires_at = now + timedelta(days=settings.semantic_cache_ttl_days)
    fields = {
        "prompt": prompt.strip(),
        "normalized_prompt": normalized,
        "response": cleaned,
        "embedding": vector,
        "embedding_model": model_name,
        "source": source[:16] or "server",
        "model": (model or "")[:128],
        "node_id": (node_id or "")[:64],
        "expires_at": expires_at,
    }

    def _write() -> str:
        with session_scope() as db:
            db.query(WebChatSemanticCache).filter(
                WebChatSemanticCache.expires_at.is_not(None),
                WebChatSemanticCache.expires_at < now,
            ).delete(synchronize_session=False)
            row = db.execute(
                select(WebChatSemanticCache).where(
                    WebChatSemanticCache.prompt_hash == digest
                )
            ).scalar_one_or_none()
            if row is None:
                count = db.query(WebChatSemanticCache).count()
                overflow = count - settings.semantic_cache_max_entries + 1
                if overflow > 0:
                    stale_rows = db.execute(
                        select(WebChatSemanticCache)
                        .order_by(
                            WebChatSemanticCache.hit_count.asc(),
                            WebChatSemanticCache.created_at.asc(),
                        )
                        .limit(overflow)
                    ).scalars().all()
                    for stale in stale_rows:
                        db.delete(stale)
                row = WebChatSemanticCache(
                    id=str(uuid.uuid4()),
                    prompt_hash=digest,
                    hit_count=0,
                    **fields,
                )
                db.add(row)
                db.flush()
            else:
                for key, value in fields.items():
                    setattr(row, key, value)
            return row.id

    try:
        return _write()
    except IntegrityError:
        return _write()


def migrate_embeddings(limit: int = 500) -> int:
    """Re-embed existing rows when upgrading the embedding model."""
    model_name, model_dim = embedding_model_info()
    if model_name == LEXICAL_MODEL_ID:
        return 0
    changed = 0
    with session_scope() as db:
        rows = db.execute(select(WebChatSemanticCache)).scalars().all()
        for row in rows:
            if changed >= limit:
                break
            vector = row.embedding
            if (
                row.embedding_model == model_name
                and isinstance(vector, list)
                and len(vector) == model_dim
            ):
                continue
            row.embedding = embed_text(row.prompt)
            row.embedding_model = model_name
            changed += 1
    if changed:
        logger.info(
            "Migrated %d semantic cache rows to embedding model %s", changed, model_name
        )
    return changed


def prepare() -> dict[str, Any]:
    """Warm the embedder and migrate existing cache rows. Safe to call on startup."""
    info = warmup()
    info["migrated"] = migrate_embeddings()
    return info


def stats() -> dict[str, Any]:
    model_name, model_dim = embedding_model_info()
    with session_scope() as db:
        rows = db.execute(select(WebChatSemanticCache)).scalars().all()
        return {
            "entries": len(rows),
            "hits": sum(int(row.hit_count or 0) for row in rows),
            "enabled": settings.semantic_cache_enabled,
            "threshold": settings.semantic_cache_threshold,
            "generative_threshold": settings.semantic_cache_generative_threshold,
            "ttl_days": settings.semantic_cache_ttl_days,
            "embedding_model": model_name,
            "embedding_dims": model_dim,
            "rows_by_embedding_model": {
                model: sum(1 for row in rows if row.embedding_model == model)
                for model in {row.embedding_model for row in rows}
            },
        }


def _main() -> None:
    parser = argparse.ArgumentParser(description="RACoN web chat semantic cache")
    sub = parser.add_subparsers(dest="command", required=True)
    seed = sub.add_parser("seed", help="Store a prompt/response pair")
    seed.add_argument("prompt")
    seed.add_argument("response")
    seed.add_argument("--source", default="server")
    seed.add_argument("--model", default="")
    seed.add_argument("--node-id", default="")
    lookup_cmd = sub.add_parser("lookup", help="Look up a prompt")
    lookup_cmd.add_argument("prompt")
    sub.add_parser("stats", help="Show cache statistics")
    sub.add_parser("prepare", help="Warm embedder and migrate old rows")
    args = parser.parse_args()

    if args.command == "seed":
        row_id = store(args.prompt, args.response, args.source, args.model, args.node_id)
        print(json.dumps({"id": row_id, "stored": row_id is not None}))
    elif args.command == "lookup":
        print(json.dumps(lookup(args.prompt), indent=2))
    elif args.command == "prepare":
        print(json.dumps(prepare(), indent=2))
    else:
        print(json.dumps(stats(), indent=2))


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    _main()
