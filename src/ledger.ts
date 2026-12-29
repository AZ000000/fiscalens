// Spend ledger.
//
// Turns canonical events into money, per feature and per model, after cleaning up
// what should never be counted: duplicate telemetry, subscription (non-cash) calls,
// and unpriced models. This is the denominator for every savings claim later.

import type { PriceCatalog } from "./pricing.ts";
import { priceEvent } from "./pricing.ts";
import type { Breakdown, CostBuckets, LlmEvent, PricedEvent, TokenTotals, Value } from "./types.ts";
import { emptyBuckets, emptyTokens, featureKey, known, runKey, unavailable } from "./types.ts";

// Python's round() is half-to-even; keep totals identical on exact ties.
function pyRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

export interface RunSummary {
  trace_id: string;
  feature: string;
  model_id: string;
  started_at_ms: number;
  steps: number;
  peak_input_tokens: number;
  total_tokens: number;
  cost_micro_usd: number;
  has_priced: boolean;
  has_cliff: boolean;
  error_steps: number;
  flags: string[];
}

export interface LedgerHealth {
  duplicate_telemetry_events: number;
  duplicate_telemetry_spend_micro_usd: number;
  unpriced_models: string[];
  pricing_unknown_with_reported_cost_models: string[];
  non_cash_subscription_calls: number;
  missing_usage_field_calls: number;
}

export interface Ledger {
  priced_events: PricedEvent[];
  overall: Breakdown;
  by_feature: Record<string, Breakdown>;
  by_model: Record<string, Breakdown>;
  outlier_runs: RunSummary[];
  health: LedgerHealth;
  window_days: number;
  daily_spend_micro_usd: Value<number>;
  recent_daily_spend_micro_usd: Value<number>;
  eligible_cache_hit_rate: Value<number>;
  actual_spend_micro_usd: number;
  feature_spend(feature: string): number;
  feature_calls(feature: string): number;
}

class BucketAcc {
  calls = 0;
  traces = new Set<string>();
  tokens: TokenTotals = emptyTokens();
  cost = 0;
  has_priced = false;
  buckets: CostBuckets = emptyBuckets();
  unpriced = new Set<string>();
  error_calls = 0;
  duration_sum = 0;
  duration_count = 0;

  add(priced: PricedEvent): void {
    const event = priced.event;
    this.calls += 1;
    this.traces.add(runKey(event));
    this.tokens.uncached_input += event.input_tokens;
    this.tokens.cache_read += event.cache_read_tokens;
    this.tokens.cache_write_short += event.cache_write_short_tokens;
    this.tokens.cache_write_long += event.cache_write_long_tokens;
    this.tokens.output += event.output_tokens;
    this.tokens.reasoning += event.reasoning_tokens;
    if (event.status !== "ok") this.error_calls += 1;
    if (event.duration_ms !== undefined && event.duration_ms !== null && event.duration_ms >= 0) {
      this.duration_sum += event.duration_ms;
      this.duration_count += 1;
    }
    if (priced.cash_cost_micro_usd.kind === "known") {
      this.has_priced = true;
      this.cost += priced.cash_cost_micro_usd.value ?? 0;
      if (priced.price_source !== "subscription") {
        this.buckets.uncached_input += priced.buckets.uncached_input;
        this.buckets.cache_read += priced.buckets.cache_read;
        this.buckets.cache_write_short += priced.buckets.cache_write_short;
        this.buckets.cache_write_long += priced.buckets.cache_write_long;
        this.buckets.output += priced.buckets.output;
        this.buckets.long_context_surcharge += priced.buckets.long_context_surcharge;
        this.buckets.tier_surcharge += priced.buckets.tier_surcharge;
        this.buckets.server_tool += priced.buckets.server_tool;
      }
    } else {
      this.unpriced.add(event.model_id || "unknown");
    }
  }

  finalize(): Breakdown {
    return {
      calls: this.calls,
      traces: this.traces.size,
      tokens: this.tokens,
      cost_micro_usd: this.has_priced
        ? known(this.cost)
        : unavailable<number>(this.calls === 0 ? "no_runtime_traces" : "no_priced_calls"),
      buckets: this.buckets,
      unpriced_models: [...this.unpriced].sort(),
      error_calls: this.error_calls,
      avg_duration_ms: this.duration_count
        ? pyRound(this.duration_sum / this.duration_count)
        : null,
    };
  }
}

interface Deduped {
  kept: LlmEvent[];
  duplicates: number;
  duplicate_spend: number;
}

function dedupe(events: LlmEvent[], catalog: PriceCatalog): Deduped {
  const seen = new Set<string>();
  const kept: LlmEvent[] = [];
  let duplicates = 0;
  let duplicateSpend = 0;
  for (const event of events) {
    if (event.provider_request_id) {
      const key = `${event.provider_request_id}::${event.iteration_index}`;
      if (seen.has(key)) {
        duplicates += 1;
        const priced = priceEvent(event, catalog);
        if (priced.cash_cost_micro_usd.kind === "known") {
          duplicateSpend += priced.cash_cost_micro_usd.value ?? 0;
        }
        continue;
      }
      seen.add(key);
    }
    kept.push(event);
  }
  return { kept, duplicates, duplicate_spend: duplicateSpend };
}

function lookup(map: Record<string, Breakdown>, key: string): Breakdown | null {
  return Object.hasOwn(map, key) ? map[key] : null;
}

export function buildLedger(
  events: LlmEvent[],
  catalog: PriceCatalog,
  windowDays?: number,
): Ledger {
  const { kept, duplicates, duplicate_spend: duplicateSpend } = dedupe(events, catalog);
  const pricedEvents = kept.map((event) => priceEvent(event, catalog));

  const overall = new BucketAcc();
  const byFeature = new Map<string, BucketAcc>();
  const byModel = new Map<string, BucketAcc>();
  const runs = new Map<string, RunSummary>();
  const unpricedReported = new Set<string>();
  let subscriptionCalls = 0;
  let missingUsage = 0;
  let eligibleRead = 0;
  let eligibleTotal = 0;
  let actualSpend = 0;
  const timestamps: number[] = [];

  for (const priced of pricedEvents) {
    const event = priced.event;
    timestamps.push(event.timestamp_ms);
    if (event.reported_cost_usd !== undefined && event.reported_cost_usd !== null) {
      actualSpend += pyRound(event.reported_cost_usd * 1_000_000);
    } else if (priced.cash_cost_micro_usd.kind === "known") {
      actualSpend += priced.cash_cost_micro_usd.value ?? 0;
    }
    if (priced.price_source === "subscription") subscriptionCalls += 1;
    if (priced.pricing_unknown && priced.price_source === "reported") {
      unpricedReported.add(event.model_id);
    }
    if (event.usage_completeness === "missing" || event.usage_completeness === "partial") {
      missingUsage += 1;
    }
    if (event.eligible_prefix_tokens) {
      eligibleRead += Math.min(event.cache_read_tokens, event.eligible_prefix_tokens);
      eligibleTotal += event.eligible_prefix_tokens;
    }

    overall.add(priced);
    const feature = featureKey(event);
    let featureAcc = byFeature.get(feature);
    if (featureAcc === undefined) {
      featureAcc = new BucketAcc();
      byFeature.set(feature, featureAcc);
    }
    featureAcc.add(priced);
    const model = event.model_id || "unknown";
    let modelAcc = byModel.get(model);
    if (modelAcc === undefined) {
      modelAcc = new BucketAcc();
      byModel.set(model, modelAcc);
    }
    modelAcc.add(priced);

    const key = runKey(event);
    let run = runs.get(key);
    if (run === undefined) {
      run = {
        trace_id: key,
        feature,
        model_id: event.model_id || "unknown",
        started_at_ms: event.timestamp_ms,
        steps: 0,
        peak_input_tokens: 0,
        total_tokens: 0,
        cost_micro_usd: 0,
        has_priced: false,
        has_cliff: false,
        error_steps: 0,
        flags: [],
      };
      runs.set(key, run);
    }
    run.started_at_ms = Math.min(run.started_at_ms, event.timestamp_ms);
    run.steps += 1;
    run.peak_input_tokens = Math.max(run.peak_input_tokens, event.total_input_tokens);
    run.total_tokens += event.total_input_tokens + event.output_tokens;
    if (priced.cash_cost_micro_usd.kind === "known") {
      run.has_priced = true;
      run.cost_micro_usd += priced.cash_cost_micro_usd.value ?? 0;
    }
    if (priced.applied_long_context_cliff) run.has_cliff = true;
    if (event.status !== "ok") run.error_steps += 1;
  }

  const featureBreakdowns: Record<string, Breakdown> = {};
  for (const [key, acc] of byFeature) featureBreakdowns[key] = acc.finalize();
  const modelBreakdowns: Record<string, Breakdown> = {};
  for (const [key, acc] of byModel) modelBreakdowns[key] = acc.finalize();
  const overallBreakdown = overall.finalize();

  for (const run of runs.values()) {
    if (run.steps >= 15) run.flags.push("HIGH_STEPS");
    if (run.has_cliff) run.flags.push("LONG_CTX_CLIFF");
    if (run.error_steps >= 2) run.flags.push("RETRIES");
  }
  const outlierRuns = [...runs.values()]
    .sort((a, b) => {
      if (b.cost_micro_usd !== a.cost_micro_usd) return b.cost_micro_usd - a.cost_micro_usd;
      return b.total_tokens - a.total_tokens;
    })
    .slice(0, 15);

  let spanDays = 1.0;
  let maxTimestamp = 0;
  if (timestamps.length > 0) {
    let minTimestamp = timestamps[0];
    maxTimestamp = timestamps[0];
    for (const ts of timestamps) {
      if (ts < minTimestamp) minTimestamp = ts;
      if (ts > maxTimestamp) maxTimestamp = ts;
    }
    spanDays = Math.max(1 / 24, (maxTimestamp - minTimestamp) / 86_400_000);
  }
  const window = Math.max(1 / 24, windowDays ? windowDays : spanDays);

  const recentDays = window >= 3 ? 2.0 : window;
  const cutoff = timestamps.length > 0 ? maxTimestamp - recentDays * 86_400_000 : 0;
  let recentCost = 0;
  let recentPriced = false;
  for (const priced of pricedEvents) {
    if (priced.event.timestamp_ms >= cutoff && priced.cash_cost_micro_usd.kind === "known") {
      recentCost += priced.cash_cost_micro_usd.value ?? 0;
      recentPriced = true;
    }
  }

  const overallCost = overallBreakdown.cost_micro_usd;
  const daily: Value<number> =
    overallCost.kind === "known"
      ? known(pyRound((overallCost.value ?? 0) / window))
      : unavailable<number>("no_runtime_traces");
  const recentDaily: Value<number> = recentPriced
    ? known(pyRound(recentCost / Math.max(1e-9, recentDays)))
    : unavailable<number>("no_runtime_traces");
  const cacheHit: Value<number> = eligibleTotal
    ? known(eligibleRead / eligibleTotal)
    : unavailable<number>("no_eligible_prefix_data");

  const ledger: Ledger = {
    priced_events: pricedEvents,
    overall: overallBreakdown,
    by_feature: featureBreakdowns,
    by_model: modelBreakdowns,
    outlier_runs: outlierRuns,
    health: {
      duplicate_telemetry_events: duplicates,
      duplicate_telemetry_spend_micro_usd: duplicateSpend,
      unpriced_models: overallBreakdown.unpriced_models,
      pricing_unknown_with_reported_cost_models: [...unpricedReported].sort(),
      non_cash_subscription_calls: subscriptionCalls,
      missing_usage_field_calls: missingUsage,
    },
    window_days: window,
    daily_spend_micro_usd: daily,
    recent_daily_spend_micro_usd: recentDaily,
    eligible_cache_hit_rate: cacheHit,
    actual_spend_micro_usd: actualSpend,
    feature_spend(feature: string): number {
      const bucket = lookup(featureBreakdowns, feature);
      if (bucket === null || bucket.cost_micro_usd.kind !== "known") return 0;
      return bucket.cost_micro_usd.value ?? 0;
    },
    feature_calls(feature: string): number {
      const bucket = lookup(featureBreakdowns, feature);
      return bucket === null ? 0 : bucket.calls;
    },
  };
  return ledger;
}
