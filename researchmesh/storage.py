"""SQLite persistence and the task lifecycle for ResearchMesh.

A single SQLite file is the source of truth for API keys, providers, jobs, tasks, logs,
artifacts, credits and the audit trail. Every mutation that spans tables runs inside a
``BEGIN IMMEDIATE`` transaction so two workers can never claim the same task.
"""
from __future__ import annotations

import hashlib
import json
import secrets
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from researchmesh.pricing import split_cost, task_cost
from researchmesh.protocol import JobSpec
from researchmesh.scheduler import check_fit, task_order_key

TERMINAL_JOB_STATES = {"completed", "partial", "failed", "cancelled"}
TERMINAL_TASK_STATES = {"completed", "failed", "cancelled"}
LEASE_RENEW_SECONDS = 120.0

SCHEMA = """
CREATE TABLE IF NOT EXISTS api_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prefix TEXT NOT NULL,
    digest TEXT NOT NULL UNIQUE,
    scopes TEXT NOT NULL,
    credit_balance REAL NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    last_used REAL,
    revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    public_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    enrolled_at REAL NOT NULL,
    last_heartbeat REAL,
    cpu_util_pct REAL,
    cpu_name TEXT NOT NULL DEFAULT '',
    cpu_cores REAL NOT NULL DEFAULT 1,
    ram_total_mb REAL NOT NULL DEFAULT 0,
    ram_available_mb REAL NOT NULL DEFAULT 0,
    gpu_name TEXT NOT NULL DEFAULT '',
    gpu_count INTEGER NOT NULL DEFAULT 0,
    gpu_vram_mb REAL NOT NULL DEFAULT 0,
    gpu_util_pct REAL,
    os_name TEXT NOT NULL DEFAULT '',
    docker_version TEXT NOT NULL DEFAULT '',
    docker_available INTEGER NOT NULL DEFAULT 0,
    gpu_docker INTEGER NOT NULL DEFAULT 0,
    disk_free_mb REAL NOT NULL DEFAULT 0,
    allow_network INTEGER NOT NULL DEFAULT 1,
    max_concurrent_tasks INTEGER NOT NULL DEFAULT 1,
    capabilities TEXT NOT NULL DEFAULT '{}',
    active_task_id TEXT,
    tasks_completed INTEGER NOT NULL DEFAULT 0,
    tasks_failed INTEGER NOT NULL DEFAULT 0,
    credits_earned REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    api_key_id TEXT NOT NULL REFERENCES api_keys(id),
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'queued',
    priority INTEGER NOT NULL DEFAULT 0,
    spec TEXT NOT NULL,
    created_at REAL NOT NULL,
    started_at REAL,
    finished_at REAL,
    error TEXT,
    max_credits REAL NOT NULL,
    credits_spent REAL NOT NULL DEFAULT 0,
    total_tasks INTEGER NOT NULL,
    completed_tasks INTEGER NOT NULL DEFAULT 0,
    failed_tasks INTEGER NOT NULL DEFAULT 0,
    cancel_requested INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    depends_on TEXT NOT NULL DEFAULT '[]',
    image TEXT NOT NULL,
    command TEXT NOT NULL DEFAULT '[]',
    env TEXT NOT NULL DEFAULT '{}',
    resources TEXT NOT NULL DEFAULT '{}',
    timeout_s REAL NOT NULL DEFAULT 3600,
    max_attempts INTEGER NOT NULL DEFAULT 1,
    retry_on_failure INTEGER NOT NULL DEFAULT 0,
    inputs TEXT NOT NULL DEFAULT '[]',
    output_path TEXT NOT NULL DEFAULT 'output',
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    node_id TEXT REFERENCES nodes(id),
    lease_expires_at REAL,
    server_started_at REAL,
    server_finished_at REAL,
    exit_code INTEGER,
    error TEXT,
    output_artifact_id TEXT,
    metrics TEXT NOT NULL DEFAULT '{}',
    log_bytes INTEGER NOT NULL DEFAULT 0,
    log_seq_base INTEGER NOT NULL DEFAULT 0,
    logs_truncated INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS task_logs (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    stream TEXT NOT NULL,
    chunk TEXT NOT NULL,
    ts REAL NOT NULL,
    PRIMARY KEY (task_id, seq)
);

CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    task_id TEXT REFERENCES tasks(id),
    job_id TEXT REFERENCES jobs(id),
    owner_key_id TEXT REFERENCES api_keys(id),
    name TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    path TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'input',
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    amount REAL NOT NULL,
    api_key_id TEXT,
    node_id TEXT,
    job_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    job_id TEXT,
    task_id TEXT,
    node_id TEXT,
    created_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_job ON tasks(job_id);
CREATE INDEX IF NOT EXISTS idx_tasks_node ON tasks(node_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_key ON jobs(api_key_id);
CREATE INDEX IF NOT EXISTS idx_artifacts_job ON artifacts(job_id);
CREATE INDEX IF NOT EXISTS idx_ledger_node ON ledger(node_id);
CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status);
"""


def _now() -> float:
    return time.time()


def _id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(8)}"


def _dumps(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _loads(value: str | None, default: Any) -> Any:
    if not value:
        return default
    try:
        return json.loads(value)
    except (json.JSONDecodeError, TypeError):
        return default


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def node_id_for_public_key(public_key_hex: str) -> str:
    return "node-" + hashlib.sha256(public_key_hex.encode("utf-8")).hexdigest()[:12]


class Store:
    def __init__(self, db_path: Path, artifacts_dir: Path) -> None:
        self.db_path = Path(db_path)
        self.artifacts_dir = Path(artifacts_dir)

    def initialize(self) -> None:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.artifacts_dir.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(SCHEMA)
            columns = {
                row["name"] for row in conn.execute("PRAGMA table_info(tasks)").fetchall()
            }
            if "log_seq_base" not in columns:
                conn.execute(
                    "ALTER TABLE tasks ADD COLUMN log_seq_base INTEGER NOT NULL DEFAULT 0"
                )
            conn.execute("PRAGMA user_version = 2")

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(self.db_path, timeout=30.0, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA busy_timeout = 30000")
        try:
            yield conn
        finally:
            conn.close()

    @contextmanager
    def _tx(self) -> Iterator[sqlite3.Connection]:
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                yield conn
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    # ------------------------------------------------------------------ API keys

    def count_admin_keys(self) -> int:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS n FROM api_keys WHERE revoked = 0 AND scopes LIKE '%admin%'"
            ).fetchone()
        return int(row["n"])

    def create_api_key(
        self, name: str, scopes: list[str], credits: float = 0.0
    ) -> tuple[dict[str, Any], str]:
        key_id = _id("key")
        token = "rm_" + secrets.token_urlsafe(32)
        now = _now()
        with self._tx() as conn:
            conn.execute(
                """
                INSERT INTO api_keys (id, name, prefix, digest, scopes, credit_balance,
                                      created_at, revoked)
                VALUES (?, ?, ?, ?, ?, ?, ?, 0)
                """,
                (
                    key_id,
                    name,
                    token[:10],
                    hash_token(token),
                    _dumps(sorted(set(scopes))),
                    round(float(credits), 4),
                    now,
                ),
            )
            if credits > 0:
                conn.execute(
                    "INSERT INTO ledger (kind, amount, api_key_id, note, created_at) "
                    "VALUES ('grant', ?, ?, ?, ?)",
                    (round(float(credits), 4), key_id, "initial key grant", now),
                )
            self._event(conn, "key_created", f"API key {name} created", api_key_id=None)
        key = self.get_api_key(key_id)
        assert key is not None
        return key, token

    def get_api_key(self, key_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM api_keys WHERE id = ?", (key_id,)).fetchone()
        return self._decode_key(row) if row else None

    def find_api_key_by_token(self, token: str) -> dict[str, Any] | None:
        digest = hash_token(token)
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM api_keys WHERE digest = ?", (digest,)).fetchone()
        return self._decode_key(row) if row else None

    def list_api_keys(self) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM api_keys ORDER BY created_at DESC").fetchall()
        return [self._decode_key(row) for row in rows]

    def revoke_api_key(self, key_id: str) -> bool:
        with self._tx() as conn:
            result = conn.execute(
                "UPDATE api_keys SET revoked = 1 WHERE id = ? AND revoked = 0", (key_id,)
            )
            if result.rowcount:
                self._event(conn, "key_revoked", f"API key {key_id} revoked")
        return bool(result.rowcount)

    def touch_api_key(self, key_id: str) -> None:
        with self._connect() as conn:
            conn.execute("UPDATE api_keys SET last_used = ? WHERE id = ?", (_now(), key_id))

    def grant_credits(self, key_id: str, amount: float, note: str = "") -> dict[str, Any] | None:
        with self._tx() as conn:
            row = conn.execute(
                "SELECT credit_balance FROM api_keys WHERE id = ? AND revoked = 0", (key_id,)
            ).fetchone()
            if not row:
                return None
            new_balance = round(float(row["credit_balance"]) + float(amount), 4)
            conn.execute(
                "UPDATE api_keys SET credit_balance = ? WHERE id = ?", (new_balance, key_id)
            )
            conn.execute(
                "INSERT INTO ledger (kind, amount, api_key_id, note, created_at) "
                "VALUES ('grant', ?, ?, ?, ?)",
                (round(float(amount), 4), key_id, note or "credit grant", _now()),
            )
            self._event(conn, "credits_granted", f"{amount:.4f} credits granted to {key_id}")
        return self.get_api_key(key_id)

    def _decode_key(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        data["scopes"] = _loads(data["scopes"], [])
        data["revoked"] = bool(data["revoked"])
        data.pop("digest", None)
        return data

    # --------------------------------------------------------------------- nodes

    def enroll_node(
        self,
        *,
        public_key_hex: str,
        name: str,
        capabilities: dict[str, Any],
        allow_network: bool,
        max_concurrent_tasks: int,
        auto_approve: bool,
        token: str,
    ) -> dict[str, Any] | None:
        node_id = node_id_for_public_key(public_key_hex)
        now = _now()
        token_hash = hash_token(token)
        with self._tx() as conn:
            existing = conn.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
            if existing and existing["status"] == "revoked":
                return None
            status = "approved" if auto_approve else "pending"
            if existing and existing["status"] == "approved":
                status = "approved"
            conn.execute(
                """
                INSERT INTO nodes (id, name, token_hash, public_key, status, enrolled_at,
                    cpu_name, cpu_cores, ram_total_mb, ram_available_mb, gpu_name, gpu_count,
                    gpu_vram_mb, gpu_util_pct, os_name, docker_version, docker_available,
                    gpu_docker, disk_free_mb, allow_network, max_concurrent_tasks, capabilities)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    token_hash = excluded.token_hash,
                    public_key = excluded.public_key,
                    status = excluded.status,
                    cpu_name = excluded.cpu_name,
                    cpu_cores = excluded.cpu_cores,
                    ram_total_mb = excluded.ram_total_mb,
                    ram_available_mb = excluded.ram_available_mb,
                    gpu_name = excluded.gpu_name,
                    gpu_count = excluded.gpu_count,
                    gpu_vram_mb = excluded.gpu_vram_mb,
                    gpu_util_pct = excluded.gpu_util_pct,
                    os_name = excluded.os_name,
                    docker_version = excluded.docker_version,
                    docker_available = excluded.docker_available,
                    gpu_docker = excluded.gpu_docker,
                    disk_free_mb = excluded.disk_free_mb,
                    allow_network = excluded.allow_network,
                    max_concurrent_tasks = excluded.max_concurrent_tasks,
                    capabilities = excluded.capabilities
                """,
                (
                    node_id,
                    name,
                    token_hash,
                    public_key_hex,
                    status,
                    now,
                    str(capabilities.get("cpu_name", ""))[:256],
                    float(capabilities.get("cpu_cores", 1) or 1),
                    float(capabilities.get("ram_total_mb", 0) or 0),
                    float(capabilities.get("ram_available_mb", 0) or 0),
                    str(capabilities.get("gpu_name", ""))[:256],
                    int(capabilities.get("gpu_count", 0) or 0),
                    float(capabilities.get("gpu_vram_mb", 0) or 0),
                    capabilities.get("gpu_util_pct"),
                    str(capabilities.get("os_name", ""))[:256],
                    str(capabilities.get("docker_version", ""))[:64],
                    1 if capabilities.get("docker_available") else 0,
                    1 if capabilities.get("gpu_docker") else 0,
                    float(capabilities.get("disk_free_mb", 0) or 0),
                    1 if allow_network else 0,
                    int(max_concurrent_tasks),
                    _dumps(capabilities),
                ),
            )
            self._event(
                conn,
                "node_enrolled",
                f"{name} ({node_id}) enrolled as {status}",
                node_id=node_id,
            )
        return self.get_node(node_id)

    def get_node(self, node_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
        return self._decode_node(row) if row else None

    def get_node_by_token(self, token: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM nodes WHERE token_hash = ?", (hash_token(token),)
            ).fetchone()
        return self._decode_node(row) if row else None

    def list_nodes(self, include_pending: bool = True) -> list[dict[str, Any]]:
        query = "SELECT * FROM nodes"
        params: tuple[Any, ...] = ()
        if not include_pending:
            query += " WHERE status = 'approved'"
        query += " ORDER BY enrolled_at DESC"
        with self._connect() as conn:
            rows = conn.execute(query, params).fetchall()
        return [self._decode_node(row) for row in rows]

    def set_node_status(self, node_id: str, status: str) -> dict[str, Any] | None:
        with self._tx() as conn:
            result = conn.execute(
                "UPDATE nodes SET status = ? WHERE id = ?", (status, node_id)
            )
            if result.rowcount:
                self._event(
                    conn, "node_status", f"{node_id} is now {status}", node_id=node_id
                )
        return self.get_node(node_id) if result.rowcount else None

    def record_heartbeat(
        self,
        node_id: str,
        *,
        cpu_util_pct: float,
        ram_available_mb: float,
        gpu_util_pct: float | None,
        active_task_id: str | None,
        now: float,
    ) -> dict[str, Any]:
        with self._tx() as conn:
            node = conn.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
            if not node:
                return {"status": "unknown", "cancel_tasks": []}
            if node["status"] == "revoked":
                return {"status": "revoked", "cancel_tasks": []}
            conn.execute(
                """
                UPDATE nodes SET last_heartbeat = ?, cpu_util_pct = ?, ram_available_mb = ?,
                    gpu_util_pct = ?, active_task_id = ?
                WHERE id = ?
                """,
                (
                    now,
                    cpu_util_pct,
                    ram_available_mb,
                    gpu_util_pct,
                    active_task_id,
                    node_id,
                ),
            )
            if active_task_id:
                conn.execute(
                    "UPDATE tasks SET lease_expires_at = ? "
                    "WHERE id = ? AND node_id = ? AND status = 'running'",
                    (now + LEASE_RENEW_SECONDS, active_task_id, node_id),
                )
            cancellable = conn.execute(
                """
                SELECT t.id FROM tasks t JOIN jobs j ON j.id = t.job_id
                WHERE t.node_id = ? AND t.status = 'running' AND j.cancel_requested = 1
                """,
                (node_id,),
            ).fetchall()
        return {
            "status": "ok",
            "cancel_tasks": [row["id"] for row in cancellable],
        }

    def _decode_node(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        for key in ("docker_available", "gpu_docker", "allow_network"):
            data[key] = bool(data[key])
        data["capabilities"] = _loads(data["capabilities"], {})
        data["credits_earned"] = round(float(data["credits_earned"]), 4)
        data.pop("token_hash", None)
        return data

    # ---------------------------------------------------------------------- jobs

    def create_job(
        self, spec: JobSpec, api_key_id: str, now: float | None = None
    ) -> dict[str, Any]:
        now = now or _now()
        job_id = _id("job")
        with self._tx() as conn:
            key = conn.execute(
                "SELECT credit_balance FROM api_keys WHERE id = ? AND revoked = 0",
                (api_key_id,),
            ).fetchone()
            if not key:
                raise ValueError("api key not found")
            balance = float(key["credit_balance"])
            if balance + 1e-9 < spec.max_credits:
                raise ValueError("insufficient credits for the job budget")
            task_ids = {task.name: _id("task") for task in spec.tasks}
            ordered = spec._topological_order()
            conn.execute(
                """
                INSERT INTO jobs (id, api_key_id, name, description, status, priority, spec,
                    created_at, max_credits, total_tasks)
                VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
                """,
                (
                    job_id,
                    api_key_id,
                    spec.name,
                    spec.description,
                    spec.priority,
                    _dumps(spec.model_dump(mode="json")),
                    now,
                    round(float(spec.max_credits), 4),
                    len(spec.tasks),
                ),
            )
            for task in ordered:
                conn.execute(
                    """
                    INSERT INTO tasks (id, job_id, name, depends_on, image, command, env,
                        resources, timeout_s, max_attempts, retry_on_failure, inputs,
                        output_path, status, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)
                    """,
                    (
                        task_ids[task.name],
                        job_id,
                        task.name,
                        _dumps([task_ids[dep] for dep in task.depends_on]),
                        task.image,
                        _dumps(task.command),
                        _dumps(task.env),
                        _dumps(task.resources.model_dump(mode="json")),
                        float(task.timeout_s),
                        int(task.max_attempts),
                        1 if task.retry_on_failure else 0,
                        _dumps(task.inputs),
                        task.output_path,
                        now,
                        now,
                    ),
                )
            conn.execute(
                "UPDATE api_keys SET credit_balance = credit_balance - ? WHERE id = ?",
                (round(float(spec.max_credits), 4), api_key_id),
            )
            conn.execute(
                "INSERT INTO ledger (kind, amount, api_key_id, job_id, note, created_at) "
                "VALUES ('escrow', ?, ?, ?, ?, ?)",
                (
                    -round(float(spec.max_credits), 4),
                    api_key_id,
                    job_id,
                    "job budget escrowed",
                    now,
                ),
            )
            self._event(
                conn, "job_submitted", f"Job {spec.name} submitted", job_id=job_id
            )
        job = self.get_job(job_id)
        assert job is not None
        return job

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
            if not row:
                return None
            task_rows = conn.execute(
                "SELECT * FROM tasks WHERE job_id = ? ORDER BY created_at, name", (job_id,)
            ).fetchall()
            artifact_rows = conn.execute(
                "SELECT * FROM artifacts WHERE job_id = ? AND kind = 'output' "
                "ORDER BY created_at",
                (job_id,),
            ).fetchall()
        job = self._decode_job(row)
        job["tasks"] = [self._decode_task(task) for task in task_rows]
        job["artifacts"] = [self._decode_artifact(item) for item in artifact_rows]
        return job

    def list_jobs(
        self,
        *,
        api_key_id: str | None = None,
        status: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        if api_key_id:
            clauses.append("api_key_id = ?")
            params.append(api_key_id)
        if status:
            clauses.append("status = ?")
            params.append(status)
        where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        params.append(max(1, min(limit, 200)))
        with self._connect() as conn:
            rows = conn.execute(
                f"SELECT * FROM jobs{where} ORDER BY created_at DESC LIMIT ?",
                tuple(params),
            ).fetchall()
        return [self._decode_job(row) for row in rows]

    def request_cancel(self, job_id: str, now: float | None = None) -> dict[str, Any] | None:
        now = now or _now()
        with self._tx() as conn:
            job = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
            if not job:
                return None
            if job["status"] in TERMINAL_JOB_STATES:
                return self.get_job(job_id)
            conn.execute("UPDATE jobs SET cancel_requested = 1 WHERE id = ?", (job_id,))
            conn.execute(
                """
                UPDATE tasks SET status = 'cancelled', error = 'cancelled by operator',
                    server_finished_at = ?, updated_at = ?
                WHERE job_id = ? AND status = 'queued'
                """,
                (now, now, job_id),
            )
            self._event(conn, "job_cancelled", "Cancellation requested", job_id=job_id)
            self._advance_job(conn, job_id, now)
        return self.get_job(job_id)

    def cancel_over_budget_jobs(self, now: float | None = None) -> int:
        now = now or _now()
        with self._tx() as conn:
            rows = conn.execute(
                """
                SELECT id FROM jobs
                WHERE status IN ('queued', 'running')
                  AND credits_spent + 0.00005 >= max_credits
                """
            ).fetchall()
            for row in rows:
                conn.execute("UPDATE jobs SET cancel_requested = 1 WHERE id = ?", (row["id"],))
                conn.execute(
                    """
                    UPDATE tasks SET status = 'cancelled', error = 'job budget exhausted',
                        server_finished_at = ?, updated_at = ?
                    WHERE job_id = ? AND status = 'queued'
                    """,
                    (now, now, row["id"]),
                )
                self._event(
                    conn, "job_budget", "Job budget exhausted", job_id=row["id"]
                )
                self._advance_job(conn, row["id"], now)
        return len(rows)

    def _decode_job(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        data["cancel_requested"] = bool(data["cancel_requested"])
        data["credits_spent"] = round(float(data["credits_spent"]), 4)
        data["max_credits"] = round(float(data["max_credits"]), 4)
        data["budget_remaining"] = round(
            max(0.0, data["max_credits"] - data["credits_spent"]), 4
        )
        data.pop("spec", None)
        return data

    def _decode_task(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        for field, default in (
            ("depends_on", []),
            ("command", []),
            ("env", {}),
            ("resources", {}),
            ("inputs", []),
            ("metrics", {}),
        ):
            data[field] = _loads(data[field], default)
        for field in ("retry_on_failure", "logs_truncated"):
            data[field] = bool(data[field])
        return data

    def _decode_artifact(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        data.pop("path", None)
        return data

    def _event(
        self,
        conn: sqlite3.Connection,
        kind: str,
        message: str,
        *,
        job_id: str | None = None,
        task_id: str | None = None,
        node_id: str | None = None,
        api_key_id: str | None = None,
    ) -> None:
        conn.execute(
            "INSERT INTO events (kind, message, job_id, task_id, node_id, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            (kind, message, job_id, task_id, node_id, _now()),
        )

    # --------------------------------------------------------------------- tasks

    def claim_task(
        self,
        node_id: str,
        now: float | None = None,
        heartbeat_timeout_s: int = 45,
    ) -> dict[str, Any] | None:
        now = now or _now()
        with self._tx() as conn:
            node_row = conn.execute("SELECT * FROM nodes WHERE id = ?", (node_id,)).fetchone()
            if not node_row:
                return None
            node = self._decode_node(node_row)
            running = conn.execute(
                "SELECT resources FROM tasks WHERE node_id = ? AND status = 'running'",
                (node_id,),
            ).fetchall()
            if len(running) >= int(node.get("max_concurrent_tasks", 1)):
                return None
            reserved = {"cpu_cores": 0.0, "ram_mb": 0.0, "gpu_count": 0}
            for row in running:
                resources = _loads(row["resources"], {})
                reserved["cpu_cores"] += float(resources.get("cpu_cores", 0) or 0)
                reserved["ram_mb"] += float(resources.get("ram_mb", 0) or 0)
                reserved["gpu_count"] += int(resources.get("gpu_count", 0) or 0)

            rows = conn.execute(
                """
                SELECT t.*, j.priority AS job_priority, j.max_credits, j.credits_spent,
                       j.status AS job_status, j.cancel_requested, j.name AS job_name
                FROM tasks t JOIN jobs j ON j.id = t.job_id
                WHERE t.status = 'queued' AND j.cancel_requested = 0
                  AND j.status IN ('queued', 'running')
                ORDER BY j.priority DESC, t.created_at ASC
                """
            ).fetchall()

            for row in rows:
                task = self._decode_task(row)
                deps = task["depends_on"]
                if deps:
                    placeholders = ",".join("?" for _ in deps)
                    pending = conn.execute(
                        f"SELECT COUNT(*) AS n FROM tasks WHERE id IN ({placeholders}) "
                        "AND status != 'completed'",
                        tuple(deps),
                    ).fetchone()
                    if pending["n"]:
                        continue
                if float(row["credits_spent"]) >= float(row["max_credits"]):
                    continue
                fits, _reason = check_fit(task, node, reserved, now, heartbeat_timeout_s)
                if not fits:
                    continue

                lease = now + float(task["timeout_s"]) + max(120.0, 30.0)
                conn.execute(
                    """
                    UPDATE tasks SET status = 'running', node_id = ?, attempts = attempts + 1,
                        lease_expires_at = ?, server_started_at = ?, updated_at = ?,
                        error = NULL, exit_code = NULL
                    WHERE id = ? AND status = 'queued'
                    """,
                    (node_id, lease, now, now, task["id"]),
                )
                conn.execute(
                    "UPDATE jobs SET status = 'running', started_at = COALESCE(started_at, ?) "
                    "WHERE id = ?",
                    (now, task["job_id"]),
                )
                input_ids = list(task["inputs"])
                if deps:
                    placeholders = ",".join("?" for _ in deps)
                    upstream = conn.execute(
                        f"SELECT id FROM artifacts WHERE task_id IN ({placeholders}) "
                        "AND kind = 'output' ORDER BY created_at",
                        tuple(deps),
                    ).fetchall()
                    for artifact in upstream:
                        if artifact["id"] not in input_ids:
                            input_ids.append(artifact["id"])
                conn.execute(
                    "UPDATE tasks SET inputs = ? WHERE id = ?",
                    (_dumps(input_ids), task["id"]),
                )
                inputs: list[dict[str, Any]] = []
                if input_ids:
                    placeholders = ",".join("?" for _ in input_ids)
                    artifact_rows = conn.execute(
                        f"SELECT * FROM artifacts WHERE id IN ({placeholders})",
                        tuple(input_ids),
                    ).fetchall()
                    inputs = [
                        {
                            "id": item["id"],
                            "name": item["name"],
                            "sha256": item["sha256"],
                            "size_bytes": item["size_bytes"],
                        }
                        for item in artifact_rows
                    ]
                self._event(
                    conn,
                    "task_claimed",
                    f"{node_id} claimed {task['name']}",
                    job_id=task["job_id"],
                    task_id=task["id"],
                    node_id=node_id,
                )
                assignment = {
                    "task_id": task["id"],
                    "job_id": task["job_id"],
                    "job_name": row["job_name"],
                    "task_name": task["name"],
                    "image": task["image"],
                    "command": task["command"],
                    "env": task["env"],
                    "resources": task["resources"],
                    "timeout_s": task["timeout_s"],
                    "attempt": int(task["attempts"]) + 1,
                    "max_attempts": task["max_attempts"],
                    "inputs": inputs,
                    "output_path": task["output_path"],
                    "lease_expires_at": lease,
                }
                return assignment
        return None

    def get_task(self, task_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute(
                """
                SELECT t.*, j.api_key_id, j.name AS job_name, j.cancel_requested,
                       j.max_credits, j.credits_spent
                FROM tasks t JOIN jobs j ON j.id = t.job_id WHERE t.id = ?
                """,
                (task_id,),
            ).fetchone()
        if not row:
            return None
        data = self._decode_task(row)
        data["cancel_requested"] = bool(data["cancel_requested"])
        return data

    def append_logs(
        self, task_id: str, node_id: str, chunks: list[Any], max_bytes: int
    ) -> dict[str, Any]:
        now = _now()
        with self._tx() as conn:
            task = conn.execute(
                "SELECT id, node_id, status, log_bytes, log_seq_base, logs_truncated "
                "FROM tasks WHERE id = ?",
                (task_id,),
            ).fetchone()
            if not task:
                raise ValueError("task not found")
            if task["node_id"] != node_id or task["status"] != "running":
                raise PermissionError("task is not assigned to this node")
            used = int(task["log_bytes"])
            truncated = bool(task["logs_truncated"])
            accepted = 0
            for chunk in chunks:
                payload = chunk.chunk if hasattr(chunk, "chunk") else str(chunk.get("chunk", ""))
                size = len(payload.encode("utf-8"))
                if used + size > max_bytes:
                    truncated = True
                    break
                cursor = conn.execute(
                    "INSERT OR IGNORE INTO task_logs (task_id, seq, stream, chunk, ts) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (
                        task_id,
                        int(task["log_seq_base"]) + int(chunk.seq),
                        chunk.stream,
                        payload,
                        now,
                    ),
                )
                if cursor.rowcount:
                    used += size
                    accepted += 1
            conn.execute(
                "UPDATE tasks SET log_bytes = ?, logs_truncated = ? WHERE id = ?",
                (used, 1 if truncated else 0, task_id),
            )
        return {"accepted": accepted, "bytes": used, "truncated": truncated}

    def get_logs(
        self, task_id: str, after_seq: int = 0, limit: int = 1000
    ) -> dict[str, Any] | None:
        with self._connect() as conn:
            task = conn.execute(
                "SELECT id, logs_truncated FROM tasks WHERE id = ?", (task_id,)
            ).fetchone()
            if not task:
                return None
            rows = conn.execute(
                "SELECT seq, stream, chunk, ts FROM task_logs "
                "WHERE task_id = ? AND seq >= ? ORDER BY seq LIMIT ?",
                (task_id, max(0, after_seq), max(1, min(limit, 5000))),
            ).fetchall()
        chunks = [dict(row) for row in rows]
        return {
            "task_id": task_id,
            "chunks": chunks,
            "truncated": bool(task["logs_truncated"]),
            "next_seq": (chunks[-1]["seq"] + 1) if chunks else after_seq,
        }

    def expire_leases(self, now: float | None = None) -> int:
        now = now or _now()
        changed = 0
        with self._tx() as conn:
            rows = conn.execute(
                "SELECT * FROM tasks WHERE status = 'running' AND lease_expires_at < ?",
                (now,),
            ).fetchall()
            for row in rows:
                task = self._decode_task(row)
                if int(task["attempts"]) < int(task["max_attempts"]):
                    new_base = self._append_attempt_marker(
                        conn,
                        task["id"],
                        f"attempt {task['attempts']} ended: worker lease expired\n",
                        now,
                    )
                    conn.execute(
                        """
                        UPDATE tasks SET status = 'queued', node_id = NULL,
                            lease_expires_at = NULL, server_started_at = NULL,
                            error = 'worker lease expired', output_artifact_id = NULL,
                            log_seq_base = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (new_base, now, task["id"]),
                    )
                    kind = "task_requeued"
                    message = f"Lease expired for {task['name']}; requeued"
                else:
                    conn.execute(
                        """
                        UPDATE tasks SET status = 'failed', error = 'worker lease expired',
                            server_finished_at = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (now, now, task["id"]),
                    )
                    conn.execute(
                        "UPDATE nodes SET tasks_failed = tasks_failed + 1 WHERE id = ?",
                        (task["node_id"],),
                    )
                    self._cancel_downstream(conn, task["job_id"], now)
                    kind = "task_failed"
                    message = f"Lease expired for {task['name']}; task failed"
                if task["node_id"]:
                    conn.execute(
                        "UPDATE nodes SET active_task_id = NULL WHERE id = ?",
                        (task["node_id"],),
                    )
                self._event(
                    conn,
                    kind,
                    message,
                    job_id=task["job_id"],
                    task_id=task["id"],
                    node_id=task["node_id"],
                )
                self._advance_job(conn, task["job_id"], now)
                changed += 1
        return changed

    def finish_task(
        self,
        *,
        task_id: str,
        node_id: str,
        status: str,
        exit_code: int | None,
        error: str | None,
        output_artifact_id: str | None,
        metrics: dict[str, Any],
        platform_fee_pct: int,
        now: float | None = None,
    ) -> dict[str, Any]:
        now = now or _now()
        with self._tx() as conn:
            row = conn.execute(
                """
                SELECT t.*, j.api_key_id, j.max_credits, j.credits_spent,
                       j.cancel_requested, j.status AS job_status
                FROM tasks t JOIN jobs j ON j.id = t.job_id WHERE t.id = ?
                """,
                (task_id,),
            ).fetchone()
            if not row:
                raise ValueError("task not found")
            task = self._decode_task(row)
            if task["status"] in TERMINAL_TASK_STATES:
                return {"task": task, "charged": 0.0, "duplicate": True}
            if task["node_id"] != node_id or task["status"] != "running":
                raise PermissionError("task is not assigned to this node")

            effective = "cancelled" if row["cancel_requested"] else status
            if (
                effective == "failed"
                and task["retry_on_failure"]
                and int(task["attempts"]) < int(task["max_attempts"])
                and not row["cancel_requested"]
            ):
                new_base = self._append_attempt_marker(
                    conn,
                    task_id,
                    f"attempt {task['attempts']} failed: {error or 'no detail'}\n",
                    now,
                )
                conn.execute(
                    """
                    UPDATE tasks SET status = 'queued', node_id = NULL,
                        lease_expires_at = NULL, server_started_at = NULL,
                        exit_code = ?, error = ?, metrics = ?, output_artifact_id = NULL,
                        log_seq_base = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        exit_code,
                        (error or "attempt failed")[:8000],
                        _dumps(metrics),
                        new_base,
                        now,
                        task_id,
                    ),
                )
                conn.execute(
                    "UPDATE nodes SET tasks_failed = tasks_failed + 1 WHERE id = ?", (node_id,)
                )
                conn.execute(
                    "UPDATE nodes SET active_task_id = NULL WHERE id = ? AND active_task_id = ?",
                    (node_id, task_id),
                )
                self._event(
                    conn,
                    "task_retry",
                    f"{task['name']} failed; retry scheduled",
                    job_id=task["job_id"],
                    task_id=task_id,
                    node_id=node_id,
                )
                self._advance_job(conn, task["job_id"], now)
                fresh = self.get_task(task_id)
                return {"task": fresh, "charged": 0.0, "retry": True}

            started = task["server_started_at"] or now
            duration = max(0.0, now - float(started))
            cost = task_cost(task["resources"], duration)
            remaining = max(0.0, float(row["max_credits"]) - float(row["credits_spent"]))
            if cost > remaining:
                cost = round(remaining, 4)
                metrics = {**metrics, "budget_capped": True}
            fee, reward = split_cost(cost, platform_fee_pct)

            if output_artifact_id:
                artifact = conn.execute(
                    "SELECT * FROM artifacts WHERE id = ? AND task_id = ?",
                    (output_artifact_id, task_id),
                ).fetchone()
                if not artifact:
                    raise ValueError("output artifact does not belong to this task")
                conn.execute(
                    "UPDATE artifacts SET job_id = ?, kind = 'output' WHERE id = ?",
                    (task["job_id"], output_artifact_id),
                )
                conn.execute(
                    "UPDATE tasks SET output_artifact_id = ? WHERE id = ?",
                    (output_artifact_id, task_id),
                )

            conn.execute(
                """
                UPDATE tasks SET status = ?, exit_code = ?, error = ?, output_artifact_id = ?,
                    metrics = ?, server_finished_at = ?, updated_at = ?, lease_expires_at = NULL
                WHERE id = ?
                """,
                (
                    effective,
                    exit_code,
                    (error or "")[:8000] or None,
                    output_artifact_id,
                    _dumps(metrics),
                    now,
                    now,
                    task_id,
                ),
            )
            if effective == "completed":
                conn.execute(
                    "UPDATE nodes SET tasks_completed = tasks_completed + 1 WHERE id = ?",
                    (node_id,),
                )
            else:
                conn.execute(
                    "UPDATE nodes SET tasks_failed = tasks_failed + 1 WHERE id = ?", (node_id,)
                )
            conn.execute(
                "UPDATE nodes SET active_task_id = NULL WHERE id = ? AND active_task_id = ?",
                (node_id, task_id),
            )
            if cost > 0:
                conn.execute(
                    "UPDATE nodes SET credits_earned = credits_earned + ? WHERE id = ?",
                    (reward, node_id),
                )
                conn.execute(
                    "INSERT INTO ledger (kind, amount, node_id, job_id, note, created_at) "
                    "VALUES ('reward', ?, ?, ?, ?, ?)",
                    (reward, node_id, task["job_id"], f"task {task['name']}", now),
                )
                conn.execute(
                    "INSERT INTO ledger (kind, amount, api_key_id, job_id, note, created_at) "
                    "VALUES ('charge', ?, ?, ?, ?, ?)",
                    (cost, row["api_key_id"], task["job_id"], f"task {task['name']}", now),
                )
                if fee > 0:
                    conn.execute(
                        "INSERT INTO ledger (kind, amount, job_id, note, created_at) "
                        "VALUES ('platform_fee', ?, ?, ?, ?)",
                        (fee, task["job_id"], f"task {task['name']}", now),
                    )
            conn.execute(
                "UPDATE jobs SET credits_spent = credits_spent + ?, "
                    "completed_tasks = completed_tasks + ?, failed_tasks = failed_tasks + ? "
                "WHERE id = ?",
                (
                    cost,
                    1 if effective == "completed" else 0,
                    0 if effective == "completed" else 1,
                    task["job_id"],
                ),
            )
            if effective in ("failed", "cancelled"):
                self._cancel_downstream(conn, task["job_id"], now)
            self._event(
                conn,
                f"task_{effective}",
                f"{task['name']} {effective} (exit {exit_code})",
                job_id=task["job_id"],
                task_id=task_id,
                node_id=node_id,
            )
            self._advance_job(conn, task["job_id"], now)
        return {
            "task": self.get_task(task_id),
            "charged": cost,
            "provider_reward": reward,
            "duplicate": False,
        }

    def _append_attempt_marker(
        self, conn: sqlite3.Connection, task_id: str, message: str, now: float
    ) -> int:
        row = conn.execute(
            "SELECT COALESCE(MAX(seq), -1) AS last FROM task_logs WHERE task_id = ?",
            (task_id,),
        ).fetchone()
        seq = int(row["last"]) + 1
        conn.execute(
            "INSERT INTO task_logs (task_id, seq, stream, chunk, ts) "
            "VALUES (?, ?, 'system', ?, ?)",
            (task_id, seq, message, now),
        )
        return seq + 1

    def _cancel_downstream(
        self, conn: sqlite3.Connection, job_id: str, now: float
    ) -> None:
        while True:
            queued = conn.execute(
                "SELECT id, name, depends_on FROM tasks WHERE job_id = ? AND status = 'queued'",
                (job_id,),
            ).fetchall()
            cancelled = 0
            for row in queued:
                deps = _loads(row["depends_on"], [])
                if not deps:
                    continue
                placeholders = ",".join("?" for _ in deps)
                blocked = conn.execute(
                    f"SELECT COUNT(*) AS n FROM tasks WHERE id IN ({placeholders}) "
                    "AND status IN ('failed', 'cancelled')",
                    tuple(deps),
                ).fetchone()
                if blocked["n"]:
                    conn.execute(
                        """
                        UPDATE tasks SET status = 'cancelled',
                            error = 'upstream task failed', server_finished_at = ?, updated_at = ?
                        WHERE id = ?
                        """,
                        (now, now, row["id"]),
                    )
                    self._event(
                        conn,
                        "task_cancelled",
                        f"{row['name']} cancelled because an upstream task failed",
                        job_id=job_id,
                        task_id=row["id"],
                    )
                    cancelled += 1
            if not cancelled:
                break

    def _advance_job(self, conn: sqlite3.Connection, job_id: str, now: float) -> None:
        job = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
        if not job or job["status"] in TERMINAL_JOB_STATES:
            return
        counts = {
            row["status"]: row["n"]
            for row in conn.execute(
                "SELECT status, COUNT(*) AS n FROM tasks WHERE job_id = ? GROUP BY status",
                (job_id,),
            ).fetchall()
        }
        queued = counts.get("queued", 0)
        running = counts.get("running", 0)
        completed = counts.get("completed", 0)
        failed = counts.get("failed", 0)
        cancelled = counts.get("cancelled", 0)

        if queued or running:
            status = "cancelling" if job["cancel_requested"] else "running"
            conn.execute("UPDATE jobs SET status = ? WHERE id = ?", (status, job_id))
            return

        if job["cancel_requested"]:
            status = "cancelled"
        elif failed or cancelled:
            status = "partial" if completed else "failed"
        else:
            status = "completed"

        spent = float(job["credits_spent"])
        refund = round(max(0.0, float(job["max_credits"]) - spent), 4)
        conn.execute(
            "UPDATE jobs SET status = ?, finished_at = ? WHERE id = ?",
            (status, now, job_id),
        )
        if refund > 0 and job["api_key_id"]:
            conn.execute(
                "UPDATE api_keys SET credit_balance = credit_balance + ? WHERE id = ?",
                (refund, job["api_key_id"]),
            )
            conn.execute(
                "INSERT INTO ledger (kind, amount, api_key_id, job_id, note, created_at) "
                "VALUES ('refund', ?, ?, ?, ?, ?)",
                (refund, job["api_key_id"], job_id, "unused job budget refunded", now),
            )
        self._event(
            conn,
            "job_finished",
            f"Job finished as {status}",
            job_id=job_id,
        )

    # ----------------------------------------------------------------- artifacts

    def artifact_path(self, sha256: str) -> Path:
        return self.artifacts_dir / sha256[:2] / sha256

    def register_input_artifact(
        self,
        *,
        owner_key_id: str,
        name: str,
        sha256: str,
        size_bytes: int,
        path: Path,
    ) -> dict[str, Any]:
        artifact_id = _id("art")
        with self._tx() as conn:
            conn.execute(
                """
                INSERT INTO artifacts (id, owner_key_id, name, sha256, size_bytes, path,
                    kind, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'input', ?)
                """,
                (artifact_id, owner_key_id, name[:255], sha256, size_bytes, str(path), _now()),
            )
        artifact = self.get_artifact(artifact_id)
        assert artifact is not None
        return artifact

    def register_task_artifact(
        self,
        *,
        task_id: str,
        node_id: str,
        name: str,
        sha256: str,
        size_bytes: int,
        path: Path,
    ) -> dict[str, Any]:
        with self._tx() as conn:
            task = conn.execute(
                "SELECT id, job_id, node_id, status FROM tasks WHERE id = ?", (task_id,)
            ).fetchone()
            if not task:
                raise ValueError("task not found")
            if task["node_id"] != node_id or task["status"] != "running":
                raise PermissionError("task is not assigned to this node")
            artifact_id = _id("art")
            conn.execute(
                """
                INSERT INTO artifacts (id, task_id, job_id, name, sha256, size_bytes, path,
                    kind, created_at)
                VALUES (?, ?, NULL, ?, ?, ?, ?, 'output_pending', ?)
                """,
                (
                    artifact_id,
                    task_id,
                    name[:255],
                    sha256,
                    size_bytes,
                    str(path),
                    _now(),
                ),
            )
        artifact = self.get_artifact(artifact_id)
        assert artifact is not None
        return artifact

    def get_artifact(self, artifact_id: str) -> dict[str, Any] | None:
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM artifacts WHERE id = ?", (artifact_id,)).fetchone()
        return self._decode_artifact_with_path(row) if row else None

    def list_artifacts_for_job(self, job_id: str) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM artifacts WHERE job_id = ? ORDER BY created_at", (job_id,)
            ).fetchall()
        return [self._decode_artifact(row) for row in rows]

    def artifact_allowed_for_node(self, artifact_id: str, node_id: str) -> bool:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT inputs FROM tasks WHERE node_id = ? AND status = 'running'",
                (node_id,),
            ).fetchall()
        for row in rows:
            if artifact_id in _loads(row["inputs"], []):
                return True
        return False

    def _decode_artifact_with_path(self, row: sqlite3.Row) -> dict[str, Any]:
        data = dict(row)
        return data

    # --------------------------------------------------------------- observability

    def stats(self, now: float | None = None, heartbeat_timeout_s: int = 45) -> dict[str, Any]:
        now = now or _now()
        with self._connect() as conn:
            nodes = conn.execute(
                "SELECT status, COUNT(*) AS n, COALESCE(SUM(credits_earned), 0) AS earned "
                "FROM nodes GROUP BY status"
            ).fetchall()
            online = conn.execute(
                "SELECT COUNT(*) AS n FROM nodes WHERE status = 'approved' "
                "AND last_heartbeat IS NOT NULL AND last_heartbeat >= ?",
                (now - heartbeat_timeout_s,),
            ).fetchone()["n"]
            jobs = {
                row["status"]: row["n"]
                for row in conn.execute(
                    "SELECT status, COUNT(*) AS n FROM jobs GROUP BY status"
                ).fetchall()
            }
            tasks = {
                row["status"]: row["n"]
                for row in conn.execute(
                    "SELECT status, COUNT(*) AS n FROM tasks GROUP BY status"
                ).fetchall()
            }
            earned = conn.execute(
                "SELECT COALESCE(SUM(amount), 0) AS n FROM ledger WHERE kind = 'reward'"
            ).fetchone()["n"]
            spent = conn.execute(
                "SELECT COALESCE(SUM(amount), 0) AS n FROM ledger WHERE kind = 'charge'"
            ).fetchone()["n"]
            fees = conn.execute(
                "SELECT COALESCE(SUM(amount), 0) AS n FROM ledger WHERE kind = 'platform_fee'"
            ).fetchone()["n"]
        node_counts = {row["status"]: row["n"] for row in nodes}
        return {
            "server_time": now,
            "nodes": {
                "total": sum(node_counts.values()),
                "approved": node_counts.get("approved", 0),
                "pending": node_counts.get("pending", 0),
                "revoked": node_counts.get("revoked", 0),
                "online": online,
            },
            "jobs": jobs,
            "tasks": tasks,
            "credits": {
                "provider_rewards": round(float(earned), 4),
                "research_charges": round(float(spent), 4),
                "platform_fees": round(float(fees), 4),
            },
        }

    def ledger(self, limit: int = 100, node_id: str | None = None) -> list[dict[str, Any]]:
        with self._connect() as conn:
            if node_id:
                rows = conn.execute(
                    "SELECT * FROM ledger WHERE node_id = ? ORDER BY id DESC LIMIT ?",
                    (node_id, max(1, min(limit, 500))),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM ledger ORDER BY id DESC LIMIT ?",
                    (max(1, min(limit, 500)),),
                ).fetchall()
        return [dict(row) for row in rows]

    def events(self, limit: int = 100) -> list[dict[str, Any]]:
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM events ORDER BY id DESC LIMIT ?",
                (max(1, min(limit, 500)),),
            ).fetchall()
        return [dict(row) for row in rows]
