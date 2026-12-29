from __future__ import annotations

from fiscalens.pricing import PriceCatalog, price_event
from fiscalens.types import LlmEvent, known


def event(**kwargs) -> LlmEvent:
    base = dict(event_id="e1", timestamp_ms=0, model_id="gpt-4o")
    base.update(kwargs)
    return LlmEvent(**base)


def test_disjoint_buckets_are_priced_separately():
    catalog = PriceCatalog.load()
    priced = price_event(
        event(model_id="claude-sonnet-4-5", input_tokens=400, total_input_tokens=1000,
              cache_read_tokens=600, output_tokens=0),
        catalog,
    )
    assert priced.cash_cost_micro_usd.kind == "known"
    assert priced.cash_cost_micro_usd.value == 400 * 3.0 + 600 * 0.3


def test_inclusive_input_never_double_counts_cache_reads():
    catalog = PriceCatalog.load()
    priced = price_event(
        event(model_id="gpt-4o-mini", input_tokens=1000, cache_read_tokens=600, total_input_tokens=1000), catalog
    )
    # 400 uncached * 0.15 + 600 cached * 0.075
    assert priced.cash_cost_micro_usd.value == 400 * 0.15 + 600 * 0.075


def test_anthropic_disjoint_input_is_kept_as_is():
    catalog = PriceCatalog.load()
    priced = price_event(
        event(model_id="claude-sonnet-4-5", input_tokens=1000, total_input_tokens=1600, cache_read_tokens=600),
        catalog,
    )
    assert priced.cash_cost_micro_usd.value == 1000 * 3.0 + 600 * 0.3


def test_long_context_cliff_adds_surcharge():
    catalog = PriceCatalog.load()
    priced = price_event(event(model_id="gemini-2.5-pro", input_tokens=300_000, total_input_tokens=300_000), catalog)
    assert priced.applied_long_context_cliff is True
    assert priced.buckets.long_context_surcharge > 0
    assert priced.cash_cost_micro_usd.value > 300_000 * 1.25


def test_subscription_calls_cost_nothing():
    catalog = PriceCatalog.load()
    priced = price_event(event(billing_mode="subscription", input_tokens=1000), catalog)
    assert priced.price_source == "subscription"
    assert priced.cash_cost_micro_usd == known(0)


def test_unpriced_model_falls_back_to_reported_cost():
    catalog = PriceCatalog.load()
    priced = price_event(event(model_id="mystery-model-9", reported_cost_usd=0.25), catalog)
    assert priced.pricing_unknown is True
    assert priced.cash_cost_micro_usd.value == 250_000


def test_catalog_matches_most_specific_pattern():
    catalog = PriceCatalog.load()
    assert catalog.match("gpt-4o-mini-2024-07-18").pattern == "gpt-4o-mini*"
    assert catalog.match("claude-sonnet-4-5-20250929").tier == "mid"
