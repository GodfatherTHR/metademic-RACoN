"""RACoN Mesh Runtime (RMR) — native model-parallel serving on llama.cpp RPC."""

from .planner import (
    HEAD,
    MeshAssignment,
    MeshDevice,
    MeshPlan,
    plan_mesh_layers,
)
from .credits import (
    DEFAULT_CREDIT_POLICY,
    CreditPolicy,
    CreditReward,
    LedgerLine,
    RankUsage,
    build_reward_transaction,
    credit_reward,
    efficiency_multiplier,
    flops_per_watt,
    rank_layer_fraction,
    useful_flops,
)

__all__ = [
    "HEAD",
    "MeshAssignment",
    "MeshDevice",
    "MeshPlan",
    "plan_mesh_layers",
    "DEFAULT_CREDIT_POLICY",
    "CreditPolicy",
    "CreditReward",
    "LedgerLine",
    "RankUsage",
    "build_reward_transaction",
    "credit_reward",
    "efficiency_multiplier",
    "flops_per_watt",
    "rank_layer_fraction",
    "useful_flops",
]
