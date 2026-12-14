"""Prometheus-style registry and metrics routes."""
from __future__ import annotations

import asyncio

from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.racon.api.routes_metrics import admin_metrics, router as metrics_router
from backend.racon.observability.collectors import collect_runtime_metrics
from backend.racon.observability.metrics import (
    counter,
    gauge,
    histogram,
    render_metrics,
)
from racon.coordinator.leases import get_lease_ledger


def test_counter_gauge_and_histogram_render():
    counter("test_events_total", "test counter").inc(2, kind="a")
    gauge("test_level", "test gauge").set(3.5, node="n1")
    histogram("test_latency_seconds", "test histogram").observe(0.2, op="x")

    text = render_metrics()
    assert 'test_events_total{kind="a"} 2' in text
    assert 'test_level{node="n1"} 3.5' in text
    assert "test_latency_seconds_bucket" in text
    assert "test_latency_seconds_count" in text


def test_admin_metrics_returns_prometheus_text():
    response = asyncio.run(admin_metrics())
    body = response.body.decode("utf-8")
    assert "racon_tasks_total" in body
    assert response.media_type.startswith("text/plain")


def test_metrics_route_public_switch(monkeypatch):
    app = FastAPI()
    app.include_router(metrics_router)

    monkeypatch.setenv("RACON_METRICS_PUBLIC", "true")
    with TestClient(app) as client:
        assert client.get("/metrics").status_code == 200

    monkeypatch.setenv("RACON_METRICS_PUBLIC", "false")
    with TestClient(app) as client:
        assert client.get("/metrics").status_code == 404


def test_collector_exposes_lease_gauges():
    lease = get_lease_ledger().reserve(
        "node-metrics", "job-1", "task-1", capacity_slots=1
    )
    assert lease is not None
    collect_runtime_metrics()
    text = render_metrics()
    assert 'racon_leases_active{node_id="node-metrics"} 1' in text
