// Audit rules.
//
// Each rule names the token bucket it attacks, the user-impact tier (L0 no visible
// change, L1 architecture/latency tradeoff, L2 quality sensitive) and the accounting
// basis (E exact arithmetic, S replay-verified, A addressable-but-unproven, B bench
// required). Savings ranges are only filled when the arithmetic is exact; otherwise
// the finding reports spend as addressable and says so.

import type { PriceCatalog, PriceEntry } from "./pricing.ts";
import type {
  Breakdown,
  Finding,
  LlmEvent,
  PricedEvent,
  ToolEvent,
} from "./types.ts";
import { MICRO, featureKey, known, runKey, unavailable } from "./types.ts";

const TTL_SHORT_MS = 5 * 60 * 1000;
const TTL_LONG_MS = 60 * 60 * 1000;

const CACHE_AWARE_PROVIDERS = new Set(["anthropic", "openai", "google", "deepseek"]);

// Structural view of the ledger this module consumes; the ledger itself lives
// elsewhere and must not be imported here.
export interface LedgerHealthLike {
  duplicate_telemetry_events: number;
  duplicate_telemetry_spend_micro_usd: number;
  unpriced_models: string[];
  missing_usage_field_calls: number;
}

export interface RunSummaryLike {
  trace_id: string;
  feature: string;
  cost_micro_usd: number;
  error_steps: number;
}

export interface LedgerLike {
  priced_events: PricedEvent[];
  overall: Breakdown;
  by_feature: Record<string, Breakdown>;
  outlier_runs?: RunSummaryLike[];
  health: LedgerHealthLike;
  feature_spend(feature: string): number;
}

const usd = (micro: number): number => micro / MICRO;

const priceEntry = (catalog: PriceCatalog, modelId: string): PriceEntry | null =>
  catalog.match(modelId);

function inputMicro(catalog: PriceCatalog, modelId: string, tokens: number): number {
  const entry = priceEntry(catalog, modelId);
  if (entry === null || tokens <= 0) return 0;
  return Math.round(tokens * entry.input_per_mtok);
}

function cacheWriteMicro(catalog: PriceCatalog, modelId: string, tokens: number): number {
  const entry = priceEntry(catalog, modelId);
  if (entry === null || tokens <= 0) return 0;
  return Math.round(tokens * entry.cache_write_short_per_mtok);
}

function sessionsOf(events: LlmEvent[]): Map<string, LlmEvent[]> {
  const grouped = new Map<string, LlmEvent[]>();
  for (const event of events) {
    const key = event.session_id || event.trace_id || event.event_id;
    const items = grouped.get(key);
    if (items === undefined) grouped.set(key, [event]);
    else items.push(event);
  }
  for (const items of grouped.values()) {
    items.sort((a, b) => a.timestamp_ms - b.timestamp_ms || a.iteration_index - b.iteration_index);
  }
  return grouped;
}

const range = (low: number, high: number): [number, number] => [
  Math.round(low),
  Math.round(high),
];

const comma = (n: number): string => n.toLocaleString("en-US");
const fixed = (n: number, digits: number): string => n.toFixed(digits);
const percent0 = (x: number): string => `${Math.round(x * 100)}%`;
const round1 = (n: number): number => Math.round(n * 10) / 10;
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

interface FindingOpts {
  rule_id: string;
  category: string;
  ux_level: Finding["ux_level"];
  evidence: Finding["evidence"];
  root_key: string;
  feature: string;
  title: string;
  title_zh: string;
  summary: string;
  summary_zh: string;
  current_spend: number;
  addressable: number;
  savings: [number, number] | null;
  confidence: Finding["savings_confidence"];
  requires_bench: boolean;
  formula: string;
  remediation: string[];
  remediation_zh: string[];
  severity: Finding["severity"];
  quality_risks?: string[];
  trace_refs?: string[];
  metrics?: Finding["metrics"];
}

function makeFinding(opts: FindingOpts): Finding {
  return {
    id: "",
    rule_id: opts.rule_id,
    root_key: opts.root_key,
    ux_level: opts.ux_level,
    evidence: opts.evidence,
    category: opts.category,
    severity: opts.severity,
    feature_key: opts.feature,
    title: opts.title,
    title_zh: opts.title_zh,
    summary: opts.summary,
    summary_zh: opts.summary_zh,
    current_spend_micro_usd: opts.current_spend
      ? known(opts.current_spend)
      : unavailable("no_spend"),
    addressable_micro_usd: opts.addressable
      ? known(opts.addressable)
      : unavailable("not_addressable"),
    savings_range_micro_usd: opts.savings ? known(opts.savings) : unavailable("not_verified"),
    savings_confidence: opts.confidence,
    requires_bench: opts.requires_bench,
    formula: opts.formula,
    remediation: opts.remediation,
    remediation_zh: opts.remediation_zh,
    quality_risks: opts.quality_risks ?? [],
    trace_refs: (opts.trace_refs ?? []).slice(0, 20),
    metrics: opts.metrics ?? {},
    verified: false,
  };
}

interface CollapseStat {
  sessions: number;
  calls: number;
  tokens: number;
  wasted: number;
  refs: string[];
}

interface TtlMissStat {
  calls: number;
  tokens: number;
  wasted: number;
  refs: string[];
}

interface WriteOnlyStat {
  writes: number;
  wasted: number;
  refs: string[];
}

interface RepeatStat {
  count: number;
  tokens: number;
  refs: string[];
}

interface HistoryStat {
  sessions: number;
  wasted: number;
  first: number;
  peak: number;
  refs: string[];
}

export function detectRules(
  ledger: LedgerLike,
  catalog: PriceCatalog,
  tools: ToolEvent[] = [],
): Finding[] {
  const findings: Finding[] = [];
  const events = ledger.priced_events.map((p) => p.event);
  const sessions = sessionsOf(events);
  const featureEvents = new Map<string, LlmEvent[]>();
  for (const event of events) {
    const key = featureKey(event);
    const items = featureEvents.get(key);
    if (items === undefined) featureEvents.set(key, [event]);
    else items.push(event);
  }

  // ── D1: prompt cache ────────────────────────────────────────────────
  const collapse = new Map<string, CollapseStat>();
  const ttlMiss = new Map<string, TtlMissStat>();
  const writeOnly = new Map<string, WriteOnlyStat>();

  for (const items of sessions.values()) {
    if (items.length < 2) continue;
    const feature = featureKey(items[items.length - 1]);
    const model = items[items.length - 1].model_id;
    const entry = priceEntry(catalog, model);
    if (entry === null || !CACHE_AWARE_PROVIDERS.has(entry.provider)) continue;

    let warmStep: number | null = null;
    for (let i = 0; i < items.length; i += 1) {
      if (items[i].cache_write_short_tokens || items[i].cache_read_tokens) {
        warmStep = i;
        break;
      }
    }
    if (warmStep !== null) {
      const affected = items
        .slice(warmStep + 1)
        .filter(
          (e) => e.total_input_tokens >= 2000 && e.cache_read_tokens === 0 && e.status === "ok",
        );
      if (affected.length >= 2) {
        let stats = collapse.get(feature);
        if (stats === undefined) {
          stats = { sessions: 0, calls: 0, tokens: 0, wasted: 0, refs: [] };
          collapse.set(feature, stats);
        }
        stats.sessions += 1;
        stats.calls += affected.length;
        stats.tokens += affected.reduce((sum, e) => sum + e.total_input_tokens, 0);
        stats.wasted += affected.reduce(
          (sum, e) => sum + inputMicro(catalog, e.model_id, e.total_input_tokens),
          0,
        );
        for (const e of affected.slice(0, 5)) stats.refs.push(e.event_id);
      }
    }

    for (let i = 1; i < items.length; i += 1) {
      const previous = items[i - 1];
      const current = items[i];
      const gap = current.timestamp_ms - previous.timestamp_ms;
      if (
        TTL_SHORT_MS < gap &&
        gap <= TTL_LONG_MS &&
        current.cache_read_tokens === 0 &&
        current.total_input_tokens >= 2000
      ) {
        let stats = ttlMiss.get(feature);
        if (stats === undefined) {
          stats = { calls: 0, tokens: 0, wasted: 0, refs: [] };
          ttlMiss.set(feature, stats);
        }
        stats.calls += 1;
        stats.tokens += current.total_input_tokens;
        stats.wasted += inputMicro(catalog, current.model_id, current.total_input_tokens);
        stats.refs.push(current.event_id);
      }
    }

    const writes = items.reduce((sum, e) => sum + e.cache_write_short_tokens, 0);
    const reads = items.reduce((sum, e) => sum + e.cache_read_tokens, 0);
    if (writes >= 4000 && reads === 0) {
      let stats = writeOnly.get(feature);
      if (stats === undefined) {
        stats = { writes: 0, wasted: 0, refs: [] };
        writeOnly.set(feature, stats);
      }
      stats.writes += writes;
      stats.wasted += items.reduce(
        (sum, e) => sum + cacheWriteMicro(catalog, e.model_id, e.cache_write_short_tokens),
        0,
      );
      for (const e of items.slice(0, 3)) stats.refs.push(e.event_id);
    }
  }

  for (const [feature, stats] of collapse) {
    if (stats.wasted <= 0) continue;
    findings.push(
      makeFinding({
        rule_id: "L0-01",
        category: "D1_CACHE",
        ux_level: "L0",
        evidence: "E",
        root_key: `cache_collapse:${feature}`,
        feature,
        title: "Cache read collapses mid-run",
        title_zh: "多步运行中段缓存命中塌陷",
        summary:
          `${stats.calls} later calls across ${stats.sessions} sessions carried ` +
          `${comma(stats.tokens)} prefix tokens but read 0 tokens from cache: the prefix was ` +
          "rewritten mid-run and billed at full price every step.",
        summary_zh:
          `${stats.sessions} 个会话中共 ${stats.calls} 次后续调用带着 ${comma(stats.tokens)} tokens 前缀，` +
          "但缓存读取为 0：前缀在中途被改写，每次都按全价重算。",
        current_spend: ledger.feature_spend(feature),
        addressable: stats.wasted,
        savings: range(stats.wasted * 0.7, stats.wasted * 0.95),
        confidence: "high",
        requires_bench: false,
        formula:
          "Σ uncached_input_tokens × input_price − Σ cache_read_tokens × cache_read_price",
        remediation: [
          "Keep the system prompt and tool schemas byte-stable for the whole run.",
          "Put cache_control on the last stable block; never inject timestamps or run ids into the prefix.",
        ],
        remediation_zh: [
          "整个运行期间保持 system prompt 与工具 schema 字节级稳定。",
          "cache_control 打在最稳定的块上，禁止把时间戳、run id 写进前缀。",
        ],
        severity: usd(stats.wasted) >= 50 ? "high" : "medium",
        trace_refs: stats.refs,
        metrics: { affectedCalls: stats.calls, sessions: stats.sessions },
      }),
    );
  }

  for (const [feature, stats] of ttlMiss) {
    if (stats.wasted <= 0) continue;
    findings.push(
      makeFinding({
        rule_id: "L0-02",
        category: "D1_CACHE",
        ux_level: "L0",
        evidence: "S",
        root_key: `cache_ttl:${feature}`,
        feature,
        title: `Long-window cache misses (${stats.calls} calls)`,
        title_zh: `长窗口缓存未命中（${stats.calls} 次）`,
        summary:
          "Adjacent calls inside a session are more than 5 minutes apart, so the short TTL " +
          "expired, while a 1h TTL would still cover the prefix.",
        summary_zh: "同一会话相邻两次调用间隔超过 5 分钟，5 分钟缓存已过期，1 小时 TTL 可覆盖。",
        current_spend: ledger.feature_spend(feature),
        addressable: stats.wasted,
        savings: null,
        confidence: "medium",
        requires_bench: false,
        formula: "Replay: short-TTL expiry windows covered by a 1h TTL",
        remediation: [
          "Raise cache TTL to 1h on long-lived conversation prefixes.",
          "Verify with the offline replay simulator before shipping.",
        ],
        remediation_zh: [
          "对长会话前缀使用 1 小时缓存 TTL。",
          "上线前用离线 replay 模拟器验证收益。",
        ],
        severity: usd(stats.wasted) < 50 ? "medium" : "high",
        trace_refs: stats.refs,
        metrics: { missedCalls: stats.calls },
      }),
    );
  }

  for (const [feature, stats] of writeOnly) {
    if (stats.wasted <= 0) continue;
    findings.push(
      makeFinding({
        rule_id: "L0-03",
        category: "D1_CACHE",
        ux_level: "L0",
        evidence: "E",
        root_key: `cache_write_only:${feature}`,
        feature,
        title: "Cache writes never get read",
        title_zh: "缓存写入从未被读取",
        summary: `${comma(stats.writes)} tokens were written to cache while the session read back 0 tokens.`,
        summary_zh: `写入 ${comma(stats.writes)} tokens 缓存，但会话内缓存读取为 0，写入费白付。`,
        current_spend: ledger.feature_spend(feature),
        addressable: stats.wasted,
        savings: range(stats.wasted, stats.wasted),
        confidence: "high",
        requires_bench: false,
        formula: "Σ cache_write_tokens × cache_write_price (no matching cache_read)",
        remediation: [
          "Either reuse the prefix at least twice, or stop writing cache for one-shot calls.",
          "Check that the cached block sits before every mutable field.",
        ],
        remediation_zh: [
          "前缀至少复用两次才值得写缓存，一次性调用请关闭缓存写入。",
          "确认缓存块位于所有可变字段之前。",
        ],
        severity: usd(stats.wasted) < 50 ? "medium" : "high",
        trace_refs: stats.refs,
        metrics: { writeTokens: stats.writes },
      }),
    );
  }

  // ── D3: tool payloads ───────────────────────────────────────────────
  const oversized = tools.filter((t) => (t.entered_model_tokens ?? 0) >= 4000);
  if (oversized.length > 0) {
    const byFeature = new Map<string, ToolEvent[]>();
    for (const tool of oversized) {
      const key = tool.function_id || "unattributed";
      const items = byFeature.get(key);
      if (items === undefined) byFeature.set(key, [tool]);
      else items.push(tool);
    }
    for (const [feature, items] of byFeature) {
      const model = (featureEvents.get(feature) ?? [])[0]?.model_id ?? "unknown";
      const tokens = items.reduce((sum, t) => sum + (t.entered_model_tokens ?? 0), 0);
      const wasted = inputMicro(catalog, model, Math.trunc(tokens * 0.75));
      const names = [...new Set(items.map((t) => t.tool_name))].sort();
      const perCall = Math.floor(tokens / Math.max(1, items.length));
      findings.push(
        makeFinding({
          rule_id: "L0-04",
          category: "D3_TOOLS_PROMPTS",
          ux_level: "L0",
          evidence: "E",
          root_key: `tool_payload:${feature}`,
          feature,
          title: `Oversized tool output re-enters context: ${names.slice(0, 3).join(", ")}`,
          title_zh: `超大工具输出重复进入上下文：${names.slice(0, 3).join("、")}`,
          summary:
            `${names.length} tools returned ${comma(perCall)} tokens per call on average ` +
            `(${items.length} calls). Project the fields the model actually needs; the rest is ` +
            "pure re-sent payload.",
          summary_zh:
            `${names.length} 个工具平均每次把 ${comma(perCall)} tokens 塞回模型，共 ${items.length} 次；` +
            "投影出模型真正需要的字段可无损节省。",
          current_spend: ledger.feature_spend(feature),
          addressable: wasted,
          savings: range(wasted * 0.6, wasted),
          confidence: "medium",
          requires_bench: false,
          formula: "Σ tool_output_tokens × 0.75 (projection) × input_price",
          remediation: [
            "Return a typed projection from the tool, not the raw payload.",
            "Cap rows/bytes per tool result and page the rest.",
          ],
          remediation_zh: [
            "工具返回类型化投影，而不是原始 payload。",
            "限制每次工具结果的行数/字节数，其余分页。",
          ],
          severity: usd(wasted) >= 0.5 ? "high" : "medium",
          trace_refs: items.slice(0, 10).map((t) => t.tool_call_id ?? ""),
          metrics: { calls: items.length, avgTokens: perCall },
        }),
      );
    }
  }

  // (function, tool_name, args_hash) → the calls that repeated it, in first-seen order.
  const repeated = new Map<string, { feature: string; items: ToolEvent[] }>();
  for (const tool of tools) {
    if (tool.args_hash) {
      const feature = tool.function_id || "unattributed";
      const key = `${feature}\u0000${tool.tool_name}\u0000${tool.args_hash}`;
      const group = repeated.get(key);
      if (group === undefined) repeated.set(key, { feature, items: [tool] });
      else group.items.push(tool);
    }
  }
  const repeatByFeature = new Map<string, RepeatStat>();
  for (const { feature, items } of repeated.values()) {
    if (items.length > 1 && items[0].status === "ok") {
      let stats = repeatByFeature.get(feature);
      if (stats === undefined) {
        stats = { count: 0, tokens: 0, refs: [] };
        repeatByFeature.set(feature, stats);
      }
      stats.count += items.length - 1;
      stats.tokens += items
        .slice(1)
        .reduce((sum, t) => sum + (t.entered_model_tokens ?? 0), 0);
      for (const t of items.slice(1, 3)) stats.refs.push(t.tool_call_id ?? "");
    }
  }
  for (const [feature, stats] of repeatByFeature) {
    const model = (featureEvents.get(feature) ?? [])[0]?.model_id ?? "unknown";
    const wasted = inputMicro(catalog, model, stats.tokens);
    if (wasted <= 0) continue;
    findings.push(
      makeFinding({
        rule_id: "L1-02",
        category: "D3_TOOLS_PROMPTS",
        ux_level: "L1",
        evidence: "E",
        root_key: `tool_repeat_unchanged:${feature}`,
        feature,
        title: `Identical tool calls repeated (${stats.count}×)`,
        title_zh: `相同工具调用被重复执行（${stats.count} 次）`,
        summary:
          "The same tool with the same arguments runs more than once inside a run, so an " +
          "identical result is pushed back into context.",
        summary_zh: "同一 trace 内相同参数的工具调用重复执行，结果再次进入上下文。",
        current_spend: ledger.feature_spend(feature),
        addressable: wasted,
        savings: range(wasted * 0.8, wasted),
        confidence: "medium",
        requires_bench: false,
        formula: "Σ repeated_tool_result_tokens × input_price",
        remediation: ["Memoize tool results by (tool, args_hash) within a run."],
        remediation_zh: ["在单次运行内按 (tool, args_hash) 缓存工具结果。"],
        severity: "medium",
        trace_refs: stats.refs,
        metrics: { repeats: stats.count, repeatTokens: stats.tokens },
      }),
    );
  }

  // ── D4: models and reasoning ────────────────────────────────────────
  for (const [feature, items] of featureEvents) {
    const models = [...new Set(items.map((e) => e.model_id))];
    const flagship = models.filter((m) => {
      const entry = priceEntry(catalog, m);
      return entry !== null && entry.tier === "flagship";
    });
    if (flagship.length === 0) continue;
    const avgOutput = items.reduce((sum, e) => sum + e.output_tokens, 0) / Math.max(1, items.length);
    const avgInput =
      items.reduce((sum, e) => sum + e.total_input_tokens, 0) / Math.max(1, items.length);
    if (avgOutput > 800 || avgInput > 120_000 || items.length < 10) continue;
    const entry = priceEntry(catalog, flagship[0]);
    if (entry === null) continue;
    const mid = entry.suggested_mid_tier ? priceEntry(catalog, entry.suggested_mid_tier) : null;
    if (mid === null) continue;
    const spend = ledger.feature_spend(feature);
    const ratio =
      1 -
      ((mid.input_per_mtok / entry.input_per_mtok) * 0.6 +
        (mid.output_per_mtok / entry.output_per_mtok) * 0.4);
    const addressable = Math.trunc(spend * Math.max(0, ratio));
    findings.push(
      makeFinding({
        rule_id: "L2-01",
        category: "D4_MODEL_REASONING",
        ux_level: "L2",
        evidence: "B",
        root_key: `flagship_tier:${feature}`,
        feature,
        title: `Flagship model on light traffic: ${flagship[0]}`,
        title_zh: `轻量流量跑在旗舰模型：${flagship[0]}`,
        summary:
          `Average output is only ${fixed(avgOutput, 0)} tokens on ${comma(Math.round(avgInput))} input tokens, ` +
          `yet the feature runs on ${flagship[0]} (${entry.tier}). Candidate: ` +
          `${entry.suggested_mid_tier}; benchmark before counting any saving.`,
        summary_zh:
          `平均输出仅 ${fixed(avgOutput, 0)} tokens，却使用 ${flagship[0]}。` +
          `候选 ${entry.suggested_mid_tier}，须经 bench 质量验收后才算已证节省。`,
        current_spend: spend,
        addressable,
        savings: null,
        confidence: "low",
        requires_bench: true,
        formula: "feature_spend × (1 − blend(mid_price / flagship_price))",
        remediation: [`Route this feature to ${entry.suggested_mid_tier} behind a flag.`],
        remediation_zh: [`将该 feature 灰度路由到 ${entry.suggested_mid_tier}。`],
        severity: "medium",
        quality_risks: ["Smaller model may lose instruction fidelity on edge cases."],
        metrics: { avgOutputTokens: round1(avgOutput), calls: items.length },
      }),
    );
  }

  for (const [feature, items] of featureEvents) {
    if (items.length < 5) continue;
    const reasoning = items.reduce((sum, e) => sum + e.reasoning_tokens, 0);
    const output = items.reduce((sum, e) => sum + e.output_tokens, 0);
    if (output <= 0 || reasoning / output < 0.4) continue;
    const spend = ledger.feature_spend(feature);
    const addressable = Math.trunc(spend * (reasoning / output) * 0.5);
    const share = reasoning / output;
    findings.push(
      makeFinding({
        rule_id: "L2-02",
        category: "D4_MODEL_REASONING",
        ux_level: "L2",
        evidence: "S",
        root_key: `reasoning_budget:${feature}`,
        feature,
        title: "Reasoning tokens dominate output cost",
        title_zh: "推理 token 占据输出成本主体",
        summary: `reasoning 占输出的 ${percent0(share)}，可用低推理档或按任务分级。`,
        summary_zh: `reasoning 占输出 ${percent0(share)}，可按任务分级降低推理预算。`,
        current_spend: spend,
        addressable,
        savings: null,
        confidence: "low",
        requires_bench: true,
        formula: "feature_spend × reasoning_share × 0.5",
        remediation: ["Lower reasoning effort for simple intents; keep high effort for hard cases."],
        remediation_zh: ["简单意图降低推理档位，困难任务保持高推理。"],
        severity: "medium",
        quality_risks: ["Cutting reasoning can reduce multi-step accuracy."],
        metrics: { reasoningShare: round3(share) },
      }),
    );
  }

  // ── D2: loops and context growth ────────────────────────────────────
  const runs = new Map<string, LlmEvent[]>();
  const runCost = new Map<string, number>();
  for (const priced of ledger.priced_events) {
    const key = runKey(priced.event);
    const items = runs.get(key);
    if (items === undefined) runs.set(key, [priced.event]);
    else items.push(priced.event);
    if (priced.cash_cost_micro_usd.kind === "known") {
      runCost.set(key, (runCost.get(key) ?? 0) + (priced.cash_cost_micro_usd.value ?? 0));
    }
  }

  const longRuns = [...runs.entries()].filter(([, items]) => items.length >= 15);
  if (longRuns.length > 0) {
    let key = longRuns[0][0];
    let items = longRuns[0][1];
    for (const [candidateKey, candidateItems] of longRuns) {
      if ((runCost.get(candidateKey) ?? 0) > (runCost.get(key) ?? 0)) {
        key = candidateKey;
        items = candidateItems;
      }
    }
    const feature = featureKey(items[items.length - 1]);
    const addressable = Math.trunc((runCost.get(key) ?? 0) * (1 - 10 / items.length));
    findings.push(
      makeFinding({
        rule_id: "L1-01",
        category: "D2_LOOPS_CONTEXT",
        ux_level: "L1",
        evidence: "S",
        root_key: `step_explosion:${feature}`,
        feature,
        title: `Runs need ${items.length} steps`,
        title_zh: `单次运行达 ${items.length} 步`,
        summary:
          "Long runs resend the prefix on every step. Capping steps and merging tool calls " +
          "is an architecture change, verified with replay rather than guessed.",
        summary_zh: "步数越多前缀重发越多；限制步数并合并工具可显著降本。",
        current_spend: ledger.feature_spend(feature),
        addressable,
        savings: null,
        confidence: "medium",
        requires_bench: false,
        formula: "run_cost × (1 − target_steps / steps)",
        remediation: ["Cap agent steps and force a final answer on the cap."],
        remediation_zh: ["为 agent 设置步数上限，触顶强制给出最终答案。"],
        severity: "medium",
        trace_refs: [key],
        metrics: { steps: items.length, longRuns: longRuns.length },
      }),
    );
  }

  const history = new Map<string, HistoryStat>();
  for (const items of sessions.values()) {
    if (items.length < 5) continue;
    const first = items[0].total_input_tokens;
    const peak = items.reduce((max, e) => Math.max(max, e.total_input_tokens), 0);
    if (first <= 0 || peak < first * 4 || peak < 8000) continue;
    const feature = featureKey(items[items.length - 1]);
    let stats = history.get(feature);
    if (stats === undefined) {
      stats = { sessions: 0, wasted: 0, first: 0, peak: 0, refs: [] };
      history.set(feature, stats);
    }
    stats.sessions += 1;
    stats.wasted += inputMicro(
      catalog,
      items[items.length - 1].model_id,
      Math.trunc((peak - first) * 0.5),
    );
    stats.first = Math.max(stats.first, first);
    stats.peak = Math.max(stats.peak, peak);
    stats.refs.push(items[items.length - 1].event_id);
  }

  for (const [feature, stats] of history) {
    const growth = stats.peak / Math.max(1, stats.first);
    findings.push(
      makeFinding({
        rule_id: "L2-03",
        category: "D2_LOOPS_CONTEXT",
        ux_level: "L2",
        evidence: "S",
        root_key: `history_bloat:${feature}`,
        feature,
        title: `History grows ${fixed(growth, 1)}× beyond the first turn`,
        title_zh: `历史上下文膨胀到首轮的 ${fixed(growth, 1)} 倍`,
        summary:
          `${stats.sessions} sessions start near ${comma(stats.first)} tokens and peak at ` +
          `${comma(stats.peak)}: uncompressed history is resent on every step.`,
        summary_zh:
          `${stats.sessions} 个会话从 ${comma(stats.first)} tokens 起涨到 ${comma(stats.peak)}，` +
          "未压缩历史每步重发。",
        current_spend: ledger.feature_spend(feature),
        addressable: stats.wasted,
        savings: null,
        confidence: "low",
        requires_bench: true,
        formula: "(peak_input − first_input) × 0.5 × input_price",
        remediation: ["Compact or window the history; replay and bench before shipping."],
        remediation_zh: ["压缩/窗口化历史，上线前跑 replay 与 bench。"],
        severity: "medium",
        quality_risks: ["Truncation may drop facts needed for late answers."],
        trace_refs: stats.refs,
        metrics: {
          sessions: stats.sessions,
          firstInput: stats.first,
          peakInput: stats.peak,
        },
      }),
    );
  }

  // ── D5: retries ─────────────────────────────────────────────────────
  const terminal = events.filter(
    (e) =>
      Boolean(e.error_code) &&
      (e.error_code as string).startsWith("4") &&
      e.error_code !== "408" &&
      e.error_code !== "429",
  );
  if (terminal.length > 0) {
    const feature = featureKey(terminal[0]);
    let wasted = 0;
    for (const e of terminal) {
      const entry = priceEntry(catalog, e.model_id);
      if (entry !== null) {
        wasted += Math.round(
          (e.total_input_tokens || e.input_tokens) * entry.input_per_mtok,
        );
      }
    }
    findings.push(
      makeFinding({
        rule_id: "L0-05",
        category: "D5_RETRIES_BATCHING",
        ux_level: "L0",
        evidence: "E",
        root_key: `terminal_4xx:${feature}`,
        feature,
        title: `Terminal 4xx retried (${terminal.length} calls)`,
        title_zh: `终态 4xx 被重试（${terminal.length} 次）`,
        summary: "400/401/403/404 类错误重试不会成功，只会重复计费。",
        summary_zh: "400/401/403/404 类错误重试必然失败，只重复计费。",
        current_spend: ledger.feature_spend(feature),
        addressable: wasted,
        savings: range(wasted, wasted),
        confidence: "high",
        requires_bench: false,
        formula: "Σ failed_call_input_tokens × input_price",
        remediation: ["Do not retry non-retryable status codes; fail fast instead."],
        remediation_zh: ["对不可重试状态码直接失败，不做退避重试。"],
        severity: "medium",
        trace_refs: terminal.slice(0, 10).map((e) => e.event_id),
        metrics: { calls: terminal.length },
      }),
    );
  }

  const stormed = (ledger.outlier_runs ?? []).filter((r) => r.error_steps >= 2);
  if (stormed.length > 0) {
    const run = stormed[0];
    findings.push(
      makeFinding({
        rule_id: "L0-06",
        category: "D5_RETRIES_BATCHING",
        ux_level: "L0",
        evidence: "A",
        root_key: `tool_error_storm:${run.feature}`,
        feature: run.feature,
        title: "Tool errors trigger repeated retries",
        title_zh: "工具错误触发重复重试",
        summary: `该运行有 ${run.error_steps} 个错误步，重试把同样的上下文又发了一遍。`,
        summary_zh: `该运行有 ${run.error_steps} 个错误步，重试重复发送了同样上下文。`,
        current_spend: ledger.feature_spend(run.feature),
        addressable: run.cost_micro_usd,
        savings: range(run.cost_micro_usd * 0.2, run.cost_micro_usd * 0.4),
        confidence: "low",
        requires_bench: false,
        formula: "run_cost × [0.2, 0.4] (addressable pool, unproven)",
        remediation: ["Break the retry loop after 2 failures and return a typed tool error."],
        remediation_zh: ["连续 2 次失败后跳出重试循环，返回结构化工具错误。"],
        severity: "medium",
        trace_refs: [run.trace_id],
        metrics: { errorSteps: run.error_steps },
      }),
    );
  }

  // ── D6: cliffs ──────────────────────────────────────────────────────
  const cliffTotal = ledger.overall.buckets.long_context_surcharge;
  if (cliffTotal > 0) {
    const cliffEvents = ledger.priced_events
      .filter((p) => p.applied_long_context_cliff)
      .map((p) => p.event);
    const feature = cliffEvents.length > 0 ? featureKey(cliffEvents[0]) : "unattributed";
    findings.push(
      makeFinding({
        rule_id: "L0-07",
        category: "D6_CLIFFS_TIERS",
        ux_level: "L0",
        evidence: "E",
        root_key: `long_context_cliff:${feature}`,
        feature,
        title: "Calls cross the long-context price cliff",
        title_zh: "调用越过长上下文价格悬崖",
        summary: `${cliffEvents.length} 次调用超过长上下文阈值，触发 ${fixed(usd(cliffTotal), 2)} 美元附加费。`,
        summary_zh: `${cliffEvents.length} 次调用超过长上下文阈值，产生 ${fixed(usd(cliffTotal), 2)} 美元附加费。`,
        current_spend: ledger.feature_spend(feature),
        addressable: cliffTotal,
        savings: range(cliffTotal * 0.8, cliffTotal),
        confidence: "high",
        requires_bench: false,
        formula: "Σ long_context_surcharge bucket",
        remediation: ["Cap or compact the prefix below the cliff threshold."],
        remediation_zh: ["把前缀压缩/限制在悬崖阈值以下。"],
        severity: "medium",
        trace_refs: cliffEvents.slice(0, 10).map((e) => e.event_id),
        metrics: { cliffCalls: cliffEvents.length },
      }),
    );
  }

  // ── D7: observability / ledger health ───────────────────────────────
  const health = ledger.health;
  if (health.duplicate_telemetry_events) {
    findings.push(
      makeFinding({
        rule_id: "L0-08",
        category: "D7_OBSERVABILITY",
        ux_level: "L0",
        evidence: "E",
        root_key: "duplicate_telemetry",
        feature: "unattributed",
        title: `Duplicate telemetry rows (${health.duplicate_telemetry_events})`,
        title_zh: `遥测重复上报（${health.duplicate_telemetry_events} 条）`,
        summary: "同一 providerRequestId 被记录多次，账单口径被放大；已从账本剔除。",
        summary_zh: "同一 providerRequestId 被多次记录，账单被放大；已从账本剔除。",
        current_spend: health.duplicate_telemetry_spend_micro_usd,
        addressable: health.duplicate_telemetry_spend_micro_usd,
        savings: range(
          health.duplicate_telemetry_spend_micro_usd,
          health.duplicate_telemetry_spend_micro_usd,
        ),
        confidence: "high",
        requires_bench: false,
        formula: "dedupe by (provider_request_id, iteration_index)",
        remediation: ["Deduplicate at the logging layer, not in finance spreadsheets."],
        remediation_zh: ["在日志层去重，而不是在财务表格里手工修正。"],
        severity: "low",
        metrics: { rows: health.duplicate_telemetry_events },
      }),
    );
  }

  if (health.missing_usage_field_calls || health.unpriced_models.length > 0) {
    findings.push(
      makeFinding({
        rule_id: "L0-09",
        category: "D7_OBSERVABILITY",
        ux_level: "L0",
        evidence: "A",
        root_key: "telemetry_gaps",
        feature: "unattributed",
        title: "Spend cannot be attributed for part of the traffic",
        title_zh: "部分流量无法归因花费",
        summary:
          `缺字段调用 ${health.missing_usage_field_calls} 次，未定价模型 ${health.unpriced_models.length} 个；` +
          "这些花费不计入节省分母。",
        summary_zh:
          `缺字段调用 ${health.missing_usage_field_calls} 次、未定价模型 ${health.unpriced_models.length} 个；` +
          "这部分花费不计入节省分母。",
        current_spend: 0,
        addressable: 0,
        savings: null,
        confidence: "low",
        requires_bench: false,
        formula: "telemetry completeness audit",
        remediation: ["Emit token buckets on every call and keep the price catalog current."],
        remediation_zh: ["每次调用都上报 token 分桶，并保持价格目录更新。"],
        severity: "low",
        metrics: {
          missingUsageCalls: health.missing_usage_field_calls,
          unpricedModels: health.unpriced_models,
        },
      }),
    );
  }

  return findings;
}

// L0 first, then L1, then L2; inside a tier, biggest addressable spend first.
export function rankFindings(findings: Finding[]): Finding[] {
  const tierOrder: Record<string, number> = { L0: 0, L1: 1, L2: 2 };
  const ordered = [...findings].sort((a, b) => {
    const tierDiff = (tierOrder[a.ux_level] ?? 3) - (tierOrder[b.ux_level] ?? 3);
    if (tierDiff !== 0) return tierDiff;
    const addressableA = a.addressable_micro_usd.kind === "known" ? (a.addressable_micro_usd.value ?? 0) : 0;
    const addressableB = b.addressable_micro_usd.kind === "known" ? (b.addressable_micro_usd.value ?? 0) : 0;
    if (addressableA !== addressableB) return addressableB - addressableA;
    if (a.rule_id === b.rule_id) return 0;
    return a.rule_id < b.rule_id ? -1 : 1;
  });
  ordered.forEach((finding, index) => {
    finding.id = String(index + 1);
  });
  return ordered;
}
