// Quality hard-veto benchmark (Gate 2).
//
// Runs the current setup and each candidate on the same business cases through a
// local command adapter, checks assertions (including JSON schema and required tool
// calls), and never lets a cheaper variant ship when a case marked `critical`
// fails. Live model cost is capped by `budgetUsd`; the adapter reports its own
// token and cost telemetry.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

const MICRO = 1_000_000;
const MAX_BUFFER = 64 * 1024 * 1024;

export interface Assertion {
  kind: string;
  value: string | number | boolean | null;
  schema: Record<string, unknown> | null;
  command: string | null;
}

export interface BenchCase {
  id: string;
  input: Record<string, unknown>;
  assertions: Assertion[];
  critical: boolean;
}

export interface Variant {
  name: string;
  adapter: string;
  command: string | null;
  env: Record<string, string>;
  cwd: string | null;
  description: string;
  model: string | null;
}

export interface CaseOutcome {
  case_id: string;
  critical: boolean;
  passed: boolean;
  failed: string[];
  duration_ms: number;
  cost_micro_usd: number | null;
  total_tokens: number;
  output_preview: string;
  error: string;
}

export interface VariantSummary {
  name: string;
  description: string;
  model: string;
  passed: number;
  total: number;
  critical_passed: number;
  critical_total: number;
  cost_micro_usd: number;
  has_cost: boolean;
  total_tokens: number;
  durations: number[];
  outcomes: CaseOutcome[];
  readonly pass_rate: number;
  readonly cost_per_passed: number | null;
  readonly p50: number;
  readonly p95: number;
}

export interface Verdict {
  variant: string;
  verdict: string;
  reasons: string[];
  pass_delta: number;
  cost_per_passed_delta_pct: number | null;
  monthly_savings_micro_usd: number | null;
}

export interface BenchResult {
  feature: string;
  title: string;
  budget_usd: number;
  budget_tripped: boolean;
  spend_micro_usd: number;
  baseline: VariantSummary;
  candidates: VariantSummary[];
  verdicts: Verdict[];
  target_root_key: string;
  monthly_calls: number;
}

// Python's round() is half-to-even; keep verdict math identical on exact ties.
function pyRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

function round4(value: number): number {
  return pyRound(value * 10_000) / 10_000;
}

// Python's str() for the values that appear in bench payloads.
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  return String(value);
}

function median(values: number[]): number {
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  if (ordered.length % 2 === 1) return ordered[middle];
  return (ordered[middle - 1] + ordered[middle]) / 2;
}

function createVariantSummary(name: string, description: string, model: string): VariantSummary {
  return {
    name,
    description,
    model,
    passed: 0,
    total: 0,
    critical_passed: 0,
    critical_total: 0,
    cost_micro_usd: 0,
    has_cost: false,
    total_tokens: 0,
    durations: [],
    outcomes: [],
    get pass_rate(): number {
      return this.total ? this.passed / this.total : 0.0;
    },
    get cost_per_passed(): number | null {
      return this.passed ? Math.trunc(this.cost_micro_usd / this.passed) : null;
    },
    get p50(): number {
      return this.durations.length ? Math.trunc(median(this.durations)) : 0;
    },
    get p95(): number {
      if (!this.durations.length) return 0;
      const ordered = [...this.durations].sort((a, b) => a - b);
      const index = Math.min(ordered.length - 1, pyRound(0.95 * (ordered.length - 1)));
      return ordered[index];
    },
  };
}

function toRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function loadCases(payload: Record<string, unknown>, base?: string): BenchCase[] {
  const rawCases: unknown[] = [];
  const casesField = payload["cases"];
  if (Array.isArray(casesField)) rawCases.push(...casesField);
  const casesFile = payload["casesFile"];
  if (rawCases.length === 0 && casesFile && base !== undefined) {
    const path = resolvePath(base, String(casesFile));
    for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
      if (line.trim()) rawCases.push(JSON.parse(line));
    }
  }
  const cases: BenchCase[] = [];
  for (const rawItem of rawCases) {
    const raw = rawItem as Record<string, unknown>;
    const rawAssertions = Array.isArray(raw["assertions"]) ? raw["assertions"] : [];
    const assertions: Assertion[] = [];
    for (const assertionItem of rawAssertions) {
      const a = assertionItem as Record<string, unknown>;
      assertions.push({
        kind: a["kind"] === undefined ? "contains" : pyStr(a["kind"]),
        value:
          a["value"] === undefined
            ? null
            : (a["value"] as string | number | boolean | null),
        schema: a["schema"] === undefined || a["schema"] === null
          ? null
          : (a["schema"] as Record<string, unknown>),
        command: a["command"] === undefined || a["command"] === null
          ? null
          : pyStr(a["command"]),
      });
    }
    cases.push({
      id: pyStr(raw["id"]),
      input: raw["input"] === undefined ? {} : (raw["input"] as Record<string, unknown>),
      critical: Boolean(raw["critical"] ?? false),
      assertions,
    });
  }
  return cases;
}

function checkAssertion(
  assertion: Assertion,
  output: string,
  payload: Record<string, unknown>,
): string | null {
  const kind = assertion.kind;
  const value = assertion.value;
  if (kind === "contains") {
    return output.includes(pyStr(value)) ? null : `missing text: ${pyStr(value)}`;
  }
  if (kind === "not_contains") {
    return !output.includes(pyStr(value)) ? null : `forbidden text: ${pyStr(value)}`;
  }
  if (kind === "regex") {
    return new RegExp(pyStr(value)).test(output) ? null : `regex not matched: ${pyStr(value)}`;
  }
  if (kind === "exact") {
    return output.trim() === pyStr(value).trim()
      ? null
      : "output differs from exact expectation";
  }
  if (kind === "json_valid") {
    try {
      JSON.parse(output);
      return null;
    } catch {
      return "output is not valid JSON";
    }
  }
  if (kind === "json_schema") {
    let data: unknown;
    try {
      data = JSON.parse(output);
    } catch {
      return "output is not valid JSON";
    }
    const schema = assertion.schema ?? {};
    for (const [key, expectedType] of Object.entries(schema)) {
      const record =
        data !== null && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : null;
      if (record === null || !(key in record)) {
        return `missing key: ${key}`;
      }
      const field = record[key];
      if (expectedType === "number" && typeof field !== "number") {
        return `key ${key} is not a number`;
      }
      if (expectedType === "string" && typeof field !== "string") {
        return `key ${key} is not a string`;
      }
      if (expectedType === "array" && !Array.isArray(field)) {
        return `key ${key} is not an array`;
      }
    }
    return null;
  }
  if (kind === "tool_called") {
    const rawCalls = payload["tool_calls"];
    const calls = Array.isArray(rawCalls) ? rawCalls : [];
    return calls.includes(pyStr(value)) ? null : `tool not called: ${pyStr(value)}`;
  }
  if (kind === "tool_not_called") {
    const rawCalls = payload["tool_calls"];
    const calls = Array.isArray(rawCalls) ? rawCalls : [];
    return !calls.includes(pyStr(value)) ? null : `tool should not be called: ${pyStr(value)}`;
  }
  if (kind === "max_output_tokens") {
    const tokens = toRecord(payload["tokens"]);
    const outputTokens = Math.trunc(Number(tokens["output"] ?? 0) || 0);
    const limit = Math.trunc(Number(value ?? 0) || 0);
    return outputTokens <= limit
      ? null
      : `output tokens ${outputTokens} > ${pyStr(value)}`;
  }
  if (kind === "custom_command") {
    const completed = spawnSync(pyStr(assertion.command), {
      shell: true,
      input: output,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: MAX_BUFFER,
    });
    const err = completed.error as NodeJS.ErrnoException | undefined;
    if (err && err.code === "ETIMEDOUT") return "custom assertion timed out";
    if (completed.status === 0) return null;
    const stderr = completed.stderr ?? "";
    return `custom assertion failed: ${stderr.trim().slice(0, 120)}`;
  }
  return `unknown assertion kind: ${kind}`;
}

function runCase(variant: Variant, benchCase: BenchCase, timeout: number): CaseOutcome {
  if (!variant.command) {
    return {
      case_id: benchCase.id,
      critical: benchCase.critical,
      passed: false,
      failed: ["variant has no command"],
      duration_ms: 0,
      cost_micro_usd: null,
      total_tokens: 0,
      output_preview: "",
      error: "missing_command",
    };
  }
  const started = Date.now();
  const payload = JSON.stringify({ case_id: benchCase.id, input: benchCase.input });
  let env: NodeJS.ProcessEnv | undefined;
  if (Object.keys(variant.env).length > 0) {
    env = { ...process.env };
    for (const [key, value] of Object.entries(variant.env)) {
      env[String(key)] = pyStr(value);
    }
  }
  const completed = spawnSync(variant.command, {
    shell: true,
    input: payload,
    encoding: "utf8",
    timeout: timeout * 1000,
    cwd: variant.cwd ?? undefined,
    env,
    maxBuffer: MAX_BUFFER,
  });
  const err = completed.error as NodeJS.ErrnoException | undefined;
  if (err && err.code === "ETIMEDOUT") {
    return {
      case_id: benchCase.id,
      critical: benchCase.critical,
      passed: false,
      failed: ["timeout"],
      duration_ms: timeout * 1000,
      cost_micro_usd: null,
      total_tokens: 0,
      output_preview: "",
      error: "timeout",
    };
  }
  const duration = Math.trunc(Date.now() - started);
  if (completed.status !== 0) {
    const stderr = completed.stderr ?? "";
    return {
      case_id: benchCase.id,
      critical: benchCase.critical,
      passed: false,
      failed: ["adapter exited non-zero"],
      duration_ms: duration,
      cost_micro_usd: null,
      total_tokens: 0,
      output_preview: "",
      error: stderr.trim().slice(0, 200),
    };
  }
  let result: Record<string, unknown>;
  try {
    result = JSON.parse((completed.stdout ?? "").trim() || "{}") as Record<string, unknown>;
  } catch {
    return {
      case_id: benchCase.id,
      critical: benchCase.critical,
      passed: false,
      failed: ["adapter output is not JSON"],
      duration_ms: duration,
      cost_micro_usd: null,
      total_tokens: 0,
      output_preview: "",
      error: "bad_adapter_output",
    };
  }
  const rawOutput = result["output"] === undefined ? "" : result["output"];
  const output =
    typeof rawOutput === "string" ? rawOutput : (JSON.stringify(rawOutput) ?? "null");
  const tokens = toRecord(result["tokens"]);
  const totalTokens =
    Math.trunc(Number(tokens["input"] ?? 0) || 0) +
    Math.trunc(Number(tokens["output"] ?? 0) || 0);
  const rawCost = result["cost_usd"];
  const costMicro =
    rawCost === null || rawCost === undefined
      ? null
      : pyRound(Number(rawCost) * MICRO);
  const failures: string[] = [];
  for (const assertion of benchCase.assertions) {
    const failure = checkAssertion(assertion, output, result);
    if (failure) {
      failures.push(`${assertion.kind}: ${failure}`);
    }
  }
  return {
    case_id: benchCase.id,
    critical: benchCase.critical,
    passed: failures.length === 0,
    failed: failures,
    duration_ms: duration,
    cost_micro_usd: costMicro,
    total_tokens: totalTokens,
    output_preview: output.slice(0, 200),
    error: "",
  };
}

function toVariant(item: Record<string, unknown>): Variant {
  const env: Record<string, string> = {};
  const rawEnv = item["env"];
  if (rawEnv !== null && typeof rawEnv === "object" && !Array.isArray(rawEnv)) {
    for (const [key, val] of Object.entries(rawEnv as Record<string, unknown>)) {
      env[String(key)] = pyStr(val);
    }
  }
  const command = item["command"];
  const cwd = item["cwd"];
  const model = item["model"];
  return {
    name: item["name"] === undefined ? "baseline" : String(item["name"]),
    adapter: item["adapter"] === undefined ? "command" : String(item["adapter"]),
    command: command === undefined || command === null ? null : String(command),
    env,
    cwd: cwd === undefined || cwd === null ? null : String(cwd),
    description: item["description"] === undefined ? "" : String(item["description"]),
    model: model ? String(model) : "",
  };
}

function formatPct(value: number, digits = 1): string {
  return `${(value * 100).toFixed(digits)}%`;
}

export function runBench(
  payload: Record<string, unknown>,
  base?: string,
  timeout = 30,
): BenchResult {
  const cases = loadCases(payload, base);
  const budgetRaw = payload["budgetUsd"];
  const budget = Number(budgetRaw === undefined ? 2.0 : budgetRaw);
  const variantItems: Record<string, unknown>[] = [
    payload["baseline"] as Record<string, unknown>,
  ];
  const rawCandidates = payload["candidates"];
  if (Array.isArray(rawCandidates)) {
    variantItems.push(...(rawCandidates as Record<string, unknown>[]));
  }
  const variants = variantItems.map(toVariant);

  let spend = 0;
  let tripped = false;
  const summaries: VariantSummary[] = [];
  const timeoutRaw = payload["timeoutSec"];
  const caseTimeout = Math.trunc(Number(timeoutRaw === undefined ? timeout : timeoutRaw));
  for (const variant of variants) {
    const summary = createVariantSummary(
      variant.name,
      variant.description,
      variant.model || variant.name,
    );
    for (const benchCase of cases) {
      if (spend >= budget * MICRO) {
        tripped = true;
        break;
      }
      const outcome = runCase(variant, benchCase, caseTimeout);
      summary.total += 1;
      summary.outcomes.push(outcome);
      summary.durations.push(outcome.duration_ms);
      summary.total_tokens += outcome.total_tokens;
      if (outcome.cost_micro_usd !== null) {
        summary.has_cost = true;
        summary.cost_micro_usd += outcome.cost_micro_usd;
        spend += outcome.cost_micro_usd;
      }
      if (outcome.passed) {
        summary.passed += 1;
        if (benchCase.critical) {
          summary.critical_passed += 1;
        }
      }
      if (benchCase.critical) {
        summary.critical_total += 1;
      }
    }
    summaries.push(summary);
  }

  const baseline = summaries[0];
  const verdicts: Verdict[] = [];
  const monthlyRaw = payload["monthlyCalls"];
  const monthlyCalls = Math.trunc(Number(monthlyRaw ?? 0) || 0);
  for (const candidate of summaries.slice(1)) {
    const reasons: string[] = [];
    const criticalFailed = candidate.critical_total - candidate.critical_passed;
    let verdict: string;
    if (criticalFailed > 0) {
      verdict = "REGRESSED";
      reasons.push(`${criticalFailed} critical case(s) failed — hard veto`);
    } else if (candidate.total < cases.length) {
      verdict = "INCOMPLETE";
      reasons.push("budget tripped before all cases ran");
    } else if (candidate.pass_rate + 1e-9 < baseline.pass_rate) {
      verdict = "REGRESSED";
      reasons.push(
        `pass rate dropped ${formatPct(baseline.pass_rate)} → ${formatPct(candidate.pass_rate)}`,
      );
    } else if (
      baseline.cost_per_passed &&
      candidate.cost_per_passed &&
      candidate.cost_per_passed < baseline.cost_per_passed
    ) {
      verdict = "IMPROVED";
      reasons.push("same or better quality at lower cost per passed case");
    } else {
      verdict = "NEUTRAL_OR_TRADEOFF";
      reasons.push("no cost advantage at equal quality");
    }
    let costDelta: number | null = null;
    if (baseline.cost_per_passed && candidate.cost_per_passed) {
      costDelta = (candidate.cost_per_passed - baseline.cost_per_passed) / baseline.cost_per_passed;
    }
    let monthly: number | null = null;
    if (monthlyCalls && baseline.cost_per_passed && candidate.cost_per_passed) {
      monthly = (candidate.cost_per_passed - baseline.cost_per_passed) * monthlyCalls;
    }
    verdicts.push({
      variant: candidate.name,
      verdict,
      reasons,
      pass_delta: candidate.pass_rate - baseline.pass_rate,
      cost_per_passed_delta_pct: costDelta,
      monthly_savings_micro_usd: monthly,
    });
  }

  const featureRaw = payload["feature"];
  const titleRaw = payload["title"];
  const targetRootRaw = payload["targetRootKey"];
  return {
    feature: featureRaw === undefined ? "unknown" : pyStr(featureRaw),
    title: titleRaw === undefined ? "" : pyStr(titleRaw),
    budget_usd: budget,
    budget_tripped: tripped,
    spend_micro_usd: spend,
    baseline,
    candidates: summaries.slice(1),
    verdicts,
    target_root_key: targetRootRaw === undefined ? "" : pyStr(targetRootRaw),
    monthly_calls: monthlyCalls,
  };
}

function outcomeToDict(outcome: CaseOutcome): Record<string, unknown> {
  return {
    caseId: outcome.case_id,
    critical: outcome.critical,
    passed: outcome.passed,
    failedAssertions: outcome.failed,
    durationMs: outcome.duration_ms,
    costMicroUsd: outcome.cost_micro_usd,
    totalTokens: outcome.total_tokens,
    outputPreview: outcome.output_preview,
    error: outcome.error,
  };
}

function variantSummaryToDict(summary: VariantSummary): Record<string, unknown> {
  return {
    name: summary.name,
    description: summary.description,
    modelLabel: summary.model,
    passed: summary.passed,
    total: summary.total,
    passRate: round4(summary.pass_rate),
    criticalPassed: summary.critical_passed,
    criticalTotal: summary.critical_total,
    totalTokens: summary.total_tokens,
    totalCostMicroUsd: summary.has_cost
      ? { kind: "known", value: summary.cost_micro_usd }
      : { kind: "unavailable", value: null, reason: "adapter_missing_cost" },
    costPerPassedMicroUsd: summary.cost_per_passed,
    p50Ms: summary.p50,
    p95Ms: summary.p95,
    outcomes: summary.outcomes.map(outcomeToDict),
  };
}

function verdictToDict(verdict: Verdict): Record<string, unknown> {
  return {
    variantName: verdict.variant,
    verdict: verdict.verdict,
    reasons: verdict.reasons,
    passDelta: round4(verdict.pass_delta),
    costPerPassedDeltaPct:
      verdict.cost_per_passed_delta_pct === null
        ? null
        : round4(verdict.cost_per_passed_delta_pct),
    projectedMonthlySavingsMicroUsd: verdict.monthly_savings_micro_usd,
  };
}

export function benchToDict(result: BenchResult): Record<string, unknown> {
  return {
    schemaVersion: "fiscalens.bench.v2",
    feature: result.feature,
    title: result.title,
    targetRootKey: result.target_root_key,
    budgetUsd: result.budget_usd,
    budgetTripped: result.budget_tripped,
    totalSpendMicroUsd: result.spend_micro_usd,
    baseline: variantSummaryToDict(result.baseline),
    candidates: result.candidates.map(variantSummaryToDict),
    verdicts: result.verdicts.map(verdictToDict),
  };
}
