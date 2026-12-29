#!/usr/bin/env node
// Command line interface.
//
//   fiscalens audit . --traces traces.jsonl [--replay] [--bench bench.json]
//   fiscalens replay --traces traces.jsonl --feature support.copilot
//   fiscalens bench --config bench.json
//   fiscalens compare --traces prod.csv --split-at 2026-12-27T12:00:00Z
//   fiscalens check . --base origin/main
//   fiscalens rules
//   fiscalens demo
//
// Everything except a bench adapter command runs locally with zero LLM calls.

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { benchToDict, runBench } from "./bench.ts";
import { checkCode } from "./check.ts";
import { compare, compareToDict, splitTraces } from "./compare.ts";
import { writeFixtures } from "./demo.ts";
import { buildLedger, type Ledger } from "./ledger.ts";
import { PriceCatalog } from "./pricing.ts";
import { defaultPolicies, replay, type ReplayResult } from "./replay.ts";
import {
  renderHtml,
  renderMarkdown,
  renderTerminal,
  usd,
  writeJson,
  writeReport,
} from "./report.ts";
import { detectRules, rankFindings } from "./rules.ts";
import { loadMany } from "./traces.ts";
import type { Breakdown, Finding, LlmEvent, ToolEvent, TraceSet, Value } from "./types.ts";
import { MICRO } from "./types.ts";

const VERSION = "0.1.0";
const PROJECT_DIR = ".fiscalens";

type Lang = "en" | "zh";

interface Args {
  command: string;
  path: string;
  flags: Record<string, string | boolean>;
  multi: Record<string, string[]>;
}

function parseArgs(argv: string[]): Args {
  const flags: Record<string, string | boolean> = {};
  const multi: Record<string, string[]> = {};
  const positionals: string[] = [];
  let command = "";
  const multiKeys = new Set(["traces"]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (multiKeys.has(key)) {
        const values: string[] = [];
        let j = i + 1;
        while (j < argv.length && !argv[j].startsWith("--")) {
          for (const part of argv[j].split(",")) {
            if (part) values.push(part);
          }
          j += 1;
        }
        // `audit --traces f .` — a trailing directory is the project path, not a trace file
        if (positionals.length === 0 && values.length > 1) {
          const candidate = values[values.length - 1];
          try {
            if (statSync(candidate).isDirectory()) {
              values.pop();
              positionals.push(candidate);
            }
          } catch {
            // not an existing path: keep it as a trace value so the loader reports it
          }
        }
        multi[key] = values;
        i = j - 1;
        continue;
      }
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
      continue;
    }
    if (!command) command = arg;
    else positionals.push(arg);
  }
  return { command, path: positionals[0] ?? ".", flags, multi };
}

function timestamp(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

function ensureWorkspace(root: string): string {
  const directory = join(root, PROJECT_DIR);
  mkdirSync(directory, { recursive: true });
  const gitignore = join(directory, ".gitignore");
  if (!existsSync(gitignore)) {
    writeFileSync(gitignore, "*\n!.gitignore\n", "utf8");
  }
  mkdirSync(join(directory, "reports"), { recursive: true });
  return directory;
}

function flagString(args: Args, key: string, fallback?: string): string | undefined {
  const value = args.flags[key];
  if (typeof value === "string") return value;
  return fallback;
}

function flagNumber(args: Args, key: string, fallback: number): number {
  const value = flagString(args, key);
  if (value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function flagBool(args: Args, key: string): boolean {
  return args.flags[key] === true || args.flags[key] === "true";
}

function langOf(args: Args): Lang {
  return flagString(args, "lang", "en") === "zh" ? "zh" : "en";
}

function loadTracesFromArgs(args: Args): TraceSet | null {
  const paths = args.multi["traces"] ?? [];
  if (paths.length === 0) return null;
  return loadMany(paths.map((p) => resolve(p)));
}

function ledgerToDict(ledger: Ledger): Record<string, unknown> {
  const breakdown = (b: Breakdown): Record<string, unknown> => ({
    calls: b.calls,
    traces: b.traces,
    tokens: {
      uncachedInput: b.tokens.uncached_input,
      cacheRead: b.tokens.cache_read,
      cacheWriteShort: b.tokens.cache_write_short,
      cacheWriteLong: b.tokens.cache_write_long,
      output: b.tokens.output,
      reasoning: b.tokens.reasoning,
    },
    costMicroUsd: b.cost_micro_usd,
    costBucketsMicroUsd: {
      uncachedInput: b.buckets.uncached_input,
      cacheRead: b.buckets.cache_read,
      cacheWriteShort: b.buckets.cache_write_short,
      cacheWriteLong: b.buckets.cache_write_long,
      output: b.buckets.output,
      longContextSurcharge: b.buckets.long_context_surcharge,
      tierSurcharge: b.buckets.tier_surcharge,
      serverTool: b.buckets.server_tool,
    },
    unpricedModels: b.unpriced_models,
    errorCalls: b.error_calls,
    avgDurationMs: b.avg_duration_ms,
  });
  return {
    overall: breakdown(ledger.overall),
    byFeature: Object.fromEntries(
      Object.entries(ledger.by_feature).map(([k, v]) => [k, breakdown(v)]),
    ),
    byModel: Object.fromEntries(
      Object.entries(ledger.by_model).map(([k, v]) => [k, breakdown(v)]),
    ),
    outlierRuns: ledger.outlier_runs.map((r) => ({
      traceId: r.trace_id,
      feature: r.feature,
      modelId: r.model_id,
      startedAtMs: r.started_at_ms,
      steps: r.steps,
      peakInputTokens: r.peak_input_tokens,
      totalTokens: r.total_tokens,
      costMicroUsd: r.has_priced ? { kind: "known", value: r.cost_micro_usd, reason: "" } : { kind: "unavailable", value: null, reason: "unpriced" },
      flags: r.flags,
    })),
    ledgerHealth: {
      duplicateTelemetryEvents: ledger.health.duplicate_telemetry_events,
      duplicateTelemetrySpendMicroUsd: ledger.health.duplicate_telemetry_spend_micro_usd,
      unpricedModels: ledger.health.unpriced_models,
      pricingUnknownWithReportedCostModels: ledger.health.pricing_unknown_with_reported_cost_models,
      nonCashSubscriptionCalls: ledger.health.non_cash_subscription_calls,
      missingUsageFieldCalls: ledger.health.missing_usage_field_calls,
    },
    windowDays: Math.round(ledger.window_days * 10000) / 10000,
    dailySpendMicroUsd: ledger.daily_spend_micro_usd,
    recentDailySpendMicroUsd: ledger.recent_daily_spend_micro_usd,
    eligibleCacheHitRate: ledger.eligible_cache_hit_rate,
    actualSpendMicroUsd: ledger.actual_spend_micro_usd,
  };
}

function findingToDict(f: Finding): Record<string, unknown> {
  return {
    id: f.id,
    ruleId: f.rule_id,
    rootKey: f.root_key,
    uxLevel: f.ux_level,
    economicEvidence: f.evidence,
    category: f.category,
    severity: f.severity,
    featureKey: f.feature_key,
    title: f.title,
    titleZh: f.title_zh,
    summary: f.summary,
    summaryZh: f.summary_zh,
    currentSpendMicroUsd: f.current_spend_micro_usd,
    addressableSpendMicroUsd: f.addressable_micro_usd,
    estimatedSavings: {
      microUsdRange: f.savings_range_micro_usd,
      confidence: f.savings_confidence,
      requiresBenchVerification: f.requires_bench,
      formula: f.formula,
    },
    remediation: { summary: f.summary, steps: f.remediation },
    qualityRisks: f.quality_risks,
    traceEvidenceRefs: f.trace_refs.slice(0, 20),
    metrics: f.metrics,
    verified: f.verified,
  };
}

function replayToDict(result: ReplayResult): Record<string, unknown> {
  const variant = (v: ReplayResult["baseline"]): Record<string, unknown> => ({
    name: v.name,
    eventsReplayed: v.events,
    sessionsReplayed: v.sessions,
    triggeredEvents: v.triggered,
    warmHits: v.warm_hits,
    coldMisses: v.cold_misses,
    bucketsMicroUsd: v.buckets,
    totalCostMicroUsd: v.cost_micro_usd,
  });
  const actual: Value<number> = result.actual_daily_spend_micro_usd;
  return {
    schemaVersion: "fiscalens.replay.v1",
    feature: result.feature,
    traceSourcePath: result.trace_source,
    daysCovered: Math.round(result.days_covered * 1000) / 1000,
    eventsReplayed: result.events,
    sessionsReplayed: result.sessions,
    actualDailySpendMicroUsd:
      actual.kind === "known" && actual.value
        ? actual
        : { kind: "unavailable", value: null, reason: "no_reported_cost" },
    baselineFitErrorPct:
      result.baseline_fit_error_pct === null
        ? null
        : Math.round(result.baseline_fit_error_pct * 10000) / 10000,
    maxFitErrorPct: result.max_fit_error_pct,
    baseline: variant(result.baseline),
    candidates: result.candidates.map(variant),
    verdicts: result.verdicts.map((v) => ({
      variantName: v.variant,
      verdict: v.verdict,
      dailyDeltaMicroUsd: v.daily_delta_micro_usd,
      dailyDeltaPct: Math.round(v.daily_delta_pct * 10000) / 10000,
      monthlyDeltaMicroUsd: v.monthly_delta_micro_usd,
      reasons: v.reasons,
    })),
  };
}

interface Collected {
  ledger: Ledger;
  findings: Finding[];
  replays: ReplayResult[];
  benches: ReturnType<typeof runBench>[];
}

function collect(
  traceSet: TraceSet,
  catalog: PriceCatalog,
  replayOpts: { feature?: string | null; ttl?: "5m" | "1h" } | null,
  benchConfig: string | null,
): Collected {
  const ledger = buildLedger(traceSet.events, catalog, traceSet.windowDays());
  const findings = rankFindings(detectRules(ledger, catalog, traceSet.tool_events));

  const replays: ReplayResult[] = [];
  if (replayOpts !== null) {
    replays.push(
      replay(traceSet, catalog, defaultPolicies(), {
        feature: replayOpts.feature ?? null,
        default_ttl: replayOpts.ttl ?? "5m",
      }),
    );
  }

  const benches: ReturnType<typeof runBench>[] = [];
  if (benchConfig !== null) {
    const benchPath = resolve(benchConfig);
    const payload = JSON.parse(readFileSync(benchPath, "utf8")) as Record<string, unknown>;
    const result = runBench(payload, dirname(benchPath));
    benches.push(result);
    for (const finding of findings) {
      if (result.target_root_key === finding.root_key) {
        finding.verified = result.verdicts.some((v) => v.verdict === "IMPROVED");
      }
    }
  }
  return { ledger, findings, replays, benches };
}

function auditPayload(
  root: string,
  collected: Collected,
  traceSet: TraceSet,
): Record<string, unknown> {
  void traceSet;
  return {
    schemaVersion: "fiscalens.audit.v1",
    projectPath: root,
    windowDays: Math.round(collected.ledger.window_days * 1000) / 1000,
    ledger: ledgerToDict(collected.ledger),
    findings: collected.findings.map(findingToDict),
    replays: collected.replays.map(replayToDict),
    benches: collected.benches.map(benchToDict),
  };
}

function cmdAudit(args: Args): number {
  const root = resolve(args.path);
  const catalog = PriceCatalog.load(flagString(args, "price-catalog") ?? undefined);
  let traceSet = loadTracesFromArgs(args);
  if (traceSet === null) {
    const directory = join(root, PROJECT_DIR, "traces");
    if (!existsSync(directory)) {
      console.error("fiscalens: no traces. Pass --traces <file.csv|jsonl> or run `fiscalens demo`.");
      return 2;
    }
    const candidates = readLinesOfDir(directory).filter((f) => f.endsWith(".jsonl"));
    if (candidates.length === 0) {
      console.error("fiscalens: no traces. Pass --traces <file.csv|jsonl> or run `fiscalens demo`.");
      return 2;
    }
    traceSet = loadMany(candidates);
  }

  const replayOpts = flagBool(args, "replay")
    ? { feature: flagString(args, "feature", null as unknown as string) ?? null }
    : null;
  const collected = collect(traceSet, catalog, replayOpts, flagString(args, "bench") ?? null);
  const format = flagString(args, "format", "html");

  if (format === "json") {
    console.log(JSON.stringify(auditPayload(root, collected, traceSet), null, 2));
    return 0;
  }
  if (format === "markdown") {
    console.log(
      renderMarkdown(collected.ledger, collected.findings, collected.replays, collected.benches, langOf(args)),
    );
    return 0;
  }

  const directory = ensureWorkspace(root);
  const out = flagString(args, "out") ?? join(directory, "reports", `audit-${timestamp()}.html`);
  writeReport(
    renderHtml(
      collected.ledger,
      collected.findings,
      traceSet,
      root,
      langOf(args),
      collected.replays,
      collected.benches,
    ),
    out,
  );

  console.log(
    renderTerminal(collected.ledger, collected.findings, collected.replays, collected.benches, langOf(args)),
  );
  console.log(`\n  Report: ${out}`);
  const jsonPath = out.replace(/\.html?$/i, ".json");
  writeJson(auditPayload(root, collected, traceSet), jsonPath);
  console.log(`  JSON:   ${jsonPath}`);
  return 0;
}

function readLinesOfDir(directory: string): string[] {
  // list *.jsonl sorted
  return readdirSync(directory)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .map((name) => join(directory, name));
}

function cmdReplay(args: Args): number {
  const root = resolve(args.path);
  const catalog = PriceCatalog.load(flagString(args, "price-catalog") ?? undefined);
  const traceSet = loadTracesFromArgs(args);
  if (traceSet === null) {
    console.error("fiscalens: replay needs --traces");
    return 2;
  }
  const ttl = flagString(args, "ttl", "5m") === "1h" ? "1h" : "5m";
  const result = replay(traceSet, catalog, defaultPolicies(), {
    feature: flagString(args, "feature") ?? null,
    default_ttl: ttl,
    max_fit_error_pct: flagNumber(args, "max-fit-error", 0.15),
    min_savings_pct: flagNumber(args, "min-savings-pct", 0.03),
  });
  const payload = replayToDict(result);
  if (flagString(args, "format", "text") === "json") {
    console.log(JSON.stringify(payload, null, 2));
    return 0;
  }
  console.log(
    `\nfiscalens replay · ${result.feature} · ${result.events.toLocaleString("en-US")} events · ${result.sessions.toLocaleString("en-US")} sessions`,
  );
  if (result.baseline_fit_error_pct !== null) {
    console.log(`  baseline fit error: ${(result.baseline_fit_error_pct * 100).toFixed(1)}%`);
  }
  for (const verdict of result.verdicts) {
    console.log(
      `  ${verdict.variant.padEnd(28)} ${verdict.verdict.padEnd(16)} ${usd(verdict.daily_delta_micro_usd)}/day  ${usd(verdict.monthly_delta_micro_usd)}/mo`,
    );
  }
  const out = flagString(args, "out") ?? join(ensureWorkspace(root), "replays", `replay-${timestamp()}.json`);
  writeJson(payload, out);
  console.log(`\n  Saved: ${out}`);
  return 0;
}

function cmdBench(args: Args): number {
  const root = resolve(args.path);
  const configPath = resolve(flagString(args, "config", "") ?? "");
  const payload = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const result = runBench(payload, dirname(configPath), flagNumber(args, "timeout", 30));
  if (flagString(args, "format", "text") === "json") {
    console.log(JSON.stringify(benchToDict(result), null, 2));
  } else {
    const tripped = result.budget_tripped ? "  (budget tripped)" : "";
    console.log(
      `\nfiscalens bench · ${result.feature} · budget $${result.budget_usd.toFixed(2)} · spend ${usd(result.spend_micro_usd)}${tripped}`,
    );
    for (const summary of [result.baseline, ...result.candidates]) {
      const cost = summary.cost_per_passed !== null ? usd(summary.cost_per_passed) : "—";
      console.log(
        `  ${summary.name.padEnd(26)} pass ${summary.passed}/${summary.total}  critical ${summary.critical_passed}/${summary.critical_total}  $/pass ${cost}`,
      );
    }
    for (const verdict of result.verdicts) {
      console.log(`  → ${verdict.variant}: ${verdict.verdict} — ${verdict.reasons.join("; ")}`);
    }
  }
  const out = flagString(args, "out") ?? join(ensureWorkspace(root), "runs", `bench-${timestamp()}.json`);
  writeJson(benchToDict(result), out);
  console.log(`\n  Saved: ${out}`);
  const blocked = result.verdicts.some((v) => v.verdict === "REGRESSED" || v.verdict === "INCOMPLETE");
  return blocked && flagBool(args, "fail-on-regression") ? 1 : 0;
}

function cmdCompare(args: Args): number {
  const catalog = PriceCatalog.load(flagString(args, "price-catalog") ?? undefined);
  const traceSet = loadTracesFromArgs(args);
  if (traceSet === null) {
    console.error("fiscalens: compare needs --traces");
    return 2;
  }
  const splitAt = flagString(args, "split-at");
  let splitMs: number;
  if (splitAt) {
    splitMs = Date.parse(splitAt.replace("Z", "+00:00"));
    if (!Number.isFinite(splitMs)) {
      console.error(`fiscalens: invalid --split-at ${splitAt}`);
      return 2;
    }
  } else {
    splitMs = Math.floor(((traceSet.window_start_ms ?? 0) + (traceSet.window_end_ms ?? 0)) / 2);
  }
  const { before, after, beforeDays, afterDays } = splitTraces(traceSet, splitMs);
  const expected = flagString(args, "expected-delta-pct");
  const result = compare(
    before,
    after,
    catalog,
    beforeDays,
    afterDays,
    expected === undefined ? null : Number(expected),
  );
  const payload = compareToDict(result);
  if (flagString(args, "format", "text") === "json") {
    console.log(JSON.stringify(payload, null, 2));
    return 0;
  }
  console.log(`\nfiscalens compare · ${result.verdict} · flags: ${result.flags.join(", ") || "none"}`);
  console.log(
    `  $/1k calls: ${usd(result.before.cost_per_1k_calls_micro_usd)} → ${usd(result.after.cost_per_1k_calls_micro_usd)}  (${(result.effective_unit_cost_delta_pct * 100).toFixed(1)}%)`,
  );
  console.log(
    `  cache hit: ${(result.before.cache_hit_rate * 100).toFixed(1)}% → ${(result.after.cache_hit_rate * 100).toFixed(1)}%`,
  );
  console.log(
    `  steps/run: ${result.before.avg_steps_per_run.toFixed(2)} → ${result.after.avg_steps_per_run.toFixed(2)}`,
  );
  console.log(
    `  error rate: ${(result.before.error_rate * 100).toFixed(2)}% → ${(result.after.error_rate * 100).toFixed(2)}%`,
  );
  console.log(`  projected 30d delta: ${usd(result.annualized_delta_micro_usd)}`);
  const out =
    flagString(args, "out") ??
    join(ensureWorkspace(resolve(args.path)), "reports", `compare-${timestamp()}.json`);
  writeJson(payload, out);
  console.log(`\n  Saved: ${out}`);
  return 0;
}

function cmdCheck(args: Args): number {
  const root = resolve(args.path);
  const catalog = PriceCatalog.load(flagString(args, "price-catalog") ?? undefined);
  const result = checkCode(root, flagString(args, "base", "origin/main") ?? "origin/main", catalog);
  if (flagString(args, "format", "text") === "markdown") {
    console.log(`## fiscalens check · ${result.verdict}\n`);
    console.log(`Base: \`${result.base_ref}\` · changed files: ${result.changed_files.length}`);
    if (result.regressions.length > 0) {
      console.log("\n| Rule | File | Line | Finding |");
      console.log("|---|---|---|---|");
      for (const finding of result.regressions) {
        console.log(`| ${finding.rule_id} | ${finding.file} | ${finding.line} | ${finding.title} |`);
      }
    }
    if (result.model_shifts.length > 0) {
      console.log("\n| File | Before | After | Direction |");
      console.log("|---|---|---|---|");
      for (const shift of result.model_shifts) {
        console.log(`| ${shift.file} | ${shift.before} | ${shift.after} | ${shift.direction} |`);
      }
    }
    console.log(`\n${result.verdict === "PASS" ? "PASS" : "FAIL"}: ${result.reasons.join("; ")}`);
  } else {
    console.log(`\nfiscalens check · ${result.verdict} · base ${result.base_ref}`);
    console.log(`  changed code files: ${result.changed_files.length}`);
    for (const finding of result.regressions) {
      console.log(`  + ${finding.rule_id} ${finding.file}:${finding.line} ${finding.title}`);
    }
    for (const finding of result.resolved) {
      console.log(`  - ${finding.rule_id} ${finding.file}:${finding.line} resolved`);
    }
    for (const shift of result.model_shifts) {
      console.log(`  ~ model ${shift.before} → ${shift.after} (${shift.direction})`);
    }
    console.log(`  ${result.reasons.join("; ")}`);
  }
  return result.verdict === "REGRESSION" ? 1 : 0;
}

const RULES: [string, string, string, string, string][] = [
  ["L0", "L0-01", "D1_CACHE", "Cache read collapses mid-run", "E"],
  ["L0", "L0-02", "D1_CACHE", "Long-window cache misses (5m TTL)", "S"],
  ["L0", "L0-03", "D1_CACHE", "Cache writes never get read", "E"],
  ["L0", "L0-04", "D3_TOOLS_PROMPTS", "Oversized tool output re-enters context", "E"],
  ["L0", "L0-05", "D5_RETRIES_BATCHING", "Terminal 4xx retried", "E"],
  ["L0", "L0-06", "D5_RETRIES_BATCHING", "Tool error storms", "A"],
  ["L0", "L0-07", "D6_CLIFFS_TIERS", "Long-context cliff crossings", "E"],
  ["L0", "L0-08", "D7_OBSERVABILITY", "Duplicate telemetry rows", "E"],
  ["L0", "L0-09", "D7_OBSERVABILITY", "Telemetry attribution gaps", "A"],
  ["L1", "L1-01", "D2_LOOPS_CONTEXT", "Run step explosion", "S"],
  ["L1", "L1-02", "D3_TOOLS_PROMPTS", "Identical tool calls repeated", "E"],
  ["L2", "L2-01", "D4_MODEL_REASONING", "Flagship model on light traffic", "B"],
  ["L2", "L2-02", "D4_MODEL_REASONING", "Reasoning tokens dominate output cost", "S"],
  ["L2", "L2-03", "D2_LOOPS_CONTEXT", "History bloat beyond 4× first turn", "S"],
];

function cmdRules(args: Args): number {
  const catalog = PriceCatalog.load(flagString(args, "price-catalog") ?? undefined);
  console.log(`\nfiscalens rules · price catalog ${catalog.catalog_version}\n`);
  console.log("  TIER  RULE    AREA                 EVIDENCE  TITLE");
  for (const [tier, rule, area, title, evidence] of RULES) {
    console.log(`  ${tier.padEnd(5)} ${rule.padEnd(7)} ${area.padEnd(20)} ${evidence.padEnd(9)} ${title}`);
  }
  console.log("\n  E exact arithmetic · S replay-simulated · A addressable pool only · B bench-gated\n");
  return 0;
}

function cmdDemo(args: Args): number {
  const root = resolve(args.path);
  const catalog = PriceCatalog.load(flagString(args, "price-catalog") ?? undefined);
  const workspace = ensureWorkspace(root);
  const fixtures = writeFixtures(join(workspace, "traces"), catalog);
  console.log(`fiscalens demo · fixtures written to ${join(workspace, "traces")}`);
  console.log(`  traces: ${fixtures.traces}`);
  console.log(`  tools:  ${fixtures.tools}`);
  console.log(`  bench:  ${fixtures.bench}`);

  const traceSet = loadMany([fixtures.traces, fixtures.tools]);
  const collected = collect(traceSet, catalog, { feature: null }, fixtures.bench);
  const out = join(workspace, "reports", `audit-${timestamp()}.html`);
  writeReport(
    renderHtml(
      collected.ledger,
      collected.findings,
      traceSet,
      root,
      langOf(args),
      collected.replays,
      collected.benches,
    ),
    out,
  );
  console.log(
    renderTerminal(collected.ledger, collected.findings, collected.replays, collected.benches, langOf(args)),
  );
  console.log(`\n  Report: ${out}`);
  return 0;
}

function usage(): void {
  console.log(`fiscalens ${VERSION} — Find LLM cost waste. Prove the savings. Keep answer quality.

Usage:
  fiscalens audit [path] [--traces f.csv|jsonl ...] [--replay] [--feature NAME] [--bench bench.json]
                  [--out report.html] [--format html|markdown|json] [--lang en|zh]
  fiscalens replay [--traces f] [--feature NAME] [--ttl 5m|1h] [--out file.json]
  fiscalens bench --config bench.json [--timeout 30] [--fail-on-regression] [--out file.json]
  fiscalens compare --traces f --split-at ISO [--expected-delta-pct N] [--out file.json]
  fiscalens check [path] [--base origin/main] [--format text|markdown]
  fiscalens rules
  fiscalens demo [path] [--lang en|zh]
`);
}

function main(argv: string[]): number {
  if (argv.includes("--version")) {
    console.log(`fiscalens ${VERSION}`);
    return 0;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    usage();
    return 0;
  }
  const args = parseArgs(argv);
  switch (args.command) {
    case "":
      usage();
      return 0;
    case "audit":
      return cmdAudit(args);
    case "replay":
      return cmdReplay(args);
    case "bench":
      return cmdBench(args);
    case "compare":
      return cmdCompare(args);
    case "check":
      return cmdCheck(args);
    case "rules":
      return cmdRules(args);
    case "demo":
      return cmdDemo(args);
    default:
      console.error(`fiscalens: unknown command ${args.command}`);
      usage();
      return 2;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`fiscalens: ${message}`);
  process.exitCode = 2;
}
