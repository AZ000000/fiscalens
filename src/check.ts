// Pre-merge static cost guard (``fiscalens check``).
//
// Scans the changed callsites at the base ref and in the working tree, diffs the
// static findings, and flags model shifts toward a pricier model. This runs offline
// in about a second — it is the PR-level ratchet, not a full audit.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

import type { PriceCatalog } from "./pricing.ts";

const MODEL_LITERAL = /["']([A-Za-z][A-Za-z0-9._:\-\/]{2,60})["']/g;
const SDK_CALL =
  /(chat\.completions\.create|messages\.create|responses\.create|generateText|streamText|generateObject|streamObject|litellm\.(completion|acompletion)|GenerativeModel|client\.chat\.completions|anthropic\.messages|ChatCompletion\.create)/;
const STEP_CAP = /(maxSteps|max_steps|stepLimit|maxIterations|max_iterations)\s*[:=]/;
const PRETTY_JSON =
  /(JSON\.stringify\([^)]*,\s*null\s*,\s*2\)|json\.dumps\([^)]*indent\s*=\s*2\))/;
const RETRY = /(retry|backoff|tenacity|p-retry|withRetry)/i;

const CODE_SUFFIXES = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"]);

export interface StaticFinding {
  rule_id: string;
  root_key: string;
  file: string;
  line: number;
  title: string;
  severity: string;
  model: string | null;
}

export interface ModelShift {
  file: string;
  line: number;
  before: string;
  after: string;
  direction: string;
  multiplier: number | null;
}

export interface CheckResult {
  base_ref: string;
  changed_files: string[];
  verdict: string;
  resolved: StaticFinding[];
  regressions: StaticFinding[];
  unchanged: StaticFinding[];
  model_shifts: ModelShift[];
  reasons: string[];
}

// Python's round() is half-to-even; keep JSON rounding identical on exact ties.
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

function git(args: string[], cwd: string): string {
  const completed = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (completed.error) return "";
  return completed.status === 0 ? (completed.stdout ?? "") : "";
}

function lineOf(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function modelLiterals(text: string, catalog: PriceCatalog): Array<[string, number]> {
  const found: Array<[string, number]> = [];
  for (const match of text.matchAll(MODEL_LITERAL)) {
    const candidate = match[1];
    const entry = catalog.match(candidate);
    if (entry !== null) {
      found.push([candidate, lineOf(text, match.index ?? 0)]);
    }
  }
  return found;
}

export function scanFile(relPath: string, text: string, catalog: PriceCatalog): StaticFinding[] {
  const findings: StaticFinding[] = [];
  if (!SDK_CALL.test(text)) {
    // no LLM callsite in this file: price strings here are catalog data, not routing
    return findings;
  }
  const models = modelLiterals(text, catalog);
  for (const [model, line] of models) {
    const entry = catalog.match(model);
    if (entry && entry.tier === "flagship") {
      findings.push({
        rule_id: "L2-01",
        root_key: `flagship_model:${relPath}:${line}`,
        file: relPath,
        line,
        title: `Flagship model hard-coded: ${model}`,
        severity: "medium",
        model,
      });
    }
  }
  if (SDK_CALL.test(text) && !STEP_CAP.test(text)) {
    const first = SDK_CALL.exec(text);
    const line = first ? lineOf(text, first.index) : 1;
    findings.push({
      rule_id: "L1-01",
      root_key: `no_step_cap:${relPath}:${line}`,
      file: relPath,
      line,
      title: "Agent loop has no step cap",
      severity: "medium",
      model: null,
    });
  }
  if (PRETTY_JSON.test(text)) {
    const match = PRETTY_JSON.exec(text);
    const line = match ? lineOf(text, match.index) : 1;
    findings.push({
      rule_id: "L0-10",
      root_key: `pretty_json:${relPath}:${line}`,
      file: relPath,
      line,
      title: "Pretty-printed JSON injected into a prompt",
      severity: "low",
      model: null,
    });
  }
  return findings;
}

export function checkCode(projectPath: string, baseRef: string, catalog: PriceCatalog): CheckResult {
  const changed = git(["diff", "--name-only", baseRef, "--"], projectPath)
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && CODE_SUFFIXES.has(extname(line)));
  const before: StaticFinding[] = [];
  const after: StaticFinding[] = [];
  const shifts: ModelShift[] = [];

  for (const rel of changed) {
    let headText = "";
    const headFile = join(projectPath, rel);
    if (existsSync(headFile)) {
      try {
        headText = readFileSync(headFile, "utf8");
      } catch {
        headText = "";
      }
    }
    const baseText = git(["show", `${baseRef}:${rel}`], projectPath);
    before.push(...scanFile(rel, baseText, catalog));
    after.push(...scanFile(rel, headText, catalog));

    const baseModels = new Map(modelLiterals(baseText, catalog));
    const headModels = new Map(modelLiterals(headText, catalog));
    for (const [model, line] of headModels) {
      if (baseModels.has(model)) continue;
      let previous: string | null = null;
      for (const candidate of baseModels.keys()) {
        if (!headModels.has(candidate)) {
          previous = candidate;
          break;
        }
      }
      if (previous === null) continue;
      const beforeEntry = catalog.match(previous);
      const afterEntry = catalog.match(model);
      let multiplier: number | null = null;
      if (beforeEntry && afterEntry && beforeEntry.input_per_mtok) {
        multiplier = afterEntry.input_per_mtok / beforeEntry.input_per_mtok;
      }
      let direction = "changed";
      if (multiplier !== null) {
        direction = multiplier > 1.05 ? "pricier" : multiplier < 0.95 ? "cheaper" : "changed";
      }
      shifts.push({ file: rel, line, before: previous, after: model, direction, multiplier });
    }
  }

  const beforeKeys = new Set(before.map((f) => f.root_key));
  const afterKeys = new Set(after.map((f) => f.root_key));
  const resolved = before.filter((f) => !afterKeys.has(f.root_key));
  const regressions = after.filter((f) => !beforeKeys.has(f.root_key));
  const unchanged = after.filter((f) => beforeKeys.has(f.root_key));

  const reasons: string[] = [];
  let verdict: string;
  if (shifts.some((shift) => shift.direction === "pricier")) {
    verdict = "REGRESSION";
    reasons.push("model shifted to a pricier tier");
  } else if (regressions.some((f) => f.severity === "high")) {
    verdict = "REGRESSION";
    reasons.push("new high-severity cost findings");
  } else if (regressions.length > 0) {
    verdict = "WARN";
    reasons.push(`${regressions.length} new static cost finding(s)`);
  } else {
    verdict = "PASS";
    reasons.push("no new cost findings and no pricier model shift");
  }

  return {
    base_ref: baseRef,
    changed_files: changed,
    verdict,
    resolved,
    regressions,
    unchanged,
    model_shifts: shifts,
    reasons,
  };
}

function findingToDict(f: StaticFinding): Record<string, unknown> {
  return {
    ruleId: f.rule_id,
    rootKey: f.root_key,
    file: f.file,
    line: f.line,
    title: f.title,
    severity: f.severity,
    model: f.model,
  };
}

function shiftToDict(s: ModelShift): Record<string, unknown> {
  return {
    file: s.file,
    line: s.line,
    beforeModel: s.before,
    afterModel: s.after,
    direction: s.direction,
    costMultiplier: s.multiplier === null ? null : roundTo(s.multiplier, 3),
  };
}

export function checkToDict(result: CheckResult): Record<string, unknown> {
  return {
    schemaVersion: "fiscalens.check.v1",
    baseRef: result.base_ref,
    changedCodeFiles: result.changed_files,
    verdict: result.verdict,
    resolved: result.resolved.map(findingToDict),
    regressions: result.regressions.map(findingToDict),
    unchanged: result.unchanged.map(findingToDict),
    modelShifts: result.model_shifts.map(shiftToDict),
    reasons: result.reasons,
  };
}
