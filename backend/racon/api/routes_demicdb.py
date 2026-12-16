"""DemicDB: admin-only live PostgreSQL database explorer and CRUD API.

Every route lives under ``/api/v1/admin/demicdb`` and is therefore protected by the
existing administrator-token middleware (``/api/v1/admin``). Identifiers are validated
against live catalog metadata and all values are bound parameters; the only dynamic SQL
identifiers come from the database catalog itself.
"""
from __future__ import annotations

import json
import logging
import math
import re
import time
from datetime import date, datetime, time as dt_time, timezone
from decimal import Decimal
from typing import Any, Optional
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import inspect, text
from sqlalchemy.exc import SQLAlchemyError

from ..storage.db import database_info, get_engine

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/v1/admin/demicdb", tags=["DemicDB"])

DEFAULT_LIMIT = 50
MAX_LIMIT = 500
_ROWID_RE = re.compile(r"^\(\d+,\d+\)$")
_FILTER_OPS = {
    "eq": "=",
    "neq": "!=",
    "gt": ">",
    "gte": ">=",
    "lt": "<",
    "lte": "<=",
}
_KIND_LABELS = {
    "r": "table",
    "p": "partitioned table",
    "v": "view",
    "m": "materialized view",
}


class RowInsert(BaseModel):
    values: dict[str, Any] = Field(default_factory=dict)


class RowUpdate(BaseModel):
    rowid: str
    values: dict[str, Any] = Field(default_factory=dict)


class RowDelete(BaseModel):
    rowid: str


def _engine():
    return get_engine()


def _is_postgres(engine: Any) -> bool:
    return engine.dialect.name == "postgresql"


def _q(identifier: str) -> str:
    return '"' + str(identifier).replace('"', '""') + '"'


def _qual(schema: str, table: str) -> str:
    return f"{_q(schema)}.{_q(table)}"


def _json_value(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (datetime, date, dt_time)):
        return value.isoformat()
    if isinstance(value, UUID):
        return str(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return "\\x" + bytes(value).hex()
    if isinstance(value, dict):
        return {str(key): _json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple, set, frozenset)):
        return [_json_value(item) for item in value]
    return str(value)


def _db_error(exc: SQLAlchemyError) -> str:
    original = getattr(exc, "orig", None)
    message = str(original or exc).strip() or "Database operation failed"
    return message.splitlines()[0][:500]


def _schema_tables(engine: Any) -> list[dict[str, Any]]:
    if _is_postgres(engine):
        with engine.connect() as conn:
            rows = conn.execute(
                text(
                    """
                    SELECT n.nspname AS schema_name,
                           c.relname AS table_name,
                           c.relkind AS relkind,
                           pg_total_relation_size(c.oid) AS size_bytes,
                           obj_description(c.oid, 'pg_class') AS comment
                    FROM pg_class c
                    JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE c.relkind IN ('r', 'p', 'v', 'm')
                      AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
                      AND n.nspname NOT LIKE 'pg_temp_%'
                      AND n.nspname NOT LIKE 'pg_toast_temp_%'
                    ORDER BY n.nspname, c.relname
                    """
                )
            ).mappings().all()
        return [
            {
                "schema": row["schema_name"],
                "name": row["table_name"],
                "relkind": row["relkind"],
                "size_bytes": int(row["size_bytes"]) if row["size_bytes"] is not None else None,
                "comment": row["comment"],
            }
            for row in rows
        ]
    inspector = inspect(engine)
    tables = [
        {
            "schema": "main",
            "name": name,
            "relkind": "r",
            "size_bytes": None,
            "comment": None,
        }
        for name in inspector.get_table_names()
    ]
    try:
        views = inspector.get_view_names()
    except Exception:
        views = []
    tables.extend(
        {
            "schema": "main",
            "name": name,
            "relkind": "v",
            "size_bytes": None,
            "comment": None,
        }
        for name in views
    )
    return tables


def _column_metadata(engine: Any, schema: str, table: str) -> list[dict[str, Any]]:
    if _is_postgres(engine):
        rel = _qual(schema, table)
        with engine.connect() as conn:
            rows = conn.execute(
                text(
                    """
                    SELECT a.attname AS name,
                           format_type(a.atttypid, a.atttypmod) AS type_sql,
                           t.typname AS udt_name,
                           NOT a.attnotnull AS nullable,
                           pg_get_expr(d.adbin, d.adrelid) AS default_expr,
                           a.attidentity AS identity,
                           a.attgenerated AS generated
                    FROM pg_attribute a
                    JOIN pg_type t ON t.oid = a.atttypid
                    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                    WHERE a.attrelid = to_regclass(:rel)
                      AND a.attnum > 0
                      AND NOT a.attisdropped
                    ORDER BY a.attnum
                    """
                ),
                {"rel": rel},
            ).mappings().all()
        return [
            {
                "name": row["name"],
                "type": row["type_sql"] or row["udt_name"] or "text",
                "type_sql": row["type_sql"] or row["udt_name"] or "text",
                "udt_name": row["udt_name"],
                "nullable": bool(row["nullable"]),
                "default": row["default_expr"],
                "identity": row["identity"] or "",
                "generated": bool(row["generated"]),
                "has_default": bool(row["default_expr"]) or bool(row["identity"]),
            }
            for row in rows
        ]
    inspector = inspect(engine)
    schema_arg = None if schema == "main" else schema
    rows = inspector.get_columns(table, schema=schema_arg)
    result = []
    for col in rows:
        type_obj = col.get("type")
        type_sql = str(type_obj) if type_obj is not None else "text"
        default = col.get("default")
        autoincrement = bool(col.get("autoincrement"))
        result.append(
            {
                "name": col["name"],
                "type": type_sql,
                "type_sql": type_sql,
                "udt_name": type_sql,
                "nullable": bool(col.get("nullable", True)),
                "default": default,
                "identity": "a" if autoincrement else "",
                "generated": False,
                "has_default": bool(default) or autoincrement,
            }
        )
    return result


def _table_meta(
    engine: Any,
    schema: str,
    table: str,
    *,
    catalog_row: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    # Confirm the table exists using catalog metadata, never arbitrary identifiers.
    row = catalog_row or next(
        (
            item
            for item in _schema_tables(engine)
            if item["schema"] == schema and item["name"] == table
        ),
        None,
    )
    if row is None:
        raise HTTPException(status_code=404, detail=f"Table {schema}.{table} was not found")

    columns = _column_metadata(engine, schema, table)
    relkind = row.get("relkind") or "r"
    kind = _KIND_LABELS.get(relkind, "table")
    read_only = relkind in ("v", "m")
    has_rowid = not read_only

    inspector = inspect(engine)
    schema_arg = None if not _is_postgres(engine) else schema
    try:
        pk_info = inspector.get_pk_constraint(table, schema=schema_arg) or {}
    except Exception:
        pk_info = {}
    pk_columns = list(pk_info.get("constrained_columns") or [])
    try:
        fk_rows = inspector.get_foreign_keys(table, schema=schema_arg) or []
    except Exception:
        fk_rows = []
    foreign_keys = [
        {
            "name": fk.get("name"),
            "columns": list(fk.get("constrained_columns") or []),
            "referred_schema": fk.get("referred_schema") or schema,
            "referred_table": fk.get("referred_table"),
            "referred_columns": list(fk.get("referred_columns") or []),
        }
        for fk in fk_rows
    ]
    try:
        index_rows = inspector.get_indexes(table, schema=schema_arg) or []
    except Exception:
        index_rows = []
    indexes = [
        {
            "name": index.get("name"),
            "columns": list(index.get("column_names") or []),
            "unique": bool(index.get("unique")),
        }
        for index in index_rows
        if index.get("column_names")
    ]

    pk_set = set(pk_columns)
    for column in columns:
        column["primary_key"] = column["name"] in pk_set
        column["editable"] = bool(
            not column.get("generated") and column.get("identity") != "a"
        )

    row_count: Optional[int] = None
    try:
        with engine.connect() as conn:
            row_count = int(conn.execute(text(f"SELECT count(*) FROM {_qual(schema, table)}")).scalar_one())
    except Exception:
        row_count = None

    return {
        "schema": schema,
        "name": table,
        "key": f"{schema}.{table}",
        "kind": kind,
        "relkind": relkind,
        "read_only": read_only,
        "has_rowid": has_rowid,
        "row_count": row_count,
        "size_bytes": row.get("size_bytes"),
        "comment": row.get("comment"),
        "columns": columns,
        "primary_key": pk_columns,
        "foreign_keys": foreign_keys,
        "indexes": indexes,
    }


def _database_stats(engine: Any) -> dict[str, Any]:
    info = database_info()
    if _is_postgres(engine):
        with engine.connect() as conn:
            row = conn.execute(
                text(
                    """
                    SELECT d.datname AS name,
                           current_setting('server_version') AS version,
                           pg_size_pretty(pg_database_size(d.datname)) AS size_pretty,
                           pg_database_size(d.datname) AS size_bytes,
                           d.xact_commit,
                           d.xact_rollback,
                           d.blks_hit,
                           d.blks_read,
                           d.tup_returned,
                           d.tup_fetched,
                           d.tup_inserted,
                           d.tup_updated,
                           d.tup_deleted,
                           d.deadlocks,
                           d.temp_files,
                           d.temp_bytes,
                           d.stats_reset,
                           pg_postmaster_start_time() AS started_at,
                           (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS connections,
                           (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND state = 'active') AS active_connections,
                           (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') AS max_connections
                    FROM pg_stat_database d
                    WHERE d.datname = current_database()
                    """
                )
            ).mappings().one()
        hits = int(row["blks_hit"] or 0)
        reads = int(row["blks_read"] or 0)
        total_blocks = hits + reads
        started = row["started_at"]
        uptime_seconds = None
        started_iso = None
        if started is not None:
            if started.tzinfo is None:
                started = started.replace(tzinfo=timezone.utc)
            started_iso = started.isoformat()
            uptime_seconds = round(time.time() - started.timestamp(), 1)
        return {
            "backend": "postgresql",
            "name": row["name"],
            "version": row["version"],
            "size_bytes": int(row["size_bytes"] or 0),
            "size_pretty": row["size_pretty"],
            "connections": int(row["connections"] or 0),
            "active_connections": int(row["active_connections"] or 0),
            "max_connections": int(row["max_connections"] or 0),
            "cache_hit_pct": round((hits / total_blocks) * 100, 2) if total_blocks else None,
            "commits": int(row["xact_commit"] or 0),
            "rollbacks": int(row["xact_rollback"] or 0),
            "rows_returned": int(row["tup_returned"] or 0),
            "rows_fetched": int(row["tup_fetched"] or 0),
            "rows_inserted": int(row["tup_inserted"] or 0),
            "rows_updated": int(row["tup_updated"] or 0),
            "rows_deleted": int(row["tup_deleted"] or 0),
            "deadlocks": int(row["deadlocks"] or 0),
            "temp_files": int(row["temp_files"] or 0),
            "temp_bytes": int(row["temp_bytes"] or 0),
            "started_at": started_iso,
            "uptime_seconds": uptime_seconds,
            "stats_reset": row["stats_reset"].isoformat() if row["stats_reset"] else None,
            "server_time": datetime.now(timezone.utc).isoformat(),
        }
    with engine.connect() as conn:
        version = conn.execute(text("SELECT sqlite_version()")).scalar_one()
    return {
        "backend": info.get("backend") or engine.dialect.name,
        "name": info.get("database") or "sqlite",
        "version": f"SQLite {version}",
        "size_bytes": None,
        "size_pretty": "—",
        "connections": 1,
        "active_connections": 1,
        "max_connections": 1,
        "cache_hit_pct": None,
        "commits": None,
        "rollbacks": None,
        "rows_returned": None,
        "rows_fetched": None,
        "rows_inserted": None,
        "rows_updated": None,
        "rows_deleted": None,
        "deadlocks": None,
        "temp_files": None,
        "temp_bytes": None,
        "started_at": None,
        "uptime_seconds": None,
        "stats_reset": None,
        "server_time": datetime.now(timezone.utc).isoformat(),
    }


@router.get("/overview")
def demicdb_overview() -> dict[str, Any]:
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "database": _database_stats(_engine()),
    }


@router.get("/catalog")
def demicdb_catalog() -> dict[str, Any]:
    engine = _engine()
    tables = [
        _table_meta(engine, row["schema"], row["name"], catalog_row=row)
        for row in _schema_tables(engine)
    ]
    table_count = sum(1 for item in tables if not item["read_only"])
    view_count = sum(1 for item in tables if item["read_only"])
    row_total = sum(int(item.get("row_count") or 0) for item in tables)
    size_total = sum(int(item.get("size_bytes") or 0) for item in tables)
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "database": _database_stats(engine),
        "tables": tables,
        "stats": {
            "tables": table_count,
            "views": view_count,
            "rows_total": row_total,
            "size_total_bytes": size_total,
            "relations": sum(len(item.get("foreign_keys") or []) for item in tables),
        },
    }


def _build_filter(
    column: dict[str, Any],
    op: str,
    value: Optional[str],
    params: dict[str, Any],
    *,
    postgres: bool,
) -> str:
    col_sql = _q(column["name"])
    op = (op or "eq").lower()
    if op == "is_null":
        return f"{col_sql} IS NULL"
    if op == "not_null":
        return f"{col_sql} IS NOT NULL"
    if value is None:
        raise HTTPException(status_code=400, detail="filter_value is required for this operator")
    if op in ("contains", "starts", "ends"):
        if op == "contains":
            params["filter_value"] = f"%{value}%"
        elif op == "starts":
            params["filter_value"] = f"{value}%"
        else:
            params["filter_value"] = f"%{value}"
        match_op = "ILIKE" if postgres else "LIKE"
        return f"CAST({col_sql} AS TEXT) {match_op} :filter_value"
    if op not in _FILTER_OPS:
        raise HTTPException(status_code=400, detail=f"Unsupported filter operator: {op}")
    params["filter_value"] = value
    operator = _FILTER_OPS[op]
    if postgres and column.get("type_sql"):
        return f"{col_sql} {operator} CAST(:filter_value AS {column['type_sql']})"
    return f"{col_sql} {operator} :filter_value"


def _prepare_write_values(
    meta: dict[str, Any],
    values: dict[str, Any],
    *,
    insert: bool,
) -> list[tuple[dict[str, Any], Any]]:
    columns = {column["name"]: column for column in meta["columns"]}
    if not isinstance(values, dict):
        raise HTTPException(status_code=400, detail="values must be an object")
    prepared: list[tuple[dict[str, Any], Any]] = []
    for name, value in values.items():
        column = columns.get(name)
        if column is None:
            raise HTTPException(status_code=400, detail=f"Unknown column: {name}")
        if not column.get("editable", True):
            raise HTTPException(status_code=400, detail=f"Column '{name}' is read-only")
        if (
            value is not None
            and not isinstance(value, str)
            and str(column.get("udt_name") or "").lower() in ("json", "jsonb")
        ):
            value = json.dumps(value)
        prepared.append((column, value))
    if not insert and not prepared:
        raise HTTPException(status_code=400, detail="No values supplied for update")
    return prepared


def _row_from_mapping(row: Any, columns: list[dict[str, Any]]) -> dict[str, Any]:
    mapping = dict(row)
    rowid = mapping.pop("__rowid", None)
    values = {}
    for column in columns:
        value = _json_value(mapping.get(column["name"]))
        if isinstance(value, int) and not isinstance(value, bool):
            type_text = str(column.get("type_sql") or "").lower()
            if "bool" in type_text:
                value = bool(value)
        values[column["name"]] = value
    return {"rowid": _json_value(rowid), "values": values}


@router.get("/tables/{schema}/{table}/rows")
def demicdb_rows(
    schema: str,
    table: str,
    limit: int = Query(DEFAULT_LIMIT, ge=1, le=MAX_LIMIT),
    offset: int = Query(0, ge=0),
    order_by: Optional[str] = Query(None, max_length=128),
    order_dir: str = Query("asc", max_length=8),
    filter_col: Optional[str] = Query(None, max_length=128),
    filter_op: Optional[str] = Query(None, max_length=24),
    filter_value: Optional[str] = Query(None, max_length=2000),
) -> dict[str, Any]:
    engine = _engine()
    meta = _table_meta(engine, schema, table)
    columns = meta["columns"]
    column_map = {column["name"]: column for column in columns}
    if order_by:
        if order_by not in column_map:
            raise HTTPException(status_code=400, detail=f"Unknown order column: {order_by}")
    else:
        order_by = (
            meta["primary_key"][0]
            if meta["primary_key"]
            else (columns[0]["name"] if columns else None)
        )
    direction = "DESC" if str(order_dir).lower() == "desc" else "ASC"

    params: dict[str, Any] = {"limit": limit, "offset": offset}
    where = ""
    if filter_col or filter_op:
        if not filter_col or filter_col not in column_map:
            raise HTTPException(status_code=400, detail="Unknown filter column")
        where = " WHERE " + _build_filter(
            column_map[filter_col],
            filter_op or "eq",
            filter_value,
            params,
            postgres=_is_postgres(engine),
        )

    qual = _qual(schema, table)
    count_params = {key: value for key, value in params.items() if key in ("filter_value",)}
    with engine.connect() as conn:
        try:
            total = int(
                conn.execute(text(f"SELECT count(*) FROM {qual}{where}"), count_params).scalar_one()
            )
            select_columns = ", ".join(_q(column["name"]) for column in columns)
            if meta["has_rowid"]:
                rowid_expr = "ctid::text" if _is_postgres(engine) else "CAST(rowid AS TEXT)"
                select_columns = f"{select_columns}, {rowid_expr} AS __rowid"
            order_sql = f" ORDER BY {_q(order_by)} {direction}" if order_by else ""
            rows_raw = conn.execute(
                text(f"SELECT {select_columns} FROM {qual}{where}{order_sql} LIMIT :limit OFFSET :offset"),
                params,
            ).mappings().all()
        except SQLAlchemyError as exc:
            raise HTTPException(status_code=400, detail=_db_error(exc)) from exc

    return {
        "schema": schema,
        "table": table,
        "kind": meta["kind"],
        "read_only": meta["read_only"],
        "has_rowid": meta["has_rowid"],
        "columns": columns,
        "primary_key": meta["primary_key"],
        "foreign_keys": meta["foreign_keys"],
        "indexes": meta["indexes"],
        "row_count": meta["row_count"],
        "size_bytes": meta["size_bytes"],
        "comment": meta["comment"],
        "rows": [_row_from_mapping(row, columns) for row in rows_raw],
        "total": total,
        "limit": limit,
        "offset": offset,
        "order_by": order_by,
        "order_dir": direction.lower(),
        "filter": {
            "column": filter_col,
            "operator": filter_op or ("eq" if filter_col else None),
            "value": filter_value if filter_col else None,
        },
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }


@router.post("/tables/{schema}/{table}/rows")
def demicdb_insert_row(schema: str, table: str, payload: RowInsert) -> dict[str, Any]:
    engine = _engine()
    meta = _table_meta(engine, schema, table)
    if meta["read_only"]:
        raise HTTPException(status_code=400, detail="Views are read-only")
    prepared = _prepare_write_values(meta, payload.values, insert=True)
    qual = _qual(schema, table)
    columns = meta["columns"]
    columns_sql = ", ".join(_q(column["name"]) for column in columns)
    postgres = _is_postgres(engine)

    params: dict[str, Any] = {}
    if prepared:
        names = ", ".join(_q(column["name"]) for column, _ in prepared)
        placeholders = []
        for index, (column, value) in enumerate(prepared):
            key = f"v{index}"
            params[key] = value
            if postgres and value is not None:
                placeholders.append(f"CAST(:{key} AS {column['type_sql']})")
            else:
                placeholders.append(f":{key}")
        sql = f"INSERT INTO {qual} ({names}) VALUES ({', '.join(placeholders)})"
    else:
        sql = f"INSERT INTO {qual} DEFAULT VALUES"

    try:
        with engine.begin() as conn:
            if postgres:
                row = conn.execute(
                    text(f"{sql} RETURNING {columns_sql}, ctid::text AS __rowid"),
                    params,
                ).mappings().one()
                return {"ok": True, "row": _row_from_mapping(row, columns)}
            result = conn.execute(text(sql), params)
            rowid = result.lastrowid
            if rowid is not None:
                row = conn.execute(
                    text(
                        f"SELECT {columns_sql}, CAST(rowid AS TEXT) AS __rowid "
                        f"FROM {qual} WHERE rowid = :__rowid"
                    ),
                    {"__rowid": rowid},
                ).mappings().first()
                if row is not None:
                    return {"ok": True, "row": _row_from_mapping(row, columns)}
            return {"ok": True, "row": None}
    except SQLAlchemyError as exc:
        raise HTTPException(status_code=400, detail=_db_error(exc)) from exc


@router.patch("/tables/{schema}/{table}/rows")
def demicdb_update_row(schema: str, table: str, payload: RowUpdate) -> dict[str, Any]:
    engine = _engine()
    meta = _table_meta(engine, schema, table)
    if meta["read_only"]:
        raise HTTPException(status_code=400, detail="Views are read-only")
    prepared = _prepare_write_values(meta, payload.values, insert=False)
    postgres = _is_postgres(engine)
    rowid = str(payload.rowid or "").strip()
    if postgres:
        if not _ROWID_RE.match(rowid):
            raise HTTPException(status_code=400, detail="Invalid row identifier")
    else:
        try:
            rowid = int(rowid)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid row identifier") from exc

    qual = _qual(schema, table)
    columns = meta["columns"]
    columns_sql = ", ".join(_q(column["name"]) for column in columns)
    params: dict[str, Any] = {}
    assignments = []
    for index, (column, value) in enumerate(prepared):
        key = f"v{index}"
        params[key] = value
        if postgres and value is not None:
            assignments.append(f"{_q(column['name'])} = CAST(:{key} AS {column['type_sql']})")
        else:
            assignments.append(f"{_q(column['name'])} = :{key}")
    where = "ctid = CAST(:__rowid AS tid)" if postgres else "rowid = :__rowid"
    params["__rowid"] = rowid
    sql = f"UPDATE {qual} SET {', '.join(assignments)} WHERE {where}"
    if postgres:
        sql += f" RETURNING {columns_sql}, ctid::text AS __rowid"
    try:
        with engine.begin() as conn:
            if postgres:
                row = conn.execute(text(sql), params).mappings().first()
                if row is None:
                    raise HTTPException(status_code=404, detail="Row no longer exists; refresh and try again")
                return {"ok": True, "row": _row_from_mapping(row, columns)}
            result = conn.execute(text(sql), params)
            if result.rowcount == 0:
                raise HTTPException(status_code=404, detail="Row no longer exists; refresh and try again")
            selected = conn.execute(
                text(
                    f"SELECT {columns_sql}, CAST(rowid AS TEXT) AS __rowid "
                    f"FROM {qual} WHERE rowid = :__rowid"
                ),
                {"__rowid": rowid},
            ).mappings().first()
            return {
                "ok": True,
                "row": _row_from_mapping(selected, columns) if selected is not None else None,
            }
    except SQLAlchemyError as exc:
        raise HTTPException(status_code=400, detail=_db_error(exc)) from exc


@router.delete("/tables/{schema}/{table}/rows")
def demicdb_delete_row(schema: str, table: str, payload: RowDelete) -> dict[str, Any]:
    engine = _engine()
    meta = _table_meta(engine, schema, table)
    if meta["read_only"]:
        raise HTTPException(status_code=400, detail="Views are read-only")
    postgres = _is_postgres(engine)
    rowid = str(payload.rowid or "").strip()
    if postgres:
        if not _ROWID_RE.match(rowid):
            raise HTTPException(status_code=400, detail="Invalid row identifier")
        where = "ctid = CAST(:rowid AS tid)"
    else:
        try:
            rowid = int(rowid)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid row identifier") from exc
        where = "rowid = :rowid"
    qual = _qual(schema, table)
    try:
        with engine.begin() as conn:
            result = conn.execute(text(f"DELETE FROM {qual} WHERE {where}"), {"rowid": rowid})
            if result.rowcount == 0:
                raise HTTPException(status_code=404, detail="Row no longer exists; refresh and try again")
    except SQLAlchemyError as exc:
        raise HTTPException(status_code=400, detail=_db_error(exc)) from exc
    return {"ok": True, "deleted": True}
