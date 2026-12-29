// Report rendering: A4 HTML, Markdown for CI, and a terminal summary.
//
// The HTML page mirrors the audit showcase: one executive page with the spend
// waterfall and the findings table, one verification page with the Gate 1 replay
// verdicts and the Gate 2 per-case matrix. Everything is local, self-contained and
// printable to PDF from any browser.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Ledger } from "./ledger.ts";
import type { Finding, TraceSet, Value } from "./types.ts";

// The replay and bench ports land in parallel; mirror the fields the report reads
// so this module compiles (and stays structurally compatible) on its own.
export interface ReplayVerdict {
  variant: string;
  verdict: string;
  daily_delta_micro_usd: number;
  monthly_delta_micro_usd: number;
  reasons: string[];
}

export interface ReplayResult {
  feature: string;
  verdicts: ReplayVerdict[];
}

export interface BenchOutcome {
  case_id: string;
  critical: boolean;
  passed: boolean;
}

export interface BenchVariantSummary {
  name: string;
  passed: number;
  total: number;
  critical_passed: number;
  critical_total: number;
  cost_per_passed: number | null;
  p95: number;
  outcomes: BenchOutcome[];
}

export interface BenchVerdict {
  variant: string;
  verdict: string;
  reasons: string[];
  monthly_savings_micro_usd: number | null;
}

export interface BenchResult {
  feature: string;
  title: string;
  budget_usd: number;
  budget_tripped: boolean;
  spend_micro_usd: number;
  baseline: BenchVariantSummary;
  candidates: BenchVariantSummary[];
  verdicts: BenchVerdict[];
}

type Lang = "en" | "zh";

const MICRO = 1_000_000;

// which replay policy is allowed to vouch for which rule
const REPLAY_POLICY: Record<string, string> = {
  "L0-02": "1h cache TTL",
  "L0-07": "Long-context cap",
  "L1-01": "Step cap",
  "L2-03": "Window cut",
};

const valueOf = <T>(v: Value<T>): T | null => (v.kind === "known" ? v.value : null);

// Python's round() is half-to-even; the bar widths and midpoints depend on it.
function pyRound(value: number): number {
  const floor = Math.floor(value);
  const diff = value - floor;
  if (diff > 0.5) return floor + 1;
  if (diff < 0.5) return floor;
  return floor % 2 === 0 ? floor : floor + 1;
}

// Python's float formatting is exact and rounds half-to-even; toFixed is not.
function scaledHalfEven(value: number, digits: number): bigint | null {
  if (!Number.isFinite(value)) return null;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const negative = hi >>> 31 === 1;
  const rawExp = (hi >>> 20) & 0x7ff;
  let mantissa = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let exp: number;
  if (rawExp === 0) {
    exp = -1074;
  } else {
    mantissa |= 1n << 52n;
    exp = rawExp - 1075;
  }
  if (mantissa === 0n) return 0n;
  let numerator = mantissa * 10n ** BigInt(digits);
  let denominator = 1n;
  if (exp >= 0) {
    numerator <<= BigInt(exp);
  } else {
    denominator <<= BigInt(-exp);
  }
  let quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const doubled = remainder * 2n;
  if (doubled > denominator || (doubled === denominator && quotient % 2n === 1n)) quotient += 1n;
  return negative ? -quotient : quotient;
}

function grouped(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (i > 0 && (text.length - i) % 3 === 0) out += ",";
    out += text[i];
  }
  return out;
}

function formatFixed(value: number, digits: number, grouping: boolean): string {
  const rounded = scaledHalfEven(value, digits);
  if (rounded === null) return String(value);
  const negative = rounded < 0n;
  let text = (negative ? -rounded : rounded).toString();
  if (digits > 0) {
    text = text.padStart(digits + 1, "0");
    const head = text.slice(0, text.length - digits);
    const tail = text.slice(text.length - digits);
    text = `${grouping ? grouped(head) : head}.${tail}`;
  } else if (grouping) {
    text = grouped(text);
  }
  return negative ? `-${text}` : text;
}

const formatPercent = (fraction: number): string => `${formatFixed(fraction * 100, 0, false)}%`;

export function usd(micro: number): string {
  const value = micro / MICRO;
  if (Math.abs(value) >= 1000) return `$${formatFixed(value, 0, true)}`;
  if (Math.abs(value) >= 1) return `$${formatFixed(value, 2, true)}`;
  return `$${formatFixed(value, 4, true)}`;
}

function esc(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function utcStamp(): string {
  const now = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return (
    `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ` +
    `${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())} UTC`
  );
}

interface Status {
  label: string;
  basis: string;
}

// A finding becomes shippable only with the evidence its tier demands.
class StatusBook {
  readonly findings: Finding[];
  readonly replays: ReplayResult[];
  readonly bench_results: BenchResult[];
  readonly window_days: number;

  constructor(
    findings: Finding[],
    replays: ReplayResult[],
    benchResults: BenchResult[],
    windowDays = 14.0,
  ) {
    this.findings = findings;
    this.replays = replays;
    this.bench_results = benchResults;
    this.window_days = windowDays;
  }

  // A replay only vouches for the policy that targets this rule.
  replaySaved(finding: Finding): number | null {
    const policy = Object.hasOwn(REPLAY_POLICY, finding.rule_id)
      ? REPLAY_POLICY[finding.rule_id]
      : undefined;
    if (!policy) return null;
    for (const replay of this.replays) {
      if (replay.feature !== finding.feature_key && replay.feature !== "all") continue;
      for (const verdict of replay.verdicts) {
        if (verdict.verdict === "COST_VERIFIED" && verdict.variant.includes(policy)) {
          return Math.abs(verdict.monthly_delta_micro_usd);
        }
      }
    }
    return null;
  }

  benchVerdict(finding: Finding): string | null {
    for (const bench of this.bench_results) {
      if (bench.feature && bench.feature !== finding.feature_key) continue;
      const improved = bench.verdicts.find((v) => v.verdict === "IMPROVED");
      if (improved) return improved.verdict;
      const blocked = bench.verdicts.find(
        (v) => v.verdict === "REGRESSED" || v.verdict === "INCOMPLETE",
      );
      if (blocked) return blocked.verdict;
      if (bench.verdicts.length > 0) return bench.verdicts[0].verdict;
    }
    return null;
  }

  // Bench projections are monthly; scale them to the report window.
  benchSavings(finding: Finding): number | null {
    for (const bench of this.bench_results) {
      if (bench.feature && bench.feature !== finding.feature_key) continue;
      for (const verdict of bench.verdicts) {
        if (verdict.verdict === "IMPROVED" && verdict.monthly_savings_micro_usd) {
          return Math.trunc(
            (Math.abs(verdict.monthly_savings_micro_usd) * this.window_days) / 30,
          );
        }
      }
    }
    return null;
  }

  status(finding: Finding): Status {
    if (finding.rule_id === "L0-08" || finding.rule_id === "L0-09") {
      return { label: "TELEMETRY", basis: "E" };
    }
    if (finding.requires_bench) {
      const verdict = this.benchVerdict(finding);
      if (verdict === "IMPROVED") return { label: "VERIFIED · SHIP", basis: "B" };
      if (verdict === "REGRESSED" || verdict === "INCOMPLETE") {
        return { label: "VERIFIED · BLOCKED", basis: "B" };
      }
      return { label: "NEEDS BENCH", basis: "A" };
    }
    if (finding.evidence === "E") return { label: "SHIP", basis: "E" };
    if (finding.evidence === "S") {
      const saved = this.replaySaved(finding);
      return saved ? { label: "VERIFIED · SHIP", basis: "S" } : { label: "NEEDS REPLAY", basis: "S" };
    }
    return { label: "UNVERIFIED", basis: "A" };
  }
}

function savingsBounds(finding: Finding, status: StatusBook): [number, number] | null {
  const range = valueOf(finding.savings_range_micro_usd);
  if (range !== null) return [Math.trunc(range[0]), Math.trunc(range[1])];
  if (finding.requires_bench) {
    const projected = status.benchSavings(finding);
    if (projected) return [Math.trunc(projected * 0.8), projected];
  }
  const saved = status.replaySaved(finding);
  if (saved) {
    const addressable = valueOf(finding.addressable_micro_usd);
    if (addressable !== null) {
      return [Math.trunc(addressable * 0.5), Math.trunc(addressable * 0.9)];
    }
  }
  return null;
}

interface SummaryNumbers {
  spend: number;
  shipLow: number;
  shipHigh: number;
  pending: number;
}

function summaryNumbers(ledger: Ledger, findings: Finding[], status: StatusBook): SummaryNumbers {
  const spend = valueOf(ledger.overall.cost_micro_usd) ?? 0;
  let shipLow = 0;
  let shipHigh = 0;
  let pending = 0;
  for (const finding of findings) {
    const { label } = status.status(finding);
    if (label.endsWith("SHIP")) {
      const bounds = savingsBounds(finding, status);
      if (bounds) {
        shipLow += bounds[0];
        shipHigh += bounds[1];
      }
    } else if (!label.includes("BLOCKED") && label !== "TELEMETRY") {
      pending += valueOf(finding.addressable_micro_usd) ?? 0;
    }
  }
  return { spend, shipLow, shipHigh, pending };
}

function bar(value: number, maximum: number, color: string): string {
  const width = maximum <= 0 ? 0 : Math.max(2, pyRound((value / maximum) * 100));
  return `<div class="bar" style="width:${width}%;background:${color}"></div>`;
}

function findingRows(
  findings: Finding[],
  ledger: Ledger,
  status: StatusBook,
  scale: number,
  lang: Lang,
): string {
  const rows: string[] = [];
  const addressables: number[] = [];
  for (const finding of findings) {
    const addressable = valueOf(finding.addressable_micro_usd);
    if (addressable !== null) addressables.push(addressable);
  }
  const maxAddressable = addressables.length > 0 ? Math.max(...addressables) : 1;
  for (const finding of findings) {
    const { label, basis } = status.status(finding);
    const bounds = savingsBounds(finding, status);
    const current = valueOf(finding.current_spend_micro_usd) ?? 0;
    const addressable = valueOf(finding.addressable_micro_usd) ?? 0;
    const after = bounds ? Math.max(0, current - Math.trunc(((bounds[0] + bounds[1]) / 2) * scale)) : current;
    const afterLabel = current ? usd(after * scale) : "—";
    let savings: string;
    if (bounds && label.endsWith("SHIP")) {
      savings = `${usd(bounds[0] * scale)} – ${usd(bounds[1] * scale)}`;
    } else if (bounds) {
      savings = `Pending<br><span class='dim'>${usd(bounds[0] * scale)} est.</span>`;
    } else {
      savings = "Pending<br><span class='dim'>Gate 1 / Gate 2</span>";
    }
    const title = lang === "zh" ? finding.title_zh : finding.title;
    const summary = lang === "zh" ? finding.summary_zh : finding.summary;
    const tierClass = `tier-${finding.ux_level.toLowerCase()}`;
    const statusClass = label.endsWith("SHIP")
      ? "st-ship"
      : label.includes("BLOCKED")
        ? "st-blocked"
        : "st-pending";
    rows.push(`
            <tr>
              <td class="ref">${finding.id}</td>
              <td>
                <span class="chip ${tierClass}">${finding.ux_level}</span>
                <span class="rule">${finding.rule_id}</span>
                <div class="basis">basis ${basis}</div>
              </td>
              <td><span class="status ${statusClass}">${esc(label)}</span>
                  <div class="dim">${esc(finding.feature_key)}</div></td>
              <td class="cause">
                <div class="cause-title">${esc(title)}</div>
                <div class="cause-body">${esc(summary)}</div>
                <div class="bar-wrap">${bar(addressable, maxAddressable, "#f97316")}</div>
              </td>
              <td class="num">${usd(current * scale)}</td>
              <td class="num">${afterLabel}</td>
              <td class="num save">${savings}</td>
            </tr>`);
  }
  void ledger;
  return rows.join("");
}

function replayRows(replays: ReplayResult[], lang: Lang): string {
  if (replays.length === 0) return "";
  const rows: string[] = [];
  for (const replay of replays) {
    for (const verdict of replay.verdicts) {
      const table: Record<string, string> = {
        COST_VERIFIED: "st-ship",
        COST_REGRESSION: "st-blocked",
        ZERO_IMPACT: "st-pending",
        MODEL_MISMATCH: "st-blocked",
      };
      const klass = Object.hasOwn(table, verdict.verdict) ? table[verdict.verdict] : "st-pending";
      rows.push(`
                <tr>
                  <td>${esc(replay.feature)}</td>
                  <td>${esc(verdict.variant)}</td>
                  <td><span class="status ${klass}">${esc(verdict.verdict)}</span></td>
                  <td class="num">${usd(verdict.daily_delta_micro_usd)}/day</td>
                  <td class="num">${usd(verdict.monthly_delta_micro_usd)}/mo</td>
                  <td class="dim">${esc(verdict.reasons.join("; "))}</td>
                </tr>`);
    }
  }
  return `
    <section class="page">
      <div class="page-head"><span>Gate 1 · Offline chronological replay</span><span class="badge">fiscalens replay</span></div>
      <h2>${lang === "zh" ? "离线回放验证" : "Multi-day cache replay"}</h2>
      <p class="lede">
        ${
          lang === "zh"
            ? "按会话时间顺序重放日志，模拟前缀缓存、TTL、窗口裁剪与步数上限；不调用任何模型。"
            : "Sessions are replayed in chronological order against a simulated prefix cache. No model calls, no prompt text."
        }
      </p>
      <table class="grid">
        <thead><tr><th>FEATURE</th><th>VARIANT</th><th>VERDICT</th><th>DAILY Δ</th><th>MONTHLY Δ</th><th>REASONS</th></tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </section>`;
}

function benchPage(bench: BenchResult, lang: Lang): string {
  const cases: string[] = [];
  const variants: BenchVariantSummary[] = [bench.baseline, ...bench.candidates];
  const caseIds = bench.baseline.outcomes.map((outcome) => outcome.case_id);
  for (const caseId of caseIds) {
    const cells: string[] = [];
    for (const summary of variants) {
      const outcome = summary.outcomes.find((o) => o.case_id === caseId);
      if (outcome === undefined) {
        cells.push('<td class="cell-na">—</td>');
      } else if (outcome.passed) {
        cells.push('<td class="cell-pass">PASS</td>');
      } else if (outcome.critical) {
        cells.push('<td class="cell-fail">REGR</td>');
      } else {
        cells.push('<td class="cell-warn">FAIL</td>');
      }
    }
    const critical = bench.baseline.outcomes.find((o) => o.case_id === caseId)?.critical ?? false;
    cases.push(
      `<tr><td class='case'>${esc(caseId)}${critical ? " <span class=crit>critical</span>" : ""}</td>${cells.join("")}</tr>`,
    );
  }

  const summaryRows: string[] = [];
  for (const summary of variants) {
    const cost = summary.cost_per_passed !== null ? usd(summary.cost_per_passed) : "—";
    summaryRows.push(`
            <tr>
              <td>${esc(summary.name)}</td>
              <td class="num">${summary.passed}/${summary.total}</td>
              <td class="num">${summary.critical_passed}/${summary.critical_total}</td>
              <td class="num">${cost}</td>
              <td class="num">${summary.p95} ms</td>
            </tr>`);
  }
  const verdictRows: string[] = [];
  for (const verdict of bench.verdicts) {
    const table: Record<string, string> = {
      IMPROVED: "st-ship",
      REGRESSED: "st-blocked",
      INCOMPLETE: "st-pending",
    };
    const klass = Object.hasOwn(table, verdict.verdict) ? table[verdict.verdict] : "st-pending";
    verdictRows.push(
      `<tr><td>${esc(verdict.variant)}</td><td><span class='status ${klass}'>${esc(verdict.verdict)}</span></td>` +
        `<td class='dim'>${esc(verdict.reasons.join("; "))}</td></tr>`,
    );
  }
  const head = variants.map((v) => `<th>${esc(v.name)}</th>`).join(" · ");
  return `
    <section class="page">
      <div class="page-head"><span>Gate 2 · Quality hard-veto verification</span><span class="badge">fiscalens bench</span></div>
      <h2>${esc(bench.title || bench.feature)}</h2>
      <p class="lede">
        ${
          lang === "zh"
            ? "同一批业务用例上对比基线、推荐与已拒绝方案；critical 用例失败即硬性否决。"
            : "Baseline, recommended and rejected variants on the same business cases. Any failed critical case is a hard veto."
        }
      </p>
      <table class="grid compact">
        <thead><tr><th>VARIANT</th><th>PASS</th><th>CRITICAL</th><th>$/PASSED</th><th>P95</th></tr></thead>
        <tbody>${summaryRows.join("")}</tbody>
      </table>
      <h3>${lang === "zh" ? "逐用例矩阵" : "Per-case matrix"}</h3>
      <table class="matrix">
        <thead><tr><th>CASE</th>${head}</tr></thead>
        <tbody>${cases.join("")}</tbody>
      </table>
      <table class="grid compact">
        <thead><tr><th>VARIANT</th><th>VERDICT</th><th>REASONS</th></tr></thead>
        <tbody>${verdictRows.join("")}</tbody>
      </table>
    </section>`;
}

export function renderHtml(
  ledger: Ledger,
  findings: Finding[],
  traceSet: TraceSet,
  projectPath: string,
  lang: Lang,
  replays: ReplayResult[] = [],
  benches: BenchResult[] = [],
): string {
  void traceSet;
  void projectPath;
  const status = new StatusBook(findings, replays, benches, ledger.window_days);
  const { spend, shipLow, shipHigh, pending } = summaryNumbers(ledger, findings, status);
  const scale = ledger.window_days ? 14 / ledger.window_days : 1.0;
  const daysLabel = `${formatFixed(ledger.window_days, 1, false)}D`;
  const generated = utcStamp();
  const hit = valueOf(ledger.eligible_cache_hit_rate);
  const calls = ledger.overall.calls;

  const top = findings
    .filter((f) => !f.rule_id.startsWith("L0-08") && !f.rule_id.startsWith("L0-09"))
    .slice(0, 7);
  const chart: string[] = [];
  const topSpends: number[] = [];
  for (const finding of top) {
    const current = valueOf(finding.current_spend_micro_usd);
    if (current !== null) topSpends.push(current);
  }
  const maxSpend = topSpends.length > 0 ? Math.max(...topSpends) : 1;
  for (const finding of top) {
    const current = valueOf(finding.current_spend_micro_usd) ?? 0;
    const bounds = savingsBounds(finding, status);
    const saving = bounds ? Math.trunc((bounds[0] + bounds[1]) / 2) : 0;
    const after = Math.max(0, current - saving);
    chart.push(`
            <div class="chart-row">
              <div class="chart-label"><span class="chip tier-${finding.ux_level.toLowerCase()}">${finding.ux_level}</span>
                ${esc(lang === "zh" ? finding.title_zh : finding.title)}</div>
              <div class="chart-bars">
                ${bar(current, maxSpend, "#64748b")}
                ${bar(after, maxSpend, "#34d399")}
              </div>
              <div class="chart-value">${usd(current * scale)} → ${usd(after * scale)}</div>
            </div>`);
  }

  const labels =
    lang === "zh"
      ? {
          title: "优化与验证摘要",
          window: "窗口花费",
          verified: "已证节省",
          pool: "可优化池",
          cache: "缓存命中率",
          calls: "窗口调用数",
          table: "发现项 —— 按 L0 → L1 → L2 排序",
          ref: "编号",
          tier: "风险层级 / 状态",
          scope: "根因与验证结论",
          spend: `${daysLabel} 花费`,
          after: "修复后",
          savings: "节省",
          note: "排序与口径说明",
        }
      : {
          title: "Optimization & Verification Summary",
          window: "Window spend",
          verified: "Verified savings",
          pool: "Addressable pool",
          cache: "Cache hit rate",
          calls: "Calls in window",
          table: "Findings — ordered L0 → L1 → L2",
          ref: "REF",
          tier: "UX TIER / STATUS",
          scope: "ROOT CAUSE & VERIFIED DECISION",
          spend: `${daysLabel} SPEND`,
          after: "AFTER FIX",
          savings: "SAVINGS",
          note: "Ranking & accounting note",
        };

  const note =
    lang === "zh"
      ? "严格按用户影响排序（L0 零影响 → L1 架构/延迟权衡 → L2 质量敏感）；" +
        "E 精确算术，S 回放模拟，A 仅可优化池（未验证不计入节省），B 需 bench 验收。"
      : "Ordered strictly by user impact (L0 zero-impact → L1 architecture/latency → L2 quality-sensitive). " +
        "E exact arithmetic, S replay-simulated, A addressable pool only, B bench-gated. " +
        "Unverified pools are never reported as savings.";
  void labels.calls;

  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>fiscalens — ${esc(labels.title)}</title>
<style>
  :root {
    --bg: #0b0f14; --panel: #121821; --line: #1f2937; --ink: #e5e7eb; --dim: #94a3b8;
    --orange: #fb923c; --green: #34d399; --red: #f87171; --blue: #60a5fa;
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: #05080c; color: var(--ink);
    font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", sans-serif; }
  .page { background: var(--panel); width: 210mm; min-height: 297mm; margin: 18px auto; padding: 18mm;
    box-shadow: 0 10px 40px rgba(0,0,0,.5); display: flex; flex-direction: column; gap: 14px; }
  .page-head { display: flex; justify-content: space-between; align-items: center;
    font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--dim);
    border-bottom: 1px solid var(--line); padding-bottom: 8px; }
  .badge { border: 1px solid var(--orange); color: var(--orange); padding: 2px 8px; border-radius: 999px; }
  h1 { font-size: 22px; margin: 4px 0 0; }
  h2 { font-size: 17px; margin: 0; }
  h3 { font-size: 13px; margin: 10px 0 0; color: var(--dim); font-weight: 600; text-transform: uppercase; letter-spacing: .06em; }
  .lede { color: var(--dim); margin: 0; }
  .cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
  .card { border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; background: #0e141d; }
  .card .k { font-size: 10px; letter-spacing: .08em; text-transform: uppercase; color: var(--dim); }
  .card .v { font-size: 19px; font-weight: 650; margin-top: 4px; }
  .card .s { font-size: 11px; color: var(--dim); }
  .positive { color: var(--green); }
  .chart { display: flex; flex-direction: column; gap: 7px; }
  .chart-row { display: grid; grid-template-columns: 1fr 190px 150px; gap: 10px; align-items: center; }
  .chart-label { font-size: 11.5px; display: flex; gap: 6px; align-items: center; }
  .chart-bars { display: flex; flex-direction: column; gap: 3px; }
  .bar { height: 7px; border-radius: 4px; }
  .chart-value { font-size: 11px; color: var(--dim); text-align: right; font-variant-numeric: tabular-nums; }
  table { width: 100%; border-collapse: collapse; font-size: 11.5px; }
  th { text-align: left; color: var(--dim); font-weight: 600; font-size: 10px; letter-spacing: .06em;
    text-transform: uppercase; border-bottom: 1px solid var(--line); padding: 6px 6px; }
  td { border-bottom: 1px solid #16202c; padding: 7px 6px; vertical-align: top; }
  td.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  td.ref { color: var(--dim); width: 30px; }
  .chip { display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 9.5px; font-weight: 700; }
  .tier-l0 { background: rgba(52,211,153,.14); color: var(--green); border: 1px solid rgba(52,211,153,.4); }
  .tier-l1 { background: rgba(96,165,250,.12); color: var(--blue); border: 1px solid rgba(96,165,250,.4); }
  .tier-l2 { background: rgba(251,146,60,.12); color: var(--orange); border: 1px solid rgba(251,146,60,.4); }
  .rule { font-size: 10px; color: var(--dim); margin-left: 4px; }
  .basis { font-size: 9.5px; color: #64748b; }
  .status { font-size: 9.5px; font-weight: 700; letter-spacing: .04em; padding: 2px 6px; border-radius: 4px; white-space: nowrap; }
  .st-ship { background: rgba(52,211,153,.15); color: var(--green); }
  .st-pending { background: rgba(148,163,184,.12); color: #cbd5e1; }
  .st-blocked { background: rgba(248,113,113,.15); color: var(--red); }
  .cause-title { font-weight: 650; }
  .cause-body { color: var(--dim); margin-top: 2px; }
  .bar-wrap { margin-top: 5px; }
  .save { color: var(--green); }
  .dim { color: var(--dim); font-size: 10.5px; }
  .grid td.cell-pass { color: var(--green); font-weight: 700; }
  .grid td.cell-fail { color: var(--red); font-weight: 700; }
  .grid td.cell-warn { color: var(--orange); }
  .grid td.cell-na { color: #475569; }
  .crit { color: var(--orange); font-size: 9px; letter-spacing: .05em; }
  .note { border: 1px solid var(--line); border-left: 3px solid var(--orange); border-radius: 8px;
    padding: 10px 12px; color: var(--dim); font-size: 10.5px; background: #0e141d; }
  footer { margin-top: auto; color: #475569; font-size: 9.5px; display: flex; justify-content: space-between; }
  @media print {
    body { background: #fff; }
    .page { margin: 0; box-shadow: none; background: #fff; color: #0b1220; page-break-after: always; }
    .card, .note, table { background: #fff; }
    th { color: #475569; }
    td { border-color: #e5e7eb; }
    .page-head { color: #64748b; }
    .lede, .dim, .cause-body, .chart-value { color: #64748b; }
  }
</style>
</head>
<body>
  <section class="page">
    <div class="page-head"><span>Vector A4 · ${esc(labels.title)} (Ranked L0 → L1 → L2)</span><span class="badge">fiscalens audit</span></div>
    <h1>${esc(labels.title)}</h1>
    <div class="cards">
      <div class="card"><div class="k">${esc(labels.window)}</div><div class="v">${usd(spend)}</div><div class="s">${grouped(String(calls))} calls · ${daysLabel}</div></div>
      <div class="card"><div class="k">${esc(labels.verified)}</div><div class="v positive">${usd(shipLow)} – ${usd(shipHigh)}</div><div class="s">Gate 1/Gate 2 cleared</div></div>
      <div class="card"><div class="k">${esc(labels.pool)}</div><div class="v">${usd(pending)}</div><div class="s">unverified, not counted</div></div>
      <div class="card"><div class="k">${esc(labels.cache)}</div><div class="v">${hit === null ? "—" : formatPercent(hit)}</div><div class="s">${ledger.health.non_cash_subscription_calls} subscription calls excluded</div></div>
    </div>
    <h3>${lang === "en" ? "Verify cost reductions — current spend vs after fix" : "收益概览 —— 当前花费与修复后"}</h3>
    <div class="chart">${chart.join("") || '<div class="dim">No findings.</div>'}</div>
    <div class="legend dim">◼ current &nbsp; ◼ after fix (midpoint of verified range)</div>
    <h3>${esc(labels.table)}</h3>
    <table class="grid">
      <thead><tr><th>${esc(labels.ref)}</th><th>${esc(labels.tier)}</th><th>SCOPE</th><th>${esc(labels.scope)}</th>
      <th>${esc(labels.spend)}</th><th>${esc(labels.after)}</th><th>${esc(labels.savings)}</th></tr></thead>
      <tbody>${findingRows(findings, ledger, status, scale, lang)}</tbody>
    </table>
    <div class="note"><strong>${esc(labels.note)}.</strong> ${esc(note)}</div>
    <footer><span>Generated ${generated} · window ${formatFixed(ledger.window_days, 2, false)}d · models priced from the local catalog</span><span>fiscalens · local only</span></footer>
  </section>
  ${replayRows(replays, lang)}
  ${benches.map((bench) => benchPage(bench, lang)).join("")}
</body>
</html>`;
}

export function renderMarkdown(
  ledger: Ledger,
  findings: Finding[],
  replays: ReplayResult[] = [],
  benches: BenchResult[] = [],
  lang: Lang = "en",
): string {
  const status = new StatusBook(findings, replays, benches, ledger.window_days);
  const { spend, shipLow: low, shipHigh: high, pending: pool } = summaryNumbers(
    ledger,
    findings,
    status,
  );
  const lines: string[] = [
    lang === "en" ? "# fiscalens audit" : "# fiscalens 审计",
    "",
    `- Window: ${formatFixed(ledger.window_days, 2, false)}d · ${grouped(String(ledger.overall.calls))} calls`,
    `- Spend: ${usd(spend)}`,
    `- Verified savings: ${usd(low)} – ${usd(high)}`,
    `- Addressable (unverified): ${usd(pool)}`,
    "",
    "| # | Tier | Rule | Status | Finding | Addressable |",
    "|---|---|---|---|---|---|",
  ];
  for (const finding of findings) {
    const { label } = status.status(finding);
    const title = lang === "zh" ? finding.title_zh : finding.title;
    const addressable = valueOf(finding.addressable_micro_usd);
    lines.push(
      `| ${finding.id} | ${finding.ux_level} | ${finding.rule_id} | ${label} | ${title} | ${
        addressable === null ? "—" : usd(addressable)
      } |`,
    );
  }
  for (const replay of replays) {
    lines.push("", `## Replay · ${replay.feature}`);
    for (const verdict of replay.verdicts) {
      lines.push(
        `- ${verdict.variant}: **${verdict.verdict}** (${usd(verdict.monthly_delta_micro_usd)}/mo)`,
      );
    }
  }
  for (const bench of benches) {
    lines.push("", `## Bench · ${bench.feature}`);
    for (const verdict of bench.verdicts) {
      lines.push(`- ${verdict.variant}: **${verdict.verdict}** — ${verdict.reasons.join("; ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function renderTerminal(
  ledger: Ledger,
  findings: Finding[],
  replays: ReplayResult[] = [],
  benches: BenchResult[] = [],
  lang: Lang = "en",
): string {
  const status = new StatusBook(findings, replays, benches, ledger.window_days);
  const { spend, shipLow: low, shipHigh: high, pending: pool } = summaryNumbers(
    ledger,
    findings,
    status,
  );
  const out: string[] = [
    "",
    `fiscalens · ${formatFixed(ledger.window_days, 1, false)}d · ${grouped(String(ledger.overall.calls))} calls · ${usd(spend)} spend · 100% local`,
    "",
  ];
  for (const finding of findings) {
    const { label, basis } = status.status(finding);
    const title = lang === "zh" ? finding.title_zh : finding.title;
    const addressable = valueOf(finding.addressable_micro_usd);
    out.push(
      `  ${finding.id.padStart(2)} [${finding.ux_level}-${basis}] ${finding.rule_id}  ${title}`,
    );
    out.push(
      `      ${label} · addressable ${addressable === null ? "—" : usd(addressable)} · ${finding.feature_key}`,
    );
  }
  out.push("");
  out.push(`  Verified savings: ${usd(low)} – ${usd(high)}    Addressable pool: ${usd(pool)}`);
  return out.join("\n");
}

export function writeReport(content: string, path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { encoding: "utf-8" });
  return path;
}

export function writeJson(payload: unknown, path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(payload, null, 2), { encoding: "utf-8" });
  return path;
}
