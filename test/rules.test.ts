import assert from "node:assert/strict";
import { test } from "node:test";

import { buildLedger } from "../src/ledger.ts";
import { PriceCatalog } from "../src/pricing.ts";
import { detectRules, rankFindings } from "../src/rules.ts";
import type { LlmEvent, ToolEvent } from "../src/types.ts";

const CATALOG = PriceCatalog.load();

function event(overrides: Partial<LlmEvent> = {}): LlmEvent {
  return {
    event_id: "e1",
    timestamp_ms: 0,
    model_id: "claude-sonnet-4-5",
    input_tokens: 0,
    total_input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_short_tokens: 0,
    cache_write_long_tokens: 0,
    output_tokens: 50,
    reasoning_tokens: 0,
    feature: "f",
    function_id: "f",
    session_id: "s1",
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

function toolEvent(overrides: Partial<ToolEvent> = {}): ToolEvent {
  return {
    timestamp_ms: 0,
    tool_name: "read_file",
    status: "ok",
    ...overrides,
  };
}

function findingsFor(events: LlmEvent[], tools: ToolEvent[] = []) {
  const ledger = buildLedger(events, CATALOG);
  return rankFindings(detectRules(ledger, CATALOG, tools));
}

test("mid-run cache collapse is detected and priced", () => {
  const events = [
    event({
      event_id: "s1-0",
      timestamp_ms: 0,
      cache_write_short_tokens: 10_000,
      total_input_tokens: 10_000,
    }),
    event({
      event_id: "s1-1",
      timestamp_ms: 20_000,
      input_tokens: 10_000,
      total_input_tokens: 10_000,
    }),
    event({
      event_id: "s1-2",
      timestamp_ms: 40_000,
      input_tokens: 12_000,
      total_input_tokens: 12_000,
    }),
  ];
  const findings = findingsFor(events);
  const collapse = findings.find((f) => f.rule_id === "L0-01");
  assert.ok(collapse);
  assert.equal(collapse.ux_level, "L0");
  assert.equal(collapse.evidence, "E");
  assert.equal(collapse.addressable_micro_usd.value, 22_000 * 3.0);
  assert.equal(collapse.savings_range_micro_usd.kind, "known");
});

test("terminal 4xx is lossless waste", () => {
  const events = [
    event({
      event_id: "e1",
      timestamp_ms: 0,
      input_tokens: 5000,
      status: "error",
      error_code: "404",
    }),
    event({
      event_id: "e2",
      timestamp_ms: 1000,
      input_tokens: 5000,
      status: "error",
      error_code: "401",
    }),
  ];
  const findings = findingsFor(events);
  const terminal = findings.find((f) => f.rule_id === "L0-05");
  assert.ok(terminal);
  assert.equal(terminal.evidence, "E");
  assert.equal(terminal.addressable_micro_usd.value, 10_000 * 3.0);
});

test("long-context cliff uses the surcharge bucket", () => {
  const events = [
    event({
      model_id: "gemini-2.5-pro",
      input_tokens: 300_000,
      total_input_tokens: 300_000,
    }),
  ];
  const findings = findingsFor(events);
  const cliff = findings.find((f) => f.rule_id === "L0-07");
  assert.ok(cliff);
  assert.equal(cliff.ux_level, "L0");
  assert.ok((cliff.addressable_micro_usd.value ?? 0) > 0);
});

test("flagship on light traffic requires a bench", () => {
  const events = Array.from({ length: 12 }, (_, i) =>
    event({
      event_id: `e${i}`,
      timestamp_ms: i * 1000,
      model_id: "gpt-5.4",
      input_tokens: 40_000,
      total_input_tokens: 100_000,
      cache_read_tokens: 60_000,
      output_tokens: 120,
      function_id: "tickets",
      feature: "tickets",
    }),
  );
  const findings = findingsFor(events);
  const flagship = findings.find((f) => f.rule_id === "L2-01");
  assert.ok(flagship);
  assert.equal(flagship.ux_level, "L2");
  assert.equal(flagship.requires_bench, true);
  assert.equal(flagship.savings_range_micro_usd.kind, "unavailable");
});

test("oversized tool outputs are grouped per feature", () => {
  const tools = ["read_file", "search_docs", "read_file"].map((name, i) =>
    toolEvent({
      timestamp_ms: i,
      tool_name: name,
      function_id: "coding",
      entered_model_tokens: 9000,
    }),
  );
  const findings = findingsFor(
    [event({ input_tokens: 1000, total_input_tokens: 1000 })],
    tools,
  );
  const payload = findings.filter((f) => f.rule_id === "L0-04");
  assert.equal(payload.length, 1);
  assert.equal(payload[0].feature_key, "coding");
});

test("findings are ordered l0 before l2", () => {
  const events = Array.from({ length: 12 }, (_, i) =>
    event({
      event_id: `e${i}`,
      timestamp_ms: i * 1000,
      model_id: "gpt-5.4",
      input_tokens: 40_000,
      total_input_tokens: 100_000,
      cache_read_tokens: 60_000,
      output_tokens: 120,
      function_id: "tickets",
      feature: "tickets",
    }),
  );
  const findings = findingsFor(events);
  const tiers = findings.map((f) => f.ux_level);
  assert.deepEqual(tiers, [...tiers].sort());
  assert.deepEqual(
    findings.map((f) => f.id),
    findings.map((_, index) => String(index + 1)),
  );
});
