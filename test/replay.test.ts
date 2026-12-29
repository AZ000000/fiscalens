import assert from "node:assert/strict";
import { test } from "node:test";

import { PriceCatalog, priceEvent } from "../src/pricing.ts";
import { replay } from "../src/replay.ts";
import type { ReplayPolicy } from "../src/replay.ts";
import type { LlmEvent, TraceSet } from "../src/types.ts";

const CATALOG = PriceCatalog.load();

function event(overrides: Partial<LlmEvent> = {}): LlmEvent {
  return {
    event_id: "s1-0",
    timestamp_ms: 0,
    model_id: "claude-sonnet-4-5",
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

function buildSession(gapMs = 10 * 60 * 1000): { traceSet: TraceSet; events: LlmEvent[] } {
  const events = [
    event({
      event_id: "s1-0",
      timestamp_ms: 0,
      session_id: "s1",
      trace_id: "t1",
      feature: "support",
      function_id: "support",
      total_input_tokens: 20_000,
      cache_write_short_tokens: 20_000,
      output_tokens: 200,
    }),
    event({
      event_id: "s1-1",
      timestamp_ms: gapMs,
      session_id: "s1",
      trace_id: "t1",
      feature: "support",
      function_id: "support",
      input_tokens: 20_000,
      total_input_tokens: 20_000,
      output_tokens: 200,
    }),
  ];
  for (const item of events) {
    const priced = priceEvent(item, CATALOG);
    item.reported_cost_usd = (priced.cash_cost_micro_usd.value ?? 0) / 1_000_000;
  }
  const traceSet: TraceSet = {
    format: "jsonl",
    source_path: "memory",
    events,
    tool_events: [],
    skipped_rows: 0,
    window_start_ms: 0,
    window_end_ms: 86_400_000,
    windowDays(): number {
      const start = this.window_start_ms ?? 0;
      const end = this.window_end_ms ?? 0;
      return Math.max(1 / 24, (end - start) / 86_400_000);
    },
  };
  return { traceSet, events };
}

test("baseline replay matches the real bill", () => {
  const { traceSet, events } = buildSession();
  const result = replay(traceSet, CATALOG, [
    { name: "1h", rule: "cache_ttl", cache_ttl: "1h" },
  ]);
  assert.notEqual(result.baseline_fit_error_pct, null);
  assert.ok((result.baseline_fit_error_pct ?? 1) < 0.15);
  assert.equal(result.events, events.length);
});

test("one hour ttl verifies savings on a ten minute gap", () => {
  const { traceSet } = buildSession(10 * 60 * 1000);
  const result = replay(
    traceSet,
    CATALOG,
    [{ name: "1h cache TTL", rule: "cache_ttl", cache_ttl: "1h" }],
    { min_daily_savings_usd: 0.001, min_savings_pct: 0.01 },
  );
  const verdict = result.verdicts[0];
  assert.equal(verdict.verdict, "COST_VERIFIED");
  assert.ok(verdict.daily_delta_micro_usd < 0);
  assert.equal(verdict.monthly_delta_micro_usd, verdict.daily_delta_micro_usd * 30);
});

test("short gap makes the ttl policy irrelevant", () => {
  const { traceSet } = buildSession(30_000);
  const result = replay(traceSet, CATALOG, [
    { name: "1h cache TTL", rule: "cache_ttl", cache_ttl: "1h" },
  ]);
  assert.equal(result.verdicts[0].verdict, "ZERO_IMPACT");
});

test("window cut never costs more than baseline", () => {
  const { traceSet } = buildSession();
  const policies: ReplayPolicy[] = [
    { name: "Window cut to 24k", rule: "window_cut", target_prefix_tokens: 24_000 },
  ];
  const result = replay(traceSet, CATALOG, policies);
  assert.ok(result.verdicts[0].daily_delta_micro_usd <= 0);
});
