"""Per-user PDF retrieval-augmented generation for the RACoN web chat.

Every signed-in user has a private knowledge base. Uploaded PDFs are parsed into
page-preserving text chunks, embedded locally with the same fastembed model used by
the semantic cache, and stored in PostgreSQL keyed by user_id. Retrieval always
filters by the authenticated user_id so one user's documents never enter another
user's prompt.

PDF parsing uses pypdf (imported lazily) and never stores the original binary; only
the extracted chunks, page numbers and embeddings are kept.
"""
from __future__ import annotations

import hashlib
import io
import logging
import re
import unicodedata
import uuid
from pathlib import Path
from typing import Any, Optional

from sqlalchemy import func, select

import semantic_cache
from config import settings
from db import WebChatRagChunk, WebChatRagDocument, session_scope, utcnow

logger = logging.getLogger("racon.chat.rag")


class RagError(ValueError):
    """A user-facing PDF/RAG validation error."""


def _clean_text(value: str) -> str:
    text = unicodedata.normalize("NFKC", str(value or ""))
    text = text.replace("\x00", " ")
    text = re.sub(r"[ \t\f\v]+", " ", text)
    text = re.sub(r"\n[ \t]+", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _split_text(text: str, size: int, overlap: int) -> list[str]:
    cleaned = _clean_text(text)
    if not cleaned:
        return []
    if len(cleaned) <= size:
        return [cleaned]
    chunks: list[str] = []
    start = 0
    length = len(cleaned)
    while start < length:
        end = min(length, start + size)
        if end < length:
            min_cut = start + max(int(size * 0.5), 1)
            cut = -1
            for separator in ("\n\n", "\n", ". ", "! ", "? ", "; ", " "):
                position = cleaned.rfind(separator, min_cut, end)
                if position != -1:
                    cut = position + len(separator)
                    break
            if cut > start:
                end = cut
        piece = cleaned[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= length:
            break
        if overlap > 0 and (end - start) > overlap:
            start = max(start + 1, end - overlap)
        else:
            start = end
    return chunks


def chunk_pages(
    pages: list[str],
    chunk_chars: Optional[int] = None,
    overlap_chars: Optional[int] = None,
) -> list[dict[str, Any]]:
    """Split extracted page texts into overlapping, page-numbered chunks."""
    size = max(200, int(chunk_chars or settings.rag_chunk_chars))
    overlap = max(
        0,
        min(
            int(
                settings.rag_chunk_overlap_chars
                if overlap_chars is None
                else overlap_chars
            ),
            size - 1,
        ),
    )
    chunks: list[dict[str, Any]] = []
    for page_number, page_text in enumerate(pages or [], start=1):
        for piece in _split_text(page_text, size, overlap):
            chunks.append(
                {
                    "chunk_index": len(chunks),
                    "page_start": page_number,
                    "page_end": page_number,
                    "content": piece,
                }
            )
    return chunks


def extract_pdf_pages(data: bytes, max_pages: Optional[int] = None) -> list[str]:
    """Extract text from each PDF page (1-based page numbers are list index + 1)."""
    if not data:
        raise RagError("The uploaded PDF is empty.")
    max_bytes = settings.rag_max_upload_mb * 1024 * 1024
    if len(data) > max_bytes:
        raise RagError(
            f"PDF is too large; maximum size is {settings.rag_max_upload_mb} MB."
        )
    if not data.lstrip()[:5].startswith(b"%PDF-"):
        raise RagError("Only valid PDF files are supported.")
    try:
        from pypdf import PdfReader
    except ImportError as exc:  # pragma: no cover - deployment installs pypdf
        raise RagError("PDF support is not installed on the server yet.") from exc

    try:
        reader = PdfReader(io.BytesIO(data))
        if getattr(reader, "is_encrypted", False):
            try:
                decrypted = reader.decrypt("")
            except Exception:
                decrypted = 0
            if not decrypted:
                raise RagError("Password-protected PDFs are not supported.")
        pages = list(reader.pages)
    except RagError:
        raise
    except Exception as exc:  # noqa: BLE001 - malformed uploads are user errors
        raise RagError(f"Could not read that PDF: {exc}") from exc

    limit = max(1, int(max_pages or settings.rag_max_pages))
    if len(pages) > limit:
        raise RagError(f"PDF has {len(pages)} pages; the maximum is {limit}.")

    texts: list[str] = []
    for page in pages:
        try:
            texts.append(_clean_text(page.extract_text() or ""))
        except Exception as exc:  # noqa: BLE001 - one bad page must not hide others
            logger.warning("Could not extract text from a PDF page: %s", exc)
            texts.append("")
    if not any(text.strip() for text in texts):
        raise RagError(
            "No extractable text found in this PDF. Scanned/image-only PDFs need OCR "
            "and are not supported yet."
        )
    return texts


def _document_to_dict(row: WebChatRagDocument) -> dict[str, Any]:
    return {
        "id": row.id,
        "filename": row.filename,
        "title": row.title or row.filename,
        "size_bytes": int(row.size_bytes or 0),
        "page_count": int(row.page_count or 0),
        "chunk_count": int(row.chunk_count or 0),
        "status": row.status or "ready",
        "error": row.error,
        "embedding_model": row.embedding_model or "",
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def _embed_chunks(chunks: list[dict[str, Any]]) -> tuple[list[list[float]], str]:
    model_name, _dims = semantic_cache.embedding_model_info()
    vectors: list[list[float]] = []
    for chunk in chunks:
        vector = semantic_cache.embed_text(str(chunk.get("content") or ""))
        if not isinstance(vector, list) or not vector:
            raise RagError("The embedding model returned an empty vector.")
        vectors.append(vector)
    return vectors, model_name


def ingest_pdf(
    user_id: str,
    filename: str,
    data: bytes,
    title: Optional[str] = None,
) -> dict[str, Any]:
    """Parse, chunk, embed and persist one PDF for a single user."""
    if not settings.rag_enabled:
        raise RagError("The PDF knowledge base is disabled on this server.")
    if not user_id:
        raise RagError("Sign in to upload PDFs.")
    original_name = Path(str(filename or "document.pdf")).name.strip()[:255] or "document.pdf"
    if not original_name.lower().endswith(".pdf"):
        raise RagError("Only PDF files (.pdf) are supported.")
    pages = extract_pdf_pages(data)
    chunks = chunk_pages(pages)
    if not chunks:
        raise RagError("No usable text chunks were found in this PDF.")
    if len(chunks) > settings.rag_max_chunks_per_document:
        raise RagError(
            f"PDF is too long to index ({len(chunks)} chunks; maximum is "
            f"{settings.rag_max_chunks_per_document})."
        )
    vectors, model_name = _embed_chunks(chunks)

    clean_title = " ".join(str(title or "").split()).strip()[:255]
    if not clean_title:
        clean_title = Path(original_name).stem[:255] or original_name
    digest = hashlib.sha256(data).hexdigest()
    now = utcnow()
    document_id = str(uuid.uuid4())
    with session_scope() as db:
        # Re-uploading the same PDF for the same user replaces the previous copy.
        existing = db.execute(
            select(WebChatRagDocument).where(
                WebChatRagDocument.user_id == user_id,
                WebChatRagDocument.sha256 == digest,
            )
        ).scalars().all()
        for old in existing:
            db.delete(old)
        row = WebChatRagDocument(
            id=document_id,
            user_id=user_id,
            filename=original_name,
            title=clean_title,
            size_bytes=len(data),
            page_count=len(pages),
            chunk_count=len(chunks),
            status="ready",
            error=None,
            sha256=digest,
            embedding_model=model_name,
            created_at=now,
            updated_at=now,
        )
        db.add(row)
        db.flush()
        for chunk, vector in zip(chunks, vectors):
            db.add(
                WebChatRagChunk(
                    id=str(uuid.uuid4()),
                    document_id=document_id,
                    user_id=user_id,
                    chunk_index=int(chunk["chunk_index"]),
                    page_start=chunk.get("page_start"),
                    page_end=chunk.get("page_end"),
                    content=str(chunk["content"]),
                    embedding=vector,
                    embedding_model=model_name,
                    created_at=now,
                )
            )
        db.flush()
        result = _document_to_dict(row)
    logger.info(
        "Indexed PDF %r for user %s: %d pages, %d chunks, model=%s",
        original_name,
        user_id,
        len(pages),
        len(chunks),
        model_name,
    )
    return result


def list_documents(user_id: str) -> list[dict[str, Any]]:
    if not user_id:
        return []
    with session_scope() as db:
        rows = db.execute(
            select(WebChatRagDocument)
            .where(WebChatRagDocument.user_id == user_id)
            .order_by(WebChatRagDocument.created_at.desc())
        ).scalars().all()
        return [_document_to_dict(row) for row in rows]


def delete_document(user_id: str, document_id: str) -> bool:
    if not user_id or not document_id:
        return False
    with session_scope() as db:
        row = db.get(WebChatRagDocument, document_id)
        if row is None or row.user_id != user_id:
            return False
        db.delete(row)
        return True


def user_stats(user_id: str) -> dict[str, Any]:
    if not user_id:
        return {"document_count": 0, "chunk_count": 0}
    with session_scope() as db:
        docs = db.execute(
            select(func.count()).select_from(WebChatRagDocument).where(
                WebChatRagDocument.user_id == user_id
            )
        ).scalar_one()
        chunks = db.execute(
            select(func.count()).select_from(WebChatRagChunk).where(
                WebChatRagChunk.user_id == user_id
            )
        ).scalar_one()
    return {"document_count": int(docs or 0), "chunk_count": int(chunks or 0)}


def retrieve(
    user_id: str,
    query: str,
    *,
    top_k: Optional[int] = None,
    min_score: Optional[float] = None,
) -> list[dict[str, Any]]:
    """Return the most relevant chunks from *this user's* ready documents only."""
    if not settings.rag_enabled or not user_id:
        return []
    cleaned_query = str(query or "").strip()
    if not cleaned_query:
        return []
    limit = max(1, min(20, int(top_k or settings.rag_top_k)))
    threshold = settings.rag_min_score if min_score is None else float(min_score)
    query_vector = semantic_cache.embed_text(cleaned_query)
    model_name, _dims = semantic_cache.embedding_model_info()

    with session_scope() as db:
        rows = db.execute(
            select(WebChatRagChunk, WebChatRagDocument)
            .join(
                WebChatRagDocument,
                WebChatRagChunk.document_id == WebChatRagDocument.id,
            )
            .where(
                WebChatRagChunk.user_id == user_id,
                WebChatRagDocument.user_id == user_id,
                WebChatRagDocument.status == "ready",
            )
        ).all()

    scored: list[dict[str, Any]] = []
    for chunk, document in rows:
        if chunk.embedding_model and chunk.embedding_model != model_name:
            continue
        embedding = chunk.embedding
        if not isinstance(embedding, list) or not embedding:
            continue
        score = float(semantic_cache.similarity(query_vector, embedding))
        if score < threshold:
            continue
        scored.append(
            {
                "chunk_id": chunk.id,
                "document_id": document.id,
                "title": document.title or document.filename,
                "filename": document.filename,
                "page_start": chunk.page_start,
                "page_end": chunk.page_end,
                "content": chunk.content,
                "score": score,
            }
        )
    scored.sort(key=lambda item: (-item["score"], item["document_id"], item.get("page_start") or 0))
    return scored[:limit]


def format_rag_context(
    hits: list[dict[str, Any]],
    max_chars: Optional[int] = None,
) -> tuple[str, list[dict[str, Any]]]:
    """Build prompt context + UI citation metadata with matching [n] numbers."""
    budget = max(500, int(max_chars or settings.rag_max_context_chars))
    blocks: list[str] = []
    sources: list[dict[str, Any]] = []
    used = 0
    for hit in hits or []:
        index = len(sources) + 1
        title = str(hit.get("title") or hit.get("filename") or "Document").strip()
        filename = str(hit.get("filename") or "").strip()
        start = hit.get("page_start")
        end = hit.get("page_end") or start
        if start and end and start != end:
            page_label = f"pages {start}-{end}"
        elif start:
            page_label = f"page {start}"
        else:
            page_label = "page unknown"
        header = f"[{index}] {title} — {filename} ({page_label})"
        content = str(hit.get("content") or "").strip()
        remaining = budget - used - len(header) - 4
        if remaining < 160:
            break
        if len(content) > remaining:
            content = content[: max(0, remaining - 1)].rstrip() + "…"
        block = f"{header}\n{content}"
        blocks.append(block)
        used += len(block) + 2
        sources.append(
            {
                "type": "rag",
                "index": index,
                "document_id": hit.get("document_id") or "",
                "title": title,
                "filename": filename,
                "page_start": start,
                "page_end": end,
                "page": page_label,
                "snippet": content[:420],
                "score": round(float(hit.get("score") or 0.0), 4),
            }
        )
    if not blocks:
        return "", []
    return "\n\n".join(blocks), sources


def context_for_query(
    user_id: str,
    query: str,
    mode: str = "auto",
) -> tuple[str, list[dict[str, Any]], bool]:
    """Return (context, sources, used) for the chat/RAG pipeline."""
    normalized_mode = str(mode or "auto").strip().lower()
    if normalized_mode == "off":
        return "", [], False
    if not settings.rag_enabled or not user_id:
        return "", [], False
    threshold = settings.rag_min_score if normalized_mode == "auto" else 0.0
    hits = retrieve(user_id, query, min_score=threshold)
    if not hits:
        return "", [], False
    context, sources = format_rag_context(hits)
    if not context or not sources:
        return "", [], False
    return context, sources, True


def _self_check() -> None:  # pragma: no cover - small manual diagnostic
    pages = ["Alpha beta gamma. " * 80, "Delta epsilon zeta."]
    chunks = chunk_pages(pages, chunk_chars=300, overlap_chars=40)
    sample = [
        {
            "document_id": "doc-1",
            "title": "Sample",
            "filename": "sample.pdf",
            "page_start": 1,
            "page_end": 1,
            "content": "Alpha beta gamma.",
            "score": 0.9,
        }
    ]
    context, sources = format_rag_context(sample)
    print({"chunks": len(chunks), "context": context, "sources": sources})


if __name__ == "__main__":  # pragma: no cover
    _self_check()
