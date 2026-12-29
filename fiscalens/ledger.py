"""Spend ledger.

Turns canonical events into money, per feature and per model, after cleaning up
what should never be counted: duplicate telemetry, subscription (non-cash) calls,
and unpriced models. This is the denominator for every savings claim later.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .pricing import PriceCatalog, price_event
from .types import (
    Breakdown,
    CostBuckets,
    LlmEvent,
    PricedEvent,
    TokenTotals,
    Value,
    known,
    unavailable,
)


@dataclass
class RunSummary:
    trace_id: str
    feature: str
    model_id: str
    started_at_ms: int
    steps: int
    peak_input_tokens: int
    total_tokens: int
    cost_micro_usd: int
    has_priced: bool
    has_cliff: bool
    error_steps: int
    flags: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "traceId": self.trace_id,
            "feature": self.feature,
            "modelId": self.model_id,
            "startedAtMs": self.started_at_ms,
            "steps": self.steps,
            "peakInputTokens": self.peak_input_tokens,
            "totalTokens": self.total_tokens,
            "costMicroUsd": known(self.cost_micro_usd).to_dict() if self.has_priced else unavailable("unpriced").to_dict(),
            "flags": self.flags,
        }


@dataclass
class LedgerHealth:
    duplicate_telemetry_events: int = 0
    duplicate_telemetry_spend_micro_usd: int = 0
    unpriced_models: list[str] = field(default_factory=list)
    pricing_unknown_with_reported_cost_models: list[str] = field(default_factory=list)
    non_cash_subscription_calls: int = 0
    missing_usage_field_calls: int = 0

    def to_dict(self) -> dict:
        return {
            "duplicateTelemetryEvents": self.duplicate_telemetry_events,
            "duplicateTelemetrySpendMicroUsd": self.duplicate_telemetry_spend_micro_usd,
            "unpricedModels": self.unpriced_models,
            "pricingUnknownWithReportedCostModels": self.pricing_unknown_with_reported_cost_models,
            "nonCashSubscriptionCalls": self.non_cash_subscription_calls,
            "missingUsageFieldCalls": self.missing_usage_field_calls,
        }


@dataclass
class Ledger:
    priced_events: list[PricedEvent]
    overall: Breakdown
    by_feature: dict[str, Breakdown]
    by_model: dict[str, Breakdown]
    outlier_runs: list[RunSummary]
    health: LedgerHealth
    window_days: float
    daily_spend_micro_usd: Value
    recent_daily_spend_micro_usd: Value
    eligible_cache_hit_rate: Value
    actual_spend_micro_usd: int

    def feature_spend(self, feature: str) -> int:
        bucket = self.by_feature.get(feature)
        if bucket is None or not bucket.cost_micro_usd.known:
            return 0
        return bucket.cost_micro_usd.value

    def feature_calls(self, feature: str) -> int:
        bucket = self.by_feature.get(feature)
        return bucket.calls if bucket else 0

    def to_dict(self) -> dict:
        return {
            "overall": self.overall.to_dict(),
            "byFeature": {k: v.to_dict() for k, v in self.by_feature.items()},
            "byModel": {k: v.to_dict() for k, v in self.by_model.items()},
            "outlierRuns": [r.to_dict() for r in self.outlier_runs],
            "ledgerHealth": self.health.to_dict(),
            "windowDays": round(self.window_days, 4),
            "dailySpendMicroUsd": self.daily_spend_micro_usd.to_dict(),
            "recentDailySpendMicroUsd": self.recent_daily_spend_micro_usd.to_dict(),
            "eligibleCacheHitRate": self.eligible_cache_hit_rate.to_dict(),
            "actualSpendMicroUsd": self.actual_spend_micro_usd,
        }


class _BucketAcc:
    def __init__(self) -> None:
        self.calls = 0
        self.traces: set[str] = set()
        self.tokens = TokenTotals()
        self.cost = 0
        self.has_priced = False
        self.buckets = CostBuckets()
        self.unpriced: set[str] = set()
        self.error_calls = 0
        self.duration_sum = 0
        self.duration_count = 0

    def add(self, priced: PricedEvent) -> None:
        event = priced.event
        self.calls += 1
        self.traces.add(event.run_key)
        self.tokens.uncached_input += event.input_tokens
        self.tokens.cache_read += event.cache_read_tokens
        self.tokens.cache_write_short += event.cache_write_short_tokens
        self.tokens.cache_write_long += event.cache_write_long_tokens
        self.tokens.output += event.output_tokens
        self.tokens.reasoning += event.reasoning_tokens
        if event.status != "ok":
            self.error_calls += 1
        if event.duration_ms is not None and event.duration_ms >= 0:
            self.duration_sum += event.duration_ms
            self.duration_count += 1
        if priced.cash_cost_micro_usd.known:
            self.has_priced = True
            self.cost += priced.cash_cost_micro_usd.value
            if priced.price_source != "subscription":
                self.buckets.uncached_input += priced.buckets.uncached_input
                self.buckets.cache_read += priced.buckets.cache_read
                self.buckets.cache_write_short += priced.buckets.cache_write_short
                self.buckets.cache_write_long += priced.buckets.cache_write_long
                self.buckets.output += priced.buckets.output
                self.buckets.long_context_surcharge += priced.buckets.long_context_surcharge
                self.buckets.tier_surcharge += priced.buckets.tier_surcharge
                self.buckets.server_tool += priced.buckets.server_tool
        else:
            self.unpriced.add(event.model_id or "unknown")

    def finalize(self) -> Breakdown:
        return Breakdown(
            calls=self.calls,
            traces=len(self.traces),
            tokens=self.tokens,
            cost_micro_usd=known(self.cost)
            if self.has_priced
            else unavailable("no_runtime_traces" if self.calls == 0 else "no_priced_calls"),
            buckets=self.buckets,
            unpriced_models=sorted(self.unpriced),
            error_calls=self.error_calls,
            avg_duration_ms=round(self.duration_sum / self.duration_count) if self.duration_count else None,
        )


def _dedupe(events: list[LlmEvent], catalog: PriceCatalog) -> tuple[list[LlmEvent], int, int]:
    seen: set[str] = set()
    kept: list[LlmEvent] = []
    duplicates = 0
    duplicate_spend = 0
    for event in events:
        if event.provider_request_id:
            key = f"{event.provider_request_id}::{event.iteration_index}"
            if key in seen:
                duplicates += 1
                priced = price_event(event, catalog)
                if priced.cash_cost_micro_usd.known:
                    duplicate_spend += priced.cash_cost_micro_usd.value
                continue
            seen.add(key)
        kept.append(event)
    return kept, duplicates, duplicate_spend


def build_ledger(events: list[LlmEvent], catalog: PriceCatalog, window_days: float | None = None) -> Ledger:
    deduped, duplicates, duplicate_spend = _dedupe(events, catalog)
    priced_events = [price_event(event, catalog) for event in deduped]

    overall = _BucketAcc()
    by_feature: dict[str, _BucketAcc] = {}
    by_model: dict[str, _BucketAcc] = {}
    runs: dict[str, RunSummary] = {}
    unpriced_reported: set[str] = set()
    subscription_calls = 0
    missing_usage = 0
    eligible_read = 0
    eligible_total = 0
    actual_spend = 0
    timestamps = []

    for priced in priced_events:
        event = priced.event
        timestamps.append(event.timestamp_ms)
        if event.reported_cost_usd is not None:
            actual_spend += int(round(event.reported_cost_usd * 1_000_000))
        elif priced.cash_cost_micro_usd.known:
            actual_spend += priced.cash_cost_micro_usd.value
        if priced.price_source == "subscription":
            subscription_calls += 1
        if priced.pricing_unknown and priced.price_source == "reported":
            unpriced_reported.add(event.model_id)
        if event.usage_completeness in ("missing", "partial"):
            missing_usage += 1
        if event.eligible_prefix_tokens:
            eligible_read += min(event.cache_read_tokens, event.eligible_prefix_tokens)
            eligible_total += event.eligible_prefix_tokens

        overall.add(priced)
        by_feature.setdefault(event.feature_key, _BucketAcc()).add(priced)
        by_model.setdefault(event.model_id or "unknown", _BucketAcc()).add(priced)

        run = runs.get(event.run_key)
        if run is None:
            run = RunSummary(
                trace_id=event.run_key,
                feature=event.feature_key,
                model_id=event.model_id or "unknown",
                started_at_ms=event.timestamp_ms,
                steps=0,
                peak_input_tokens=0,
                total_tokens=0,
                cost_micro_usd=0,
                has_priced=False,
                has_cliff=False,
                error_steps=0,
            )
            runs[event.run_key] = run
        run.started_at_ms = min(run.started_at_ms, event.timestamp_ms)
        run.steps += 1
        run.peak_input_tokens = max(run.peak_input_tokens, event.total_input_tokens)
        run.total_tokens += event.total_input_tokens + event.output_tokens
        if priced.cash_cost_micro_usd.known:
            run.has_priced = True
            run.cost_micro_usd += priced.cash_cost_micro_usd.value
        if priced.applied_long_context_cliff:
            run.has_cliff = True
        if event.status != "ok":
            run.error_steps += 1

    feature_breakdowns = {key: acc.finalize() for key, acc in by_feature.items()}
    model_breakdowns = {key: acc.finalize() for key, acc in by_model.items()}
    overall_breakdown = overall.finalize()

    for run in runs.values():
        if run.steps >= 15:
            run.flags.append("HIGH_STEPS")
        if run.has_cliff:
            run.flags.append("LONG_CTX_CLIFF")
        if run.error_steps >= 2:
            run.flags.append("RETRIES")
    outlier_runs = sorted(runs.values(), key=lambda r: (r.cost_micro_usd, r.total_tokens), reverse=True)[:15]

    if timestamps:
        span_days = max(1 / 24, (max(timestamps) - min(timestamps)) / 86_400_000)
    else:
        span_days = 1.0
    window = window_days or span_days
    window = max(1 / 24, window)

    recent_days = 2.0 if window >= 3 else window
    cutoff = (max(timestamps) - recent_days * 86_400_000) if timestamps else 0
    recent_cost = 0
    recent_priced = False
    for priced in priced_events:
        if priced.event.timestamp_ms >= cutoff and priced.cash_cost_micro_usd.known:
            recent_cost += priced.cash_cost_micro_usd.value
            recent_priced = True

    daily = (
        known(round(overall_breakdown.cost_micro_usd.value / window))
        if overall_breakdown.cost_micro_usd.known
        else unavailable("no_runtime_traces")
    )
    recent_daily = (
        known(round(recent_cost / max(1e-9, recent_days))) if recent_priced else unavailable("no_runtime_traces")
    )
    cache_hit = known(eligible_read / eligible_total) if eligible_total else unavailable("no_eligible_prefix_data")

    return Ledger(
        priced_events=priced_events,
        overall=overall_breakdown,
        by_feature=feature_breakdowns,
        by_model=model_breakdowns,
        outlier_runs=outlier_runs,
        health=LedgerHealth(
            duplicate_telemetry_events=duplicates,
            duplicate_telemetry_spend_micro_usd=duplicate_spend,
            unpriced_models=overall_breakdown.unpriced_models,
            pricing_unknown_with_reported_cost_models=sorted(unpriced_reported),
            non_cash_subscription_calls=subscription_calls,
            missing_usage_field_calls=missing_usage,
        ),
        window_days=window,
        daily_spend_micro_usd=daily,
        recent_daily_spend_micro_usd=recent_daily,
        eligible_cache_hit_rate=cache_hit,
        actual_spend_micro_usd=actual_spend,
    )
