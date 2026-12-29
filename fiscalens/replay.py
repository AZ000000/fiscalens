"""Offline, chronological cost replay.

No model calls. Each session is replayed in time order against a simulated
prefix cache, so a policy (long TTL, window cut, cold compaction, step cap, model
swap, long-context cap) can be priced before it touches production. The baseline
is itself simulated; if it does not land within ``maxFitErrorPct`` of the real
bill, the result is marked ``MODEL_MISMATCH`` instead of pretending.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field

from .pricing import PriceCatalog
from .types import LlmEvent, TraceSet, known, unavailable

TTL_MS = {"5m": 5 * 60 * 1000, "1h": 60 * 60 * 1000}


@dataclass
class ReplayPolicy:
    name: str
    rule: str = "baseline"
    adapter: str = "builtin"
    description: str = ""
    cache_ttl: str | None = None
    trigger_tokens: int = 0
    target_prefix_tokens: int = 0
    summary_tokens: int = 0
    max_steps: int = 0
    model: str | None = None
    overhead_cost_per_trigger_usd: float = 0.0
    preserve_warm_cache: bool = False


@dataclass
class VariantSummary:
    name: str
    events: int = 0
    sessions: int = 0
    triggered: int = 0
    warm_hits: int = 0
    cold_misses: int = 0
    cache_write_tokens: int = 0
    cache_read_tokens: int = 0
    uncached_tokens: int = 0
    output_tokens: int = 0
    cost_micro_usd: int = 0
    buckets: dict = field(default_factory=lambda: {
        "uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0,
        "output": 0, "cliffSurcharge": 0, "overhead": 0,
    })

    @property
    def daily_cost(self) -> int:
        return self.cost_micro_usd

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "eventsReplayed": self.events,
            "sessionsReplayed": self.sessions,
            "triggeredEvents": self.triggered,
            "warmHits": self.warm_hits,
            "coldMisses": self.cold_misses,
            "bucketsMicroUsd": self.buckets,
            "totalCostMicroUsd": self.cost_micro_usd,
        }


@dataclass
class ReplayVerdict:
    variant: str
    verdict: str
    daily_delta_micro_usd: int
    daily_delta_pct: float
    monthly_delta_micro_usd: int
    reasons: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "variantName": self.variant,
            "verdict": self.verdict,
            "dailyDeltaMicroUsd": self.daily_delta_micro_usd,
            "dailyDeltaPct": round(self.daily_delta_pct, 4),
            "monthlyDeltaMicroUsd": self.monthly_delta_micro_usd,
            "reasons": self.reasons,
        }


@dataclass
class ReplayResult:
    feature: str
    trace_source: str
    days_covered: float
    events: int
    sessions: int
    actual_daily_spend_micro_usd: int
    baseline_fit_error_pct: float | None
    max_fit_error_pct: float
    baseline: VariantSummary
    variants: list[VariantSummary]
    verdicts: list[ReplayVerdict]

    def to_dict(self) -> dict:
        return {
            "schemaVersion": "fiscalens.replay.v1",
            "feature": self.feature,
            "traceSourcePath": self.trace_source,
            "daysCovered": round(self.days_covered, 3),
            "eventsReplayed": self.events,
            "sessionsReplayed": self.sessions,
            "actualDailySpendMicroUsd": known(self.actual_daily_spend_micro_usd).to_dict()
            if self.actual_daily_spend_micro_usd
            else unavailable("no_reported_cost").to_dict(),
            "baselineFitErrorPct": None if self.baseline_fit_error_pct is None else round(self.baseline_fit_error_pct, 4),
            "maxFitErrorPct": self.max_fit_error_pct,
            "baseline": self.baseline.to_dict(),
            "candidates": [v.to_dict() for v in self.variants],
            "verdicts": [v.to_dict() for v in self.verdicts],
        }


def _entry(catalog: PriceCatalog, model: str):
    return catalog.match(model)


def _primary_model(events: list[LlmEvent], policy: ReplayPolicy) -> str:
    if policy.model:
        return policy.model
    counts: dict[str, int] = defaultdict(int)
    for event in events:
        counts[event.model_id] += 1
    return max(counts.items(), key=lambda kv: kv[1])[0] if counts else "unknown"


def _simulate_session(
    events: list[LlmEvent],
    policy: ReplayPolicy,
    catalog: PriceCatalog,
    default_ttl: str,
    summary: VariantSummary,
) -> int:
    """Replay one session.

    The baseline replays the observed cache behaviour bucket for bucket, so it
    lands on the real bill. Candidates start from the same observation and only
    override what their policy actually changes (TTL warmth, prefix cap,
    compaction, step limit, model) — anything else stays observed.
    """
    observed = policy.rule == "baseline"
    ttl = TTL_MS.get(policy.cache_ttl or default_ttl, TTL_MS["5m"])
    model = _primary_model(events, policy)
    entry = _entry(catalog, model)
    read_price = entry.cache_read_per_mtok if entry else 0.0
    write_price = entry.cache_write_short_per_mtok if entry else 0.0
    input_price = entry.input_per_mtok if entry else 0.0
    output_price = entry.output_per_mtok if entry else 0.0
    threshold = entry.long_context_threshold if entry else None
    input_mult = entry.long_context_input_multiplier if entry else None

    last_prefix = 0
    last_at = None
    compacted = False
    total = 0

    for step, event in enumerate(events):
        if policy.max_steps and step >= policy.max_steps and policy.rule == "step_cap":
            break

        prefix = max(1, event.total_input_tokens or event.input_tokens)
        read = event.cache_read_tokens
        write = event.cache_write_short_tokens + event.cache_write_long_tokens
        uncached = event.input_tokens

        if not observed:
            target = prefix
            if policy.rule in ("window_cut", "long_context_cap") and policy.target_prefix_tokens:
                target = min(prefix, policy.target_prefix_tokens)
            elif policy.rule == "cold_compaction" and policy.trigger_tokens and prefix > policy.trigger_tokens:
                if not compacted:
                    compacted = True
                    overhead = int(round((policy.summary_tokens or 0) * input_price))
                    summary.buckets["overhead"] += overhead
                    total += overhead
                target = min(prefix, policy.summary_tokens or prefix)
            if target != prefix:
                ratio = target / prefix
                read = int(read * ratio)
                write = int(write * ratio)
                uncached = int(uncached * ratio)
                prefix = target

            if policy.rule == "cache_ttl" and last_at is not None:
                gap = event.timestamp_ms - last_at
                if gap <= ttl and read == 0 and last_prefix > 0:
                    read = min(prefix, last_prefix)
                    write = max(0, prefix - read)
                    uncached = 0

        summary.cache_read_tokens += read
        summary.cache_write_tokens += write
        summary.uncached_tokens += uncached
        summary.output_tokens += event.output_tokens
        if read > 0:
            summary.warm_hits += 1
        else:
            summary.cold_misses += 1

        read_cost = int(round(read * read_price))
        write_cost = int(round(write * write_price))
        uncached_cost = int(round(uncached * input_price))
        output_cost = int(round(event.output_tokens * output_price))
        cliff = 0
        if threshold and prefix > threshold and input_mult:
            cliff = int(round((input_mult - 1) * (read_cost + write_cost + uncached_cost)))
        summary.buckets["cacheRead"] += read_cost
        summary.buckets["cacheWrite"] += write_cost
        summary.buckets["uncachedInput"] += uncached_cost
        summary.buckets["output"] += output_cost
        summary.buckets["cliffSurcharge"] += cliff
        total += read_cost + write_cost + uncached_cost + output_cost + cliff

        last_prefix, last_at = prefix, event.timestamp_ms

    return total


def replay(
    trace_set: TraceSet,
    catalog: PriceCatalog,
    policies: list[ReplayPolicy],
    feature: str | None = None,
    default_ttl: str = "5m",
    max_fit_error_pct: float = 0.15,
    min_savings_pct: float = 0.03,
    min_daily_savings_usd: float = 0.5,
) -> ReplayResult:
    events = [e for e in trace_set.events if feature is None or e.feature_key == feature]
    sessions: dict[str, list[LlmEvent]] = defaultdict(list)
    for event in events:
        sessions[event.session_id or event.run_key].append(event)
    for items in sessions.values():
        items.sort(key=lambda e: (e.timestamp_ms, e.iteration_index))

    days = max(1 / 24, trace_set.window_days)
    actual_total = 0
    for event in events:
        if event.reported_cost_usd is not None:
            actual_total += int(round(event.reported_cost_usd * 1_000_000))
    actual_daily = int(round(actual_total / days))

    baseline_policy = ReplayPolicy(name="baseline", rule="baseline")
    variants: list[VariantSummary] = []
    for policy in [baseline_policy, *policies]:
        summary = VariantSummary(name=policy.name)
        summary.sessions = len(sessions)
        for items in sessions.values():
            summary.events += len(items)
            summary.cost_micro_usd += _simulate_session(items, policy, catalog, default_ttl, summary)
        summary.cost_micro_usd = int(summary.cost_micro_usd / days)
        variants.append(summary)

    baseline = variants[0]
    daily_baseline = baseline.cost_micro_usd
    fit_error = None
    if actual_daily > 0 and daily_baseline > 0:
        fit_error = abs(daily_baseline - actual_daily) / actual_daily

    verdicts: list[ReplayVerdict] = []
    for variant in variants[1:]:
        delta = variant.cost_micro_usd - daily_baseline
        pct = delta / daily_baseline if daily_baseline else 0.0
        reasons = []
        if fit_error is not None and fit_error > max_fit_error_pct:
            verdict = "MODEL_MISMATCH"
            reasons.append(f"baseline fit error {fit_error:.1%} exceeds {max_fit_error_pct:.0%}")
        elif delta > 0:
            verdict = "COST_REGRESSION"
            reasons.append("candidate costs more per day than baseline")
        elif abs(delta) < min_daily_savings_usd * 1_000_000 or abs(pct) < min_savings_pct:
            verdict = "ZERO_IMPACT"
            reasons.append("daily delta below the materiality threshold")
        else:
            verdict = "COST_VERIFIED"
            reasons.append(f"saves {-pct:.1%} of daily spend with no prompt content change")
        verdicts.append(
            ReplayVerdict(
                variant=variant.name,
                verdict=verdict,
                daily_delta_micro_usd=delta,
                daily_delta_pct=pct,
                monthly_delta_micro_usd=delta * 30,
                reasons=reasons,
            )
        )

    return ReplayResult(
        feature=feature or "all",
        trace_source=trace_set.source_path,
        days_covered=days,
        events=len(events),
        sessions=len(sessions),
        actual_daily_spend_micro_usd=actual_daily,
        baseline_fit_error_pct=fit_error,
        max_fit_error_pct=max_fit_error_pct,
        baseline=baseline,
        variants=variants[1:],
        verdicts=verdicts,
    )


def default_policies() -> list[ReplayPolicy]:
    return [
        ReplayPolicy(name="1h cache TTL", rule="cache_ttl", cache_ttl="1h",
                     description="Keep prefixes warm across gaps longer than 5 minutes."),
        ReplayPolicy(name="Window cut to 24k", rule="window_cut", target_prefix_tokens=24_000,
                     description="Cap replayed prefix at 24k tokens."),
        ReplayPolicy(name="Cold compaction at 60k", rule="cold_compaction",
                     trigger_tokens=60_000, summary_tokens=8_000,
                     description="Replace oversized history with an 8k summary once."),
        ReplayPolicy(name="Long-context cap 180k", rule="long_context_cap", target_prefix_tokens=180_000,
                     description="Stay below the long-context price cliff."),
        ReplayPolicy(name="Step cap 12", rule="step_cap", max_steps=12,
                     description="Stop paying for runs that never converge."),
    ]
