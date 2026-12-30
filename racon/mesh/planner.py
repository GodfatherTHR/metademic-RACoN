"""Heterogeneous layer planner for the RACoN Mesh Runtime.

Pure, deterministic functions. Inputs are measured/declared node profiles and model layer
geometry; outputs are contiguous layer ranges that cover every transformer block exactly once.
The plan is duck-compatible with :class:`racon.cluster.head.build_head_command` (``device_order``,
``assignments``, ``layers_for``, ``total_layers``) so it can be fed to llama.cpp RPC directly.

Differences from the original ``racon.cluster.planner``:
- accounts for heterogeneous compute and link latency when splitting layers,
- supports explicit per-worker layer caps / link caps,
- records structured drop reasons,
- supports manual layer overrides,
- exposes ready-to-use RPC worker ratios.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

HEAD = "head"
DEFAULT_MEMORY_FRACTION = 0.7
DEFAULT_MIN_WORKER_LAYERS = 2


@dataclass(frozen=True)
class MeshDevice:
    """One candidate device in a model-parallel session."""

    node_id: str
    role: str = "worker"
    memory_free_mb: float = 0.0
    compute_score: float = 1.0
    max_layers: Optional[int] = None
    link_latency_ms: Optional[float] = None
    link_mbps: Optional[float] = None
    link_cap_layers: Optional[int] = None

    @property
    def name(self) -> str:
        return self.node_id


@dataclass(frozen=True)
class MeshAssignment:
    device: str
    layer_start: int
    layer_end: int  # inclusive

    @property
    def count(self) -> int:
        return self.layer_end - self.layer_start + 1


@dataclass(frozen=True)
class MeshPlan:
    total_layers: int
    assignments: Tuple[MeshAssignment, ...]
    dropped: Tuple[Tuple[str, str], ...] = ()
    head_node_id: str = HEAD
    policy: str = "auto"

    def layers_for(self, device: str) -> int:
        return sum(a.count for a in self.assignments if a.device == device)

    @property
    def device_order(self) -> Tuple[str, ...]:
        """RPC device order (workers only, head excluded), matching llama.cpp ``--rpc``."""
        return tuple(a.device for a in self.assignments if a.device != HEAD and a.count > 0)

    @property
    def dropped_workers(self) -> Tuple[str, ...]:
        return tuple(name for name, _reason in self.dropped)

    @property
    def worker_layers(self) -> int:
        return sum(a.count for a in self.assignments if a.device != HEAD)

    @property
    def head_layers(self) -> int:
        return self.layers_for(HEAD)

    @property
    def worker_ratios(self) -> Tuple[float, ...]:
        """Layer ratios across RPC workers only (llama.cpp ``-ts`` ordering)."""
        order = self.device_order
        total = sum(self.layers_for(name) for name in order)
        if not order or total <= 0:
            return ()
        return tuple(round(self.layers_for(name) / total, 6) for name in order)

    def validate(self) -> None:
        if self.total_layers <= 0:
            raise ValueError("total_layers must be positive")
        covered: List[int] = []
        for assignment in self.assignments:
            if assignment.layer_start < 0 or assignment.layer_end < assignment.layer_start:
                raise ValueError(f"invalid layer range for {assignment.device}")
            if assignment.layer_end >= self.total_layers:
                raise ValueError(f"layer range exceeds total_layers for {assignment.device}")
            covered.extend(range(assignment.layer_start, assignment.layer_end + 1))
        if sorted(covered) != list(range(self.total_layers)):
            raise ValueError("mesh plan must cover every layer exactly once")
        if len({a.device for a in self.assignments}) != len(self.assignments):
            raise ValueError("each device may have at most one contiguous layer assignment")

    def to_dict(self) -> Dict[str, object]:
        return {
            "total_layers": self.total_layers,
            "policy": self.policy,
            "head_node_id": self.head_node_id,
            "device_order": list(self.device_order),
            "worker_layers": self.worker_layers,
            "head_layers": self.head_layers,
            "worker_ratios": list(self.worker_ratios),
            "assignments": [
                {
                    "device": a.device,
                    "layer_start": a.layer_start,
                    "layer_end": a.layer_end,
                    "count": a.count,
                    "param_fraction": round(a.count / self.total_layers, 6),
                }
                for a in self.assignments
            ],
            "dropped": [{"node_id": name, "reason": reason} for name, reason in self.dropped],
        }


def _memory_cap(free_mb: float, memory_fraction: float, bytes_per_layer_mb: float, total_layers: int) -> int:
    if free_mb <= 0:
        return 0
    return max(0, min(int(free_mb * memory_fraction / bytes_per_layer_mb), total_layers))


def _link_cap(device: MeshDevice, bytes_per_layer_mb: float, load_window_s: float) -> Optional[int]:
    if device.link_cap_layers is not None:
        return max(0, int(device.link_cap_layers))
    if device.link_mbps is None or device.link_mbps <= 0 or load_window_s <= 0:
        return None
    layer_bytes = bytes_per_layer_mb * 1024 * 1024
    bytes_per_second = device.link_mbps * 1_000_000 / 8.0
    if bytes_per_second <= 0:
        return 0
    return max(0, int(bytes_per_second * load_window_s / layer_bytes))


def _weighted_capped_allocation(
    total: int,
    weights: Mapping[str, float],
    caps: Mapping[str, int],
) -> Dict[str, int]:
    """Allocate ``total`` whole units across devices with caps and weighted preference.

    Deterministic, exact sum, never exceeds a device cap. Devices with cap 0 are skipped.
    """
    if total < 0:
        raise ValueError("total must be non-negative")
    names = list(weights)
    result: Dict[str, int] = {name: 0 for name in names}
    active = [name for name in names if int(caps.get(name, 0)) > 0]
    capacity_sum = sum(int(caps.get(name, 0)) for name in active)
    if total > capacity_sum:
        raise ValueError(f"devices can hold {capacity_sum} of {total} layers")
    remaining = int(total)
    if remaining == 0 or not active:
        return result

    # Iteratively cap devices whose proportional share exceeds their capacity.
    while active and remaining > 0:
        weight_sum = sum(max(float(weights.get(name, 0.0)), 0.0) for name in active)
        if weight_sum <= 0:
            share_weights = {name: 1.0 / len(active) for name in active}
        else:
            share_weights = {
                name: max(float(weights.get(name, 0.0)), 0.0) / weight_sum for name in active
            }
        capped = [
            name
            for name in active
            if result[name] + remaining * share_weights[name] > int(caps[name]) + 1e-9
        ]
        if not capped:
            exact = {name: result[name] + remaining * share_weights[name] for name in active}
            floors = {name: int(math.floor(exact[name])) for name in active}
            leftover = remaining - sum(floors[name] - result[name] for name in active)
            for name in active:
                result[name] = floors[name]
            by_fraction = sorted(
                active,
                key=lambda name: (exact[name] - math.floor(exact[name]), name),
                reverse=True,
            )
            index = 0
            while leftover > 0 and active:
                name = by_fraction[index % len(by_fraction)]
                if result[name] < int(caps[name]):
                    result[name] += 1
                    leftover -= 1
                index += 1
                if index > (len(by_fraction) * (total + 1)):
                    break
            remaining = 0
            break
        for name in capped:
            add = min(int(caps[name]), remaining)
            result[name] += add
            remaining -= add
            active.remove(name)

    if remaining > 0:
        for name in names:
            space = int(caps.get(name, 0)) - result[name]
            if space <= 0:
                continue
            add = min(space, remaining)
            result[name] += add
            remaining -= add
            if remaining == 0:
                break
    if remaining != 0:
        raise ValueError(f"devices can hold {sum(int(caps.get(n, 0)) for n in names)} of {total} layers")
    return result


def _effective_weight(device: MeshDevice) -> float:
    score = max(float(device.compute_score or 0.0), 0.0)
    if score <= 0:
        return 0.0
    latency = max(float(device.link_latency_ms or 0.0), 0.0)
    # High-latency links get fewer layers so the slowest hop does not dominate every token.
    latency_penalty = 1.0 / (1.0 + latency / 100.0)
    return max(score * latency_penalty, 0.01)


def plan_mesh_layers(
    total_layers: int,
    head: MeshDevice,
    workers: Sequence[MeshDevice],
    bytes_per_layer_mb: float,
    *,
    memory_fraction: float = DEFAULT_MEMORY_FRACTION,
    min_worker_layers: int = DEFAULT_MIN_WORKER_LAYERS,
    max_worker_layers: int = 0,
    split_policy: str = "auto",
    max_link_latency_ms: Optional[float] = None,
    load_window_s: float = 300.0,
    layer_overrides: Optional[Mapping[str, int]] = None,
) -> MeshPlan:
    """Plan contiguous layers for a heterogenous RACoN Mesh session.

    ``split_policy``:
    - ``auto``: keep the model on the head when the head alone can hold all layers; otherwise
      split across head + suitable workers (returning worker layers over RPC).
    - ``always``: split across head + workers according to capacity/compute/link scores.
    - ``never``: head-only; raises if the head cannot hold the model.
    """
    if total_layers <= 0:
        raise ValueError("total_layers must be positive")
    if bytes_per_layer_mb <= 0:
        raise ValueError("bytes_per_layer_mb must be positive")
    if max_worker_layers < 0:
        raise ValueError("max_worker_layers must be 0 (no cap) or positive")
    if min_worker_layers < 1:
        raise ValueError("min_worker_layers must be positive")
    policy = (split_policy or "auto").strip().lower()
    if policy not in ("auto", "always", "never"):
        raise ValueError("split_policy must be auto, always, or never")
    worker_ids = [worker.node_id for worker in workers]
    if len(worker_ids) != len(set(worker_ids)):
        raise ValueError("worker node ids must be unique")
    if HEAD in worker_ids:
        raise ValueError("worker node id 'head' is reserved for the head device")
    if head.node_id in worker_ids:
        raise ValueError("worker node id conflicts with the head node id")

    head_cap = _memory_cap(head.memory_free_mb, memory_fraction, bytes_per_layer_mb, total_layers)
    if head.max_layers is not None:
        head_cap = min(head_cap, max(0, int(head.max_layers)))

    dropped: List[Tuple[str, str]] = []
    usable_workers: List[MeshDevice] = []
    caps: Dict[str, int] = {HEAD: head_cap}
    weights: Dict[str, float] = {HEAD: _effective_weight(head) or 1.0}

    for worker in workers:
        if worker.role and worker.role != "worker":
            dropped.append((worker.node_id, f"unsupported role '{worker.role}'"))
            continue
        if worker.max_layers is not None and worker.max_layers < 0:
            dropped.append((worker.node_id, "negative max_layers"))
            continue
        if max_link_latency_ms is not None and worker.link_latency_ms is not None:
            if worker.link_latency_ms > max_link_latency_ms:
                dropped.append(
                    (
                        worker.node_id,
                        f"link latency {worker.link_latency_ms:.1f} ms exceeds {max_link_latency_ms:.1f} ms",
                    )
                )
                continue
        weight = _effective_weight(worker)
        if weight <= 0:
            dropped.append((worker.node_id, "invalid compute score"))
            continue
        cap = _memory_cap(worker.memory_free_mb, memory_fraction, bytes_per_layer_mb, total_layers)
        if worker.max_layers is not None:
            cap = min(cap, max(0, int(worker.max_layers)))
        if max_worker_layers > 0:
            cap = min(cap, max_worker_layers)
        link_cap = _link_cap(worker, bytes_per_layer_mb, load_window_s)
        if link_cap is not None:
            cap = min(cap, link_cap)
        if cap < min_worker_layers:
            dropped.append(
                (
                    worker.node_id,
                    f"usable capacity {cap} layers is below minimum {min_worker_layers}",
                )
            )
            continue
        usable_workers.append(worker)
        caps[worker.node_id] = cap
        weights[worker.node_id] = weight

    # Manual per-worker overrides (used by advanced users / profile tuning).
    if layer_overrides:
        cleaned: Dict[str, int] = {}
        for name, raw in layer_overrides.items():
            if name == HEAD or name not in caps:
                raise ValueError(f"layer override references unknown worker '{name}'")
            count = int(raw)
            if count < 0:
                raise ValueError(f"layer override for '{name}' must be non-negative")
            if count > caps[name]:
                raise ValueError(
                    f"layer override for '{name}' ({count}) exceeds its capacity ({caps[name]})"
                )
            cleaned[name] = count
        total_assign = sum(cleaned.values())
        if total_assign > total_layers:
            raise ValueError("layer overrides exceed total model layers")
        head_count = total_layers - total_assign
        if head_count > head_cap:
            raise ValueError(
                f"head cannot hold remaining {head_count} layers (capacity {head_cap})"
            )
        assignments = _build_assignments(total_layers, workers, cleaned, head_count)
        plan = MeshPlan(
            total_layers=total_layers,
            assignments=assignments,
            dropped=tuple(dropped),
            head_node_id=head.node_id,
            policy=policy,
        )
        plan.validate()
        return plan

    if policy == "never" or not usable_workers or (policy == "auto" and head_cap >= total_layers):
        if head_cap < total_layers:
            reason = "no suitable workers" if not usable_workers else "split policy 'never'"
            raise ValueError(
                f"Head can hold {head_cap} of {total_layers} layers ({reason}); add memory or a worker"
            )
        plan = MeshPlan(
            total_layers=total_layers,
            assignments=(MeshAssignment(device=HEAD, layer_start=0, layer_end=total_layers - 1),),
            dropped=tuple(dropped),
            head_node_id=head.node_id,
            policy=policy,
        )
        plan.validate()
        return plan

    active_workers = list(usable_workers)
    while True:
        active_names = [HEAD] + [w.node_id for w in active_workers]
        active_caps = {name: caps[name] for name in active_names}
        active_weights = {name: weights[name] for name in active_names}
        counts = _weighted_capped_allocation(total_layers, active_weights, active_caps)
        if counts[HEAD] > head_cap:
            raise ValueError(
                f"Head cannot hold {counts[HEAD]} layers (capacity {head_cap}); add worker memory or use a smaller model"
            )
        too_small = [
            worker
            for worker in active_workers
            if 0 < counts[worker.node_id] < min_worker_layers
        ]
        zero = [worker for worker in active_workers if counts[worker.node_id] == 0]
        if not too_small and not zero:
            break
        for worker in too_small + zero:
            if worker in too_small:
                dropped.append(
                    (
                        worker.node_id,
                        f"assigned {counts[worker.node_id]} layer(s), below minimum {min_worker_layers}",
                    )
                )
            active_workers.remove(worker)
        if not active_workers:
            # Allocate everything to the head if it can take it; otherwise error clearly.
            if head_cap < total_layers:
                raise ValueError(
                    f"Devices can hold {sum(caps.values())} of {total_layers} layers with minimum "
                    f"worker share {min_worker_layers}; add memory or lower min_worker_layers"
                )
            counts = {HEAD: total_layers}
            break

    worker_counts = {w.node_id: int(counts.get(w.node_id, 0)) for w in workers}
    head_count = int(counts.get(HEAD, 0))
    assignments = _build_assignments(total_layers, workers, worker_counts, head_count)
    plan = MeshPlan(
        total_layers=total_layers,
        assignments=assignments,
        dropped=tuple(dropped),
        head_node_id=head.node_id,
        policy=policy,
    )
    plan.validate()
    return plan


def _build_assignments(
    total_layers: int,
    workers: Sequence[MeshDevice],
    counts: Mapping[str, int],
    head_count: int,
) -> Tuple[MeshAssignment, ...]:
    assignments: List[MeshAssignment] = []
    cursor = 0
    for worker in workers:
        count = int(counts.get(worker.node_id, 0) or 0)
        if count <= 0:
            continue
        assignments.append(
            MeshAssignment(
                device=worker.node_id,
                layer_start=cursor,
                layer_end=cursor + count - 1,
            )
        )
        cursor += count
    if head_count > 0:
        assignments.append(
            MeshAssignment(
                device=HEAD,
                layer_start=cursor,
                layer_end=cursor + head_count - 1,
            )
        )
        cursor += head_count
    if cursor != total_layers:
        raise ValueError(f"internal error: assigned {cursor} of {total_layers} layers")
    return tuple(assignments)
