"""Small Prometheus text-format registry for RACoN.

The project does not need a full metrics client. This module keeps counters, gauges and
histograms in memory, renders the Prometheus 0.0.4 text format, and lets the API register
collectors that translate live coordinator state into gauges at scrape time.

Values are process-local and reset when the process restarts. That is normal for these
series; durable history belongs in Prometheus.
"""
from __future__ import annotations

import logging
import math
import threading
from typing import Callable, Iterable, Optional

logger = logging.getLogger(__name__)

_DEFAULT_BUCKETS = (0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0, 20.0, 30.0, 60.0, 120.0, 300.0, 600.0)


def _labels_key(labels: dict[str, str]) -> tuple[tuple[str, str], ...]:
    return tuple(sorted((str(name), str(value)) for name, value in labels.items()))


def _escape(value: str) -> str:
    return (
        str(value)
        .replace("\\", "\\\\")
        .replace("\n", "\\n")
        .replace('"', '\\"')
    )


def _label_text(key: tuple[tuple[str, str], ...], extra: Optional[tuple[str, str]] = None) -> str:
    items = list(key)
    if extra is not None:
        items.append(extra)
    if not items:
        return ""
    rendered = ",".join(f'{name}="{_escape(value)}"' for name, value in items)
    return "{" + rendered + "}"


class _Metric:
    kind = "untyped"

    def __init__(self, name: str, help_text: str) -> None:
        self.name = name
        self.help = help_text

    def _render(self, lines: list[str]) -> None:
        raise NotImplementedError


class Counter(_Metric):
    kind = "counter"

    def __init__(self, name: str, help_text: str) -> None:
        super().__init__(name, help_text)
        self._lock = threading.Lock()
        self._values: dict[tuple[tuple[str, str], ...], float] = {}

    def inc(self, amount: float = 1.0, **labels: str) -> None:
        key = _labels_key(labels)
        with self._lock:
            self._values[key] = self._values.get(key, 0.0) + float(amount)

    def value(self, **labels: str) -> float:
        with self._lock:
            return self._values.get(_labels_key(labels), 0.0)

    def reset(self) -> None:
        with self._lock:
            self._values.clear()

    def _render(self, lines: list[str]) -> None:
        with self._lock:
            values = sorted(self._values.items())
        for key, value in values:
            lines.append(f"{self.name}{_label_text(key)} {value:g}")


class Gauge(_Metric):
    kind = "gauge"

    def __init__(self, name: str, help_text: str) -> None:
        super().__init__(name, help_text)
        self._lock = threading.Lock()
        self._values: dict[tuple[tuple[str, str], ...], float] = {}

    def set(self, value: float, **labels: str) -> None:
        key = _labels_key(labels)
        with self._lock:
            self._values[key] = float(value)

    def value(self, **labels: str) -> Optional[float]:
        with self._lock:
            return self._values.get(_labels_key(labels))

    def clear(self) -> None:
        with self._lock:
            self._values.clear()

    def reset(self) -> None:
        self.clear()

    def _render(self, lines: list[str]) -> None:
        with self._lock:
            values = sorted(self._values.items())
        for key, value in values:
            lines.append(f"{self.name}{_label_text(key)} {value:g}")


class Histogram(_Metric):
    kind = "histogram"

    def __init__(
        self,
        name: str,
        help_text: str,
        *,
        buckets: Iterable[float] = _DEFAULT_BUCKETS,
    ) -> None:
        super().__init__(name, help_text)
        self._buckets = tuple(sorted(float(value) for value in buckets))
        self._lock = threading.Lock()
        self._values: dict[tuple[tuple[str, str], ...], tuple[list[int], float, int]] = {}

    def observe(self, value: float, **labels: str) -> None:
        key = _labels_key(labels)
        sample = float(value)
        if not math.isfinite(sample):
            return
        with self._lock:
            counts, total, count = self._values.get(
                key, ([0] * len(self._buckets), 0.0, 0)
            )
            for index, bound in enumerate(self._buckets):
                if sample <= bound:
                    counts[index] += 1
            total += sample
            count += 1
            self._values[key] = (counts, total, count)

    def reset(self) -> None:
        with self._lock:
            self._values.clear()

    def _render(self, lines: list[str]) -> None:
        with self._lock:
            values = sorted(self._values.items())
        for key, (counts, total, count) in values:
            cumulative = 0
            for index, bound in enumerate(self._buckets):
                cumulative = counts[index]
                lines.append(
                    f"{self.name}_bucket{_label_text(key, ('le', f'{bound:g}'))} {cumulative}"
                )
            lines.append(
                f"{self.name}_bucket{_label_text(key, ('le', '+Inf'))} {count}"
            )
            lines.append(f"{self.name}_sum{_label_text(key)} {total:g}")
            lines.append(f"{self.name}_count{_label_text(key)} {count}")


class _Registry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._metrics: dict[str, _Metric] = {}
        self._collectors: list[Callable[[], None]] = []

    def register(self, metric: _Metric) -> _Metric:
        with self._lock:
            existing = self._metrics.get(metric.name)
            if existing is not None:
                return existing
            self._metrics[metric.name] = metric
        return metric

    def add_collector(self, collector: Callable[[], None]) -> None:
        with self._lock:
            if collector not in self._collectors:
                self._collectors.append(collector)

    def render(self) -> str:
        with self._lock:
            collectors = list(self._collectors)
        for collector in collectors:
            try:
                collector()
            except Exception as exc:  # a broken collector must not blank the endpoint
                logger.warning("Metrics collector failed: %s", exc)
        with self._lock:
            metrics = sorted(self._metrics.values(), key=lambda item: item.name)
        lines: list[str] = []
        for metric in metrics:
            lines.append(f"# HELP {metric.name} {metric.help}")
            lines.append(f"# TYPE {metric.name} {metric.kind}")
            metric._render(lines)
        return "\n".join(lines) + "\n"

    def reset(self) -> None:
        with self._lock:
            metrics = list(self._metrics.values())
        for metric in metrics:
            metric.reset()


_REGISTRY = _Registry()


def counter(name: str, help_text: str) -> Counter:
    return _REGISTRY.register(Counter(name, help_text))  # type: ignore[return-value]


def gauge(name: str, help_text: str) -> Gauge:
    return _REGISTRY.register(Gauge(name, help_text))  # type: ignore[return-value]


def histogram(
    name: str, help_text: str, *, buckets: Iterable[float] = _DEFAULT_BUCKETS
) -> Histogram:
    return _REGISTRY.register(Histogram(name, help_text, buckets=buckets))  # type: ignore[return-value]


def register_collector(collector: Callable[[], None]) -> None:
    _REGISTRY.add_collector(collector)


def render_metrics() -> str:
    return _REGISTRY.render()


def reset_metrics() -> None:
    _REGISTRY.reset()


TASKS_TOTAL = counter(
    "racon_tasks_total",
    "Completed scheduler tasks by terminal status and worker.",
)
TASK_DURATION_SECONDS = histogram(
    "racon_task_duration_seconds",
    "Scheduler task wall-clock duration.",
)
TASK_TTFT_SECONDS = histogram(
    "racon_task_ttft_seconds",
    "Time to first token for streamed scheduler tasks.",
)
ROUTER_DECISIONS = counter(
    "racon_router_decisions_total",
    "Agentic routing decisions by mode and source.",
)
ROUTER_CACHE = counter(
    "racon_router_cache_total",
    "Agentic router cache outcomes.",
)
ROUTER_GATE_SKIPS = counter(
    "racon_router_gate_skips_total",
    "Requests answered as chat by the deterministic gate without a router call.",
)
MODEL_SWAPS = counter(
    "racon_model_swaps_total",
    "Model replacements that required unloading a different model.",
)
SUPERVISOR_RESTARTS = counter(
    "racon_supervisor_restarts_total",
    "Runtime supervisor restarts.",
)
CANCELLATIONS = counter(
    "racon_cancellations_total",
    "Cancellation events by stage.",
)
HEARTBEAT_REJECTED = counter(
    "racon_heartbeat_rejected_total",
    "Heartbeats rejected before validation.",
)

WORKER_IDLE_PCT = gauge(
    "racon_worker_idle_pct",
    "Average measured free CPU, RAM and GPU percentage per worker.",
)
WORKER_ACTIVE_TASKS = gauge(
    "racon_worker_active_tasks",
    "Tasks currently assigned or running per worker.",
)
WORKER_QUEUE_DEPTH = gauge(
    "racon_worker_queue_depth",
    "Assigned but not yet completed tasks per worker.",
)
WORKER_SLOTS = gauge(
    "racon_worker_slots",
    "Concurrent task slots advertised by each worker.",
)
WORKER_LOADED_MODEL = gauge(
    "racon_worker_loaded_model",
    "A worker reports this model as loaded.",
)
WORKER_SUPERVISOR_RESTARTS = gauge(
    "racon_worker_supervisor_restarts",
    "Runtime supervisor restarts reported by a worker.",
)
WORKER_MODEL_SWAPS = gauge(
    "racon_worker_model_swaps",
    "Model swaps reported by a worker.",
)
LEASES_ACTIVE = gauge(
    "racon_leases_active",
    "Reserved task slots per worker.",
)
GLOBAL_TASKS_IN_FLIGHT = gauge(
    "racon_global_tasks_in_flight",
    "Tasks holding the process-wide concurrency cap.",
)
GLOBAL_TASK_LIMIT = gauge(
    "racon_global_task_limit",
    "Configured process-wide concurrency cap.",
)
JOBS_RUNNING = gauge(
    "racon_jobs_running",
    "Orchestration jobs currently running.",
)


def observe_task(
    worker_id: str,
    status: str,
    duration_ms: float,
    *,
    ttft_ms: Optional[float] = None,
) -> None:
    worker = worker_id or "unknown"
    TASKS_TOTAL.inc(worker=worker, status=status)
    TASK_DURATION_SECONDS.observe(max(0.0, float(duration_ms)) / 1000.0, worker=worker)
    if ttft_ms is not None:
        TASK_TTFT_SECONDS.observe(max(0.0, float(ttft_ms)) / 1000.0, worker=worker)


def reset_worker_gauges() -> None:
    """Clear live per-worker gauges before a scrape rebuilds them."""
    for metric in (
        WORKER_IDLE_PCT,
        WORKER_ACTIVE_TASKS,
        WORKER_QUEUE_DEPTH,
        WORKER_SLOTS,
        WORKER_LOADED_MODEL,
        WORKER_SUPERVISOR_RESTARTS,
        WORKER_MODEL_SWAPS,
        LEASES_ACTIVE,
    ):
        metric.clear()
