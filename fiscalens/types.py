"""Shared data model.

Money is carried as integer micro-USD everywhere so that per-call rounding never
leaks into a total. ``Value`` marks the difference between "we know this number"
and "we cannot claim this number", which is the accounting rule the report
depends on.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class Value:
    kind: str  # "known" | "unavailable"
    value: Any = None
    reason: str = ""

    @property
    def known(self) -> bool:
        return self.kind == "known"

    def to_dict(self) -> dict:
        return {"kind": self.kind, "value": self.value, "reason": self.reason}


def known(value: Any) -> Value:
    return Value("known", value)


def unavailable(reason: str) -> Value:
    return Value("unavailable", None, reason)


@dataclass
class LlmEvent:
    event_id: str
    timestamp_ms: int
    model_id: str
    input_tokens: int = 0  # disjoint uncached input
    total_input_tokens: int = 0  # uncached + cache read + cache write
    cache_read_tokens: int = 0
    cache_write_short_tokens: int = 0
    cache_write_long_tokens: int = 0
    output_tokens: int = 0
    reasoning_tokens: int = 0
    trace_id: str | None = None
    session_id: str | None = None
    feature: str | None = None
    function_id: str | None = None
    provider: str | None = None
    status: str = "ok"
    error_code: str | None = None
    duration_ms: int | None = None
    reported_cost_usd: float | None = None
    service_tier: str = "standard"
    iteration_index: int = 0
    provider_request_id: str | None = None
    eligible_prefix_tokens: int | None = None
    prefix_hash: str | None = None
    billing_mode: str = "payg"
    usage_completeness: str = "complete"
    cache_miss_reason: str | None = None
    deployment_id: str | None = None
    tool_error_count: int = 0
    tool_call_names: list[str] = field(default_factory=list)

    @property
    def run_key(self) -> str:
        return self.trace_id or self.session_id or self.event_id

    @property
    def feature_key(self) -> str:
        return (self.function_id or "").strip() or (self.feature or "").strip() or "unattributed"

    @property
    def input_buckets_total(self) -> int:
        return (
            self.input_tokens
            + self.cache_read_tokens
            + self.cache_write_short_tokens
            + self.cache_write_long_tokens
        )


@dataclass
class ToolEvent:
    timestamp_ms: int
    tool_name: str
    trace_id: str | None = None
    function_id: str | None = None
    tool_call_id: str | None = None
    args_hash: str | None = None
    result_hash: str | None = None
    error_code: str | None = None
    entered_model_tokens: int | None = None
    duration_ms: int | None = None
    output_bytes: int | None = None
    status: str = "ok"


@dataclass
class TraceSet:
    format: str
    source_path: str
    events: list[LlmEvent] = field(default_factory=list)
    tool_events: list[ToolEvent] = field(default_factory=list)
    skipped_rows: int = 0
    window_start_ms: int | None = None
    window_end_ms: int | None = None

    @property
    def window_days(self) -> float:
        if self.window_start_ms is None or self.window_end_ms is None:
            return 1.0
        return max(1 / 24, (self.window_end_ms - self.window_start_ms) / 86_400_000)


@dataclass
class CostBuckets:
    uncached_input: int = 0
    cache_read: int = 0
    cache_write_short: int = 0
    cache_write_long: int = 0
    output: int = 0
    long_context_surcharge: int = 0
    tier_surcharge: int = 0
    server_tool: int = 0

    def total(self) -> int:
        return (
            self.uncached_input
            + self.cache_read
            + self.cache_write_short
            + self.cache_write_long
            + self.output
            + self.long_context_surcharge
            + self.tier_surcharge
            + self.server_tool
        )

    def to_dict(self) -> dict:
        return {
            "uncachedInput": self.uncached_input,
            "cacheRead": self.cache_read,
            "cacheWriteShort": self.cache_write_short,
            "cacheWriteLong": self.cache_write_long,
            "output": self.output,
            "longContextSurcharge": self.long_context_surcharge,
            "tierSurcharge": self.tier_surcharge,
            "serverTool": self.server_tool,
        }


@dataclass
class PricedEvent:
    event: LlmEvent
    cash_cost_micro_usd: Value
    buckets: CostBuckets
    price_source: str = "catalog"
    pricing_unknown: bool = False
    applied_long_context_cliff: bool = False


@dataclass
class TokenTotals:
    uncached_input: int = 0
    cache_read: int = 0
    cache_write_short: int = 0
    cache_write_long: int = 0
    output: int = 0
    reasoning: int = 0

    def to_dict(self) -> dict:
        return {
            "uncachedInput": self.uncached_input,
            "cacheRead": self.cache_read,
            "cacheWriteShort": self.cache_write_short,
            "cacheWriteLong": self.cache_write_long,
            "output": self.output,
            "reasoning": self.reasoning,
        }


@dataclass
class Breakdown:
    calls: int = 0
    traces: int = 0
    tokens: TokenTotals = field(default_factory=TokenTotals)
    cost_micro_usd: Value = field(default_factory=lambda: unavailable("no_runtime_traces"))
    buckets: CostBuckets = field(default_factory=CostBuckets)
    unpriced_models: list[str] = field(default_factory=list)
    error_calls: int = 0
    avg_duration_ms: int | None = None

    def to_dict(self) -> dict:
        return {
            "calls": self.calls,
            "traces": self.traces,
            "tokens": self.tokens.to_dict(),
            "costMicroUsd": self.cost_micro_usd.to_dict(),
            "costBucketsMicroUsd": self.buckets.to_dict(),
            "unpricedModels": self.unpriced_models,
            "errorCalls": self.error_calls,
            "avgDurationMs": self.avg_duration_ms,
        }


@dataclass
class Finding:
    id: str
    rule_id: str
    root_key: str
    ux_level: str  # L0 | L1 | L2
    evidence: str  # E | S | A | B
    category: str  # D1..D7
    severity: str
    feature_key: str
    title: str
    title_zh: str
    summary: str
    summary_zh: str
    current_spend_micro_usd: Value
    addressable_micro_usd: Value
    savings_range_micro_usd: Value  # tuple
    savings_confidence: str
    requires_bench: bool
    formula: str
    remediation: list[str]
    remediation_zh: list[str]
    quality_risks: list[str] = field(default_factory=list)
    code_refs: list[dict] = field(default_factory=list)
    trace_refs: list[str] = field(default_factory=list)
    metrics: dict = field(default_factory=dict)
    verified: bool = False

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "ruleId": self.rule_id,
            "rootKey": self.root_key,
            "uxLevel": self.ux_level,
            "economicEvidence": self.evidence,
            "category": self.category,
            "severity": self.severity,
            "featureKey": self.feature_key,
            "title": self.title,
            "titleZh": self.title_zh,
            "summary": self.summary,
            "summaryZh": self.summary_zh,
            "currentSpendMicroUsd": self.current_spend_micro_usd.to_dict(),
            "addressableSpendMicroUsd": self.addressable_micro_usd.to_dict(),
            "estimatedSavings": {
                "microUsdRange": self.savings_range_micro_usd.to_dict(),
                "confidence": self.savings_confidence,
                "requiresBenchVerification": self.requires_bench,
                "formula": self.formula,
            },
            "remediation": {"summary": self.summary, "steps": self.remediation},
            "qualityRisks": self.quality_risks,
            "codeRefs": self.code_refs,
            "traceEvidenceRefs": self.trace_refs[:20],
            "metrics": self.metrics,
            "verified": self.verified,
        }
