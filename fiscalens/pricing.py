"""Price catalog and per-event pricing.

The catalog mirrors public list prices (USD per 1M tokens) and is matched with
glob patterns, most specific first. Every priced event is decomposed into
buckets — uncached input, cache read, cache write (5m / 1h), output, long-context
surcharge, service-tier surcharge — so a finding can point at the exact bucket
that is being wasted.
"""

from __future__ import annotations

import fnmatch
import json
from dataclasses import dataclass
from pathlib import Path

from .types import CostBuckets, LlmEvent, PricedEvent, known, unavailable

MICRO = 1_000_000

DATA_PATH = Path(__file__).with_name("data") / "prices.json"


@dataclass(frozen=True)
class PriceEntry:
    pattern: str
    provider: str
    tier: str
    input_per_mtok: float
    cache_read_per_mtok: float
    cache_write_short_per_mtok: float
    cache_write_long_per_mtok: float
    output_per_mtok: float
    input_semantics: str = "inclusive"
    long_context_threshold: int | None = None
    long_context_input_multiplier: float | None = None
    long_context_output_multiplier: float | None = None
    suggested_mid_tier: str | None = None
    source_url: str | None = None

    def price(self, tokens: int, rate_per_mtok: float) -> int:
        return int(round(tokens * rate_per_mtok))


class PriceCatalog:
    def __init__(self, entries: list[PriceEntry], catalog_version: str = "unknown"):
        # longest pattern first so "gpt-4o-mini*" wins over "gpt-4o*"
        self.entries = sorted(entries, key=lambda e: len(e.pattern), reverse=True)
        self.catalog_version = catalog_version

    @classmethod
    def load(cls, path: str | Path | None = None) -> "PriceCatalog":
        path = Path(path) if path else DATA_PATH
        payload = json.loads(path.read_text(encoding="utf-8"))
        entries = [
            PriceEntry(
                pattern=item["pattern"],
                provider=item.get("provider", "unknown"),
                tier=item.get("tier", "unknown"),
                input_per_mtok=float(item["inputPerMTok"]),
                cache_read_per_mtok=float(item.get("cacheReadPerMTok", item["inputPerMTok"])),
                cache_write_short_per_mtok=float(item.get("cacheWriteShortPerMTok", 0.0)),
                cache_write_long_per_mtok=float(item.get("cacheWriteLongPerMTok", 0.0)),
                output_per_mtok=float(item["outputPerMTok"]),
                input_semantics=item.get("inputSemantics", "inclusive"),
                long_context_threshold=item.get("longContextThreshold"),
                long_context_input_multiplier=item.get("longContextInputMultiplier"),
                long_context_output_multiplier=item.get("longContextOutputMultiplier"),
                suggested_mid_tier=item.get("suggestedMidTier"),
                source_url=item.get("sourceUrl"),
            )
            for item in payload["models"]
        ]
        catalog = cls(entries, payload.get("catalogVersion", "unknown"))
        catalog.raw = payload
        return catalog

    def match(self, model_id: str) -> PriceEntry | None:
        model = (model_id or "").strip().lower()
        if not model:
            return None
        for entry in self.entries:
            if fnmatch.fnmatch(model, entry.pattern.lower()):
                return entry
        return None


def _disjoint_inputs(event: LlmEvent, entry: PriceEntry) -> tuple[int, int, int, int]:
    """Return (uncached, cache_read, cache_write_short, cache_write_long).

    Some providers report inclusive input (cache tokens already counted inside
    input). Normalize to disjoint buckets before pricing, never double count.
    """
    read = event.cache_read_tokens
    write_short = event.cache_write_short_tokens
    write_long = event.cache_write_long_tokens
    if entry.input_semantics == "inclusive":
        uncached = max(0, event.input_tokens - read - write_short - write_long)
    else:
        uncached = event.input_tokens
    return uncached, read, write_short, write_long


def price_event(event: LlmEvent, catalog: PriceCatalog) -> PricedEvent:
    entry = catalog.match(event.model_id)

    if event.billing_mode == "subscription":
        buckets = CostBuckets()
        return PricedEvent(event, known(0), buckets, price_source="subscription")

    if entry is None:
        if event.reported_cost_usd is not None:
            return PricedEvent(
                event,
                known(int(round(event.reported_cost_usd * MICRO))),
                CostBuckets(),
                price_source="reported",
                pricing_unknown=True,
            )
        return PricedEvent(event, unavailable("unpriced_model"), CostBuckets(), pricing_unknown=True)

    uncached, read, write_short, write_long = _disjoint_inputs(event, entry)
    buckets = CostBuckets(
        uncached_input=entry.price(uncached, entry.input_per_mtok),
        cache_read=entry.price(read, entry.cache_read_per_mtok),
        cache_write_short=entry.price(write_short, entry.cache_write_short_per_mtok),
        cache_write_long=entry.price(write_long, entry.cache_write_long_per_mtok),
        output=entry.price(event.output_tokens, entry.output_per_mtok),
    )

    cliff = False
    total_input = uncached + read + write_short + write_long
    if entry.long_context_threshold and total_input > entry.long_context_threshold:
        cliff = True
        if entry.long_context_input_multiplier:
            extra = entry.long_context_input_multiplier - 1.0
            buckets.long_context_surcharge += int(
                round(extra * (buckets.uncached_input + buckets.cache_read + buckets.cache_write_short))
            )
        if entry.long_context_output_multiplier:
            extra = entry.long_context_output_multiplier - 1.0
            buckets.long_context_surcharge += int(round(extra * buckets.output))

    if event.service_tier in ("priority", "flex"):
        # priority tiers bill above standard; flex below. Applied conservatively
        # only when the provider already charges it — no guessed multipliers.
        buckets.tier_surcharge = 0

    cost = buckets.total()
    return PricedEvent(event, known(cost), buckets, applied_long_context_cliff=cliff)


def model_tier(model_id: str, catalog: PriceCatalog) -> str:
    entry = catalog.match(model_id)
    return entry.tier if entry else "unknown"


def mid_tier_for(model_id: str, catalog: PriceCatalog) -> str | None:
    entry = catalog.match(model_id)
    return entry.suggested_mid_tier if entry else None
