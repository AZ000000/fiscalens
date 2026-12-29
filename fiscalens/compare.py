"""Post-deploy bill verification.

Compares a before window and an after window of production traces on a traffic
normalized basis ($/1k calls), with a Laspeyres mix adjustment when traffic
composition shifts, so "we serve more cheap calls" cannot masquerade as savings.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field

from .pricing import PriceCatalog, price_event
from .types import LlmEvent, TraceSet


@dataclass
class WindowMetrics:
    label: str
    span_days: float
    calls: int
    runs: int
    sessions: int
    cost_micro_usd: int
    cost_per_1k_calls_micro_usd: int
    cache_hit_rate: float
    cache_write_per_1k_micro_usd: int
    avg_input_tokens: float
    avg_output_tokens: float
    avg_steps_per_run: float
    error_rate: float
    p50_latency_ms: int | None
    p95_latency_ms: int | None
    buckets_per_1k: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "label": self.label,
            "spanDays": round(self.span_days, 3),
            "calls": self.calls,
            "runs": self.runs,
            "sessions": self.sessions,
            "totalCostMicroUsd": self.cost_micro_usd,
            "costPer1kCallsMicroUsd": self.cost_per_1k_calls_micro_usd,
            "cacheHitRate": round(self.cache_hit_rate, 4),
            "cacheWritePer1kCallsMicroUsd": self.cache_write_per_1k_micro_usd,
            "avgInputTokens": round(self.avg_input_tokens, 1),
            "avgOutputTokens": round(self.avg_output_tokens, 1),
            "avgStepsPerRun": round(self.avg_steps_per_run, 2),
            "errorRate": round(self.error_rate, 4),
            "p50LatencyMs": self.p50_latency_ms,
            "p95LatencyMs": self.p95_latency_ms,
            "bucketsPer1kCallsMicroUsd": self.buckets_per_1k,
        }


@dataclass
class FeatureDelta:
    feature: str
    before_calls: int
    after_calls: int
    before_per_1k: int
    after_per_1k: int
    unit_cost_delta_pct: float
    cache_hit_delta_pp: float
    error_rate_delta_pp: float

    def to_dict(self) -> dict:
        return {
            "feature": self.feature,
            "beforeCalls": self.before_calls,
            "afterCalls": self.after_calls,
            "beforePer1kMicroUsd": self.before_per_1k,
            "afterPer1kMicroUsd": self.after_per_1k,
            "unitCostDeltaPct": round(self.unit_cost_delta_pct, 4),
            "cacheHitDeltaPp": round(self.cache_hit_delta_pp, 4),
            "errorRateDeltaPp": round(self.error_rate_delta_pp, 4),
        }


@dataclass
class CompareResult:
    before: WindowMetrics
    after: WindowMetrics
    verdict: str
    flags: list[str]
    raw_unit_cost_delta_pct: float
    mix_adjusted_unit_cost_delta_pct: float | None
    effective_unit_cost_delta_pct: float
    feature_mix_shift_pct: float
    annualized_delta_micro_usd: int
    by_feature: list[FeatureDelta]
    reasons: list[str]
    expected_delta_pct: float | None = None

    def to_dict(self) -> dict:
        return {
            "schemaVersion": "fiscalens.compare.v1",
            "verdict": self.verdict,
            "flags": self.flags,
            "before": self.before.to_dict(),
            "after": self.after.to_dict(),
            "rawUnitCostDeltaPct": round(self.raw_unit_cost_delta_pct, 4),
            "mixAdjustedUnitCostDeltaPct": None
            if self.mix_adjusted_unit_cost_delta_pct is None
            else round(self.mix_adjusted_unit_cost_delta_pct, 4),
            "effectiveUnitCostDeltaPct": round(self.effective_unit_cost_delta_pct, 4),
            "featureMixShiftPct": round(self.feature_mix_shift_pct, 4),
            "annualizedDeltaMicroUsd": self.annualized_delta_micro_usd,
            "byFeature": [f.to_dict() for f in self.by_feature],
            "reasons": self.reasons,
            "expectedDeltaPct": self.expected_delta_pct,
        }


def _metrics(events: list[LlmEvent], catalog: PriceCatalog, label: str, span_days: float) -> WindowMetrics:
    calls = len(events)
    cost = 0
    cache_read = 0
    eligible = 0
    write_cost = 0
    input_tokens = 0
    output_tokens = 0
    errors = 0
    latencies = []
    runs: dict[str, int] = defaultdict(int)
    sessions = set()
    buckets = {"uncachedInput": 0, "cacheRead": 0, "cacheWrite": 0, "output": 0, "cliffSurcharge": 0}
    for event in events:
        priced = price_event(event, catalog)
        if priced.cash_cost_micro_usd.known:
            cost += priced.cash_cost_micro_usd.value
        write_cost += priced.buckets.cache_write_short + priced.buckets.cache_write_long
        buckets["uncachedInput"] += priced.buckets.uncached_input
        buckets["cacheRead"] += priced.buckets.cache_read
        buckets["cacheWrite"] += priced.buckets.cache_write_short + priced.buckets.cache_write_long
        buckets["output"] += priced.buckets.output
        buckets["cliffSurcharge"] += priced.buckets.long_context_surcharge
        cache_read += event.cache_read_tokens
        eligible += event.eligible_prefix_tokens or event.total_input_tokens
        input_tokens += event.total_input_tokens
        output_tokens += event.output_tokens
        if event.status != "ok":
            errors += 1
        if event.duration_ms is not None:
            latencies.append(event.duration_ms)
        runs[event.run_key] += 1
        if event.session_id:
            sessions.add(event.session_id)

    scale = 1000 / calls if calls else 0
    latencies.sort()

    def percentile(ratio: float) -> int | None:
        if not latencies:
            return None
        return latencies[min(len(latencies) - 1, int(round(ratio * (len(latencies) - 1))))]

    return WindowMetrics(
        label=label,
        span_days=span_days,
        calls=calls,
        runs=len(runs),
        sessions=len(sessions),
        cost_micro_usd=cost,
        cost_per_1k_calls_micro_usd=int(round(cost * scale)),
        cache_hit_rate=(cache_read / eligible) if eligible else 0.0,
        cache_write_per_1k_micro_usd=int(round(write_cost * scale)),
        avg_input_tokens=input_tokens / calls if calls else 0,
        avg_output_tokens=output_tokens / calls if calls else 0,
        avg_steps_per_run=(calls / len(runs)) if runs else 0,
        error_rate=errors / calls if calls else 0,
        p50_latency_ms=percentile(0.5),
        p95_latency_ms=percentile(0.95),
        buckets_per_1k={k: int(round(v * scale)) for k, v in buckets.items()},
    )


def _feature_unit_costs(events: list[LlmEvent], catalog: PriceCatalog) -> dict[str, tuple[int, int]]:
    grouped: dict[str, list[LlmEvent]] = defaultdict(list)
    for event in events:
        grouped[event.feature_key].append(event)
    result = {}
    for feature, items in grouped.items():
        cost = 0
        for event in items:
            priced = price_event(event, catalog)
            if priced.cash_cost_micro_usd.known:
                cost += priced.cash_cost_micro_usd.value
        result[feature] = (len(items), cost)
    return result


def compare(
    before_events: list[LlmEvent],
    after_events: list[LlmEvent],
    catalog: PriceCatalog,
    before_days: float,
    after_days: float,
    expected_delta_pct: float | None = None,
) -> CompareResult:
    before = _metrics(before_events, catalog, "before", before_days)
    after = _metrics(after_events, catalog, "after", after_days)
    flags: list[str] = []
    reasons: list[str] = []

    raw_delta = (
        (after.cost_per_1k_calls_micro_usd - before.cost_per_1k_calls_micro_usd)
        / before.cost_per_1k_calls_micro_usd
        if before.cost_per_1k_calls_micro_usd
        else 0.0
    )

    before_features = _feature_unit_costs(before_events, catalog)
    after_features = _feature_unit_costs(after_events, catalog)
    before_total = sum(c for c, _ in before_features.values()) or 1
    after_total = sum(c for c, _ in after_features.values()) or 1

    mix_shift = 0.0
    for feature, (calls, _) in before_features.items():
        after_share = after_features.get(feature, (0, 0))[0] / after_total
        mix_shift += abs(after_share - calls / before_total)
    mix_shift /= 2

    adjusted = None
    if before.calls and after.calls:
        before_cost = 0.0
        after_cost = 0.0
        for feature, (calls, cost) in before_features.items():
            after_calls, after_cost_feature = after_features.get(feature, (0, 0))
            if not calls or not after_calls:
                continue
            weight = calls / before_total
            before_cost += weight * (cost / calls * 1000)
            after_cost += weight * (after_cost_feature / after_calls * 1000)
        if before_cost:
            adjusted = (after_cost - before_cost) / before_cost

    if mix_shift >= 0.2:
        flags.append("MIX_SHIFT_WARNING")
        reasons.append("feature mix shifted ≥20%; headline uses Laspeyres adjustment")

    effective = adjusted if (mix_shift >= 0.2 and adjusted is not None) else raw_delta
    if effective <= -0.05:
        verdict = "SAVINGS_REALIZED"
    elif effective >= 0.05:
        verdict = "PROD_REGRESSION"
    else:
        verdict = "NO_CHANGE"
    if expected_delta_pct is not None and effective > expected_delta_pct * 0.5:
        verdict = "BELOW_EXPECTATION"
        reasons.append(f"expected {expected_delta_pct:.1%}, realized {effective:.1%}")

    if before.calls < 100 or after.calls < 100:
        flags.append("INSUFFICIENT_CALLS")
    if before.span_days < 0.5 or after.span_days < 0.5:
        flags.append("INSUFFICIENT_DURATION")
    if after.avg_steps_per_run > before.avg_steps_per_run * 1.2:
        flags.append("STEP_INFLATION")
        reasons.append("avg steps per run grew >20%")
    if after.error_rate - before.error_rate >= 0.02:
        flags.append("ERROR_RATE_SPIKE")
        reasons.append("error rate up ≥2pp")
    if before.p95_latency_ms and after.p95_latency_ms and after.p95_latency_ms > before.p95_latency_ms * 1.3:
        flags.append("LATENCY_REGRESSION")
        reasons.append("p95 latency up >30%")
    if before.cache_hit_rate - after.cache_hit_rate >= 0.05:
        flags.append("CACHE_HIT_DROP")
        reasons.append("cache hit rate dropped ≥5pp")

    if flags and set(flags) & {"INSUFFICIENT_CALLS", "INSUFFICIENT_DURATION"}:
        verdict = "INSUFFICIENT_DATA"

    by_feature = []
    for feature, (calls, cost) in before_features.items():
        after_calls, after_cost = after_features.get(feature, (0, 0))
        if not calls or not after_calls:
            continue
        before_unit = cost / calls * 1000
        after_unit = after_cost / after_calls * 1000
        by_feature.append(
            FeatureDelta(
                feature=feature,
                before_calls=calls,
                after_calls=after_calls,
                before_per_1k=int(round(before_unit)),
                after_per_1k=int(round(after_unit)),
                unit_cost_delta_pct=(after_unit - before_unit) / before_unit if before_unit else 0.0,
                cache_hit_delta_pp=0.0,
                error_rate_delta_pp=0.0,
            )
        )

    monthly_delta = (after.cost_per_1k_calls_micro_usd - before.cost_per_1k_calls_micro_usd) * (after.calls / max(1, after.span_days) / 1000) * 30
    return CompareResult(
        before=before,
        after=after,
        verdict=verdict,
        flags=flags,
        raw_unit_cost_delta_pct=raw_delta,
        mix_adjusted_unit_cost_delta_pct=adjusted,
        effective_unit_cost_delta_pct=effective,
        feature_mix_shift_pct=mix_shift,
        annualized_delta_micro_usd=int(monthly_delta),
        by_feature=by_feature,
        reasons=reasons,
        expected_delta_pct=expected_delta_pct,
    )


def split_traces(trace_set: TraceSet, split_at_ms: int) -> tuple[list[LlmEvent], list[LlmEvent], float, float]:
    before = [e for e in trace_set.events if e.timestamp_ms < split_at_ms]
    after = [e for e in trace_set.events if e.timestamp_ms >= split_at_ms]
    start = trace_set.window_start_ms or 0
    end = trace_set.window_end_ms or split_at_ms
    before_days = max(1 / 24, (split_at_ms - start) / 86_400_000)
    after_days = max(1 / 24, (end - split_at_ms) / 86_400_000)
    return before, after, before_days, after_days
