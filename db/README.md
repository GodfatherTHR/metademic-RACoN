# Database Schema (Current)

**Updated:** 2026-12-16 — app 1.5.3
Production PostgreSQL 16 database: `racon`, 22 user tables.

`schema-postgres.sql` contains DDL only (no live data/key hashes/passwords/roles). The
application creates/migrates its own tables on startup; use this SQL only for inspection or
manual bootstrap:

```bash
docker exec -i racn-postgres psql -v ON_ERROR_STOP=1 -U racon -d racon \
  < db/schema-postgres.sql
```

## Current table groups

**Coordinator / orchestration / control (15):**
`nodes`, `node_capabilities`, `worker_sessions`, `api_keys`, `models`, `inference_tasks`,
`task_transitions`, `scheduler_decisions`, `benchmark_runs`, `settings`, `audit_events`,
`routing_events`, `orchestration_jobs`, `orchestration_tasks`, `orchestration_events`.

**Web chat (7):**
`web_chat_users`, `web_chat_sessions`, `web_chat_conversations`, `web_chat_messages`,
`web_chat_semantic_cache`, `web_chat_web_cache`, `web_chat_user_memory`.

## Important constraints / relations

- `api_keys.key_hash` unique SHA-256 digest; `api_keys.user_id` FK →
  `web_chat_users(id)` ON DELETE CASCADE; partial unique index `uq_api_keys_user_active`
  enforcing at most one active key per user (`WHERE user_id IS NOT NULL AND revoked_at IS
  NULL`).
- `orchestration_tasks` PK `(job_id, task_id)`, FK job → `orchestration_jobs` cascade.
- `node_capabilities.node_id` unique FK → `nodes(id)` cascade.
- `web_chat_messages.sources` JSON for search citations; `embedding` JSON for semantic cache.
- `routing_events`, `orchestration_events`, `audit_events` append-only operational history.
- `api_keys` may have a legacy derived JSON projection compatible with older gateway code;
  PostgreSQL table is authoritative.

## Notes

- No live credentials/data are in this repo. Never commit production dumps (they contain
  key hashes, chat/user data, routing history). Keep dumps encrypted; rotate keys after
  suspected exposure.
- Chat service uses its own migrations for `web_chat_*` tables and `api_keys.user_id`
  (adds FK/index if missing); coordinator uses `backend/racon/storage/models.py` +
  `init_db()` and explicit migrations.
- Local desktop/tests can use SQLite (isolated temp DB via `tests/conftest.py`); production
  server uses PostgreSQL via `DATABASE_URL`.
