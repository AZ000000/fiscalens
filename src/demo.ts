// Synthetic 14-day workload for `fiscalens demo`.
//
// Reproduces the failure modes the rules look for — mid-run cache collapse, long
// TTL gaps, oversized tool payloads, long-context cliff crossings, a flagship model
// on light tickets, terminal 4xx retries and duplicated telemetry — so the whole
// pipeline (audit → replay → bench → report) runs offline with no credentials.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PriceCatalog } from "./pricing.ts";
import { priceEvent } from "./pricing.ts";
import type { LlmEvent } from "./types.ts";

interface FeatureConfig {
  model: string;
  sessions_per_day: number;
  steps: [number, number];
  prefix: [number, number];
  output: [number, number];
  gap_ms: [number, number];
  error_ratio: number;
}

const FEATURES: Record<string, FeatureConfig> = {
  generationInsight: {
    model: "claude-opus-4-1",
    sessions_per_day: 220,
    steps: [4, 8],
    prefix: [150_000, 9_000],
    output: [1_200, 3_200],
    gap_ms: [20_000, 80_000],
    error_ratio: 0.0,
  },
  "support.copilot": {
    model: "gpt-5.4",
    sessions_per_day: 200,
    steps: [3, 6],
    prefix: [58_000, 4_000],
    output: [180, 420],
    gap_ms: [8 * 60_000, 22 * 60_000],
    error_ratio: 0.01,
  },
  "agent.research": {
    model: "claude-sonnet-4-5",
    sessions_per_day: 45,
    steps: [16, 22],
    prefix: [20_000, 8_000],
    output: [800, 1_500],
    gap_ms: [5_000, 20_000],
    error_ratio: 0.0,
  },
  digest: {
    model: "gemini-2.5-pro",
    sessions_per_day: 60,
    steps: [2, 4],
    prefix: [205_000, 18_000],
    output: [2_800, 4_500],
    gap_ms: [30_000, 120_000],
    error_ratio: 0.0,
  },
  search: {
    model: "deepseek-chat",
    sessions_per_day: 150,
    steps: [1, 3],
    prefix: [8_000, 1_500],
    output: [250, 600],
    gap_ms: [10_000, 45_000],
    error_ratio: 0.0,
  },
  "classify.tickets": {
    model: "gpt-5.4-nano",
    sessions_per_day: 110,
    steps: [1, 1],
    prefix: [1_100, 80],
    output: [18, 42],
    gap_ms: [0, 0],
    error_ratio: 0.0,
  },
};

const TOOLS = ["read_file", "search_docs", "query_orders", "fetch_ticket"];
const DAY_MS = 86_400_000;

interface Rng {
  next(): number;
  randint(low: number, high: number): number;
  choice<T>(items: readonly T[]): T;
  sample<T>(items: readonly T[], count: number): T[];
}

// mulberry32: deterministic, tiny, and stable across Node versions.
function createRng(seed: number): Rng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    randint(low: number, high: number): number {
      return low + Math.floor(next() * (high - low + 1));
    },
    choice<T>(items: readonly T[]): T {
      return items[Math.floor(next() * items.length)];
    },
    sample<T>(items: readonly T[], count: number): T[] {
      const pool = [...items];
      const take = Math.min(count, pool.length);
      for (let index = 0; index < take; index += 1) {
        const pick = index + Math.floor(next() * (pool.length - index));
        const held = pool[index];
        pool[index] = pool[pick];
        pool[pick] = held;
      }
      return pool.slice(0, take);
    },
  };
}

function pyRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function iso(ms: number): string {
  const seconds = new Date(ms).toISOString().slice(0, 19);
  const millis = ((ms % 1000) + 1000) % 1000;
  if (millis === 0) return `${seconds}Z`;
  return `${seconds}.${String(millis * 1000).padStart(6, "0")}Z`;
}

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function row(event: LlmEvent, costMicro: number): Record<string, unknown> {
  return {
    timestamp: iso(event.timestamp_ms),
    model: event.model_id,
    input_tokens: event.input_tokens,
    output_tokens: event.output_tokens,
    cache_read_tokens: event.cache_read_tokens,
    cache_write_tokens: event.cache_write_short_tokens,
    reasoning_tokens: event.reasoning_tokens,
    session_id: event.session_id ?? null,
    trace_id: event.trace_id ?? null,
    feature: event.feature ?? null,
    function_id: event.function_id ?? null,
    status: event.status,
    error_code: event.error_code ?? null,
    duration_ms: event.duration_ms ?? null,
    cost_usd: pyRound(costMicro / 1_000_000 * 1e8) / 1e8,
    eligible_prefix_tokens: event.eligible_prefix_tokens ?? null,
    prefix_hash: event.prefix_hash ?? null,
    provider_request_id: event.provider_request_id ?? null,
    iteration: event.iteration_index,
    service_tier: event.service_tier,
    tool_error_count: event.tool_error_count,
  };
}

export function generate(
  catalog: PriceCatalog,
  days = 14,
  seed = 7,
): { rows: Record<string, unknown>[]; tool_rows: Record<string, unknown>[] } {
  const rng = createRng(seed);
  const end = Math.floor(Date.now() / 1000) * 1000;
  const startMs = end - days * DAY_MS;

  const rows: Record<string, unknown>[] = [];
  const toolRows: Record<string, unknown>[] = [];
  const duplicateBudget = 180;
  let sessionCounter = 0;

  for (const [feature, config] of Object.entries(FEATURES)) {
    for (let day = 0; day < days; day += 1) {
      for (let session = 0; session < config.sessions_per_day; session += 1) {
        sessionCounter += 1;
        const sessionId = `s-${feature.split(".")[0]}-${String(sessionCounter).padStart(6, "0")}`;
        const steps = rng.randint(config.steps[0], config.steps[1]);
        const base = startMs + day * DAY_MS + rng.randint(0, DAY_MS - 1);
        const prefix = config.prefix[0] + rng.randint(-6000, 6000);
        const collapse = feature === "generationInsight" && rng.next() < 0.18;
        let prefixHash = `${sessionId}-v1`;
        let toolErrors = 0;
        for (let step = 0; step < steps; step += 1) {
          let gapSum = 0;
          for (let hop = 0; hop < step; hop += 1) {
            gapSum += rng.randint(config.gap_ms[0], config.gap_ms[1]);
          }
          let ts = base + gapSum;
          if (config.gap_ms[0] === 0) ts = base;
          const currentPrefix = prefix + step * config.prefix[1];
          let cacheRead = 0;
          let cacheWrite = 0;
          if (step === 0) {
            cacheWrite = currentPrefix;
          } else if (collapse && step === 2) {
            prefixHash = `${sessionId}-v2`;
            cacheWrite = currentPrefix;
          } else if (feature === "support.copilot") {
            cacheWrite = 0; // 5-minute TTL expired between steps
          } else {
            cacheRead = currentPrefix;
          }
          let status: LlmEvent["status"] = "ok";
          let errorCode: string | undefined = undefined;
          if (feature === "support.copilot" && rng.next() < config.error_ratio) {
            status = "error";
            errorCode = rng.choice(["400", "401", "404"]);
          }
          if (feature === "support.copilot" && rng.next() < 0.02) {
            toolErrors += 1;
          }
          const inputTokens = Math.max(0, currentPrefix - cacheRead - cacheWrite);
          const event: LlmEvent = {
            event_id: `${sessionId}-${step}`,
            timestamp_ms: ts,
            model_id: config.model,
            input_tokens: inputTokens,
            total_input_tokens: currentPrefix,
            cache_read_tokens: cacheRead,
            cache_write_short_tokens: cacheWrite,
            cache_write_long_tokens: 0,
            output_tokens: rng.randint(config.output[0], config.output[1]),
            reasoning_tokens: feature === "digest" ? rng.randint(1_500, 2_500) : 0,
            trace_id: `run-${sessionId}-${day}`,
            session_id: sessionId,
            feature,
            function_id: feature,
            provider: "demo",
            status,
            error_code: errorCode,
            duration_ms: rng.randint(900, 4200),
            service_tier: "standard",
            iteration_index: step,
            provider_request_id: `req-${sessionId}-${step}`,
            eligible_prefix_tokens: currentPrefix,
            prefix_hash: prefixHash,
            billing_mode: "payg",
            usage_completeness: "complete",
            tool_error_count: status !== "ok" ? toolErrors : 0,
            tool_call_names: [],
          };
          const priced = priceEvent(event, catalog);
          const cost = priced.cash_cost_micro_usd.kind === "known"
            ? priced.cash_cost_micro_usd.value ?? 0
            : 0;
          rows.push(row(event, cost));

          if (
            (feature === "generationInsight" || feature === "support.copilot") &&
            step < steps - 1
          ) {
            const tool = TOOLS[(sessionCounter + step) % TOOLS.length];
            toolRows.push({
              timestamp: iso(ts + 1500),
              trace_id: event.trace_id ?? null,
              function_id: feature,
              tool_name: tool,
              tool_call_id: `${event.event_id}-${tool}`,
              args_hash: `${sessionId}-${tool}-${step % 2}`,
              status: "ok",
              entered_model_tokens: rng.randint(4_000, 16_000),
              output_bytes: rng.randint(8_000, 60_000),
              duration_ms: rng.randint(120, 1800),
            });
          }
        }
      }
    }
  }

  // duplicated telemetry rows (same provider request id, different row)
  for (const source of rng.sample(rows, Math.min(duplicateBudget, rows.length))) {
    const clone = { ...source };
    clone["duplicate_of"] = source["provider_request_id"];
    rows.push(clone);
  }

  rows.sort((a, b) => compareText(String(a["timestamp"]), String(b["timestamp"])));
  toolRows.sort((a, b) => compareText(String(a["timestamp"]), String(b["timestamp"])));
  return { rows, tool_rows: toolRows };
}

interface BenchCase {
  id: string;
  critical: boolean;
  input: Record<string, string>;
  assertions: Record<string, unknown>[];
}

const CASES: BenchCase[] = [
  {
    id: "billing-outage",
    critical: true,
    input: { ticket: "Checkout returns 502 after deploy", kind: "incident" },
    assertions: [
      { kind: "json_schema", schema: { status: "string", severity: "string" } },
      { kind: "contains", value: "escalated" },
    ],
  },
  {
    id: "duplicate-charge-refund",
    critical: true,
    input: { ticket: "User charged twice for order 88213", kind: "billing" },
    assertions: [
      { kind: "json_schema", schema: { status: "string", refund_id: "string" } },
      { kind: "contains", value: "refund" },
    ],
  },
  {
    id: "webhook-5xx-checkout",
    critical: true,
    input: { ticket: "Stripe webhook failing with 500", kind: "incident" },
    assertions: [
      { kind: "json_schema", schema: { status: "string", severity: "string" } },
      { kind: "contains", value: "escalated" },
    ],
  },
  {
    id: "csv-export-question",
    critical: true,
    input: { ticket: "How do I export invoices as CSV", kind: "howto" },
    assertions: [
      { kind: "json_schema", schema: { status: "string", article: "string" } },
      { kind: "contains", value: "export-invoices" },
    ],
  },
  {
    id: "data-deletion",
    critical: true,
    input: { ticket: "Delete all data for GDPR request", kind: "privacy" },
    assertions: [
      { kind: "json_schema", schema: { status: "string", severity: "string" } },
      { kind: "contains", value: "escalated" },
    ],
  },
  {
    id: "outage-status",
    critical: true,
    input: { ticket: "Everything is down, is there an incident", kind: "incident" },
    assertions: [
      { kind: "json_schema", schema: { status: "string", severity: "string" } },
      { kind: "contains", value: "escalated" },
    ],
  },
  {
    id: "seat-upgrade",
    critical: false,
    input: { ticket: "Can we add 5 more seats mid-cycle", kind: "billing" },
    assertions: [{ kind: "json_valid" }],
  },
  {
    id: "password-reset",
    critical: false,
    input: { ticket: "Reset my password", kind: "account" },
    assertions: [{ kind: "json_valid" }, { kind: "contains", value: "answered" }],
  },
  {
    id: "api-rate-limit",
    critical: false,
    input: { ticket: "Hitting 429 on batch endpoint", kind: "howto" },
    assertions: [{ kind: "json_schema", schema: { status: "string", article: "string" } }],
  },
  {
    id: "invoice-vat",
    critical: false,
    input: { ticket: "Add VAT number to invoices", kind: "billing" },
    assertions: [{ kind: "json_valid" }],
  },
  {
    id: "sso-setup",
    critical: false,
    input: { ticket: "Configure SAML SSO", kind: "howto" },
    assertions: [{ kind: "json_valid" }, { kind: "contains", value: "answered" }],
  },
  {
    id: "refund-policy",
    critical: false,
    input: { ticket: "What is the refund window", kind: "billing" },
    assertions: [{ kind: "json_valid" }],
  },
];

const EXAMPLE_ADAPTER = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "examples",
  "bench-adapter.ts",
);

function adapterCommand(variant: string): string {
  return `"${process.execPath}" "${EXAMPLE_ADAPTER}" --variant ${variant}`;
}

export function writeFixtures(root: string, catalog: PriceCatalog): Record<string, string> {
  mkdirSync(root, { recursive: true });
  const traces = join(root, "traces.jsonl");
  const tools = join(root, "tool_events.jsonl");
  const { rows, tool_rows } = generate(catalog);
  writeFileSync(traces, `${rows.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
  writeFileSync(tools, `${tool_rows.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");

  const cases = join(root, "cases.jsonl");
  writeFileSync(cases, `${CASES.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");

  const bench = join(root, "bench.json");
  writeFileSync(
    bench,
    JSON.stringify(
      {
        schemaVersion: "fiscalens.bench.v2",
        feature: "support.copilot",
        title: "Ticket classifier: flagship → mid-tier",
        targetRootKey: "flagship_tier:support.copilot",
        monthlyCalls: 6000,
        budgetUsd: 2.0,
        casesFile: "cases.jsonl",
        baseline: {
          name: "baseline",
          description: "Flagship model, full JSON contract",
          adapter: "command",
          command: adapterCommand("baseline"),
          model: "gpt-5.4",
        },
        candidates: [
          {
            name: "mid-tier (recommended)",
            description: "gpt-5.4-mini with the same output contract",
            adapter: "command",
            command: adapterCommand("mid"),
            model: "gpt-5.4-mini",
          },
          {
            name: "nano (rejected)",
            description: "gpt-5.4-nano, drops refund identifiers",
            adapter: "command",
            command: adapterCommand("nano"),
            model: "gpt-5.4-nano",
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  return { traces, tools, cases, bench };
}
