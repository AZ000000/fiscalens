"""Report rendering: A4 HTML, Markdown for CI, and a terminal summary.

The HTML page mirrors the audit showcase: one executive page with the spend
waterfall and the findings table, one verification page with the Gate 1 replay
verdicts and the Gate 2 per-case matrix. Everything is local, self-contained and
printable to PDF from any browser.
"""

from __future__ import annotations

import html
import json
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from .bench import BenchResult
from .ledger import Ledger
from .replay import ReplayResult
from .types import Finding, TraceSet

MICRO = 1_000_000

# which replay policy is allowed to vouch for which rule
REPLAY_POLICY = {
    "L0-02": "1h cache TTL",
    "L0-07": "Long-context cap",
    "L1-01": "Step cap",
    "L2-03": "Window cut",
}


def usd(micro: float) -> str:
    value = micro / MICRO
    if abs(value) >= 1000:
        return f"${value:,.0f}"
    if abs(value) >= 1:
        return f"${value:,.2f}"
    return f"${value:,.4f}"


def _esc(text: str) -> str:
    return html.escape(str(text), quote=True)


@dataclass
class StatusBook:
    """A finding becomes shippable only with the evidence its tier demands."""

    findings: list[Finding]
    replays: list[ReplayResult]
    bench_results: list[BenchResult]
    window_days: float = 14.0

    def replay_saved(self, finding: Finding) -> int | None:
        """A replay only vouches for the policy that targets this rule."""
        policy = REPLAY_POLICY.get(finding.rule_id)
        if not policy:
            return None
        for replay in self.replays:
            if replay.feature not in (finding.feature_key, "all"):
                continue
            for verdict in replay.verdicts:
                if verdict.verdict == "COST_VERIFIED" and policy in verdict.variant:
                    return abs(verdict.monthly_delta_micro_usd)
        return None

    def bench_verdict(self, finding: Finding) -> str | None:
        for bench in self.bench_results:
            if bench.feature and bench.feature != finding.feature_key:
                continue
            for verdict in bench.verdicts:
                return verdict.verdict
        return None

    def bench_savings(self, finding: Finding) -> int | None:
        """Bench projections are monthly; scale them to the report window."""
        for bench in self.bench_results:
            if bench.feature and bench.feature != finding.feature_key:
                continue
            for verdict in bench.verdicts:
                if verdict.verdict == "IMPROVED" and verdict.monthly_savings_micro_usd:
                    return int(abs(verdict.monthly_savings_micro_usd) * self.window_days / 30)
        return None

    def status(self, finding: Finding) -> tuple[str, str]:
        """Return (status label, accounting basis)."""
        if finding.rule_id in ("L0-08", "L0-09"):
            return "TELEMETRY", "E"
        if finding.requires_bench:
            verdict = self.bench_verdict(finding)
            if verdict == "IMPROVED":
                return "VERIFIED · SHIP", "B"
            if verdict in ("REGRESSED", "INCOMPLETE"):
                return "VERIFIED · BLOCKED", "B"
            return "NEEDS BENCH", "A"
        if finding.evidence == "E":
            return "SHIP", "E"
        if finding.evidence == "S":
            saved = self.replay_saved(finding)
            return ("VERIFIED · SHIP", "S") if saved else ("NEEDS REPLAY", "S")
        return "UNVERIFIED", "A"


def _savings_bounds(finding: Finding, status: StatusBook) -> tuple[int, int] | None:
    if finding.savings_range_micro_usd.known:
        low, high = finding.savings_range_micro_usd.value
        return int(low), int(high)
    if finding.requires_bench:
        projected = status.bench_savings(finding)
        if projected:
            return int(projected * 0.8), projected
    if status.replay_saved(finding) and finding.addressable_micro_usd.known:
        addressable = finding.addressable_micro_usd.value
        return int(addressable * 0.5), int(addressable * 0.9)
    return None


def _summary_numbers(ledger: Ledger, findings: list[Finding], status: StatusBook):
    spend = ledger.overall.cost_micro_usd.value if ledger.overall.cost_micro_usd.known else 0
    ship_low = ship_high = 0
    pending = 0
    for finding in findings:
        label, basis = status.status(finding)
        if label.endswith("SHIP"):
            bounds = _savings_bounds(finding, status)
            if bounds:
                ship_low += bounds[0]
                ship_high += bounds[1]
        elif "BLOCKED" not in label and label not in ("TELEMETRY",):
            pool = finding.addressable_micro_usd
            pending += pool.value if pool.known else 0
    return spend, ship_low, ship_high, pending


def _bar(value: int, maximum: int, color: str) -> str:
    width = 0 if maximum <= 0 else max(2, round(value / maximum * 100))
    return f'<div class="bar" style="width:{width}%;background:{color}"></div>'


def _finding_rows(findings: list[Finding], ledger: Ledger, status: StatusBook, scale: float, lang: str) -> str:
    rows = []
    max_spend = max((f.current_spend_micro_usd.value for f in findings if f.current_spend_micro_usd.known), default=1)
    max_addressable = max((f.addressable_micro_usd.value for f in findings if f.addressable_micro_usd.known), default=1)
    for finding in findings:
        label, basis = status.status(finding)
        bounds = _savings_bounds(finding, status)
        current = finding.current_spend_micro_usd.value if finding.current_spend_micro_usd.known else 0
        addressable = finding.addressable_micro_usd.value if finding.addressable_micro_usd.known else 0
        if bounds:
            after = max(0, current - int((bounds[0] + bounds[1]) / 2 * scale))
        else:
            after = current
        after_label = usd(after * scale) if current else "—"
        if bounds and label.endswith("SHIP"):
            savings = f"{usd(bounds[0] * scale)} – {usd(bounds[1] * scale)}"
        elif bounds:
            savings = f"Pending<br><span class='dim'>{usd(bounds[0] * scale)} est.</span>"
        else:
            savings = "Pending<br><span class='dim'>Gate 1 / Gate 2</span>"
        title = finding.title_zh if lang == "zh" else finding.title
        summary = finding.summary_zh if lang == "zh" else finding.summary
        tier_class = f"tier-{finding.ux_level.lower()}"
        status_class = "st-ship" if label.endswith("SHIP") else ("st-blocked" if "BLOCKED" in label else "st-pending")
        rows.append(
            f"""
            <tr>
              <td class="ref">{finding.id}</td>
              <td>
                <span class="chip {tier_class}">{finding.ux_level}</span>
                <span class="rule">{finding.rule_id}</span>
                <div class="basis">basis {basis}</div>
              </td>
              <td><span class="status {status_class}">{_esc(label)}</span>
                  <div class="dim">{_esc(finding.feature_key)}</div></td>
              <td class="cause">
                <div class="cause-title">{_esc(title)}</div>
                <div class="cause-body">{_esc(summary)}</div>
                <div class="bar-wrap">{_bar(addressable, max_addressable, '#f97316')}</div>
              </td>
              <td class="num">{usd(current * scale)}</td>
              <td class="num">{after_label}</td>
              <td class="num save">{savings}</td>
            </tr>"""
        )
    return "".join(rows)


def _replay_rows(replays: list[ReplayResult], lang: str) -> str:
    if not replays:
        return ""
    rows = []
    for replay in replays:
        for verdict in replay.verdicts:
            klass = {
                "COST_VERIFIED": "st-ship",
                "COST_REGRESSION": "st-blocked",
                "ZERO_IMPACT": "st-pending",
                "MODEL_MISMATCH": "st-blocked",
            }.get(verdict.verdict, "st-pending")
            rows.append(
                f"""
                <tr>
                  <td>{_esc(replay.feature)}</td>
                  <td>{_esc(verdict.variant)}</td>
                  <td><span class="status {klass}">{_esc(verdict.verdict)}</span></td>
                  <td class="num">{usd(verdict.daily_delta_micro_usd)}/day</td>
                  <td class="num">{usd(verdict.monthly_delta_micro_usd)}/mo</td>
                  <td class="dim">{_esc('; '.join(verdict.reasons))}</td>
                </tr>"""
            )
    return f"""
    <section class="page">
      <div class="page-head"><span>Gate 1 · Offline chronological replay</span><span class="badge">fiscalens replay</span></div>
      <h2>{'离线回放验证' if lang == 'zh' else 'Multi-day cache replay'}</h2>
      <p class="lede">
        {'按会话时间顺序重放日志，模拟前缀缓存、TTL、窗口裁剪与步数上限；不调用任何模型。' if lang == 'zh'
         else 'Sessions are replayed in chronological order against a simulated prefix cache. No model calls, no prompt text.'}
      </p>
      <table class="grid">
        <thead><tr><th>FEATURE</th><th>VARIANT</th><th>VERDICT</th><th>DAILY Δ</th><th>MONTHLY Δ</th><th>REASONS</th></tr></thead>
        <tbody>{''.join(rows)}</tbody>
      </table>
    </section>"""


def _bench_page(bench: BenchResult, lang: str) -> str:
    cases = []
    variants = [bench.baseline, *bench.candidates]
    case_ids = [outcome.case_id for outcome in bench.baseline.outcomes]
    for case_id in case_ids:
        cells = []
        for summary in variants:
            outcome = next((o for o in summary.outcomes if o.case_id == case_id), None)
            if outcome is None:
                cells.append('<td class="cell-na">—</td>')
            elif outcome.passed:
                cells.append('<td class="cell-pass">PASS</td>')
            elif outcome.critical:
                cells.append('<td class="cell-fail">REGR</td>')
            else:
                cells.append('<td class="cell-warn">FAIL</td>')
        critical = next((o.critical for o in bench.baseline.outcomes if o.case_id == case_id), False)
        cases.append(
            f"<tr><td class='case'>{_esc(case_id)}{' <span class=crit>critical</span>' if critical else ''}</td>{''.join(cells)}</tr>"
        )

    summary_rows = []
    for summary in variants:
        cost = usd(summary.cost_per_passed) if summary.cost_per_passed is not None else "—"
        summary_rows.append(
            f"""
            <tr>
              <td>{_esc(summary.name)}</td>
              <td class="num">{summary.passed}/{summary.total}</td>
              <td class="num">{summary.critical_passed}/{summary.critical_total}</td>
              <td class="num">{cost}</td>
              <td class="num">{summary.p95} ms</td>
            </tr>"""
        )
    verdict_rows = []
    for verdict in bench.verdicts:
        klass = {"IMPROVED": "st-ship", "REGRESSED": "st-blocked", "INCOMPLETE": "st-pending"}.get(
            verdict.verdict, "st-pending"
        )
        verdict_rows.append(
            f"<tr><td>{_esc(verdict.variant)}</td><td><span class='status {klass}'>{_esc(verdict.verdict)}</span></td>"
            f"<td class='dim'>{_esc('; '.join(verdict.reasons))}</td></tr>"
        )
    head = " · ".join(f"<th>{_esc(v.name)}</th>" for v in variants)
    return f"""
    <section class="page">
      <div class="page-head"><span>Gate 2 · Quality hard-veto verification</span><span class="badge">fiscalens bench</span></div>
      <h2>{_esc(bench.title or bench.feature)}</h2>
      <p class="lede">
        {'同一批业务用例上对比基线、推荐与已拒绝方案；critical 用例失败即硬性否决。' if lang == 'zh'
         else 'Baseline, recommended and rejected variants on the same business cases. Any failed critical case is a hard veto.'}
      </p>
      <table class="grid compact">
        <thead><tr><th>VARIANT</th><th>PASS</th><th>CRITICAL</th><th>$/PASSED</th><th>P95</th></tr></thead>
        <tbody>{''.join(summary_rows)}</tbody>
      </table>
      <h3>{'逐用例矩阵' if lang == 'zh' else 'Per-case matrix'}</h3>
      <table class="matrix">
        <thead><tr><th>CASE</th>{head}</tr></thead>
        <tbody>{''.join(cases)}</tbody>
      </table>
      <table class="grid compact">
        <thead><tr><th>VARIANT</th><th>VERDICT</th><th>REASONS</th></tr></thead>
        <tbody>{''.join(verdict_rows)}</tbody>
      </table>
    </section>"""


def render_html(
    ledger: Ledger,
    findings: list[Finding],
    trace_set: TraceSet,
    project_path: str,
    lang: str = "en",
    replays: list[ReplayResult] | None = None,
    benches: list[BenchResult] | None = None,
) -> str:
    replays = replays or []
    benches = benches or []
    status = StatusBook(findings, replays, benches, ledger.window_days)
    spend, ship_low, ship_high, pending = _summary_numbers(ledger, findings, status)
    scale = 14 / ledger.window_days if ledger.window_days else 1.0
    days_label = f"{ledger.window_days:.1f}D"
    generated = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    hit = ledger.eligible_cache_hit_rate.value if ledger.eligible_cache_hit_rate.known else None
    calls = ledger.overall.calls

    top = [f for f in findings if not f.rule_id.startswith(("L0-08", "L0-09"))][:7]
    chart = []
    max_spend = max((f.current_spend_micro_usd.value for f in top if f.current_spend_micro_usd.known), default=1)
    for finding in top:
        current = finding.current_spend_micro_usd.value if finding.current_spend_micro_usd.known else 0
        bounds = _savings_bounds(finding, status)
        saving = int((bounds[0] + bounds[1]) / 2) if bounds else 0
        after = max(0, current - saving)
        chart.append(
            f"""
            <div class="chart-row">
              <div class="chart-label"><span class="chip tier-{finding.ux_level.lower()}">{finding.ux_level}</span>
                {_esc((finding.title_zh if lang == 'zh' else finding.title))}</div>
              <div class="chart-bars">
                {_bar(current, max_spend, '#64748b')}
                {_bar(after, max_spend, '#34d399')}
              </div>
              <div class="chart-value">{usd(current * scale)} → {usd(after * scale)}</div>
            </div>"""
        )

    labels = {
        "en": {
            "title": "Optimization & Verification Summary",
            "window": "Window spend",
            "verified": "Verified savings",
            "pool": "Addressable pool",
            "cache": "Cache hit rate",
            "calls": "Calls in window",
            "table": "Findings — ordered L0 → L1 → L2",
            "ref": "REF", "tier": "UX TIER / STATUS", "scope": "ROOT CAUSE & VERIFIED DECISION",
            "spend": f"{days_label} SPEND", "after": "AFTER FIX", "savings": "SAVINGS",
            "note": "Ranking & accounting note",
        },
        "zh": {
            "title": "优化与验证摘要",
            "window": "窗口花费",
            "verified": "已证节省",
            "pool": "可优化池",
            "cache": "缓存命中率",
            "calls": "窗口调用数",
            "table": "发现项 —— 按 L0 → L1 → L2 排序",
            "ref": "编号", "tier": "风险层级 / 状态", "scope": "根因与验证结论",
            "spend": f"{days_label} 花费", "after": "修复后", "savings": "节省",
            "note": "排序与口径说明",
        },
    }[lang]

    note = (
        "严格按用户影响排序（L0 零影响 → L1 架构/延迟权衡 → L2 质量敏感）；"
        "E 精确算术，S 回放模拟，A 仅可优化池（未验证不计入节省），B 需 bench 验收。"
        if lang == "zh"
        else "Ordered strictly by user impact (L0 zero-impact → L1 architecture/latency → L2 quality-sensitive). "
        "E exact arithmetic, S replay-simulated, A addressable pool only, B bench-gated. "
        "Unverified pools are never reported as savings."
    )

    return f"""<!doctype html>
<html lang="{lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>fiscalens — {_esc(labels['title'])}</title>
<style>
  :root {{
    --bg: #0b0f14; --panel: #121821; --line: #1f2937; --ink: #e5e7eb; --dim: #94a3b8;
    --orange: #fb923c; --green: #34d399; --red: #f87171; --blue: #60a5fa;
  }}
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; background: #05080c; color: var(--ink);
    font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", sans-serif; }}
  .page {{ background: var(--panel); width: 210mm; min-height: 297mm; margin: 18px auto; padding: 18mm;
    box-shadow: 0 10px 40px rgba(0,0,0,.5); display: flex; flex-direction: column; gap: 14px; }}
  .page-head {{ display: flex; justify-content: space-between; align-items: center;
    font-size: 11px; letter-spacing: .08em; text-transform: uppercase; color: var(--dim);
    border-bottom: 1px solid var(--line); padding-bottom: 8px; }}
  .badge {{ border: 1px solid var(--orange); color: var(--orange); padding: 2px 8px; border-radius: 999px; }}
  h1 {{ font-size: 22px; margin: 4px 0 0; }}
  h2 {{ font-size: 17px; margin: 0; }}
  h3 {{ font-size: 13px; margin: 10px 0 0; color: var(--dim); font-weight: 600; text-transform: uppercase; letter-spacing: .06em; }}
  .lede {{ color: var(--dim); margin: 0; }}
  .cards {{ display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }}
  .card {{ border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; background: #0e141d; }}
  .card .k {{ font-size: 10px; letter-spacing: .08em; text-transform: uppercase; color: var(--dim); }}
  .card .v {{ font-size: 19px; font-weight: 650; margin-top: 4px; }}
  .card .s {{ font-size: 11px; color: var(--dim); }}
  .positive {{ color: var(--green); }}
  .chart {{ display: flex; flex-direction: column; gap: 7px; }}
  .chart-row {{ display: grid; grid-template-columns: 1fr 190px 150px; gap: 10px; align-items: center; }}
  .chart-label {{ font-size: 11.5px; display: flex; gap: 6px; align-items: center; }}
  .chart-bars {{ display: flex; flex-direction: column; gap: 3px; }}
  .bar {{ height: 7px; border-radius: 4px; }}
  .chart-value {{ font-size: 11px; color: var(--dim); text-align: right; font-variant-numeric: tabular-nums; }}
  table {{ width: 100%; border-collapse: collapse; font-size: 11.5px; }}
  th {{ text-align: left; color: var(--dim); font-weight: 600; font-size: 10px; letter-spacing: .06em;
    text-transform: uppercase; border-bottom: 1px solid var(--line); padding: 6px 6px; }}
  td {{ border-bottom: 1px solid #16202c; padding: 7px 6px; vertical-align: top; }}
  td.num {{ text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }}
  td.ref {{ color: var(--dim); width: 30px; }}
  .chip {{ display: inline-block; padding: 1px 6px; border-radius: 999px; font-size: 9.5px; font-weight: 700; }}
  .tier-l0 {{ background: rgba(52,211,153,.14); color: var(--green); border: 1px solid rgba(52,211,153,.4); }}
  .tier-l1 {{ background: rgba(96,165,250,.12); color: var(--blue); border: 1px solid rgba(96,165,250,.4); }}
  .tier-l2 {{ background: rgba(251,146,60,.12); color: var(--orange); border: 1px solid rgba(251,146,60,.4); }}
  .rule {{ font-size: 10px; color: var(--dim); margin-left: 4px; }}
  .basis {{ font-size: 9.5px; color: #64748b; }}
  .status {{ font-size: 9.5px; font-weight: 700; letter-spacing: .04em; padding: 2px 6px; border-radius: 4px; white-space: nowrap; }}
  .st-ship {{ background: rgba(52,211,153,.15); color: var(--green); }}
  .st-pending {{ background: rgba(148,163,184,.12); color: #cbd5e1; }}
  .st-blocked {{ background: rgba(248,113,113,.15); color: var(--red); }}
  .cause-title {{ font-weight: 650; }}
  .cause-body {{ color: var(--dim); margin-top: 2px; }}
  .bar-wrap {{ margin-top: 5px; }}
  .save {{ color: var(--green); }}
  .dim {{ color: var(--dim); font-size: 10.5px; }}
  .grid td.cell-pass {{ color: var(--green); font-weight: 700; }}
  .grid td.cell-fail {{ color: var(--red); font-weight: 700; }}
  .grid td.cell-warn {{ color: var(--orange); }}
  .grid td.cell-na {{ color: #475569; }}
  .crit {{ color: var(--orange); font-size: 9px; letter-spacing: .05em; }}
  .note {{ border: 1px solid var(--line); border-left: 3px solid var(--orange); border-radius: 8px;
    padding: 10px 12px; color: var(--dim); font-size: 10.5px; background: #0e141d; }}
  footer {{ margin-top: auto; color: #475569; font-size: 9.5px; display: flex; justify-content: space-between; }}
  @media print {{
    body {{ background: #fff; }}
    .page {{ margin: 0; box-shadow: none; background: #fff; color: #0b1220; page-break-after: always; }}
    .card, .note, table {{ background: #fff; }}
    th {{ color: #475569; }}
    td {{ border-color: #e5e7eb; }}
    .page-head {{ color: #64748b; }}
    .lede, .dim, .cause-body, .chart-value {{ color: #64748b; }}
  }}
</style>
</head>
<body>
  <section class="page">
    <div class="page-head"><span>Vector A4 · {_esc(labels['title'])} (Ranked L0 → L1 → L2)</span><span class="badge">fiscalens audit</span></div>
    <h1>{_esc(labels['title'])}</h1>
    <div class="cards">
      <div class="card"><div class="k">{_esc(labels['window'])}</div><div class="v">{usd(spend)}</div><div class="s">{calls:,} calls · {days_label}</div></div>
      <div class="card"><div class="k">{_esc(labels['verified'])}</div><div class="v positive">{usd(ship_low)} – {usd(ship_high)}</div><div class="s">Gate 1/Gate 2 cleared</div></div>
      <div class="card"><div class="k">{_esc(labels['pool'])}</div><div class="v">{usd(pending)}</div><div class="s">unverified, not counted</div></div>
      <div class="card"><div class="k">{_esc(labels['cache'])}</div><div class="v">{'—' if hit is None else f'{hit:.0%}'}</div><div class="s">{ledger.health.non_cash_subscription_calls} subscription calls excluded</div></div>
    </div>
    <h3>{'Verify cost reductions — current spend vs after fix' if lang == 'en' else '收益概览 —— 当前花费与修复后'}</h3>
    <div class="chart">{''.join(chart) or '<div class="dim">No findings.</div>'}</div>
    <div class="legend dim">◼ current &nbsp; ◼ after fix (midpoint of verified range)</div>
    <h3>{_esc(labels['table'])}</h3>
    <table class="grid">
      <thead><tr><th>{_esc(labels['ref'])}</th><th>{_esc(labels['tier'])}</th><th>SCOPE</th><th>{_esc(labels['scope'])}</th>
      <th>{_esc(labels['spend'])}</th><th>{_esc(labels['after'])}</th><th>{_esc(labels['savings'])}</th></tr></thead>
      <tbody>{_finding_rows(findings, ledger, status, scale, lang)}</tbody>
    </table>
    <div class="note"><strong>{_esc(labels['note'])}.</strong> {_esc(note)}</div>
    <footer><span>Generated {generated} · window {ledger.window_days:.2f}d · models priced from the local catalog</span><span>fiscalens · local only</span></footer>
  </section>
  {_replay_rows(replays, lang)}
  {''.join(_bench_page(bench, lang) for bench in benches)}
</body>
</html>"""


def render_markdown(
    ledger: Ledger,
    findings: list[Finding],
    replays: list[ReplayResult] | None = None,
    benches: list[BenchResult] | None = None,
    lang: str = "en",
) -> str:
    status = StatusBook(findings, replays or [], benches or [], ledger.window_days)
    spend, low, high, pool = _summary_numbers(ledger, findings, status)
    lines = [
        "# fiscalens audit" if lang == "en" else "# fiscalens 审计",
        "",
        f"- Window: {ledger.window_days:.2f}d · {ledger.overall.calls:,} calls",
        f"- Spend: {usd(spend)}",
        f"- Verified savings: {usd(low)} – {usd(high)}",
        f"- Addressable (unverified): {usd(pool)}",
        "",
        "| # | Tier | Rule | Status | Finding | Addressable |",
        "|---|---|---|---|---|---|",
    ]
    for finding in findings:
        label, _ = status.status(finding)
        title = finding.title_zh if lang == "zh" else finding.title
        addressable = usd(finding.addressable_micro_usd.value) if finding.addressable_micro_usd.known else "—"
        lines.append(
            f"| {finding.id} | {finding.ux_level} | {finding.rule_id} | {label} | {title} | {addressable} |"
        )
    for replay in replays or []:
        lines += ["", f"## Replay · {replay.feature}"]
        for verdict in replay.verdicts:
            lines.append(f"- {verdict.variant}: **{verdict.verdict}** ({usd(verdict.monthly_delta_micro_usd)}/mo)")
    for bench in benches or []:
        lines += ["", f"## Bench · {bench.feature}"]
        for verdict in bench.verdicts:
            lines.append(f"- {verdict.variant}: **{verdict.verdict}** — {'; '.join(verdict.reasons)}")
    return "\n".join(lines) + "\n"


def render_terminal(
    ledger: Ledger,
    findings: list[Finding],
    replays: list[ReplayResult] | None = None,
    benches: list[BenchResult] | None = None,
    lang: str = "en",
) -> str:
    status = StatusBook(findings, replays or [], benches or [], ledger.window_days)
    spend, low, high, pool = _summary_numbers(ledger, findings, status)
    out = [
        "",
        f"fiscalens · {ledger.window_days:.1f}d · {ledger.overall.calls:,} calls · {usd(spend)} spend · 100% local",
        "",
    ]
    for finding in findings:
        label, basis = status.status(finding)
        title = finding.title_zh if lang == "zh" else finding.title
        addressable = usd(finding.addressable_micro_usd.value) if finding.addressable_micro_usd.known else "—"
        out.append(f"  {finding.id:>2} [{finding.ux_level}-{basis}] {finding.rule_id}  {title}")
        out.append(f"      {label} · addressable {addressable} · {finding.feature_key}")
    out.append("")
    out.append(f"  Verified savings: {usd(low)} – {usd(high)}    Addressable pool: {usd(pool)}")
    return "\n".join(out)


def write_report(content: str, path: str | Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def write_json(payload: dict, path: str | Path) -> Path:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return path
