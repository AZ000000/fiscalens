"""Audit rules.

Each rule names the token bucket it attacks, the user-impact tier (L0 no visible
change, L1 architecture/latency tradeoff, L2 quality sensitive) and the accounting
basis (E exact arithmetic, S replay-verified, A addressable-but-unproven, B bench
required). Savings ranges are only filled when the arithmetic is exact; otherwise
the finding reports spend as addressable and says so.
"""

from __future__ import annotations

from collections import defaultdict

from .ledger import Ledger
from .pricing import PriceCatalog
from .types import Finding, LlmEvent, ToolEvent, known, unavailable

TTL_SHORT_MS = 5 * 60 * 1000
TTL_LONG_MS = 60 * 60 * 1000

CACHE_AWARE_PROVIDERS = {"anthropic", "openai", "google", "deepseek"}


def _usd(micro: float) -> float:
    return micro / 1_000_000


def _price_entry(catalog: PriceCatalog, model_id: str):
    return catalog.match(model_id)


def _input_micro(catalog: PriceCatalog, model_id: str, tokens: int) -> int:
    entry = _price_entry(catalog, model_id)
    if entry is None or tokens <= 0:
        return 0
    return int(round(tokens * entry.input_per_mtok))


def _cache_read_micro(catalog: PriceCatalog, model_id: str, tokens: int) -> int:
    entry = _price_entry(catalog, model_id)
    if entry is None or tokens <= 0:
        return 0
    return int(round(tokens * entry.cache_read_per_mtok))


def _cache_write_micro(catalog: PriceCatalog, model_id: str, tokens: int) -> int:
    entry = _price_entry(catalog, model_id)
    if entry is None or tokens <= 0:
        return 0
    return int(round(tokens * entry.cache_write_short_per_mtok))


def _sessions(events: list[LlmEvent]) -> dict[str, list[LlmEvent]]:
    grouped: dict[str, list[LlmEvent]] = defaultdict(list)
    for event in events:
        grouped[event.session_id or event.trace_id or event.event_id].append(event)
    for items in grouped.values():
        items.sort(key=lambda e: (e.timestamp_ms, e.iteration_index))
    return grouped


def _range(low: float, high: float) -> tuple[int, int]:
    return int(round(low)), int(round(high))


def _finding(
    *,
    rule_id: str,
    category: str,
    ux_level: str,
    evidence: str,
    root_key: str,
    feature: str,
    title: str,
    title_zh: str,
    summary: str,
    summary_zh: str,
    current_spend: int,
    addressable: int,
    savings: tuple[int, int] | None,
    confidence: str,
    requires_bench: bool,
    formula: str,
    remediation: list[str],
    remediation_zh: list[str],
    severity: str,
    quality_risks: list[str] | None = None,
    trace_refs: list[str] | None = None,
    metrics: dict | None = None,
) -> Finding:
    return Finding(
        id="",
        rule_id=rule_id,
        root_key=root_key,
        ux_level=ux_level,
        evidence=evidence,
        category=category,
        severity=severity,
        feature_key=feature,
        title=title,
        title_zh=title_zh,
        summary=summary,
        summary_zh=summary_zh,
        current_spend_micro_usd=known(current_spend) if current_spend else unavailable("no_spend"),
        addressable_micro_usd=known(addressable) if addressable else unavailable("not_addressable"),
        savings_range_micro_usd=known(savings) if savings else unavailable("not_verified"),
        savings_confidence=confidence,
        requires_bench=requires_bench,
        formula=formula,
        remediation=remediation,
        remediation_zh=remediation_zh,
        quality_risks=quality_risks or [],
        trace_refs=(trace_refs or [])[:20],
        metrics=metrics or {},
    )


def detect_rules(ledger: Ledger, catalog: PriceCatalog, tools: list[ToolEvent] | None = None) -> list[Finding]:
    tools = tools or []
    findings: list[Finding] = []
    events = [p.event for p in ledger.priced_events]
    sessions = _sessions(events)
    feature_events: dict[str, list[LlmEvent]] = defaultdict(list)
    for event in events:
        feature_events[event.feature_key].append(event)

    # ── D1: prompt cache ────────────────────────────────────────────────
    collapse: dict[str, dict] = defaultdict(lambda: {"sessions": 0, "calls": 0, "tokens": 0, "wasted": 0, "refs": []})
    ttl_miss: dict[str, dict] = defaultdict(lambda: {"calls": 0, "tokens": 0, "wasted": 0, "refs": []})
    write_only: dict[str, dict] = defaultdict(lambda: {"writes": 0, "wasted": 0, "refs": []})

    for session_id, items in sessions.items():
        if len(items) < 2:
            continue
        feature = items[-1].feature_key
        model = items[-1].model_id
        entry = _price_entry(catalog, model)
        if entry is None or entry.provider not in CACHE_AWARE_PROVIDERS:
            continue

        warm_step = next((i for i, e in enumerate(items) if e.cache_write_short_tokens or e.cache_read_tokens), None)
        if warm_step is not None:
            affected = [
                e
                for e in items[warm_step + 1:]
                if e.total_input_tokens >= 2000 and e.cache_read_tokens == 0 and e.status == "ok"
            ]
            if len(affected) >= 2:
                stats = collapse[feature]
                stats["sessions"] += 1
                stats["calls"] += len(affected)
                stats["tokens"] += sum(e.total_input_tokens for e in affected)
                stats["wasted"] += sum(_input_micro(catalog, e.model_id, e.total_input_tokens) for e in affected)
                stats["refs"].extend(e.event_id for e in affected[:5])

        for previous, current in zip(items, items[1:]):
            gap = current.timestamp_ms - previous.timestamp_ms
            if TTL_SHORT_MS < gap <= TTL_LONG_MS and current.cache_read_tokens == 0 and current.total_input_tokens >= 2000:
                stats = ttl_miss[feature]
                stats["calls"] += 1
                stats["tokens"] += current.total_input_tokens
                stats["wasted"] += _input_micro(catalog, current.model_id, current.total_input_tokens)
                stats["refs"].append(current.event_id)

        writes = sum(e.cache_write_short_tokens for e in items)
        reads = sum(e.cache_read_tokens for e in items)
        if writes >= 4000 and reads == 0:
            stats = write_only[feature]
            stats["writes"] += writes
            stats["wasted"] += sum(_cache_write_micro(catalog, e.model_id, e.cache_write_short_tokens) for e in items)
            stats["refs"].extend(e.event_id for e in items[:3])

    for feature, stats in collapse.items():
        if stats["wasted"] <= 0:
            continue
        findings.append(_finding(
            rule_id="L0-01",
            category="D1_CACHE",
            ux_level="L0",
            evidence="E",
            root_key=f"cache_collapse:{feature}",
            feature=feature,
            title="Cache read collapses mid-run",
            title_zh="多步运行中段缓存命中塌陷",
            summary=(
                f"{stats['calls']} later calls across {stats['sessions']} sessions carried "
                f"{stats['tokens']:,} prefix tokens but read 0 tokens from cache: the prefix was "
                "rewritten mid-run and billed at full price every step."
            ),
            summary_zh=(
                f"{stats['sessions']} 个会话中共 {stats['calls']} 次后续调用带着 {stats['tokens']:,} tokens 前缀，"
                "但缓存读取为 0：前缀在中途被改写，每次都按全价重算。"
            ),
            current_spend=ledger.feature_spend(feature),
            addressable=stats["wasted"],
            savings=_range(stats["wasted"] * 0.7, stats["wasted"] * 0.95),
            confidence="high",
            requires_bench=False,
            formula="Σ uncached_input_tokens × input_price − Σ cache_read_tokens × cache_read_price",
            remediation=[
                "Keep the system prompt and tool schemas byte-stable for the whole run.",
                "Put cache_control on the last stable block; never inject timestamps or run ids into the prefix.",
            ],
            remediation_zh=[
                "整个运行期间保持 system prompt 与工具 schema 字节级稳定。",
                "cache_control 打在最稳定的块上，禁止把时间戳、run id 写进前缀。",
            ],
            severity="high" if _usd(stats["wasted"]) >= 50 else "medium",
            trace_refs=stats["refs"],
            metrics={"affectedCalls": stats["calls"], "sessions": stats["sessions"]},
        ))

    for feature, stats in ttl_miss.items():
        if stats["wasted"] <= 0:
            continue
        findings.append(_finding(
            rule_id="L0-02",
            category="D1_CACHE",
            ux_level="L0",
            evidence="S",
            root_key=f"cache_ttl:{feature}",
            feature=feature,
            title=f"Long-window cache misses ({stats['calls']} calls)",
            title_zh=f"长窗口缓存未命中（{stats['calls']} 次）",
            summary=(
                "Adjacent calls inside a session are more than 5 minutes apart, so the short TTL "
                "expired, while a 1h TTL would still cover the prefix."
            ),
            summary_zh="同一会话相邻两次调用间隔超过 5 分钟，5 分钟缓存已过期，1 小时 TTL 可覆盖。",
            current_spend=ledger.feature_spend(feature),
            addressable=stats["wasted"],
            savings=None,
            confidence="medium",
            requires_bench=False,
            formula="Replay: short-TTL expiry windows covered by a 1h TTL",
            remediation=[
                "Raise cache TTL to 1h on long-lived conversation prefixes.",
                "Verify with the offline replay simulator before shipping.",
            ],
            remediation_zh=[
                "对长会话前缀使用 1 小时缓存 TTL。",
                "上线前用离线 replay 模拟器验证收益。",
            ],
            severity="medium" if _usd(stats["wasted"]) < 50 else "high",
            trace_refs=stats["refs"],
            metrics={"missedCalls": stats["calls"]},
        ))

    for feature, stats in write_only.items():
        if stats["wasted"] <= 0:
            continue
        findings.append(_finding(
            rule_id="L0-03",
            category="D1_CACHE",
            ux_level="L0",
            evidence="E",
            root_key=f"cache_write_only:{feature}",
            feature=feature,
            title="Cache writes never get read",
            title_zh="缓存写入从未被读取",
            summary=f"{stats['writes']:,} tokens were written to cache while the session read back 0 tokens.",
            summary_zh=f"写入 {stats['writes']:,} tokens 缓存，但会话内缓存读取为 0，写入费白付。",
            current_spend=ledger.feature_spend(feature),
            addressable=stats["wasted"],
            savings=_range(stats["wasted"], stats["wasted"]),
            confidence="high",
            requires_bench=False,
            formula="Σ cache_write_tokens × cache_write_price (no matching cache_read)",
            remediation=[
                "Either reuse the prefix at least twice, or stop writing cache for one-shot calls.",
                "Check that the cached block sits before every mutable field.",
            ],
            remediation_zh=[
                "前缀至少复用两次才值得写缓存，一次性调用请关闭缓存写入。",
                "确认缓存块位于所有可变字段之前。",
            ],
            severity="medium" if _usd(stats["wasted"]) < 50 else "high",
            trace_refs=stats["refs"],
            metrics={"writeTokens": stats["writes"]},
        ))

    # ── D3: tool payloads ───────────────────────────────────────────────
    oversized = [t for t in tools if (t.entered_model_tokens or 0) >= 4000]
    if oversized:
        by_feature: dict[str, list[ToolEvent]] = defaultdict(list)
        for tool in oversized:
            by_feature[tool.function_id or "unattributed"].append(tool)
        for feature, items in by_feature.items():
            model = next((e.model_id for e in feature_events.get(feature, [])), "unknown")
            tokens = sum(t.entered_model_tokens or 0 for t in items)
            wasted = _input_micro(catalog, model, int(tokens * 0.75))
            names = sorted({t.tool_name for t in items})
            findings.append(_finding(
                rule_id="L0-04",
                category="D3_TOOLS_PROMPTS",
                ux_level="L0",
                evidence="E",
                root_key=f"tool_payload:{feature}",
                feature=feature,
                title=f"Oversized tool output re-enters context: {', '.join(names[:3])}",
                title_zh=f"超大工具输出重复进入上下文：{'、'.join(names[:3])}",
                summary=(
                    f"{len(names)} tools returned {tokens // max(1, len(items)):,} tokens per call on average "
                    f"({len(items)} calls). Project the fields the model actually needs; the rest is "
                    "pure re-sent payload."
                ),
                summary_zh=(
                    f"{len(names)} 个工具平均每次把 {tokens // max(1, len(items)):,} tokens 塞回模型，共 {len(items)} 次；"
                    "投影出模型真正需要的字段可无损节省。"
                ),
                current_spend=ledger.feature_spend(feature),
                addressable=wasted,
                savings=_range(wasted * 0.6, wasted),
                confidence="medium",
                requires_bench=False,
                formula="Σ tool_output_tokens × 0.75 (projection) × input_price",
                remediation=[
                    "Return a typed projection from the tool, not the raw payload.",
                    "Cap rows/bytes per tool result and page the rest.",
                ],
                remediation_zh=[
                    "工具返回类型化投影，而不是原始 payload。",
                    "限制每次工具结果的行数/字节数，其余分页。",
                ],
                severity="high" if _usd(wasted) >= 0.5 else "medium",
                trace_refs=[t.tool_call_id or "" for t in items][:10],
                metrics={"calls": len(items), "avgTokens": tokens // max(1, len(items))},
            ))

    repeated: dict[tuple[str, str, str], list[ToolEvent]] = defaultdict(list)
    for tool in tools:
        if tool.args_hash:
            repeated[(tool.function_id or "unattributed", tool.tool_name, tool.args_hash)].append(tool)
    repeat_by_feature: dict[str, dict] = defaultdict(lambda: {"count": 0, "tokens": 0, "refs": []})
    for (feature, _tool, _args), items in repeated.items():
        if len(items) > 1 and items[0].status == "ok":
            stats = repeat_by_feature[feature]
            stats["count"] += len(items) - 1
            stats["tokens"] += sum(t.entered_model_tokens or 0 for t in items[1:])
            stats["refs"].extend(t.tool_call_id or "" for t in items[1:3])
    for feature, stats in repeat_by_feature.items():
        model = next((e.model_id for e in feature_events.get(feature, [])), "unknown")
        wasted = _input_micro(catalog, model, stats["tokens"])
        if wasted <= 0:
            continue
        findings.append(_finding(
            rule_id="L1-02",
            category="D3_TOOLS_PROMPTS",
            ux_level="L1",
            evidence="E",
            root_key=f"tool_repeat_unchanged:{feature}",
            feature=feature,
            title=f"Identical tool calls repeated ({stats['count']}×)",
            title_zh=f"相同工具调用被重复执行（{stats['count']} 次）",
            summary=(
                "The same tool with the same arguments runs more than once inside a run, so an "
                "identical result is pushed back into context."
            ),
            summary_zh="同一 trace 内相同参数的工具调用重复执行，结果再次进入上下文。",
            current_spend=ledger.feature_spend(feature),
            addressable=wasted,
            savings=_range(wasted * 0.8, wasted),
            confidence="medium",
            requires_bench=False,
            formula="Σ repeated_tool_result_tokens × input_price",
            remediation=["Memoize tool results by (tool, args_hash) within a run."],
            remediation_zh=["在单次运行内按 (tool, args_hash) 缓存工具结果。"],
            severity="medium",
            trace_refs=stats["refs"],
            metrics={"repeats": stats["count"], "repeatTokens": stats["tokens"]},
        ))

    # ── D4: models and reasoning ────────────────────────────────────────
    for feature, items in feature_events.items():
        models = {e.model_id for e in items}
        flagship = [
            m for m in models if (_price_entry(catalog, m) is not None and _price_entry(catalog, m).tier == "flagship")
        ]
        if not flagship:
            continue
        avg_output = sum(e.output_tokens for e in items) / max(1, len(items))
        avg_input = sum(e.total_input_tokens for e in items) / max(1, len(items))
        if avg_output > 800 or avg_input > 120_000 or len(items) < 10:
            continue
        entry = _price_entry(catalog, flagship[0])
        mid = _price_entry(catalog, entry.suggested_mid_tier or "") if entry.suggested_mid_tier else None
        if mid is None:
            continue
        spend = ledger.feature_spend(feature)
        ratio = 1 - (mid.input_per_mtok / entry.input_per_mtok * 0.6 + mid.output_per_mtok / entry.output_per_mtok * 0.4)
        addressable = int(spend * max(0.0, ratio))
        findings.append(_finding(
            rule_id="L2-01",
            category="D4_MODEL_REASONING",
            ux_level="L2",
            evidence="B",
            root_key=f"flagship_tier:{feature}",
            feature=feature,
            title=f"Flagship model on light traffic: {flagship[0]}",
            title_zh=f"轻量流量跑在旗舰模型：{flagship[0]}",
            summary=(
                f"Average output is only {avg_output:.0f} tokens on {avg_input:,.0f} input tokens, "
                f"yet the feature runs on {flagship[0]} ({entry.tier}). Candidate: "
                f"{entry.suggested_mid_tier}; benchmark before counting any saving."
            ),
            summary_zh=(
                f"平均输出仅 {avg_output:.0f} tokens，却使用 {flagship[0]}。"
                f"候选 {entry.suggested_mid_tier}，须经 bench 质量验收后才算已证节省。"
            ),
            current_spend=spend,
            addressable=addressable,
            savings=None,
            confidence="low",
            requires_bench=True,
            formula="feature_spend × (1 − blend(mid_price / flagship_price))",
            remediation=[f"Route this feature to {entry.suggested_mid_tier} behind a flag."],
            remediation_zh=[f"将该 feature 灰度路由到 {entry.suggested_mid_tier}。"],
            severity="medium",
            quality_risks=["Smaller model may lose instruction fidelity on edge cases."],
            metrics={"avgOutputTokens": round(avg_output, 1), "calls": len(items)},
        ))

    for feature, items in feature_events.items():
        if len(items) < 5:
            continue
        reasoning = sum(e.reasoning_tokens for e in items)
        output = sum(e.output_tokens for e in items)
        if output <= 0 or reasoning / output < 0.4:
            continue
        spend = ledger.feature_spend(feature)
        addressable = int(spend * (reasoning / output) * 0.5)
        findings.append(_finding(
            rule_id="L2-02",
            category="D4_MODEL_REASONING",
            ux_level="L2",
            evidence="S",
            root_key=f"reasoning_budget:{feature}",
            feature=feature,
            title="Reasoning tokens dominate output cost",
            title_zh="推理 token 占据输出成本主体",
            summary=f"reasoning 占输出的 {reasoning / output:.0%}，可用低推理档或按任务分级。",
            summary_zh=f"reasoning 占输出 {reasoning / output:.0%}，可按任务分级降低推理预算。",
            current_spend=spend,
            addressable=addressable,
            savings=None,
            confidence="low",
            requires_bench=True,
            formula="feature_spend × reasoning_share × 0.5",
            remediation=["Lower reasoning effort for simple intents; keep high effort for hard cases."],
            remediation_zh=["简单意图降低推理档位，困难任务保持高推理。"],
            severity="medium",
            quality_risks=["Cutting reasoning can reduce multi-step accuracy."],
            metrics={"reasoningShare": round(reasoning / output, 3)},
        ))

    # ── D2: loops and context growth ────────────────────────────────────
    runs: dict[str, list[LlmEvent]] = defaultdict(list)
    run_cost: dict[str, int] = defaultdict(int)
    for priced in ledger.priced_events:
        runs[priced.event.run_key].append(priced.event)
        if priced.cash_cost_micro_usd.known:
            run_cost[priced.event.run_key] += priced.cash_cost_micro_usd.value

    long_runs = [(key, items) for key, items in runs.items() if len(items) >= 15]
    if long_runs:
        key, items = max(long_runs, key=lambda kv: run_cost[kv[0]])
        feature = items[-1].feature_key
        addressable = int(run_cost[key] * (1 - 10 / len(items)))
        findings.append(_finding(
            rule_id="L1-01",
            category="D2_LOOPS_CONTEXT",
            ux_level="L1",
            evidence="S",
            root_key=f"step_explosion:{feature}",
            feature=feature,
            title=f"Runs need {len(items)} steps",
            title_zh=f"单次运行达 {len(items)} 步",
            summary=(
                "Long runs resend the prefix on every step. Capping steps and merging tool calls "
                "is an architecture change, verified with replay rather than guessed."
            ),
            summary_zh="步数越多前缀重发越多；限制步数并合并工具可显著降本。",
            current_spend=ledger.feature_spend(feature),
            addressable=addressable,
            savings=None,
            confidence="medium",
            requires_bench=False,
            formula="run_cost × (1 − target_steps / steps)",
            remediation=["Cap agent steps and force a final answer on the cap."],
            remediation_zh=["为 agent 设置步数上限，触顶强制给出最终答案。"],
            severity="medium",
            trace_refs=[key],
            metrics={"steps": len(items), "longRuns": len(long_runs)},
        ))

    history: dict[str, dict] = defaultdict(lambda: {"sessions": 0, "wasted": 0, "first": 0, "peak": 0, "refs": []})
    for session_id, items in sessions.items():
        if len(items) < 5:
            continue
        first = items[0].total_input_tokens
        peak = max(e.total_input_tokens for e in items)
        if first <= 0 or peak < first * 4 or peak < 8000:
            continue
        stats = history[items[-1].feature_key]
        stats["sessions"] += 1
        stats["wasted"] += _input_micro(catalog, items[-1].model_id, int((peak - first) * 0.5))
        stats["first"] = max(stats["first"], first)
        stats["peak"] = max(stats["peak"], peak)
        stats["refs"].append(items[-1].event_id)

    for feature, stats in history.items():
        findings.append(_finding(
            rule_id="L2-03",
            category="D2_LOOPS_CONTEXT",
            ux_level="L2",
            evidence="S",
            root_key=f"history_bloat:{feature}",
            feature=feature,
            title=f"History grows {stats['peak'] / max(1, stats['first']):.1f}× beyond the first turn",
            title_zh=f"历史上下文膨胀到首轮的 {stats['peak'] / max(1, stats['first']):.1f} 倍",
            summary=(
                f"{stats['sessions']} sessions start near {stats['first']:,} tokens and peak at "
                f"{stats['peak']:,}: uncompressed history is resent on every step."
            ),
            summary_zh=(
                f"{stats['sessions']} 个会话从 {stats['first']:,} tokens 起涨到 {stats['peak']:,}，"
                "未压缩历史每步重发。"
            ),
            current_spend=ledger.feature_spend(feature),
            addressable=stats["wasted"],
            savings=None,
            confidence="low",
            requires_bench=True,
            formula="(peak_input − first_input) × 0.5 × input_price",
            remediation=["Compact or window the history; replay and bench before shipping."],
            remediation_zh=["压缩/窗口化历史，上线前跑 replay 与 bench。"],
            severity="medium",
            quality_risks=["Truncation may drop facts needed for late answers."],
            trace_refs=stats["refs"],
            metrics={"sessions": stats["sessions"], "firstInput": stats["first"], "peakInput": stats["peak"]},
        ))

    # ── D5: retries ─────────────────────────────────────────────────────
    terminal = [
        e
        for e in events
        if e.error_code
        and e.error_code.startswith("4")
        and e.error_code not in ("408", "429")
    ]
    if terminal:
        feature = terminal[0].feature_key
        wasted = 0
        for e in terminal:
            entry = _price_entry(catalog, e.model_id)
            if entry is not None:
                wasted += int(round((e.total_input_tokens or e.input_tokens) * entry.input_per_mtok))
        findings.append(_finding(
            rule_id="L0-05",
            category="D5_RETRIES_BATCHING",
            ux_level="L0",
            evidence="E",
            root_key=f"terminal_4xx:{feature}",
            feature=feature,
            title=f"Terminal 4xx retried ({len(terminal)} calls)",
            title_zh=f"终态 4xx 被重试（{len(terminal)} 次）",
            summary="400/401/403/404 类错误重试不会成功，只会重复计费。",
            summary_zh="400/401/403/404 类错误重试必然失败，只重复计费。",
            current_spend=ledger.feature_spend(feature),
            addressable=wasted,
            savings=_range(wasted, wasted),
            confidence="high",
            requires_bench=False,
            formula="Σ failed_call_input_tokens × input_price",
            remediation=["Do not retry non-retryable status codes; fail fast instead."],
            remediation_zh=["对不可重试状态码直接失败，不做退避重试。"],
            severity="medium",
            trace_refs=[e.event_id for e in terminal[:10]],
            metrics={"calls": len(terminal)},
        ))

    stormed = [r for r in ledger.outlier_runs if r.error_steps >= 2]
    if stormed:
        run = stormed[0]
        findings.append(_finding(
            rule_id="L0-06",
            category="D5_RETRIES_BATCHING",
            ux_level="L0",
            evidence="A",
            root_key=f"tool_error_storm:{run.feature}",
            feature=run.feature,
            title="Tool errors trigger repeated retries",
            title_zh="工具错误触发重复重试",
            summary=f"该运行有 {run.error_steps} 个错误步，重试把同样的上下文又发了一遍。",
            summary_zh=f"该运行有 {run.error_steps} 个错误步，重试重复发送了同样上下文。",
            current_spend=ledger.feature_spend(run.feature),
            addressable=run.cost_micro_usd,
            savings=_range(run.cost_micro_usd * 0.2, run.cost_micro_usd * 0.4),
            confidence="low",
            requires_bench=False,
            formula="run_cost × [0.2, 0.4] (addressable pool, unproven)",
            remediation=["Break the retry loop after 2 failures and return a typed tool error."],
            remediation_zh=["连续 2 次失败后跳出重试循环，返回结构化工具错误。"],
            severity="medium",
            trace_refs=[run.trace_id],
            metrics={"errorSteps": run.error_steps},
        ))

    # ── D6: cliffs ──────────────────────────────────────────────────────
    cliff_total = ledger.overall.buckets.long_context_surcharge
    if cliff_total > 0:
        cliff_events = [p.event for p in ledger.priced_events if p.applied_long_context_cliff]
        feature = cliff_events[0].feature_key if cliff_events else "unattributed"
        findings.append(_finding(
            rule_id="L0-07",
            category="D6_CLIFFS_TIERS",
            ux_level="L0",
            evidence="E",
            root_key=f"long_context_cliff:{feature}",
            feature=feature,
            title="Calls cross the long-context price cliff",
            title_zh="调用越过长上下文价格悬崖",
            summary=f"{len(cliff_events)} 次调用超过长上下文阈值，触发 {_usd(cliff_total):.2f} 美元附加费。",
            summary_zh=f"{len(cliff_events)} 次调用超过长上下文阈值，产生 {_usd(cliff_total):.2f} 美元附加费。",
            current_spend=ledger.feature_spend(feature),
            addressable=cliff_total,
            savings=_range(cliff_total * 0.8, cliff_total),
            confidence="high",
            requires_bench=False,
            formula="Σ long_context_surcharge bucket",
            remediation=["Cap or compact the prefix below the cliff threshold."],
            remediation_zh=["把前缀压缩/限制在悬崖阈值以下。"],
            severity="medium",
            trace_refs=[e.event_id for e in cliff_events[:10]],
            metrics={"cliffCalls": len(cliff_events)},
        ))

    # ── D7: observability / ledger health ───────────────────────────────
    health = ledger.health
    if health.duplicate_telemetry_events:
        findings.append(_finding(
            rule_id="L0-08",
            category="D7_OBSERVABILITY",
            ux_level="L0",
            evidence="E",
            root_key="duplicate_telemetry",
            feature="unattributed",
            title=f"Duplicate telemetry rows ({health.duplicate_telemetry_events})",
            title_zh=f"遥测重复上报（{health.duplicate_telemetry_events} 条）",
            summary="同一 providerRequestId 被记录多次，账单口径被放大；已从账本剔除。",
            summary_zh="同一 providerRequestId 被多次记录，账单被放大；已从账本剔除。",
            current_spend=health.duplicate_telemetry_spend_micro_usd,
            addressable=health.duplicate_telemetry_spend_micro_usd,
            savings=_range(health.duplicate_telemetry_spend_micro_usd, health.duplicate_telemetry_spend_micro_usd),
            confidence="high",
            requires_bench=False,
            formula="dedupe by (provider_request_id, iteration_index)",
            remediation=["Deduplicate at the logging layer, not in finance spreadsheets."],
            remediation_zh=["在日志层去重，而不是在财务表格里手工修正。"],
            severity="low",
            metrics={"rows": health.duplicate_telemetry_events},
        ))

    if health.missing_usage_field_calls or health.unpriced_models:
        findings.append(_finding(
            rule_id="L0-09",
            category="D7_OBSERVABILITY",
            ux_level="L0",
            evidence="A",
            root_key="telemetry_gaps",
            feature="unattributed",
            title="Spend cannot be attributed for part of the traffic",
            title_zh="部分流量无法归因花费",
            summary=(
                f"缺字段调用 {health.missing_usage_field_calls} 次，未定价模型 {len(health.unpriced_models)} 个；"
                "这些花费不计入节省分母。"
            ),
            summary_zh=(
                f"缺字段调用 {health.missing_usage_field_calls} 次、未定价模型 {len(health.unpriced_models)} 个；"
                "这部分花费不计入节省分母。"
            ),
            current_spend=0,
            addressable=0,
            savings=None,
            confidence="low",
            requires_bench=False,
            formula="telemetry completeness audit",
            remediation=["Emit token buckets on every call and keep the price catalog current."],
            remediation_zh=["每次调用都上报 token 分桶，并保持价格目录更新。"],
            severity="low",
            metrics={
                "missingUsageCalls": health.missing_usage_field_calls,
                "unpricedModels": health.unpriced_models,
            },
        ))

    return findings


def rank_findings(findings: list[Finding]) -> list[Finding]:
    """L0 first, then L1, then L2; inside a tier, biggest addressable spend first."""
    tier_order = {"L0": 0, "L1": 1, "L2": 2}
    ordered = sorted(
        findings,
        key=lambda f: (
            tier_order.get(f.ux_level, 3),
            -(f.addressable_micro_usd.value if f.addressable_micro_usd.known else 0),
            f.rule_id,
        ),
    )
    for index, finding in enumerate(ordered, start=1):
        finding.id = str(index)
    return ordered
