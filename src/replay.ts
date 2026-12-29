// Offline, chronological cost replay.
//
// No model calls. Each session is replayed in time order against a simulated
// prefix cache, so a policy (long TTL, window cut, cold compaction, step cap, model
// swap, long-context cap) can be priced before it touches production. The baseline
// is itself simulated; if it does not land within `max_fit_error_pct` of the real
// bill, the result is marked MODEL_MISMATCH instead of pretending.

import type { PriceCatalog } from "./pricing.ts";
import type { LlmEvent, TraceSet, Value } from "./types.ts";
import { featureKey, known, runKey, unavailable } from "./types.ts";

export const TTL_MS: Record<"5m" | "1h", number> = {
  "5m": 5 * 60 * 1000,
  "1h": 60 * 60 * 1000,
};

export interface ReplayPolicy {
  name: string;
  rule?: string;
  adapter?: string;
  description?: string;
  cache_ttl?: "5m" | "1h" | null;
  trigger_tokens?: number;
  target_prefix_tokens?: number;
  summary_tokens?: number;
  max_steps?: number;
  model?: string | null;
  overhead_cost_per_trigger_usd?: number;
  preserve_warm_cache?: boolean;
}

export interface ReplayBuckets {
  uncachedInput: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  cliffSurcharge: number;
  overhead: number;
}

export interface VariantSummary {
  name: string;
  events: number;
  sessions: number;
  triggered: number;
  warm_hits: number;
  cold_misses: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  uncached_tokens: number;
  output_tokens: number;
  cost_micro_usd: number;
  buckets: ReplayBuckets;
}

export type ReplayVerdictKind =
  | "COST_VERIFIED"
  | "ZERO_IMPACT"
  | "COST_REGRESSION"
  | "MODEL_MISMATCH";

export interface ReplayVerdict {
  variant: string;
  verdict: ReplayVerdictKind;
  daily_delta_micro_usd: number;
  daily_delta_pct: number;
  monthly_delta_micro_usd: number;
  reasons: string[];
}

export interface ReplayResult {
  feature: string;
  trace_source: string;
  days_covered: number;
  events: number;
  sessions: number;
  actual_daily_spend_micro_usd: Value<number>;
  baseline_fit_error_pct: number | null;
  max_fit_error_pct: number;
  baseline: VariantSummary;
  candidates: VariantSummary[];
  verdicts: ReplayVerdict[];
}

// Python's round() is half-to-even; keep simulated totals identical on exact ties.
function pyRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

// Python's ``{value:.1%}``.
function formatPct(value: number, digits: number): string {
  return `${(value * 100).toFixed(digits)}%`;
}

function emptyVariantSummary(name: string): VariantSummary {
  return {
    name,
    events: 0,
    sessions: 0,
    triggered: 0,
    warm_hits: 0,
    cold_misses: 0,
    cache_write_tokens: 0,
    cache_read_tokens: 0,
    uncached_tokens: 0,
    output_tokens: 0,
    cost_micro_usd: 0,
    buckets: {
      uncachedInput: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      cliffSurcharge: 0,
      overhead: 0,
    },
  };
}

function primaryModel(events: LlmEvent[], policy: ReplayPolicy): string {
  if (policy.model) return policy.model;
  const counts = new Map<string, number>();
  for (const event of events) {
    counts.set(event.model_id, (counts.get(event.model_id) ?? 0) + 1);
  }
  let best = "unknown";
  let bestCount = -1;
  for (const [model, count] of counts) {
    if (count > bestCount) {
      best = model;
      bestCount = count;
    }
  }
  return counts.size > 0 ? best : "unknown";
}

// Replay one session.
//
// The baseline replays the observed cache behaviour bucket for bucket, so it
// lands on the real bill. Candidates start from the same observation and only
// override what their policy actually changes (TTL warmth, prefix cap,
// compaction, step limit, model) — anything else stays observed.
function simulateSession(
  events: LlmEvent[],
  policy: ReplayPolicy,
  catalog: PriceCatalog,
  defaultTtl: "5m" | "1h",
  summary: VariantSummary,
): number {
  const rule = policy.rule ?? "baseline";
  const observed = rule === "baseline";
  const ttl = TTL_MS[policy.cache_ttl ?? defaultTtl] ?? TTL_MS["5m"];
  const model = primaryModel(events, policy);
  const entry = catalog.match(model);
  const readPrice = entry ? entry.cache_read_per_mtok : 0;
  const writePrice = entry ? entry.cache_write_short_per_mtok : 0;
  const inputPrice = entry ? entry.input_per_mtok : 0;
  const outputPrice = entry ? entry.output_per_mtok : 0;
  const threshold = entry ? entry.long_context_threshold : null;
  const inputMult = entry ? entry.long_context_input_multiplier : null;

  let lastPrefix = 0;
  let lastAt: number | null = null;
  let compacted = false;
  let total = 0;

  for (let step = 0; step < events.length; step += 1) {
    const event = events[step];
    if (policy.max_steps && step >= policy.max_steps && rule === "step_cap") break;

    let prefix = Math.max(1, event.total_input_tokens || event.input_tokens);
    let read = event.cache_read_tokens;
    let write = event.cache_write_short_tokens + event.cache_write_long_tokens;
    let uncached = event.input_tokens;

    if (!observed) {
      let target = prefix;
      if (
        (rule === "window_cut" || rule === "long_context_cap") &&
        policy.target_prefix_tokens
      ) {
        target = Math.min(prefix, policy.target_prefix_tokens);
      } else if (
        rule === "cold_compaction" &&
        policy.trigger_tokens &&
        prefix > policy.trigger_tokens
      ) {
        if (!compacted) {
          compacted = true;
          const overhead = pyRound((policy.summary_tokens || 0) * inputPrice);
          summary.buckets.overhead += overhead;
          total += overhead;
        }
        target = Math.min(prefix, policy.summary_tokens || prefix);
      }
      if (target !== prefix) {
        const ratio = target / prefix;
        read = Math.trunc(read * ratio);
        write = Math.trunc(write * ratio);
        uncached = Math.trunc(uncached * ratio);
        prefix = target;
      }

      if (rule === "cache_ttl" && lastAt !== null) {
        const gap = event.timestamp_ms - lastAt;
        if (gap <= ttl && read === 0 && lastPrefix > 0) {
          read = Math.min(prefix, lastPrefix);
          write = Math.max(0, prefix - read);
          uncached = 0;
        }
      }
    }

    summary.cache_read_tokens += read;
    summary.cache_write_tokens += write;
    summary.uncached_tokens += uncached;
    summary.output_tokens += event.output_tokens;
    if (read > 0) {
      summary.warm_hits += 1;
    } else {
      summary.cold_misses += 1;
    }

    const readCost = pyRound(read * readPrice);
    const writeCost = pyRound(write * writePrice);
    const uncachedCost = pyRound(uncached * inputPrice);
    const outputCost = pyRound(event.output_tokens * outputPrice);
    let cliff = 0;
    if (threshold && prefix > threshold && inputMult) {
      cliff = pyRound((inputMult - 1) * (readCost + writeCost + uncachedCost));
    }
    summary.buckets.cacheRead += readCost;
    summary.buckets.cacheWrite += writeCost;
    summary.buckets.uncachedInput += uncachedCost;
    summary.buckets.output += outputCost;
    summary.buckets.cliffSurcharge += cliff;
    total += readCost + writeCost + uncachedCost + outputCost + cliff;

    lastPrefix = prefix;
    lastAt = event.timestamp_ms;
  }

  return total;
}

export interface ReplayOptions {
  feature?: string | null;
  default_ttl?: "5m" | "1h";
  max_fit_error_pct?: number;
  min_savings_pct?: number;
  min_daily_savings_usd?: number;
}

export function replay(
  traceSet: TraceSet,
  catalog: PriceCatalog,
  policies: ReplayPolicy[],
  opts: ReplayOptions = {},
): ReplayResult {
  const feature = opts.feature ?? null;
  const defaultTtl = opts.default_ttl ?? "5m";
  const maxFitErrorPct = opts.max_fit_error_pct ?? 0.15;
  const minSavingsPct = opts.min_savings_pct ?? 0.03;
  const minDailySavingsUsd = opts.min_daily_savings_usd ?? 0.5;

  const events = traceSet.events.filter(
    (event) => feature === null || featureKey(event) === feature,
  );
  const sessions = new Map<string, LlmEvent[]>();
  for (const event of events) {
    const key = event.session_id || runKey(event);
    const bucket = sessions.get(key);
    if (bucket === undefined) sessions.set(key, [event]);
    else bucket.push(event);
  }
  for (const items of sessions.values()) {
    items.sort(
      (a, b) => a.timestamp_ms - b.timestamp_ms || a.iteration_index - b.iteration_index,
    );
  }

  const days = Math.max(1 / 24, traceSet.windowDays());
  let actualTotal = 0;
  for (const event of events) {
    if (typeof event.reported_cost_usd === "number") {
      actualTotal += pyRound(event.reported_cost_usd * 1_000_000);
    }
  }
  const actualDaily = pyRound(actualTotal / days);

  const baselinePolicy: ReplayPolicy = { name: "baseline", rule: "baseline" };
  const variants: VariantSummary[] = [];
  for (const policy of [baselinePolicy, ...policies]) {
    const summary = emptyVariantSummary(policy.name);
    summary.sessions = sessions.size;
    for (const items of sessions.values()) {
      summary.events += items.length;
      summary.cost_micro_usd += simulateSession(items, policy, catalog, defaultTtl, summary);
    }
    summary.cost_micro_usd = Math.trunc(summary.cost_micro_usd / days);
    variants.push(summary);
  }

  const baseline = variants[0];
  const dailyBaseline = baseline.cost_micro_usd;
  const fitError =
    actualDaily > 0 && dailyBaseline > 0
      ? Math.abs(dailyBaseline - actualDaily) / actualDaily
      : null;

  const verdicts: ReplayVerdict[] = [];
  for (const variant of variants.slice(1)) {
    const delta = variant.cost_micro_usd - dailyBaseline;
    const pct = dailyBaseline ? delta / dailyBaseline : 0;
    const reasons: string[] = [];
    let verdict: ReplayVerdictKind;
    if (fitError !== null && fitError > maxFitErrorPct) {
      verdict = "MODEL_MISMATCH";
      reasons.push(
        `baseline fit error ${formatPct(fitError, 1)} exceeds ${formatPct(maxFitErrorPct, 0)}`,
      );
    } else if (delta > 0) {
      verdict = "COST_REGRESSION";
      reasons.push("candidate costs more per day than baseline");
    } else if (Math.abs(delta) < minDailySavingsUsd * 1_000_000 || Math.abs(pct) < minSavingsPct) {
      verdict = "ZERO_IMPACT";
      reasons.push("daily delta below the materiality threshold");
    } else {
      verdict = "COST_VERIFIED";
      reasons.push(`saves ${formatPct(-pct, 1)} of daily spend with no prompt content change`);
    }
    verdicts.push({
      variant: variant.name,
      verdict,
      daily_delta_micro_usd: delta,
      daily_delta_pct: pct,
      monthly_delta_micro_usd: delta * 30,
      reasons,
    });
  }

  return {
    feature: feature || "all",
    trace_source: traceSet.source_path,
    days_covered: days,
    events: events.length,
    sessions: sessions.size,
    actual_daily_spend_micro_usd:
      actualDaily !== 0
        ? known(actualDaily)
        : unavailable<number>("no_reported_cost"),
    baseline_fit_error_pct: fitError,
    max_fit_error_pct: maxFitErrorPct,
    baseline,
    candidates: variants.slice(1),
    verdicts,
  };
}

export function defaultPolicies(): ReplayPolicy[] {
  return [
    {
      name: "1h cache TTL",
      rule: "cache_ttl",
      cache_ttl: "1h",
      description: "Keep prefixes warm across gaps longer than 5 minutes.",
    },
    {
      name: "Window cut to 24k",
      rule: "window_cut",
      target_prefix_tokens: 24_000,
      description: "Cap replayed prefix at 24k tokens.",
    },
    {
      name: "Cold compaction at 60k",
      rule: "cold_compaction",
      trigger_tokens: 60_000,
      summary_tokens: 8_000,
      description: "Replace oversized history with an 8k summary once.",
    },
    {
      name: "Long-context cap 180k",
      rule: "long_context_cap",
      target_prefix_tokens: 180_000,
      description: "Stay below the long-context price cliff.",
    },
    {
      name: "Step cap 12",
      rule: "step_cap",
      max_steps: 12,
      description: "Stop paying for runs that never converge.",
    },
  ];
}
