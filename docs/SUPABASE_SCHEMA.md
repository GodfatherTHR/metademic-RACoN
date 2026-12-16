# Supabase Schema Notes (Legacy / Optional Reference)

**Updated:** 2026-12-16

> **Current production storage is self-hosted PostgreSQL 16** (database `racon`) managed by
> the coordinator, not Supabase. The live schema currently has **22 user tables**: 15
> coordinator/orchestration/control tables and 7 `web_chat_*` tables (see
> [`../AGENTS.md`](../AGENTS.md) §5 and [`../db/README.md`](../db/README.md)).

`docs/supabase_schema.json` and this page preserve an earlier read-only Supabase
control-plane schema snapshot used by the optional `backend/racon/storage/supabase_adapter.py`
and `/api/v1/cloud/*` status/model metadata endpoints. Those endpoints are optional and
read-only; RACoN never writes DDL or data to Supabase.

## Current PostgreSQL table groups

- **Coordinator/control:** `nodes`, `node_capabilities`, `worker_sessions`, `api_keys`,
  `models`, `inference_tasks`, `task_transitions`, `scheduler_decisions`, `benchmark_runs`,
  `settings`, `audit_events`, `routing_events`, `orchestration_jobs`, `orchestration_tasks`,
  `orchestration_events`.
- **Web chat:** `web_chat_users`, `web_chat_sessions`, `web_chat_conversations`,
  `web_chat_messages`, `web_chat_semantic_cache`, `web_chat_web_cache`,
  `web_chat_user_memory`.

| Key current relation | Detail |
|---|---|
| `api_keys.user_id` | FK → `web_chat_users(id)` ON DELETE CASCADE; partial unique index `uq_api_keys_user_active` on active keys per user |
| `orchestration_tasks` | composite PK `(job_id, task_id)`; FK job_id → `orchestration_jobs(id)` cascade |
| `node_capabilities.node_id` | unique FK → `nodes(id)` cascade |
| `web_chat_conversations.user_id/session_id` | linked to users/sessions for history |
| `web_chat_messages.sources` | JSON nullable (web search citations) |

For DDL only, see `db/schema-postgres.sql`. Production data dumps contain sensitive chat/key
hashes and must never be committed. No Supabase credentials are included or required for
core RACoN/research.
