from __future__ import annotations

from fiscalens.pricing import PriceCatalog, price_event
from fiscalens.replay import ReplayPolicy, replay
from fiscalens.types import LlmEvent, TraceSet

CATALOG = PriceCatalog.load()


def build_session(gap_ms: int = 10 * 60 * 1000) -> tuple[TraceSet, list[LlmEvent]]:
    events = [
        LlmEvent(
            event_id="s1-0", timestamp_ms=0, model_id="claude-sonnet-4-5", session_id="s1",
            trace_id="t1", feature="support", function_id="support",
            total_input_tokens=20_000, cache_write_short_tokens=20_000, output_tokens=200,
        ),
        LlmEvent(
            event_id="s1-1", timestamp_ms=gap_ms, model_id="claude-sonnet-4-5", session_id="s1",
            trace_id="t1", feature="support", function_id="support",
            input_tokens=20_000, total_input_tokens=20_000, output_tokens=200,
        ),
    ]
    for event in events:
        priced = price_event(event, CATALOG)
        event.reported_cost_usd = priced.cash_cost_micro_usd.value / 1_000_000
    trace_set = TraceSet(
        format="jsonl", source_path="memory",
        events=events, window_start_ms=0, window_end_ms=86_400_000,
    )
    return trace_set, events


def test_baseline_replay_matches_the_real_bill():
    trace_set, events = build_session()
    result = replay(trace_set, CATALOG, [ReplayPolicy(name="1h", rule="cache_ttl", cache_ttl="1h")])
    assert result.baseline_fit_error_pct is not None
    assert result.baseline_fit_error_pct < 0.15
    assert result.events == len(events)


def test_one_hour_ttl_verifies_savings_on_a_ten_minute_gap():
    trace_set, _ = build_session(gap_ms=10 * 60 * 1000)
    result = replay(
        trace_set,
        CATALOG,
        [ReplayPolicy(name="1h cache TTL", rule="cache_ttl", cache_ttl="1h")],
        min_daily_savings_usd=0.001,
        min_savings_pct=0.01,
    )
    verdict = result.verdicts[0]
    assert verdict.verdict == "COST_VERIFIED"
    assert verdict.daily_delta_micro_usd < 0
    assert verdict.monthly_delta_micro_usd == verdict.daily_delta_micro_usd * 30


def test_short_gap_makes_the_ttl_policy_irrelevant():
    trace_set, _ = build_session(gap_ms=30_000)
    result = replay(trace_set, CATALOG, [ReplayPolicy(name="1h cache TTL", rule="cache_ttl", cache_ttl="1h")])
    assert result.verdicts[0].verdict == "ZERO_IMPACT"


def test_window_cut_never_costs_more_than_baseline():
    trace_set, _ = build_session()
    result = replay(
        trace_set,
        CATALOG,
        [ReplayPolicy(name="Window cut to 24k", rule="window_cut", target_prefix_tokens=24_000)],
    )
    assert result.verdicts[0].daily_delta_micro_usd <= 0
