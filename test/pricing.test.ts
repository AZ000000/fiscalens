import assert from "node:assert/strict";
import { test } from "node:test";

import { PriceCatalog, priceEvent } from "../src/pricing.ts";
import type { LlmEvent } from "../src/types.ts";
import { known } from "../src/types.ts";

function event(overrides: Partial<LlmEvent> = {}): LlmEvent {
  return {
    event_id: "e1",
    timestamp_ms: 0,
    model_id: "gpt-4o",
    input_tokens: 0,
    total_input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_short_tokens: 0,
    cache_write_long_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    status: "ok",
    service_tier: "standard",
    iteration_index: 0,
    billing_mode: "payg",
    usage_completeness: "complete",
    tool_error_count: 0,
    tool_call_names: [],
    ...overrides,
  };
}

test("disjoint buckets are priced separately", () => {
  const catalog = PriceCatalog.load();
  const priced = priceEvent(
    event({
      model_id: "claude-sonnet-4-5",
      input_tokens: 400,
      total_input_tokens: 1000,
      cache_read_tokens: 600,
      output_tokens: 0,
    }),
    catalog,
  );
  assert.equal(priced.cash_cost_micro_usd.kind, "known");
  assert.equal(priced.cash_cost_micro_usd.value, 400 * 3.0 + 600 * 0.3);
});

test("inclusive input never double counts cache reads", () => {
  const catalog = PriceCatalog.load();
  const priced = priceEvent(
    event({
      model_id: "gpt-4o-mini",
      input_tokens: 1000,
      cache_read_tokens: 600,
      total_input_tokens: 1000,
    }),
    catalog,
  );
  // 400 uncached * 0.15 + 600 cached * 0.075
  assert.equal(priced.cash_cost_micro_usd.value, 400 * 0.15 + 600 * 0.075);
});

test("anthropic disjoint input is kept as is", () => {
  const catalog = PriceCatalog.load();
  const priced = priceEvent(
    event({
      model_id: "claude-sonnet-4-5",
      input_tokens: 1000,
      total_input_tokens: 1600,
      cache_read_tokens: 600,
    }),
    catalog,
  );
  assert.equal(priced.cash_cost_micro_usd.value, 1000 * 3.0 + 600 * 0.3);
});

test("long-context cliff adds surcharge", () => {
  const catalog = PriceCatalog.load();
  const priced = priceEvent(
    event({
      model_id: "gemini-2.5-pro",
      input_tokens: 300_000,
      total_input_tokens: 300_000,
    }),
    catalog,
  );
  assert.equal(priced.applied_long_context_cliff, true);
  assert.ok(priced.buckets.long_context_surcharge > 0);
  assert.ok((priced.cash_cost_micro_usd.value ?? 0) > 300_000 * 1.25);
});

test("subscription calls cost nothing", () => {
  const catalog = PriceCatalog.load();
  const priced = priceEvent(
    event({ billing_mode: "subscription", input_tokens: 1000 }),
    catalog,
  );
  assert.equal(priced.price_source, "subscription");
  assert.deepEqual(priced.cash_cost_micro_usd, known(0));
});

test("unpriced model falls back to reported cost", () => {
  const catalog = PriceCatalog.load();
  const priced = priceEvent(
    event({ model_id: "mystery-model-9", reported_cost_usd: 0.25 }),
    catalog,
  );
  assert.equal(priced.pricing_unknown, true);
  assert.equal(priced.cash_cost_micro_usd.value, 250_000);
});

test("catalog matches most specific pattern", () => {
  const catalog = PriceCatalog.load();
  assert.equal(catalog.match("gpt-4o-mini-2024-07-18")?.pattern, "gpt-4o-mini*");
  assert.equal(catalog.match("claude-sonnet-4-5-20250929")?.tier, "mid");
});
