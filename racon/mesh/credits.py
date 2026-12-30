"""Measured FLOPs-per-Watt credit accounting primitives for RACoN Mesh Runtime.

Rules:
- Never fabricate measurements. Missing token counts, model parameters, or power readings
  produce ``None`` / ineligible rewards; baseline multiplier 1.0 is used only when no
  efficiency measurement exists (policy, not a fake sensor reading).
- Credits are internal coordination units (RCC). No withdrawal/cash-out logic lives here.
- All arithmetic is explicit and versioned so ledger entries can be audited and reproduced.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal, ROUND_DOWN
from typing import Iterable, List, Mapping, Optional, Sequence, Tuple

FORMULA_VERSION = "rmr-flops-v1"
CURRENCY = "RCC"
_QUANT = Decimal("0.000001")


@dataclass(frozen=True)
class CreditPolicy:
    base_rate_per_tflop: Decimal = Decimal("1.0")
    reference_flops_per_watt: float = 1.0e10
    efficiency_exponent: float = 0.5
    min_efficiency_multiplier: float = 0.5
    max_efficiency_multiplier: float = 3.0
    platform_fee_pct: Decimal = Decimal("10")
    pending_vesting_seconds: int = 3600
    max_daily_reward_per_user: Optional[Decimal] = None

    def validate(self) -> None:
        if self.base_rate_per_tflop <= 0:
            raise ValueError("base_rate_per_tflop must be positive")
        if self.reference_flops_per_watt <= 0:
            raise ValueError("reference_flops_per_watt must be positive")
        if self.efficiency_exponent <= 0:
            raise ValueError("efficiency_exponent must be positive")
        if self.min_efficiency_multiplier <= 0:
            raise ValueError("min_efficiency_multiplier must be positive")
        if self.max_efficiency_multiplier < self.min_efficiency_multiplier:
            raise ValueError("max_efficiency_multiplier must be >= min_efficiency_multiplier")
        if not (Decimal("0") <= self.platform_fee_pct <= Decimal("100")):
            raise ValueError("platform_fee_pct must be between 0 and 100")
        if self.pending_vesting_seconds < 0:
            raise ValueError("pending_vesting_seconds must be non-negative")


DEFAULT_CREDIT_POLICY = CreditPolicy()


def _valid_tokens(prompt_tokens: Optional[int], completion_tokens: Optional[int]) -> Optional[Tuple[int, int]]:
    if prompt_tokens is None or completion_tokens is None:
        return None
    try:
        prompt = int(prompt_tokens)
        completion = int(completion_tokens)
    except (TypeError, ValueError):
        return None
    if prompt < 0 or completion < 0:
        return None
    return prompt, completion


def useful_flops(
    prompt_tokens: Optional[int],
    completion_tokens: Optional[int],
    active_parameters_b: Optional[float],
    *,
    formula_version: str = FORMULA_VERSION,
) -> Optional[float]:
    """Approximate measured compute FLOPs for a dense/MoE model using active parameters.

    ``2 * active_params * total_tokens`` is the standard transformer inference FLOPs proxy
    (multiply-add counted as two ops). For MoE models pass active (not total) parameters.
    """
    tokens = _valid_tokens(prompt_tokens, completion_tokens)
    if tokens is None:
        return None
    try:
        params_b = float(active_parameters_b) if active_parameters_b is not None else 0.0
    except (TypeError, ValueError):
        return None
    if params_b <= 0:
        return None
    prompt, completion = tokens
    total = prompt + completion
    if total <= 0:
        return 0.0
    _ = formula_version
    return 2.0 * params_b * 1_000_000_000 * total


def rank_layer_fraction(
    layer_start: int,
    layer_end: int,
    total_layers: int,
) -> Optional[float]:
    """Fraction of model layers executed by one rank (used to split useful FLOPs)."""
    try:
        start = int(layer_start)
        end = int(layer_end)
        total = int(total_layers)
    except (TypeError, ValueError):
        return None
    if total <= 0 or start < 0 or end < start or end >= total:
        return None
    return (end - start + 1) / total


def rank_useful_flops(
    total_flops: Optional[float],
    layer_start: int,
    layer_end: int,
    total_layers: int,
) -> Optional[float]:
    if total_flops is None or total_flops < 0:
        return None
    fraction = rank_layer_fraction(layer_start, layer_end, total_layers)
    if fraction is None:
        return None
    return float(total_flops) * fraction


def flops_per_watt(useful_compute_flops: Optional[float], average_power_w: Optional[float]) -> Optional[float]:
    """Measured efficiency. Returns ``None`` when either measurement is missing/invalid."""
    if useful_compute_flops is None or average_power_w is None:
        return None
    try:
        watts = float(average_power_w)
        compute = float(useful_compute_flops)
    except (TypeError, ValueError):
        return None
    if watts <= 0 or compute < 0:
        return None
    return compute / watts


def efficiency_multiplier(
    measured_flops_per_watt: Optional[float],
    policy: CreditPolicy = DEFAULT_CREDIT_POLICY,
) -> float:
    """Capped efficiency multiplier. Missing measurement gives baseline 1.0 (no fake bonus)."""
    policy.validate()
    if measured_flops_per_watt is None:
        return 1.0
    try:
        value = float(measured_flops_per_watt)
    except (TypeError, ValueError):
        return 1.0
    if value <= 0 or value != value or value in (float("inf"), float("-inf")):
        return 1.0
    ratio = value / float(policy.reference_flops_per_watt)
    raw = ratio ** float(policy.efficiency_exponent)
    return max(
        float(policy.min_efficiency_multiplier),
        min(float(policy.max_efficiency_multiplier), raw),
    )


@dataclass(frozen=True)
class CreditReward:
    eligible: bool
    useful_flops: Optional[float]
    base_credits: Decimal
    efficiency_multiplier: float
    reward_pending: Decimal
    average_power_w: Optional[float]
    energy_wh: Optional[float]
    flops_per_watt: Optional[float]
    power_source: str
    formula_version: str = FORMULA_VERSION
    reason: str = ""

    def to_dict(self) -> dict:
        return {
            "eligible": self.eligible,
            "useful_flops": self.useful_flops,
            "base_credits": str(self.base_credits),
            "efficiency_multiplier": self.efficiency_multiplier,
            "reward_pending": str(self.reward_pending),
            "average_power_w": self.average_power_w,
            "energy_wh": self.energy_wh,
            "flops_per_watt": self.flops_per_watt,
            "power_source": self.power_source,
            "formula_version": self.formula_version,
            "reason": self.reason,
        }


def _quantize(value: Decimal) -> Decimal:
    return value.quantize(_QUANT, rounding=ROUND_DOWN)


def credit_reward(
    *,
    prompt_tokens: Optional[int],
    completion_tokens: Optional[int],
    active_parameters_b: Optional[float],
    layer_start: Optional[int] = None,
    layer_end: Optional[int] = None,
    total_layers: Optional[int] = None,
    duration_ms: Optional[float] = None,
    average_power_w: Optional[float] = None,
    power_source: str = "unknown",
    policy: CreditPolicy = DEFAULT_CREDIT_POLICY,
) -> CreditReward:
    """Compute a pending credit reward for one accepted unit of work on one node/rank."""
    policy.validate()
    if policy is None:
        policy = DEFAULT_CREDIT_POLICY
    total_flops = useful_flops(prompt_tokens, completion_tokens, active_parameters_b)
    if total_flops is None:
        return CreditReward(
            eligible=False,
            useful_flops=None,
            base_credits=Decimal("0"),
            efficiency_multiplier=1.0,
            reward_pending=Decimal("0"),
            average_power_w=None,
            energy_wh=None,
            flops_per_watt=None,
            power_source=power_source or "unknown",
            reason="missing/unknown token or parameter measurements",
        )
    node_flops = total_flops
    if total_layers is not None:
        if layer_start is None or layer_end is None:
            return CreditReward(
                eligible=False,
                useful_flops=None,
                base_credits=Decimal("0"),
                efficiency_multiplier=1.0,
                reward_pending=Decimal("0"),
                average_power_w=None,
                energy_wh=None,
                flops_per_watt=None,
                power_source=power_source or "unknown",
                reason="rank layer window not measured",
            )
        split = rank_useful_flops(total_flops, layer_start, layer_end, total_layers)
        if split is None:
            return CreditReward(
                eligible=False,
                useful_flops=None,
                base_credits=Decimal("0"),
                efficiency_multiplier=1.0,
                reward_pending=Decimal("0"),
                average_power_w=None,
                energy_wh=None,
                flops_per_watt=None,
                power_source=power_source or "unknown",
                reason="invalid rank layer window",
            )
        node_flops = split

    watts: Optional[float]
    try:
        watts = float(average_power_w) if average_power_w is not None else None
    except (TypeError, ValueError):
        watts = None
    if watts is not None and (watts <= 0 or watts != watts or watts in (float("inf"), float("-inf"))):
        watts = None
    energy_wh: Optional[float] = None
    if watts is not None and duration_ms is not None:
        try:
            hours = max(0.0, float(duration_ms)) / 3_600_000.0
            energy_wh = watts * hours
        except (TypeError, ValueError):
            energy_wh = None
    measured_fpw = flops_per_watt(node_flops, watts)
    multiplier = efficiency_multiplier(measured_fpw, policy)
    base = _quantize((Decimal(str(node_flops)) / Decimal("1000000000000")) * policy.base_rate_per_tflop)
    reward = _quantize(base * Decimal(str(multiplier)))
    return CreditReward(
        eligible=True,
        useful_flops=node_flops,
        base_credits=base,
        efficiency_multiplier=multiplier,
        reward_pending=reward,
        average_power_w=watts,
        energy_wh=energy_wh,
        flops_per_watt=measured_fpw,
        power_source=power_source or "unknown",
    )


@dataclass(frozen=True)
class RankUsage:
    node_id: str
    account_id: str
    prompt_tokens: Optional[int]
    completion_tokens: Optional[int]
    active_parameters_b: Optional[float]
    layer_start: Optional[int] = None
    layer_end: Optional[int] = None
    total_layers: Optional[int] = None
    duration_ms: Optional[float] = None
    average_power_w: Optional[float] = None
    power_source: str = "unknown"


@dataclass(frozen=True)
class LedgerLine:
    account_id: str
    kind: str
    amount: Decimal
    currency: str = CURRENCY
    metadata: Mapping[str, object] = field(default_factory=dict)


def build_reward_transaction(
    *,
    requester_account_id: str,
    rank_usages: Sequence[RankUsage],
    policy: CreditPolicy = DEFAULT_CREDIT_POLICY,
    platform_account_id: str = "platform:fees",
) -> Tuple[List[LedgerLine], List[CreditReward]]:
    """Build a balanced double-entry ledger transaction for one completed cluster request.

    Requester is charged the total pending rewards + platform fee (gross). Contributor
    accounts receive pending rewards; platform receives the fee. Sum of signed amounts is 0.
    Ineligible ranks are excluded (no fabricated reward). Duplicate account ids are summed.
    """
    policy.validate()
    rewards: List[CreditReward] = []
    pending_by_account: dict[str, Decimal] = {}
    for usage in rank_usages:
        reward = credit_reward(
            prompt_tokens=usage.prompt_tokens,
            completion_tokens=usage.completion_tokens,
            active_parameters_b=usage.active_parameters_b,
            layer_start=usage.layer_start,
            layer_end=usage.layer_end,
            total_layers=usage.total_layers,
            duration_ms=usage.duration_ms,
            average_power_w=usage.average_power_w,
            power_source=usage.power_source,
            policy=policy,
        )
        rewards.append(reward)
        if reward.eligible and reward.reward_pending > 0:
            pending_by_account[usage.account_id] = (
                pending_by_account.get(usage.account_id, Decimal("0")) + reward.reward_pending
            )
    gross_rewards = sum(pending_by_account.values(), Decimal("0"))
    if gross_rewards <= 0:
        return [], rewards
    fee = _quantize(gross_rewards * policy.platform_fee_pct / Decimal("100"))
    total_charge = _quantize(gross_rewards + fee)
    lines: List[LedgerLine] = []
    if total_charge > 0:
        lines.append(
            LedgerLine(
                account_id=requester_account_id,
                kind="charge",
                amount=-total_charge,
                metadata={"ref": "mesh_request"},
            )
        )
    for account_id, amount in sorted(pending_by_account.items()):
        if amount <= 0:
            continue
        lines.append(
            LedgerLine(
                account_id=account_id,
                kind="reward_pending",
                amount=amount,
                metadata={"source": "mesh_rank"},
            )
        )
    if fee > 0:
        lines.append(
            LedgerLine(
                account_id=platform_account_id,
                kind="fee",
                amount=fee,
                metadata={"platform_fee_pct": str(policy.platform_fee_pct)},
            )
        )
    # The requester charge equals rewards + fee (quantized consistently). Verify balance.
    balance = sum((line.amount for line in lines), Decimal("0"))
    if balance != 0:
        raise ValueError(f"unbalanced credit transaction: {balance}")
    return lines, rewards
