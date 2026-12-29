// Price catalog and per-event pricing.
//
// Public list prices in USD per 1M tokens, matched with glob patterns (most
// specific first). Each event decomposes into buckets — uncached input, cache
// read, cache write (5m / 1h), output, long-context surcharge — so a finding can
// point at the exact bucket that is being wasted.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LlmEvent, PricedEvent } from "./types.ts";
import { emptyBuckets, known, unavailable } from "./types.ts";

export const MICRO = 1_000_000;
const HERE = dirname(fileURLToPath(import.meta.url));
export const DATA_PATH = join(HERE, "data", "prices.json");

export interface PriceEntry {
  pattern: string;
  provider: string;
  tier: string;
  input_per_mtok: number;
  cache_read_per_mtok: number;
  cache_write_short_per_mtok: number;
  cache_write_long_per_mtok: number;
  output_per_mtok: number;
  input_semantics: string;
  long_context_threshold: number | null;
  long_context_input_multiplier: number | null;
  long_context_output_multiplier: number | null;
  suggested_mid_tier: string | null;
  source_url: string | null;
}

interface RawPrice {
  pattern: string;
  provider?: string;
  tier?: string;
  inputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWriteShortPerMTok?: number;
  cacheWriteLongPerMTok?: number;
  outputPerMTok: number;
  inputSemantics?: string;
  longContextThreshold?: number;
  longContextInputMultiplier?: number;
  longContextOutputMultiplier?: number;
  suggestedMidTier?: string;
  sourceUrl?: string;
}

// micro-USD == tokens * per-million rate, because 1e6 tokens cost `rate` USD
// and 1 USD is 1e6 micro-USD.
const micro = (tokens: number, ratePerMtok: number): number => Math.round(tokens * ratePerMtok);

export class PriceCatalog {
  readonly entries: PriceEntry[];
  readonly catalog_version: string;

  constructor(entries: PriceEntry[], catalogVersion = "unknown") {
    this.entries = [...entries].sort((a, b) => b.pattern.length - a.pattern.length);
    this.catalog_version = catalogVersion;
  }

  static load(path: string = DATA_PATH): PriceCatalog {
    const payload = JSON.parse(readFileSync(path, "utf8")) as {
      catalogVersion?: string;
      models: RawPrice[];
    };
    const entries: PriceEntry[] = payload.models.map((item) => ({
      pattern: item.pattern,
      provider: item.provider ?? "unknown",
      tier: item.tier ?? "unknown",
      input_per_mtok: item.inputPerMTok,
      cache_read_per_mtok: item.cacheReadPerMTok ?? item.inputPerMTok,
      cache_write_short_per_mtok: item.cacheWriteShortPerMTok ?? 0,
      cache_write_long_per_mtok: item.cacheWriteLongPerMTok ?? 0,
      output_per_mtok: item.outputPerMTok,
      input_semantics: item.inputSemantics ?? "inclusive",
      long_context_threshold: item.longContextThreshold ?? null,
      long_context_input_multiplier: item.longContextInputMultiplier ?? null,
      long_context_output_multiplier: item.longContextOutputMultiplier ?? null,
      suggested_mid_tier: item.suggestedMidTier ?? null,
      source_url: item.sourceUrl ?? null,
    }));
    return new PriceCatalog(entries, payload.catalogVersion ?? "unknown");
  }

  match(modelId?: string): PriceEntry | null {
    const model = (modelId ?? "").trim().toLowerCase();
    if (!model) return null;
    for (const entry of this.entries) {
      if (globMatch(model, entry.pattern.toLowerCase())) return entry;
    }
    return null;
  }
}

function globMatch(text: string, pattern: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(text);
}

function disjointInputs(event: LlmEvent, entry: PriceEntry): [number, number, number, number] {
  const read = event.cache_read_tokens;
  const writeShort = event.cache_write_short_tokens;
  const writeLong = event.cache_write_long_tokens;
  const uncached =
    entry.input_semantics === "inclusive"
      ? Math.max(0, event.input_tokens - read - writeShort - writeLong)
      : event.input_tokens;
  return [uncached, read, writeShort, writeLong];
}

export function priceEvent(event: LlmEvent, catalog: PriceCatalog): PricedEvent {
  const entry = catalog.match(event.model_id);

  if (event.billing_mode === "subscription") {
    return {
      event,
      cash_cost_micro_usd: known(0),
      buckets: emptyBuckets(),
      price_source: "subscription",
      pricing_unknown: false,
      applied_long_context_cliff: false,
    };
  }

  if (entry === null) {
    if (event.reported_cost_usd !== undefined) {
      return {
        event,
        cash_cost_micro_usd: known(Math.round(event.reported_cost_usd * MICRO)),
        buckets: emptyBuckets(),
        price_source: "reported",
        pricing_unknown: true,
        applied_long_context_cliff: false,
      };
    }
    return {
      event,
      cash_cost_micro_usd: unavailable("unpriced_model"),
      buckets: emptyBuckets(),
      price_source: "none",
      pricing_unknown: true,
      applied_long_context_cliff: false,
    };
  }

  const [uncached, read, writeShort, writeLong] = disjointInputs(event, entry);
  const buckets = {
    uncached_input: micro(uncached, entry.input_per_mtok),
    cache_read: micro(read, entry.cache_read_per_mtok),
    cache_write_short: micro(writeShort, entry.cache_write_short_per_mtok),
    cache_write_long: micro(writeLong, entry.cache_write_long_per_mtok),
    output: micro(event.output_tokens, entry.output_per_mtok),
    long_context_surcharge: 0,
    tier_surcharge: 0,
    server_tool: 0,
  };

  let cliff = false;
  const totalInput = uncached + read + writeShort + writeLong;
  if (entry.long_context_threshold !== null && totalInput > entry.long_context_threshold) {
    cliff = true;
    if (entry.long_context_input_multiplier !== null) {
      const extra = entry.long_context_input_multiplier - 1;
      buckets.long_context_surcharge += Math.round(
        extra * (buckets.uncached_input + buckets.cache_read + buckets.cache_write_short),
      );
    }
    if (entry.long_context_output_multiplier !== null) {
      const extra = entry.long_context_output_multiplier - 1;
      buckets.long_context_surcharge += Math.round(extra * buckets.output);
    }
  }

  const total =
    buckets.uncached_input +
    buckets.cache_read +
    buckets.cache_write_short +
    buckets.cache_write_long +
    buckets.output +
    buckets.long_context_surcharge +
    buckets.tier_surcharge +
    buckets.server_tool;

  return {
    event,
    cash_cost_micro_usd: known(total),
    buckets,
    price_source: "catalog",
    pricing_unknown: false,
    applied_long_context_cliff: cliff,
  };
}

export function modelTier(modelId: string, catalog: PriceCatalog): string {
  return catalog.match(modelId)?.tier ?? "unknown";
}

export function midTierFor(modelId: string, catalog: PriceCatalog): string | null {
  return catalog.match(modelId)?.suggested_mid_tier ?? null;
}
