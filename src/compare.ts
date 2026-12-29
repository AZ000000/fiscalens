// Post-deploy bill verification.
//
// Compares a before window and an after window of production traces on a traffic
// normalized basis ($/1k calls), with a Laspeyres mix adjustment when traffic
// composition shifts, so "we serve more cheap calls" cannot masquerade as savings.

import type { PriceCatalog } from "./pricing.ts";
import { priceEvent } from "./pricing.ts";
import type { LlmEvent, TraceSet } from "./types.ts";
import { featureKey, runKey } from "./types.ts";

export interface WindowMetrics {
  label: string;
  span_days: number;
  calls: number;
  runs: number;
  sessions: number;
  cost_micro_usd: number;
  cost_per_1k_calls_micro_usd: number;
  cache_hit_rate: number;
  cache_write_per_1k_micro_usd: number;
  avg_input_tokens: number;
  avg_output_tokens: number;
  avg_steps_per_run: number;
  error_rate: number;
  p50_latency_ms: number | null;
  p95_latency_ms: number | null;
  buckets_per_1k: Record<string, number>;
}

export interface FeatureDelta {
  feature: string;
  before_calls: number;
  after_calls: number;
  before_per_1k: number;
  after_per_1k: number;
  unit_cost_delta_pct: number;
  cache_hit_delta_pp: number;
  error_rate_delta_pp: number;
}

export interface CompareResult {
  before: WindowMetrics;
  after: WindowMetrics;
  verdict: string;
  flags: string[];
  raw_unit_cost_delta_pct: number;
  mix_adjusted_unit_cost_delta_pct: number | null;
  effective_unit_cost_delta_pct: number;
  feature_mix_shift_pct: number;
  annualized_delta_micro_usd: number;
  by_feature: FeatureDelta[];
  reasons: string[];
  expected_delta_pct: number | null;
}

// Python's round() is half-to-even; keep totals and JSON rounding identical on exact ties.
function pyRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return pyRound(value * factor) / factor;
}

// Python's ``{value:.1%}``.
function formatPct(value: number, digits: number): string {
  return `${(value * 100).toFixed(digits)}%`;
}

function metrics(
  events: LlmEvent[],
  catalog: PriceCatalog,
  label: string,
  spanDays: number,
): WindowMetrics {
  const calls = events.length;
  let cost = 0;
  let cacheRead = 0;
  let eligible = 0;
  let writeCost = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let errors = 0;
  const latencies: number[] = [];
  const runs = new Map<string, number>();
  const sessions = new Set<string>();
  const buckets = {
    uncachedInput: 0,
    cacheRead: 0,
    cacheWrite: 0,
    output: 0,
    cliffSurcharge: 0,
  };
  for (const event of events) {
    const priced = priceEvent(event, catalog);
    if (priced.cash_cost_micro_usd.kind === "known") {
      cost += priced.cash_cost_micro_usd.value ?? 0;
    }
    const write = priced.buckets.cache_write_short + priced.buckets.cache_write_long;
    writeCost += write;
    buckets.uncachedInput += priced.buckets.uncached_input;
    buckets.cacheRead += priced.buckets.cache_read;
    buckets.cacheWrite += write;
    buckets.output += priced.buckets.output;
    buckets.cliffSurcharge += priced.buckets.long_context_surcharge;
    cacheRead += event.cache_read_tokens;
    eligible += event.eligible_prefix_tokens || event.total_input_tokens;
    inputTokens += event.total_input_tokens;
    outputTokens += event.output_tokens;
    if (event.status !== "ok") {
      errors += 1;
    }
    if (event.duration_ms !== undefined && event.duration_ms !== null) {
      latencies.push(event.duration_ms);
    }
    const key = runKey(event);
    runs.set(key, (runs.get(key) ?? 0) + 1);
    if (event.session_id) {
      sessions.add(event.session_id);
    }
  }

  const scale = calls ? 1000 / calls : 0;
  latencies.sort((a, b) => a - b);

  const percentile = (ratio: number): number | null => {
    if (latencies.length === 0) return null;
    return latencies[Math.min(latencies.length - 1, pyRound(ratio * (latencies.length - 1)))];
  };

  return {
    label,
    span_days: spanDays,
    calls,
    runs: runs.size,
    sessions: sessions.size,
    cost_micro_usd: cost,
    cost_per_1k_calls_micro_usd: pyRound(cost * scale),
    cache_hit_rate: eligible ? cacheRead / eligible : 0.0,
    cache_write_per_1k_micro_usd: pyRound(writeCost * scale),
    avg_input_tokens: calls ? inputTokens / calls : 0,
    avg_output_tokens: calls ? outputTokens / calls : 0,
    avg_steps_per_run: runs.size ? calls / runs.size : 0,
    error_rate: calls ? errors / calls : 0,
    p50_latency_ms: percentile(0.5),
    p95_latency_ms: percentile(0.95),
    buckets_per_1k: {
      uncachedInput: pyRound(buckets.uncachedInput * scale),
      cacheRead: pyRound(buckets.cacheRead * scale),
      cacheWrite: pyRound(buckets.cacheWrite * scale),
      output: pyRound(buckets.output * scale),
      cliffSurcharge: pyRound(buckets.cliffSurcharge * scale),
    },
  };
}

// feature -> [calls, cost_micro_usd]
function featureUnitCosts(events: LlmEvent[], catalog: PriceCatalog): Map<string, [number, number]> {
  const grouped = new Map<string, LlmEvent[]>();
  for (const event of events) {
    const key = featureKey(event);
    const list = grouped.get(key);
    if (list) list.push(event);
    else grouped.set(key, [event]);
  }
  const result = new Map<string, [number, number]>();
  for (const [feature, items] of grouped) {
    let cost = 0;
    for (const event of items) {
      const priced = priceEvent(event, catalog);
      if (priced.cash_cost_micro_usd.kind === "known") {
        cost += priced.cash_cost_micro_usd.value ?? 0;
      }
    }
    result.set(feature, [items.length, cost]);
  }
  return result;
}

export function compare(
  beforeEvents: LlmEvent[],
  afterEvents: LlmEvent[],
  catalog: PriceCatalog,
  beforeDays: number,
  afterDays: number,
  expectedDeltaPct: number | null = null,
): CompareResult {
  const before = metrics(beforeEvents, catalog, "before", beforeDays);
  const after = metrics(afterEvents, catalog, "after", afterDays);
  const flags: string[] = [];
  const reasons: string[] = [];

  const rawDelta = before.cost_per_1k_calls_micro_usd
    ? (after.cost_per_1k_calls_micro_usd - before.cost_per_1k_calls_micro_usd) /
      before.cost_per_1k_calls_micro_usd
    : 0.0;

  const beforeFeatures = featureUnitCosts(beforeEvents, catalog);
  const afterFeatures = featureUnitCosts(afterEvents, catalog);
  let beforeTotal = 0;
  for (const [, [calls]] of beforeFeatures) beforeTotal += calls;
  if (!beforeTotal) beforeTotal = 1;
  let afterTotal = 0;
  for (const [, [calls]] of afterFeatures) afterTotal += calls;
  if (!afterTotal) afterTotal = 1;

  let mixShift = 0.0;
  for (const [feature, [calls]] of beforeFeatures) {
    const afterShare = (afterFeatures.get(feature)?.[0] ?? 0) / afterTotal;
    mixShift += Math.abs(afterShare - calls / beforeTotal);
  }
  mixShift /= 2;

  let adjusted: number | null = null;
  if (before.calls && after.calls) {
    let beforeCost = 0.0;
    let afterCost = 0.0;
    for (const [feature, [calls, cost]] of beforeFeatures) {
      const afterEntry = afterFeatures.get(feature) ?? [0, 0];
      const afterCalls = afterEntry[0];
      const afterFeatureCost = afterEntry[1];
      if (!calls || !afterCalls) continue;
      const weight = calls / beforeTotal;
      beforeCost += weight * ((cost / calls) * 1000);
      afterCost += weight * ((afterFeatureCost / afterCalls) * 1000);
    }
    if (beforeCost) {
      adjusted = (afterCost - beforeCost) / beforeCost;
    }
  }

  if (mixShift >= 0.2) {
    flags.push("MIX_SHIFT_WARNING");
    reasons.push("feature mix shifted ≥20%; headline uses Laspeyres adjustment");
  }

  const effective = mixShift >= 0.2 && adjusted !== null ? adjusted : rawDelta;
  let verdict: string;
  if (effective <= -0.05) {
    verdict = "SAVINGS_REALIZED";
  } else if (effective >= 0.05) {
    verdict = "PROD_REGRESSION";
  } else {
    verdict = "NO_CHANGE";
  }
  if (expectedDeltaPct !== null && effective > expectedDeltaPct * 0.5) {
    verdict = "BELOW_EXPECTATION";
    reasons.push(
      `expected ${formatPct(expectedDeltaPct, 1)}, realized ${formatPct(effective, 1)}`,
    );
  }

  if (before.calls < 100 || after.calls < 100) {
    flags.push("INSUFFICIENT_CALLS");
  }
  if (before.span_days < 0.5 || after.span_days < 0.5) {
    flags.push("INSUFFICIENT_DURATION");
  }
  if (after.avg_steps_per_run > before.avg_steps_per_run * 1.2) {
    flags.push("STEP_INFLATION");
    reasons.push("avg steps per run grew >20%");
  }
  if (after.error_rate - before.error_rate >= 0.02) {
    flags.push("ERROR_RATE_SPIKE");
    reasons.push("error rate up ≥2pp");
  }
  if (
    before.p95_latency_ms &&
    after.p95_latency_ms &&
    after.p95_latency_ms > before.p95_latency_ms * 1.3
  ) {
    flags.push("LATENCY_REGRESSION");
    reasons.push("p95 latency up >30%");
  }
  if (before.cache_hit_rate - after.cache_hit_rate >= 0.05) {
    flags.push("CACHE_HIT_DROP");
    reasons.push("cache hit rate dropped ≥5pp");
  }

  if (
    flags.length > 0 &&
    (flags.includes("INSUFFICIENT_CALLS") || flags.includes("INSUFFICIENT_DURATION"))
  ) {
    verdict = "INSUFFICIENT_DATA";
  }

  const byFeature: FeatureDelta[] = [];
  for (const [feature, [calls, cost]] of beforeFeatures) {
    const afterEntry = afterFeatures.get(feature) ?? [0, 0];
    const afterCalls = afterEntry[0];
    const afterCost = afterEntry[1];
    if (!calls || !afterCalls) continue;
    const beforeUnit = (cost / calls) * 1000;
    const afterUnit = (afterCost / afterCalls) * 1000;
    byFeature.push({
      feature,
      before_calls: calls,
      after_calls: afterCalls,
      before_per_1k: pyRound(beforeUnit),
      after_per_1k: pyRound(afterUnit),
      unit_cost_delta_pct: beforeUnit ? (afterUnit - beforeUnit) / beforeUnit : 0.0,
      cache_hit_delta_pp: 0.0,
      error_rate_delta_pp: 0.0,
    });
  }

  const monthlyDelta =
    (after.cost_per_1k_calls_micro_usd - before.cost_per_1k_calls_micro_usd) *
    (after.calls / Math.max(1, after.span_days) / 1000) *
    30;
  return {
    before,
    after,
    verdict,
    flags,
    raw_unit_cost_delta_pct: rawDelta,
    mix_adjusted_unit_cost_delta_pct: adjusted,
    effective_unit_cost_delta_pct: effective,
    feature_mix_shift_pct: mixShift,
    annualized_delta_micro_usd: Math.trunc(monthlyDelta),
    by_feature: byFeature,
    reasons,
    expected_delta_pct: expectedDeltaPct,
  };
}

export function splitTraces(
  traceSet: TraceSet,
  splitAtMs: number,
): { before: LlmEvent[]; after: LlmEvent[]; beforeDays: number; afterDays: number } {
  const before = traceSet.events.filter((e) => e.timestamp_ms < splitAtMs);
  const after = traceSet.events.filter((e) => e.timestamp_ms >= splitAtMs);
  const start = traceSet.window_start_ms || 0;
  const end = traceSet.window_end_ms || splitAtMs;
  const beforeDays = Math.max(1 / 24, (splitAtMs - start) / 86_400_000);
  const afterDays = Math.max(1 / 24, (end - splitAtMs) / 86_400_000);
  return { before, after, beforeDays, afterDays };
}

function windowToDict(m: WindowMetrics): Record<string, unknown> {
  return {
    label: m.label,
    spanDays: roundTo(m.span_days, 3),
    calls: m.calls,
    runs: m.runs,
    sessions: m.sessions,
    totalCostMicroUsd: m.cost_micro_usd,
    costPer1kCallsMicroUsd: m.cost_per_1k_calls_micro_usd,
    cacheHitRate: roundTo(m.cache_hit_rate, 4),
    cacheWritePer1kCallsMicroUsd: m.cache_write_per_1k_micro_usd,
    avgInputTokens: roundTo(m.avg_input_tokens, 1),
    avgOutputTokens: roundTo(m.avg_output_tokens, 1),
    avgStepsPerRun: roundTo(m.avg_steps_per_run, 2),
    errorRate: roundTo(m.error_rate, 4),
    p50LatencyMs: m.p50_latency_ms,
    p95LatencyMs: m.p95_latency_ms,
    bucketsPer1kCallsMicroUsd: m.buckets_per_1k,
  };
}

function featureDeltaToDict(f: FeatureDelta): Record<string, unknown> {
  return {
    feature: f.feature,
    beforeCalls: f.before_calls,
    afterCalls: f.after_calls,
    beforePer1kMicroUsd: f.before_per_1k,
    afterPer1kMicroUsd: f.after_per_1k,
    unitCostDeltaPct: roundTo(f.unit_cost_delta_pct, 4),
    cacheHitDeltaPp: roundTo(f.cache_hit_delta_pp, 4),
    errorRateDeltaPp: roundTo(f.error_rate_delta_pp, 4),
  };
}

export function compareToDict(result: CompareResult): Record<string, unknown> {
  return {
    schemaVersion: "fiscalens.compare.v1",
    verdict: result.verdict,
    flags: result.flags,
    before: windowToDict(result.before),
    after: windowToDict(result.after),
    rawUnitCostDeltaPct: roundTo(result.raw_unit_cost_delta_pct, 4),
    mixAdjustedUnitCostDeltaPct:
      result.mix_adjusted_unit_cost_delta_pct === null
        ? null
        : roundTo(result.mix_adjusted_unit_cost_delta_pct, 4),
    effectiveUnitCostDeltaPct: roundTo(result.effective_unit_cost_delta_pct, 4),
    featureMixShiftPct: roundTo(result.feature_mix_shift_pct, 4),
    annualizedDeltaMicroUsd: result.annualized_delta_micro_usd,
    byFeature: result.by_feature.map(featureDeltaToDict),
    reasons: result.reasons,
    expectedDeltaPct: result.expected_delta_pct,
  };
}
