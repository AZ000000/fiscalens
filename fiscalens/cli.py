"""Command line interface.

    fiscalens audit . --traces traces.jsonl [--replay] [--bench bench.json]
    fiscalens replay --traces traces.jsonl --feature support.copilot
    fiscalens bench --config bench.json
    fiscalens compare --traces prod.csv --split-at 2026-12-27T12:00:00Z
    fiscalens check . --base origin/main
    fiscalens rules
    fiscalens demo

Everything except a bench adapter command runs locally with zero LLM calls.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

from . import __version__
from .bench import run_bench
from .check import check_code
from .compare import compare, split_traces
from .demo import write_fixtures
from .ledger import build_ledger
from .pricing import PriceCatalog
from .replay import default_policies, replay
from .report import render_html, render_markdown, render_terminal, usd, write_json, write_report
from .rules import detect_rules, rank_findings
from .traces import load_many
from .types import TraceSet

PROJECT_DIR = ".fiscalens"


def _timestamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")


def _project_root(path: str | None) -> Path:
    return Path(path or ".").resolve()


def _ensure_workspace(root: Path) -> Path:
    directory = root / PROJECT_DIR
    directory.mkdir(parents=True, exist_ok=True)
    gitignore = directory / ".gitignore"
    if not gitignore.exists():
        gitignore.write_text("*\n!.gitignore\n", encoding="utf-8")
    (directory / "reports").mkdir(exist_ok=True)
    return directory


def _load_traces(args) -> TraceSet | None:
    if not args.traces:
        return None
    paths = [p for item in args.traces for p in item.split(",") if p]
    return load_many([str(Path(p).resolve()) for p in paths])


def _collect(root: Path, trace_set: TraceSet, catalog: PriceCatalog, replay_cfg: dict | None, bench_cfg: Path | None):
    ledger = build_ledger(trace_set.events, catalog, trace_set.window_days)
    tools = trace_set.tool_events
    findings = rank_findings(detect_rules(ledger, catalog, tools))

    replays = []
    if replay_cfg is not None:
        replays.append(
            replay(
                trace_set,
                catalog,
                default_policies(),
                feature=replay_cfg.get("feature"),
                default_ttl=replay_cfg.get("defaultCacheTtl", "5m"),
                max_fit_error_pct=float(replay_cfg.get("maxFitErrorPct", 0.15)),
                min_savings_pct=float(replay_cfg.get("minSavingsPct", 0.03)),
                min_daily_savings_usd=float(replay_cfg.get("minDailySavingsUsd", 0.5)),
            )
        )

    benches = []
    if bench_cfg is not None:
        bench_path = Path(bench_cfg).resolve()
        payload = json.loads(bench_path.read_text(encoding="utf-8"))
        benches.append(run_bench(payload, bench_path.parent))
        for bench in benches:
            for finding in findings:
                if bench.target_root_key == finding.root_key:
                    finding.verified = any(v.verdict == "IMPROVED" for v in bench.verdicts)
    return ledger, findings, replays, benches


def cmd_audit(args) -> int:
    root = _project_root(args.path)
    catalog = PriceCatalog.load(args.price_catalog)
    trace_set = _load_traces(args)
    if trace_set is None:
        search = sorted((root / PROJECT_DIR / "traces").glob("*.jsonl"))
        if not search:
            print("fiscalens: no traces. Pass --traces <file.csv|jsonl> or run `fiscalens demo`.", file=sys.stderr)
            return 2
        trace_set = load_many(search)

    replay_cfg = {"feature": args.feature} if args.replay else None
    benchmark = Path(args.bench).resolve() if args.bench else None
    ledger, findings, replays, benches = _collect(root, trace_set, catalog, replay_cfg, benchmark)

    if args.format == "json":
        payload = {
            "schemaVersion": "fiscalens.audit.v1",
            "projectPath": str(root),
            "windowDays": round(ledger.window_days, 3),
            "ledger": ledger.to_dict(),
            "findings": [finding.to_dict() for finding in findings],
            "replays": [r.to_dict() for r in replays],
            "benches": [b.to_dict() for b in benches],
        }
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0

    if args.format == "markdown":
        print(render_markdown(ledger, findings, replays, benches, args.lang))
        return 0

    directory = _ensure_workspace(root)
    out = Path(args.out) if args.out else directory / "reports" / f"audit-{_timestamp()}.html"
    content = render_html(ledger, findings, trace_set, str(root), args.lang, replays, benches)
    write_report(content, out)

    print(render_terminal(ledger, findings, replays, benches, args.lang))
    print(f"\n  Report: {out}")
    json_path = out.with_suffix(".json")
    write_json(
        {
            "schemaVersion": "fiscalens.audit.v1",
            "windowDays": round(ledger.window_days, 3),
            "ledger": ledger.to_dict(),
            "findings": [f.to_dict() for f in findings],
            "replays": [r.to_dict() for r in replays],
            "benches": [b.to_dict() for b in benches],
        },
        json_path,
    )
    print(f"  JSON:   {json_path}")
    return 0


def cmd_replay(args) -> int:
    root = _project_root(args.path)
    catalog = PriceCatalog.load(args.price_catalog)
    trace_set = _load_traces(args)
    if trace_set is None:
        print("fiscalens: replay needs --traces", file=sys.stderr)
        return 2
    result = replay(
        trace_set,
        catalog,
        default_policies(),
        feature=args.feature,
        default_ttl=args.ttl,
        max_fit_error_pct=args.max_fit_error,
        min_savings_pct=args.min_savings_pct,
    )
    payload = result.to_dict()
    if args.format == "json":
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0
    print(f"\nfiscalens replay · {result.feature} · {result.events:,} events · {result.sessions:,} sessions")
    if result.baseline_fit_error_pct is not None:
        print(f"  baseline fit error: {result.baseline_fit_error_pct:.1%}")
    for verdict in result.verdicts:
        print(f"  {verdict.variant:<28} {verdict.verdict:<16} {usd(verdict.daily_delta_micro_usd)}/day  {usd(verdict.monthly_delta_micro_usd)}/mo")
    out = Path(args.out) if args.out else _ensure_workspace(root) / "replays" / f"replay-{_timestamp()}.json"
    write_json(payload, out)
    print(f"\n  Saved: {out}")
    return 0


def cmd_bench(args) -> int:
    root = _project_root(args.path)
    config_path = Path(args.config).resolve()
    payload = json.loads(config_path.read_text(encoding="utf-8"))
    result = run_bench(payload, config_path.parent, timeout=args.timeout)
    if args.format == "json":
        print(json.dumps(result.to_dict(), ensure_ascii=False, indent=2))
    else:
        print(
            f"\nfiscalens bench · {result.feature} · budget ${result.budget_usd:.2f} · spend {usd(result.spend_micro_usd)}"
            + ("  (budget tripped)" if result.budget_tripped else "")
        )
        for summary in [result.baseline, *result.candidates]:
            cost = usd(summary.cost_per_passed) if summary.cost_per_passed is not None else "—"
            print(
                f"  {summary.name:<26} pass {summary.passed}/{summary.total}  "
                f"critical {summary.critical_passed}/{summary.critical_total}  $/pass {cost}"
            )
        for verdict in result.verdicts:
            print(f"  → {verdict.variant}: {verdict.verdict} — {'; '.join(verdict.reasons)}")
    out = Path(args.out) if args.out else _ensure_workspace(root) / "runs" / f"bench-{_timestamp()}.json"
    write_json(result.to_dict(), out)
    print(f"\n  Saved: {out}")
    blocked = any(v.verdict in ("REGRESSED", "INCOMPLETE") for v in result.verdicts)
    return 1 if blocked and args.fail_on_regression else 0


def cmd_compare(args) -> int:
    catalog = PriceCatalog.load(args.price_catalog)
    trace_set = _load_traces(args)
    if trace_set is None:
        print("fiscalens: compare needs --traces", file=sys.stderr)
        return 2
    split_at = args.split_at
    if split_at:
        text = split_at.replace("Z", "+00:00")
        split_ms = int(datetime.fromisoformat(text).timestamp() * 1000)
        before, after, before_days, after_days = split_traces(trace_set, split_ms)
    else:
        midpoint = ((trace_set.window_start_ms or 0) + (trace_set.window_end_ms or 0)) // 2
        before, after, before_days, after_days = split_traces(trace_set, midpoint)
    result = compare(
        before, after, catalog, before_days, after_days, expected_delta_pct=args.expected_delta_pct
    )
    payload = result.to_dict()
    if args.format == "json":
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 0
    print(f"\nfiscalens compare · {result.verdict} · flags: {', '.join(result.flags) or 'none'}")
    print(
        f"  $/1k calls: {usd(result.before.cost_per_1k_calls_micro_usd)} → "
        f"{usd(result.after.cost_per_1k_calls_micro_usd)}  ({result.effective_unit_cost_delta_pct:+.1%})"
    )
    print(f"  cache hit: {result.before.cache_hit_rate:.1%} → {result.after.cache_hit_rate:.1%}")
    print(f"  steps/run: {result.before.avg_steps_per_run:.2f} → {result.after.avg_steps_per_run:.2f}")
    print(f"  error rate: {result.before.error_rate:.2%} → {result.after.error_rate:.2%}")
    print(f"  projected 30d delta: {usd(result.annualized_delta_micro_usd)}")
    out = Path(args.out) if args.out else _ensure_workspace(Path(args.path or ".")) / "reports" / f"compare-{_timestamp()}.json"
    write_json(payload, out)
    print(f"\n  Saved: {out}")
    return 0


def cmd_check(args) -> int:
    root = _project_root(args.path)
    catalog = PriceCatalog.load(args.price_catalog)
    result = check_code(root, args.base, catalog)
    if args.format == "markdown":
        print(f"## fiscalens check · {result.verdict}\n")
        print(f"Base: `{result.base_ref}` · changed files: {len(result.changed_files)}")
        if result.regressions:
            print("\n| Rule | File | Line | Finding |")
            print("|---|---|---|---|")
            for finding in result.regressions:
                print(f"| {finding.rule_id} | {finding.file} | {finding.line} | {finding.title} |")
        if result.model_shifts:
            print("\n| File | Before | After | Direction |")
            print("|---|---|---|---|")
            for shift in result.model_shifts:
                print(f"| {shift.file} | {shift.before} | {shift.after} | {shift.direction} |")
        print(f"\n{'PASS' if result.verdict == 'PASS' else 'FAIL'}: {'; '.join(result.reasons)}")
    else:
        print(f"\nfiscalens check · {result.verdict} · base {result.base_ref}")
        print(f"  changed code files: {len(result.changed_files)}")
        for finding in result.regressions:
            print(f"  + {finding.rule_id} {finding.file}:{finding.line} {finding.title}")
        for finding in result.resolved:
            print(f"  - {finding.rule_id} {finding.file}:{finding.line} resolved")
        for shift in result.model_shifts:
            print(f"  ~ model {shift.before} → {shift.after} ({shift.direction})")
        print(f"  {'; '.join(result.reasons)}")
    return 1 if result.verdict == "REGRESSION" else 0


def cmd_rules(args) -> int:
    catalog = PriceCatalog.load(args.price_catalog)
    rows = [
        ("L0", "L0-01", "D1_CACHE", "Cache read collapses mid-run", "E"),
        ("L0", "L0-02", "D1_CACHE", "Long-window cache misses (5m TTL)", "S"),
        ("L0", "L0-03", "D1_CACHE", "Cache writes never get read", "E"),
        ("L0", "L0-04", "D3_TOOLS_PROMPTS", "Oversized tool output re-enters context", "E"),
        ("L0", "L0-05", "D5_RETRIES_BATCHING", "Terminal 4xx retried", "E"),
        ("L0", "L0-06", "D5_RETRIES_BATCHING", "Tool error storms", "A"),
        ("L0", "L0-07", "D6_CLIFFS_TIERS", "Long-context cliff crossings", "E"),
        ("L0", "L0-08", "D7_OBSERVABILITY", "Duplicate telemetry rows", "E"),
        ("L0", "L0-09", "D7_OBSERVABILITY", "Telemetry attribution gaps", "A"),
        ("L1", "L1-01", "D2_LOOPS_CONTEXT", "Run step explosion", "S"),
        ("L1", "L1-02", "D3_TOOLS_PROMPTS", "Identical tool calls repeated", "E"),
        ("L2", "L2-01", "D4_MODEL_REASONING", "Flagship model on light traffic", "B"),
        ("L2", "L2-02", "D4_MODEL_REASONING", "Reasoning tokens dominate output cost", "S"),
        ("L2", "L2-03", "D2_LOOPS_CONTEXT", "History bloat beyond 4× first turn", "S"),
    ]
    print(f"\nfiscalens rules · price catalog {catalog.catalog_version}\n")
    print("  TIER  RULE    AREA                 EVIDENCE  TITLE")
    for tier, rule, area, title, evidence in rows:
        print(f"  {tier:<5} {rule:<7} {area:<20} {evidence:<9} {title}")
    print("\n  E exact arithmetic · S replay-simulated · A addressable pool only · B bench-gated\n")
    return 0


def cmd_demo(args) -> int:
    root = _project_root(args.path)
    catalog = PriceCatalog.load(args.price_catalog)
    workspace = _ensure_workspace(root)
    fixtures = write_fixtures(workspace / "traces", catalog)
    print(f"fiscalens demo · fixtures written to {workspace / 'traces'}")
    print(f"  traces: {fixtures['traces']}")
    print(f"  tools:  {fixtures['tools']}")
    print(f"  bench:  {fixtures['bench']}")

    trace_set = load_many([fixtures["traces"], fixtures["tools"]])
    ledger, findings, replays, benches = _collect(root, trace_set, catalog, {"feature": None}, fixtures["bench"])
    out = workspace / "reports" / f"audit-{_timestamp()}.html"
    write_report(render_html(ledger, findings, trace_set, str(root), args.lang, replays, benches), out)
    print(render_terminal(ledger, findings, replays, benches, args.lang))
    print(f"\n  Report: {out}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="fiscalens", description="Find LLM cost waste. Prove the savings. Keep answer quality.")
    parser.add_argument("--version", action="version", version=f"fiscalens {__version__}")
    sub = parser.add_subparsers(dest="command")

    def common(p):
        p.add_argument("path", nargs="?", default=".", help="project directory")
        p.add_argument("--price-catalog", default=None, help="override price catalog JSON")
        p.add_argument("--lang", choices=["en", "zh"], default="en")

    audit = sub.add_parser("audit", help="code + log audit with report")
    common(audit)
    audit.add_argument("--traces", nargs="*", help="CSV/JSONL trace files (comma separated also works)")
    audit.add_argument("--replay", action="store_true", help="run Gate 1 offline cache replay")
    audit.add_argument("--feature", default=None, help="restrict replay to one feature")
    audit.add_argument("--bench", default=None, help="Gate 2 bench config JSON")
    audit.add_argument("--out", default=None, help="output report path")
    audit.add_argument("--format", choices=["html", "markdown", "json"], default="html")
    audit.set_defaults(func=cmd_audit)

    replay_cmd = sub.add_parser("replay", help="offline chronological cache replay")
    common(replay_cmd)
    replay_cmd.add_argument("--traces", nargs="*", required=True)
    replay_cmd.add_argument("--feature", default=None)
    replay_cmd.add_argument("--ttl", choices=["5m", "1h"], default="5m")
    replay_cmd.add_argument("--max-fit-error", type=float, default=0.15)
    replay_cmd.add_argument("--min-savings-pct", type=float, default=0.03)
    replay_cmd.add_argument("--out", default=None)
    replay_cmd.add_argument("--format", choices=["text", "json"], default="text")
    replay_cmd.set_defaults(func=cmd_replay)

    bench_cmd = sub.add_parser("bench", help="quality hard-veto benchmark")
    common(bench_cmd)
    bench_cmd.add_argument("--config", required=True)
    bench_cmd.add_argument("--timeout", type=int, default=30)
    bench_cmd.add_argument("--out", default=None)
    bench_cmd.add_argument("--format", choices=["text", "json"], default="text")
    bench_cmd.add_argument("--fail-on-regression", action="store_true")
    bench_cmd.set_defaults(func=cmd_bench)

    compare_cmd = sub.add_parser("compare", help="post-deploy bill comparison")
    common(compare_cmd)
    compare_cmd.add_argument("--traces", nargs="*", required=True)
    compare_cmd.add_argument("--split-at", default=None, help="ISO timestamp of deploy")
    compare_cmd.add_argument("--expected-delta-pct", type=float, default=None)
    compare_cmd.add_argument("--out", default=None)
    compare_cmd.add_argument("--format", choices=["text", "json"], default="text")
    compare_cmd.set_defaults(func=cmd_compare)

    check_cmd = sub.add_parser("check", help="pre-merge static cost guard")
    common(check_cmd)
    check_cmd.add_argument("--base", default="origin/main")
    check_cmd.add_argument("--fail-on", choices=["any", "high"], default="high")
    check_cmd.add_argument("--format", choices=["text", "markdown"], default="text")
    check_cmd.set_defaults(func=cmd_check)

    rules_cmd = sub.add_parser("rules", help="list built-in rules")
    rules_cmd.add_argument("--price-catalog", default=None)
    rules_cmd.set_defaults(func=cmd_rules, lang="en")

    demo_cmd = sub.add_parser("demo", help="run the full pipeline on synthetic data")
    common(demo_cmd)
    demo_cmd.set_defaults(func=cmd_demo)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if not getattr(args, "command", None):
        parser.print_help()
        return 0
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
