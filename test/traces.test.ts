import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadTraces, parseTimestamp } from "../src/traces.ts";
import { featureKey } from "../src/types.ts";

test("load jsonl with aliases", () => {
  const rows = [
    {
      timestamp: "2026-12-01T10:00:00Z",
      model: "gpt-4o",
      usage: { prompt_tokens: 1200, completion_tokens: 300, input_cache: 800 },
      session_id: "s1",
      trace_id: "t1",
      feature: "support",
      status: "ok",
      cost_usd: 0.012,
    },
    {
      timestamp: "2026-12-01T10:00:05Z",
      model: "gpt-4o",
      usage: { prompt_tokens: 900, completion_tokens: 200 },
      session_id: "s1",
      trace_id: "t1",
      status: "error",
      error_code: "400",
    },
  ];
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const path = join(dir, "traces.jsonl");
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"), "utf8");

  const traceSet = loadTraces(path);
  assert.equal(traceSet.events.length, 2);
  const first = traceSet.events[0];
  assert.equal(first.input_tokens, 1200);
  assert.equal(first.cache_read_tokens, 800);
  assert.equal(first.total_input_tokens, 2000);
  assert.equal(first.output_tokens, 300);
  assert.equal(featureKey(first), "support");
  assert.equal(traceSet.events[1].status, "error");
  assert.equal(traceSet.events[1].error_code, "400");
});

test("load csv", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const path = join(dir, "traces.csv");
  writeFileSync(
    path,
    "timestamp,model,prompt_tokens,completion_tokens,cached_tokens,session_id,feature\n" +
      "2026-12-01T10:00:00Z,claude-sonnet-4-5,5000,600,4000,s1,digest\n",
    "utf8",
  );
  const traceSet = loadTraces(path);
  assert.equal(traceSet.events.length, 1);
  const event = traceSet.events[0];
  assert.equal(event.cache_read_tokens, 4000);
  assert.equal(event.total_input_tokens, 9000);
});

test("tool rows are separated", () => {
  const rows = [
    {
      timestamp: "2026-12-01T10:00:00Z",
      tool_name: "read_file",
      entered_model_tokens: 9000,
      trace_id: "t1",
      function_id: "coding",
    },
    {
      timestamp: "2026-12-01T10:00:01Z",
      model: "gpt-4o",
      input_tokens: 100,
      output_tokens: 10,
    },
  ];
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const path = join(dir, "mixed.jsonl");
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"), "utf8");
  const traceSet = loadTraces(path);
  assert.equal(traceSet.tool_events.length, 1);
  assert.equal(traceSet.events.length, 1);
  assert.equal(traceSet.tool_events[0].entered_model_tokens, 9000);
});

test("parse timestamp accepts iso, epoch and nanos", () => {
  const iso = parseTimestamp("2026-12-01T00:00:00Z");
  assert.ok(iso > 0);
  assert.equal(parseTimestamp(iso), iso); // epoch milliseconds
  assert.equal(parseTimestamp(iso * 1_000_000), iso); // epoch nanoseconds
  assert.equal(parseTimestamp("2026-12-01 00:00:00"), iso);
});

test("quoted csv numbers with thousands separators keep their value", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const path = join(dir, "thousands.csv");
  writeFileSync(
    path,
    "timestamp,model,prompt_tokens,completion_tokens,feature\n" +
      '"2026-12-01T10:00:00Z","claude-sonnet-4-5","1,200","300","support, billing"\n',
    "utf8",
  );
  const traceSet = loadTraces(path);
  assert.equal(traceSet.events.length, 1);
  const event = traceSet.events[0];
  assert.equal(event.input_tokens, 1200);
  assert.equal(event.output_tokens, 300);
  assert.equal(featureKey(event), "support, billing");
});
