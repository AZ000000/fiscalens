from __future__ import annotations

from fiscalens.ledger import build_ledger
from fiscalens.pricing import PriceCatalog, price_event
from fiscalens.types import LlmEvent, known


def event(**kwargs) -> LlmEvent:
    base = dict(event_id="e", timestamp_ms=1_000, model_id="gpt-4o", output_tokens=100)
    base.update(kwargs)
    return LlmEvent(**base)


def test_duplicate_telemetry_is_removed_from_the_bill():
    catalog = PriceCatalog.load()
    duplicate = event(event_id="a", provider_request_id="req-1", iteration_index=0, input_tokens=1000)
    again = event(event_id="b", provider_request_id="req-1", iteration_index=0, input_tokens=1000)
    ledger = build_ledger([duplicate, again], catalog)
    assert ledger.overall.calls == 1
    assert ledger.health.duplicate_telemetry_events == 1
    assert ledger.health.duplicate_telemetry_spend_micro_usd > 0


def test_iterations_of_the_same_request_are_not_duplicates():
    catalog = PriceCatalog.load()
    first = event(event_id="a", provider_request_id="req-1", iteration_index=0)
    second = event(event_id="b", provider_request_id="req-1", iteration_index=1)
    ledger = build_ledger([first, second], catalog)
    assert ledger.overall.calls == 2


def test_feature_and_model_buckets_match_overall():
    catalog = PriceCatalog.load()
    events = [
        event(event_id="a", feature="support", function_id="support", input_tokens=1000),
        event(event_id="b", feature="support", function_id="support", model_id="gpt-4o-mini", input_tokens=2000),
    ]
    ledger = build_ledger(events, catalog)
    assert set(ledger.by_feature) == {"support"}
    assert ledger.by_feature["support"].calls == 2
    assert ledger.by_model["gpt-4o"].calls == 1
    assert ledger.overall.cost_micro_usd.known


def test_subscription_calls_are_counted_but_not_billed():
    catalog = PriceCatalog.load()
    ledger = build_ledger([event(billing_mode="subscription", input_tokens=5000)], catalog)
    assert ledger.overall.calls == 1
    assert ledger.health.non_cash_subscription_calls == 1
    assert ledger.overall.cost_micro_usd == known(0)


def test_unpriced_model_is_reported_not_hidden():
    catalog = PriceCatalog.load()
    ledger = build_ledger([event(model_id="mystery-1", input_tokens=1000)], catalog)
    assert "mystery-1" in ledger.overall.unpriced_models
    assert ledger.overall.cost_micro_usd.kind == "unavailable"


def test_daily_spend_uses_the_observed_window():
    catalog = PriceCatalog.load()
    first = event(event_id="a", timestamp_ms=0, input_tokens=1000)
    last = event(event_id="b", timestamp_ms=7 * 86_400_000, input_tokens=1000)
    ledger = build_ledger([first, last], catalog, window_days=7)
    total = sum(price_event(e, catalog).cash_cost_micro_usd.value for e in (first, last))
    assert ledger.daily_spend_micro_usd.value == round(total / 7)
