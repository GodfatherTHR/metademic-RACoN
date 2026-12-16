# Hugging Face Model Distribution (Current)

**Updated:** 2026-12-16 — app 1.5.3 / CLI 1.7.1
**Code:** `racon/models/huggingface.py`, `racon/models/manager.py`,
`backend/racon/api/routes_models.py`, `apps/cli/models.mjs`

## Sources

Built-in catalog includes verified GGUF artifacts from official publisher repos where
available (with mirrored repos where official GGUF is gated/split) and Ollama tags.
Entries carry display name, runtime, file URLs, size, SHA-256 when pinned, parameter/tier
metadata, and notes. Additional Hugging Face repo discovery supports listing GGUF files in
a repo (`GET /api/v1/models/hf/files?repo_id=&revision=`) and verified install
(`POST /api/v1/models/hf/install`).

## Download guarantees

- HTTPS only; repo ids validated; path traversal prevented; filenames sanitized.
- SHA-256 verified when catalog provides digest; mismatch rejects and removes partial file.
- Disk-space guards and atomic writes/resume; interrupted downloads cleaned/handled.
- Gated/private repos require server-side `HF_TOKEN`; `whoami` only reports configured
  status, never returns token. Token is never written to model metadata or exposed.
- GGUF header validated before install; installed models discovered by model manager.
- CLI `racon-cli models pull <id>` downloads directly from public HTTPS catalog files with
  progress/SHA verification and selects serving; `models serve` persists selection.

## Failure behavior

Unverified/failed downloads are not marked installed; download errors surface explicit
messages; pull status tracked in `_PULL_STATUS`/`/api/v1/models/pull/status`; CLI verifies
and fails with clear error. No model weights are stored in git/repo snapshots.

## Testing

`tests/test_huggingface.py`, `tests/test_model_manager.py`, `tests/test_model_catalog.py`,
CLI `models.test.mjs` (local HTTP server fixtures, no external network needed). Live Hub
verification scripts, if used, require network and optional `HF_TOKEN`; never commit tokens.
