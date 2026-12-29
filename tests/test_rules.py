from __future__ import annotations

from fiscalens.ledger import build_ledger
from fiscalens.pricing import PriceCatalog
from fiscalens.rules import detect_rules, rank_findings
from fiscalens.types import LlmEvent, ToolEvent

CATALOG = PriceCatalog.load()


def event(**kwargs) -> LlmEvent:
    base = dict(
        event_id="e1", timestamp_ms=0, model_id="claude-sonnet-4-5",
        input_tokens=0, total_input_tokens=0, output_tokens=50, feature="f", function_id="f",
        session_id="s1",
    )
    base.update(kwargs)
    return LlmEvent(**base)


def findings_for(events, tools=None):
    ledger = build_ledger(events, CATALOG)
    return rank_findings(detect_rules(ledger, CATALOG, tools or []))


def test_mid_run_cache_collapse_is_detected_and_priced():
    events = [
        event(event_id="s1-0", timestamp_ms=0, cache_write_short_tokens=10_000, total_input_tokens=10_000),
        event(event_id="s1-1", timestamp_ms=20_000, input_tokens=10_000, total_input_tokens=10_000),
        event(event_id="s1-2", timestamp_ms=40_000, input_tokens=12_000, total_input_tokens=12_000),
    ]
    findings = findings_for(events)
    collapse = next(f for f in findings if f.rule_id == "L0-01")
    assert collapse.ux_level == "L0"
    assert collapse.evidence == "E"
    assert collapse.addressable_micro_usd.value == 22_000 * 3.0
    assert collapse.savings_range_micro_usd.known


def test_terminal_4xx_is_lossless_waste():
    events = [
        event(event_id="e1", timestamp_ms=0, input_tokens=5000, status="error", error_code="404"),
        event(event_id="e2", timestamp_ms=1000, input_tokens=5000, status="error", error_code="401"),
    ]
    findings = findings_for(events)
    terminal = next(f for f in findings if f.rule_id == "L0-05")
    assert terminal.evidence == "E"
    assert terminal.addressable_micro_usd.value == 10_000 * 3.0


def test_long_context_cliff_uses_the_surcharge_bucket():
    events = [event(model_id="gemini-2.5-pro", input_tokens=300_000, total_input_tokens=300_000)]
    findings = findings_for(events)
    cliff = next(f for f in findings if f.rule_id == "L0-07")
    assert cliff.ux_level == "L0"
    assert cliff.addressable_micro_usd.value > 0


def test_flagship_on_light_traffic_requires_a_bench():
    events = [
        event(event_id=f"e{i}", timestamp_ms=i * 1000, model_id="gpt-5.4",
              input_tokens=40_000, total_input_tokens=100_000, cache_read_tokens=60_000,
              output_tokens=120, function_id="tickets", feature="tickets")
        for i in range(12)
    ]
    findings = findings_for(events)
    flagship = next(f for f in findings if f.rule_id == "L2-01")
    assert flagship.ux_level == "L2"
    assert flagship.requires_bench is True
    assert flagship.savings_range_micro_usd.kind == "unavailable"


def test_oversized_tool_outputs_are_grouped_per_feature():
    tools = [
        ToolEvent(timestamp_ms=i, tool_name=name, function_id="coding", entered_model_tokens=9000)
        for i, name in enumerate(["read_file", "search_docs", "read_file"])
    ]
    findings = findings_for([event(input_tokens=1000, total_input_tokens=1000)], tools)
    payload = [f for f in findings if f.rule_id == "L0-04"]
    assert len(payload) == 1
    assert payload[0].feature_key == "coding"


def test_findings_are_ordered_l0_before_l2():
    events = [
        event(event_id=f"e{i}", timestamp_ms=i * 1000, model_id="gpt-5.4",
              input_tokens=40_000, total_input_tokens=100_000, cache_read_tokens=60_000,
              output_tokens=120, function_id="tickets", feature="tickets")
        for i in range(12)
    ]
    findings = findings_for(events)
    tiers = [f.ux_level for f in findings]
    assert tiers == sorted(tiers)
    assert [f.id for f in findings] == [str(i) for i in range(1, len(findings) + 1)]
