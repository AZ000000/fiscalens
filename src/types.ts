// Shared data model. Money is integer micro-USD (1e-6 USD) everywhere so per-call
// rounding never leaks into a total. `Value` distinguishes "we know this number"
// from "we cannot claim this number" — the accounting rule the report depends on.

export type ValueKind = "known" | "unavailable";

export interface Value<T> {
  kind: ValueKind;
  value: T | null;
  reason: string;
}

export function known<T>(value: T): Value<T> {
  return { kind: "known", value, reason: "" };
}

export function unavailable<T>(reason: string): Value<T> {
  return { kind: "unavailable", value: null, reason };
}

export const isKnown = <T>(v: Value<T>): boolean => v.kind === "known";

export interface LlmEvent {
  event_id: string;
  timestamp_ms: number;
  model_id: string;
  input_tokens: number; // disjoint uncached input when reported that way
  total_input_tokens: number; // uncached + cache read + cache write
  cache_read_tokens: number;
  cache_write_short_tokens: number;
  cache_write_long_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  trace_id?: string;
  session_id?: string;
  feature?: string;
  function_id?: string;
  provider?: string;
  status: "ok" | "error" | "timeout" | "length_limit" | "content_filter";
  error_code?: string;
  duration_ms?: number;
  reported_cost_usd?: number;
  service_tier: string;
  iteration_index: number;
  provider_request_id?: string;
  eligible_prefix_tokens?: number;
  prefix_hash?: string;
  billing_mode: string;
  usage_completeness: string;
  cache_miss_reason?: string;
  deployment_id?: string;
  tool_error_count: number;
  tool_call_names: string[];
}

export function runKey(e: LlmEvent): string {
  return e.trace_id || e.session_id || e.event_id;
}

export function featureKey(e: LlmEvent): string {
  return (e.function_id || "").trim() || (e.feature || "").trim() || "unattributed";
}

export interface ToolEvent {
  timestamp_ms: number;
  tool_name: string;
  trace_id?: string;
  function_id?: string;
  tool_call_id?: string;
  args_hash?: string;
  result_hash?: string;
  error_code?: string;
  entered_model_tokens?: number;
  duration_ms?: number;
  output_bytes?: number;
  status: "ok" | "error";
}

export interface TraceSet {
  format: string;
  source_path: string;
  events: LlmEvent[];
  tool_events: ToolEvent[];
  skipped_rows: number;
  window_start_ms: number | null;
  window_end_ms: number | null;
  windowDays(): number;
}

export interface CostBuckets {
  uncached_input: number;
  cache_read: number;
  cache_write_short: number;
  cache_write_long: number;
  output: number;
  long_context_surcharge: number;
  tier_surcharge: number;
  server_tool: number;
}

export function emptyBuckets(): CostBuckets {
  return {
    uncached_input: 0,
    cache_read: 0,
    cache_write_short: 0,
    cache_write_long: 0,
    output: 0,
    long_context_surcharge: 0,
    tier_surcharge: 0,
    server_tool: 0,
  };
}

export function bucketsTotal(b: CostBuckets): number {
  return (
    b.uncached_input +
    b.cache_read +
    b.cache_write_short +
    b.cache_write_long +
    b.output +
    b.long_context_surcharge +
    b.tier_surcharge +
    b.server_tool
  );
}

export interface PricedEvent {
  event: LlmEvent;
  cash_cost_micro_usd: Value<number>;
  buckets: CostBuckets;
  price_source: string;
  pricing_unknown: boolean;
  applied_long_context_cliff: boolean;
}

export interface TokenTotals {
  uncached_input: number;
  cache_read: number;
  cache_write_short: number;
  cache_write_long: number;
  output: number;
  reasoning: number;
}

export function emptyTokens(): TokenTotals {
  return {
    uncached_input: 0,
    cache_read: 0,
    cache_write_short: 0,
    cache_write_long: 0,
    output: 0,
    reasoning: 0,
  };
}

export interface Breakdown {
  calls: number;
  traces: number;
  tokens: TokenTotals;
  cost_micro_usd: Value<number>;
  buckets: CostBuckets;
  unpriced_models: string[];
  error_calls: number;
  avg_duration_ms: number | null;
}

export interface Finding {
  id: string;
  rule_id: string;
  root_key: string;
  ux_level: "L0" | "L1" | "L2";
  evidence: "E" | "S" | "A" | "B";
  category: string;
  severity: "high" | "medium" | "low";
  feature_key: string;
  title: string;
  title_zh: string;
  summary: string;
  summary_zh: string;
  current_spend_micro_usd: Value<number>;
  addressable_micro_usd: Value<number>;
  savings_range_micro_usd: Value<[number, number]>;
  savings_confidence: "high" | "medium" | "low";
  requires_bench: boolean;
  formula: string;
  remediation: string[];
  remediation_zh: string[];
  quality_risks: string[];
  trace_refs: string[];
  metrics: Record<string, number | string | boolean | string[]>;
  verified: boolean;
}

export const MICRO = 1_000_000;
