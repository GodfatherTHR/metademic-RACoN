"""Tests for the admin-only DemicDB database explorer and CRUD API."""
from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy import text

from backend.racon.api.app import app
from backend.racon.storage.db import get_engine


def _prepare_items_table():
    engine = get_engine()
    with engine.begin() as conn:
        conn.execute(text("DROP VIEW IF EXISTS demicdb_items_view"))
        conn.execute(text("DROP TABLE IF EXISTS demicdb_items"))
        conn.execute(
            text(
                "CREATE TABLE demicdb_items ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                "name TEXT NOT NULL, "
                "qty INTEGER DEFAULT 0, "
                "active BOOLEAN DEFAULT 1, "
                "meta TEXT)"
            )
        )
        insert_sql = text(
            "INSERT INTO demicdb_items (name, qty, active, meta) "
            "VALUES (:name, :qty, :active, :meta)"
        )
        conn.execute(insert_sql, [
            {"name": "alpha", "qty": 1, "active": 1, "meta": '{"a":1}'},
            {"name": "beta", "qty": 2, "active": 0, "meta": None},
            {"name": "alphabet", "qty": 3, "active": 1, "meta": None},
        ])
        conn.execute(
            text("CREATE VIEW demicdb_items_view AS SELECT id, name FROM demicdb_items")
        )


def test_demicdb_page_and_auth_gate(isolated_db):
    _prepare_items_table()
    with TestClient(app) as anonymous:
        assert anonymous.get("/demicdb").status_code == 200
        assert "DemicDB" in anonymous.get("/demicdb").text
        assert anonymous.get("/api/v1/admin/demicdb/catalog").status_code == 401

    with TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"}) as client:
        assert client.get("/api/v1/admin/demicdb/overview").status_code == 200


def test_demicdb_catalog_lists_tables_and_views(isolated_db):
    with TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"}) as client:
        _prepare_items_table()
        response = client.get("/api/v1/admin/demicdb/catalog")
        assert response.status_code == 200
        data = response.json()
        by_name = {table["name"]: table for table in data["tables"]}
        assert "demicdb_items" in by_name
        item = by_name["demicdb_items"]
        assert item["read_only"] is False
        assert item["row_count"] == 3
        assert item["primary_key"] == ["id"]
        col_names = [column["name"] for column in item["columns"]]
        assert col_names == ["id", "name", "qty", "active", "meta"]
        assert by_name["demicdb_items_view"]["read_only"] is True
        assert by_name["demicdb_items_view"]["kind"] == "view"
        assert data["stats"]["tables"] >= 1
        assert data["stats"]["views"] >= 1


def test_demicdb_rows_listing_filter_and_sorting(isolated_db):
    with TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"}) as client:
        _prepare_items_table()
        base = "/api/v1/admin/demicdb/tables/main/demicdb_items/rows"
        response = client.get(
            base,
            params={"limit": 2, "offset": 0, "order_by": "name", "order_dir": "asc"},
        )
        assert response.status_code == 200
        data = response.json()
        assert data["total"] == 3
        assert [row["values"]["name"] for row in data["rows"]] == ["alpha", "alphabet"]
        assert data["columns"][0]["primary_key"] is True

        filtered = client.get(
            base,
            params={"filter_col": "name", "filter_op": "contains", "filter_value": "alpha"},
        ).json()
        assert filtered["total"] == 2
        assert {row["values"]["name"] for row in filtered["rows"]} == {"alpha", "alphabet"}

        nulls = client.get(
            base,
            params={"filter_col": "meta", "filter_op": "is_null"},
        ).json()
        assert nulls["total"] == 2

        assert client.get(base, params={"order_by": "nope"}).status_code == 400
        assert client.get(
            "/api/v1/admin/demicdb/tables/main/does_not_exist/rows"
        ).status_code == 404
        assert client.get(
            "/api/v1/admin/demicdb/tables/main/demicdb_items_view/rows"
        ).json()["read_only"] is True


def test_demicdb_row_crud_round_trip(isolated_db):
    with TestClient(app, headers={"X-RACON-TOKEN": "racon-local-dev-token"}) as client:
        _prepare_items_table()
        base = "/api/v1/admin/demicdb/tables/main/demicdb_items/rows"
        created = client.post(base, json={"values": {"name": "gamma", "qty": 7, "active": True}})
        assert created.status_code == 200, created.text
        row = created.json()["row"]
        rowid = row["rowid"]
        assert row["values"]["name"] == "gamma"
        assert row["values"]["qty"] == 7

        patched = client.patch(
            base,
            json={"rowid": rowid, "values": {"name": "gamma2", "qty": 9, "active": False, "meta": "{\"ok\":true}"}},
        )
        assert patched.status_code == 200, patched.text
        updated = patched.json()["row"]
        assert updated["values"]["name"] == "gamma2"
        assert updated["values"]["active"] is False
        assert updated["values"]["meta"] == "{\"ok\":true}"
        rowid = updated["rowid"]

        selected = client.get(
            base,
            params={"filter_col": "name", "filter_op": "eq", "filter_value": "gamma2"},
        ).json()
        assert selected["total"] == 1
        assert selected["rows"][0]["values"]["qty"] == 9

        deleted = client.request("DELETE", base, json={"rowid": rowid})
        assert deleted.status_code == 200, deleted.text
        after = client.get(
            base,
            params={"filter_col": "name", "filter_op": "eq", "filter_value": "gamma2"},
        ).json()
        assert after["total"] == 0

        # Views and unknown columns are rejected for writes.
        assert client.post(
            "/api/v1/admin/demicdb/tables/main/demicdb_items_view/rows",
            json={"values": {"name": "x"}},
        ).status_code == 400
        assert client.post(base, json={"values": {"nope": "x"}}).status_code == 400
        assert client.request("DELETE", base, json={"rowid": "bad"}).status_code == 400
