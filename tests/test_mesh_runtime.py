"""Tests for the RACoN Mesh Runtime planner and FLOPs/Watt credit math."""
from __future__ import annotations

from decimal import Decimal

import pytest

from racon.cluster.config import ClusterConfig, WorkerEndpoint
from racon.cluster.head import build_head_command
from racon.mesh.credits import (
    CreditPolicy,
    RankUsage,
    build_reward_transaction,
    credit_reward,
    efficiency_multiplier,
    flops_per_watt,
    rank_layer_fraction,
    rank_useful_flops,
    useful_flops,
)
from racon.mesh.planner import (
    HEAD,
    MeshDevice,
    plan_mesh_layers,
)


def _head(free_mb=4000.0, score=1.0, node_id="workstation-head"):
    return MeshDevice(node_id=node_id, role="head", memory_free_mb=free_mb, compute_score=score)


def _worker(node_id="node-b", free_mb=3000.0, score=1.0, **kwargs):
    return MeshDevice(node_id=node_id, role="worker", memory_free_mb=free_mb, compute_score=score, **kwargs)


def _coverage(plan):
    covered = []
    for assignment in plan.assignments:
        covered.extend(range(assignment.layer_start, assignment.layer_end + 1))
    return sorted(covered)


def test_auto_plan_keeps_small_model_on_head_when_head_fits():
    plan = plan_mesh_layers(
        26,
        _head(free_mb=8000),
        [_worker(free_mb=4000)],
        bytes_per_layer_mb=20,
        split_policy="auto",
    )
    assert plan.head_layers == 26
    assert plan.worker_layers == 0
    assert plan.device_order == ()
    assert plan.worker_ratios == ()
    assert _coverage(plan) == list(range(26))


def test_always_policy_splits_by_memory_and_covers_every_layer_once():
    plan = plan_mesh_layers(
        26,
        _head(free_mb=4000),
        [_worker("a", free_mb=3000), _worker("b", free_mb=3000)],
        bytes_per_layer_mb=20,
        split_policy="always",
    )
    assert plan.head_layers + plan.worker_layers == 26
    assert plan.layers_for("a") > 0
    assert plan.layers_for("b") > 0
    assert _coverage(plan) == list(range(26))
    assert len(_coverage(plan)) == len(set(_coverage(plan)))
    assert abs(sum(plan.worker_ratios) - 1.0) < 1e-4


def test_higher_compute_worker_gets_more_layers_than_slower_worker():
    plan = plan_mesh_layers(
        40,
        _head(free_mb=1000),
        [
            _worker("gpu-workstation", free_mb=8000, score=4.0),
            _worker("old-laptop", free_mb=8000, score=1.0),
        ],
        bytes_per_layer_mb=20,
        split_policy="always",
    )
    assert plan.layers_for("gpu-workstation") > plan.layers_for("old-laptop")
    assert _coverage(plan) == list(range(40))


def test_high_latency_worker_is_dropped_with_reason():
    plan = plan_mesh_layers(
        26,
        _head(free_mb=2000),
        [
            _worker("fast", free_mb=3000, link_latency_ms=5),
            _worker("slow-link", free_mb=3000, link_latency_ms=400),
        ],
        bytes_per_layer_mb=20,
        split_policy="always",
        max_link_latency_ms=50,
    )
    assert "slow-link" in plan.dropped_workers
    assert any("latency" in reason for name, reason in plan.dropped if name == "slow-link")
    assert plan.layers_for("slow-link") == 0
    assert plan.layers_for("fast") > 0


def test_link_bandwidth_caps_layers_to_load_window():
    # 80 Mbps = 10 MB/s; 300s window allows 3000 MB / 20 MB per layer = 150 cap (bounded by memory 1000).
    # Use a tiny 0.2 Mbps link: 0.025 MB/s * 300s / 20 MB = 0.375 -> 0 layers -> dropped.
    plan = plan_mesh_layers(
        26,
        _head(free_mb=8000),
        [
            _worker("wired", free_mb=8000, link_mbps=80.0),
            _worker("dialup", free_mb=8000, link_mbps=0.2),
        ],
        bytes_per_layer_mb=20,
        split_policy="always",
        load_window_s=300,
    )
    assert plan.layers_for("wired") > 0
    assert plan.layers_for("dialup") == 0
    assert "dialup" in plan.dropped_workers


def test_small_worker_dropped_and_layers_go_to_remaining_devices():
    plan = plan_mesh_layers(
        26,
        _head(free_mb=4000),
        [
            _worker("tiny", free_mb=10),
            _worker("big", free_mb=4000),
        ],
        bytes_per_layer_mb=20,
        split_policy="always",
    )
    assert "tiny" in plan.dropped_workers
    assert plan.layers_for("tiny") == 0
    assert plan.layers_for("big") + plan.head_layers == 26
    assert _coverage(plan) == list(range(26))


def test_manual_layer_override_is_validated_and_applied():
    plan = plan_mesh_layers(
        26,
        _head(free_mb=4000),
        [_worker("a", free_mb=4000), _worker("b", free_mb=4000)],
        bytes_per_layer_mb=20,
        split_policy="always",
        layer_overrides={"a": 6, "b": 10},
    )
    assert plan.layers_for("a") == 6
    assert plan.layers_for("b") == 10
    assert plan.head_layers == 10
    assert _coverage(plan) == list(range(26))

    with pytest.raises(ValueError, match="exceeds its capacity"):
        plan_mesh_layers(
            26,
            _head(free_mb=4000),
            [_worker("a", free_mb=100)],
            bytes_per_layer_mb=20,
            layer_overrides={"a": 10},
        )
    with pytest.raises(ValueError, match="unknown worker"):
        plan_mesh_layers(26, _head(), [], bytes_per_layer_mb=20, layer_overrides={"ghost": 1})


def test_mesh_plan_is_compatible_with_existing_head_command_builder():
    plan = plan_mesh_layers(
        26,
        _head(free_mb=4000),
        [_worker("a", free_mb=3000), _worker("b", free_mb=3000)],
        bytes_per_layer_mb=20,
        split_policy="always",
    )
    cfg = ClusterConfig(
        model_path="m.gguf",
        workers=[
            WorkerEndpoint("a", "100.64.0.2", 50052),
            WorkerEndpoint("b", "100.64.0.3", 50052),
        ],
    )
    cmd = build_head_command(cfg, "llama-server", "internal-key", plan=plan, active_workers=cfg.workers)
    assert cmd[cmd.index("--host") + 1] == "127.0.0.1"
    assert cmd[cmd.index("--rpc") + 1] == "100.64.0.2:50052,100.64.0.3:50052"
    assert cmd[cmd.index("-dev") + 1] == "RPC0,RPC1"
    assert cmd[cmd.index("-ngl") + 1] == str(plan.worker_layers)
    ratios = [float(x) for x in cmd[cmd.index("-ts") + 1].split(",")]
    assert len(ratios) == 2
    assert abs(sum(ratios) - 1.0) < 1e-4


def test_planner_rejects_invalid_inputs():
    with pytest.raises(ValueError, match="total_layers"):
        plan_mesh_layers(0, _head(), [], bytes_per_layer_mb=20)
    with pytest.raises(ValueError, match="bytes_per_layer_mb"):
        plan_mesh_layers(26, _head(), [], bytes_per_layer_mb=0)
    with pytest.raises(ValueError, match="split_policy"):
        plan_mesh_layers(26, _head(), [], bytes_per_layer_mb=20, split_policy="bogus")
    with pytest.raises(ValueError, match="capacity|can hold"):
        plan_mesh_layers(26, _head(free_mb=100), [], bytes_per_layer_mb=20, split_policy="always")
    with pytest.raises(ValueError, match="unique"):
        plan_mesh_layers(26, _head(), [_worker("a"), _worker("a")], bytes_per_layer_mb=20)
    # A head device may be named "head"; only workers cannot use the reserved id.
    head_named_head = plan_mesh_layers(
        26,
        MeshDevice(node_id=HEAD, role="head", memory_free_mb=4000),
        [],
        bytes_per_layer_mb=20,
    )
    assert head_named_head.head_layers == 26
    with pytest.raises(ValueError, match="reserved"):
        plan_mesh_layers(26, _head(), [_worker(HEAD)], bytes_per_layer_mb=20)
    with pytest.raises(ValueError, match="conflicts"):
        plan_mesh_layers(26, _head(node_id="node-x"), [_worker("node-x")], bytes_per_layer_mb=20)


def test_useful_flops_and_rank_fraction():
    flops = useful_flops(100, 20, 7.0)
    assert flops == pytest.approx(2 * 7e9 * 120)
    assert useful_flops(None, 20, 7.0) is None
    assert useful_flops(-1, 20, 7.0) is None
    assert useful_flops(100, 20, None) is None
    assert useful_flops(100, 20, 7.0, formula_version="custom") == flops

    assert rank_layer_fraction(0, 12, 26) == pytest.approx(13 / 26)
    assert rank_layer_fraction(13, 25, 26) == pytest.approx(13 / 26)
    assert rank_layer_fraction(0, 26, 26) is None
    assert rank_layer_fraction(0, 25, 26) == 1.0
    assert rank_useful_flops(flops, 0, 12, 26) == pytest.approx(flops / 2)
    assert rank_useful_flops(None, 0, 12, 26) is None


def test_flops_per_watt_and_efficiency_multiplier_never_fake_missing_values():
    assert flops_per_watt(1000.0, 2.0) == 500.0
    assert flops_per_watt(1000.0, None) is None
    assert flops_per_watt(1000.0, 0) is None
    assert flops_per_watt(None, 2.0) is None

    policy = CreditPolicy(
        reference_flops_per_watt=100.0,
        efficiency_exponent=0.5,
        min_efficiency_multiplier=0.5,
        max_efficiency_multiplier=3.0,
    )
    assert efficiency_multiplier(None, policy) == 1.0
    assert efficiency_multiplier(100.0, policy) == pytest.approx(1.0)
    assert efficiency_multiplier(400.0, policy) == pytest.approx(2.0)
    assert efficiency_multiplier(100_000.0, policy) == 3.0
    assert efficiency_multiplier(1.0, policy) == 0.5


def test_credit_reward_rewards_efficient_workstation_more_per_flop():
    policy = CreditPolicy(
        base_rate_per_tflop=Decimal("1"),
        reference_flops_per_watt=1e11,
        efficiency_exponent=0.5,
        min_efficiency_multiplier=0.5,
        max_efficiency_multiplier=3.0,
        platform_fee_pct=Decimal("10"),
    )
    efficient = credit_reward(
        prompt_tokens=1000,
        completion_tokens=100,
        active_parameters_b=7.0,
        duration_ms=2000,
        average_power_w=100.0,
        power_source="nvml",
        policy=policy,
    )
    inefficient = credit_reward(
        prompt_tokens=1000,
        completion_tokens=100,
        active_parameters_b=7.0,
        duration_ms=2000,
        average_power_w=400.0,
        power_source="rapl",
        policy=policy,
    )
    assert efficient.eligible and inefficient.eligible
    assert efficient.useful_flops == inefficient.useful_flops
    assert efficient.efficiency_multiplier > inefficient.efficiency_multiplier
    assert efficient.reward_pending > inefficient.reward_pending
    assert efficient.power_source == "nvml"
    assert efficient.energy_wh == pytest.approx(100.0 * 2000 / 3_600_000)

    missing_power = credit_reward(
        prompt_tokens=1000,
        completion_tokens=100,
        active_parameters_b=7.0,
        average_power_w=None,
        policy=policy,
    )
    assert missing_power.eligible
    assert missing_power.efficiency_multiplier == 1.0
    assert missing_power.flops_per_watt is None
    assert missing_power.energy_wh is None

    missing_tokens = credit_reward(
        prompt_tokens=None,
        completion_tokens=100,
        active_parameters_b=7.0,
        average_power_w=100.0,
        policy=policy,
    )
    assert not missing_tokens.eligible
    assert missing_tokens.reward_pending == Decimal("0")
    assert missing_tokens.useful_flops is None


def test_credit_reward_requires_rank_window_when_distributed():
    missing_window = credit_reward(
        prompt_tokens=100,
        completion_tokens=10,
        active_parameters_b=7.0,
        total_layers=26,
    )
    assert not missing_window.eligible
    assert "layer window" in missing_window.reason

    rank = credit_reward(
        prompt_tokens=100,
        completion_tokens=10,
        active_parameters_b=7.0,
        layer_start=0,
        layer_end=12,
        total_layers=26,
        duration_ms=1000,
        average_power_w=50.0,
        power_source="nvml",
    )
    assert rank.eligible
    assert rank.useful_flops == pytest.approx(useful_flops(100, 10, 7.0) / 2)


def test_reward_transaction_is_balanced_and_idempotent_shape():
    policy = CreditPolicy(
        base_rate_per_tflop=Decimal("1"),
        reference_flops_per_watt=1e9,
        platform_fee_pct=Decimal("10"),
    )
    usages = [
        RankUsage("node-a", "user:a", 1000, 100, 7.0, 0, 12, 26, 1000, 100.0, "nvml"),
        RankUsage("node-b", "user:b", 1000, 100, 7.0, 13, 25, 26, 1200, 150.0, "rapl"),
        RankUsage("node-c", "user:c", None, 100, 7.0, 0, 12, 26, 1000, 100.0, "unknown"),
    ]
    lines, rewards = build_reward_transaction(
        requester_account_id="user:requester",
        rank_usages=usages,
        policy=policy,
    )
    assert rewards[0].eligible and rewards[1].eligible
    assert not rewards[2].eligible
    assert sum(line.amount for line in lines) == Decimal("0")
    assert sum(1 for line in lines if line.kind == "charge") == 1
    kinds = {line.kind for line in lines}
    assert {"charge", "reward_pending", "fee"} <= kinds
    charge = next(line for line in lines if line.kind == "charge")
    assert charge.amount < 0
    assert charge.account_id == "user:requester"

    empty_lines, _ = build_reward_transaction(
        requester_account_id="user:requester",
        rank_usages=[usages[2]],
        policy=policy,
    )
    assert empty_lines == []
