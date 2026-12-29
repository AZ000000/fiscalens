import assert from "node:assert/strict";
import { test } from "node:test";

import { buildLedger } from "../src/ledger.ts";
import { PriceCatalog, priceEvent } from "../src/pricing.ts";
import type { LlmEvent } from "../src/types.ts";
import { known } from "../src/types.ts";

function event(overrides: Partial<LlmEvent> = {}): LlmEvent {
  return {
    event_id: "e",
    timestamp_ms: 1_000,
    model_id: "gpt-4o",
    input_tokens: 0,
    total_input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_short_tokens: 0,
    cache_write_long_tokens: 0,
    output_tokens: 100,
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

test("duplicate telemetry is removed from the bill", () => {
  const catalog = PriceCatalog.load();
  const duplicate = event({
    event_id: "a",
    provider_request_id: "req-1",
    iteration_index: 0,
    input_tokens: 1000,
  });
  const again = event({
    event_id: "b",
    provider_request_id: "req-1",
    iteration_index: 0,
    input_tokens: 1000,
  });
  const ledger = buildLedger([duplicate, again], catalog);
  assert.equal(ledger.overall.calls, 1);
  assert.equal(ledger.health.duplicate_telemetry_events, 1);
  assert.ok(ledger.health.duplicate_telemetry_spend_micro_usd > 0);
});

test("iterations of the same request are not duplicates", () => {
  const catalog = PriceCatalog.load();
  const first = event({ event_id: "a", provider_request_id: "req-1", iteration_index: 0 });
  const second = event({ event_id: "b", provider_request_id: "req-1", iteration_index: 1 });
  const ledger = buildLedger([first, second], catalog);
  assert.equal(ledger.overall.calls, 2);
});

test("feature and model buckets match overall", () => {
  const catalog = PriceCatalog.load();
  const events = [
    event({
      event_id: "a",
      feature: "support",
      function_id: "support",
      input_tokens: 1000,
    }),
    event({
      event_id: "b",
      feature: "support",
      function_id: "support",
      model_id: "gpt-4o-mini",
      input_tokens: 2000,
    }),
  ];
  const ledger = buildLedger(events, catalog);
  assert.deepEqual(Object.keys(ledger.by_feature).sort(), ["support"]);
  assert.equal(ledger.by_feature["support"].calls, 2);
  assert.equal(ledger.by_model["gpt-4o"].calls, 1);
  assert.equal(ledger.overall.cost_micro_usd.kind, "known");
});

test("subscription calls are counted but not billed", () => {
  const catalog = PriceCatalog.load();
  const ledger = buildLedger(
    [event({ billing_mode: "subscription", input_tokens: 5000 })],
    catalog,
  );
  assert.equal(ledger.overall.calls, 1);
  assert.equal(ledger.health.non_cash_subscription_calls, 1);
  assert.deepEqual(ledger.overall.cost_micro_usd, known(0));
});

test("unpriced model is reported not hidden", () => {
  const catalog = PriceCatalog.load();
  const ledger = buildLedger(
    [event({ model_id: "mystery-1", input_tokens: 1000 })],
    catalog,
  );
  assert.ok(ledger.overall.unpriced_models.includes("mystery-1"));
  assert.equal(ledger.overall.cost_micro_usd.kind, "unavailable");
});

test("daily spend uses the observed window", () => {
  const catalog = PriceCatalog.load();
  const first = event({ event_id: "a", timestamp_ms: 0, input_tokens: 1000 });
  const last = event({
    event_id: "b",
    timestamp_ms: 7 * 86_400_000,
    input_tokens: 1000,
  });
  const ledger = buildLedger([first, last], catalog, 7);
  const total =
    (priceEvent(first, catalog).cash_cost_micro_usd.value ?? 0) +
    (priceEvent(last, catalog).cash_cost_micro_usd.value ?? 0);
  assert.equal(ledger.daily_spend_micro_usd.value, Math.round(total / 7));
});
