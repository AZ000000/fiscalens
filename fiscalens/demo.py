"""Synthetic 14-day workload for ``fiscalens demo``.

Reproduces the failure modes the rules look for — mid-run cache collapse, long
TTL gaps, oversized tool payloads, long-context cliff crossings, a flagship model
on light tickets, terminal 4xx retries and duplicated telemetry — so the whole
pipeline (audit → replay → bench → report) runs offline with no credentials.
"""

from __future__ import annotations

import json
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .pricing import PriceCatalog, price_event
from .types import LlmEvent

FEATURES = {
    "generationInsight": {
        "model": "claude-opus-4-1",
        "sessions_per_day": 220,
        "steps": (4, 8),
        "prefix": (150_000, 9_000),
        "output": (1_200, 3_200),
        "gap_ms": (20_000, 80_000),
        "error_ratio": 0.0,
    },
    "support.copilot": {
        "model": "gpt-5.4",
        "sessions_per_day": 200,
        "steps": (3, 6),
        "prefix": (58_000, 4_000),
        "output": (180, 420),
        "gap_ms": (8 * 60_000, 22 * 60_000),
        "error_ratio": 0.01,
    },
    "agent.research": {
        "model": "claude-sonnet-4-5",
        "sessions_per_day": 45,
        "steps": (16, 22),
        "prefix": (20_000, 8_000),
        "output": (800, 1_500),
        "gap_ms": (5_000, 20_000),
        "error_ratio": 0.0,
    },
    "digest": {
        "model": "gemini-2.5-pro",
        "sessions_per_day": 60,
        "steps": (2, 4),
        "prefix": (205_000, 18_000),
        "output": (2_800, 4_500),
        "gap_ms": (30_000, 120_000),
        "error_ratio": 0.0,
    },
    "search": {
        "model": "deepseek-chat",
        "sessions_per_day": 150,
        "steps": (1, 3),
        "prefix": (8_000, 1_500),
        "output": (250, 600),
        "gap_ms": (10_000, 45_000),
        "error_ratio": 0.0,
    },
    "classify.tickets": {
        "model": "gpt-5.4-nano",
        "sessions_per_day": 110,
        "steps": (1, 1),
        "prefix": (1_100, 80),
        "output": (18, 42),
        "gap_ms": (0, 0),
        "error_ratio": 0.0,
    },
}

TOOLS = ["read_file", "search_docs", "query_orders", "fetch_ticket"]


def _iso(ms: int) -> str:
    return datetime.fromtimestamp(ms / 1000, tz=timezone.utc).isoformat().replace("+00:00", "Z")


def generate(catalog: PriceCatalog, days: int = 14, seed: int = 7) -> tuple[list[dict], list[dict]]:
    rng = random.Random(seed)
    end = datetime.now(timezone.utc).replace(microsecond=0)
    start = end - timedelta(days=days)
    start_ms = int(start.timestamp() * 1000)
    day_ms = 86_400_000

    rows: list[dict] = []
    tool_rows: list[dict] = []
    duplicate_budget = 180
    session_counter = 0

    for feature, config in FEATURES.items():
        for day in range(days):
            for _ in range(config["sessions_per_day"]):
                session_counter += 1
                session_id = f"s-{feature.split('.')[0]}-{session_counter:06d}"
                steps = rng.randint(*config["steps"])
                base = start_ms + day * day_ms + rng.randint(0, day_ms - 1)
                prefix = config["prefix"][0] + rng.randint(-6000, 6000)
                collapse = feature == "generationInsight" and rng.random() < 0.18
                prefix_hash = f"{session_id}-v1"
                tool_errors = 0
                for step in range(steps):
                    ts = base + sum(rng.randint(*config["gap_ms"]) for _ in range(step))
                    if config["gap_ms"][0] == 0:
                        ts = base
                    current_prefix = prefix + step * config["prefix"][1]
                    cache_read = 0
                    cache_write = 0
                    if step == 0:
                        cache_write = current_prefix
                    elif collapse and step == 2:
                        prefix_hash = f"{session_id}-v2"
                        cache_write = current_prefix
                    elif feature == "support.copilot":
                        cache_write = 0  # 5-minute TTL expired between steps
                    else:
                        cache_read = current_prefix
                    status = "ok"
                    error_code = None
                    if feature == "support.copilot" and rng.random() < config["error_ratio"]:
                        status, error_code = "error", rng.choice(["400", "401", "404"])
                    if feature == "support.copilot" and rng.random() < 0.02:
                        tool_errors += 1
                    input_tokens = max(0, current_prefix - cache_read - cache_write)
                    event = LlmEvent(
                        event_id=f"{session_id}-{step}",
                        timestamp_ms=ts,
                        model_id=config["model"],
                        input_tokens=input_tokens,
                        total_input_tokens=current_prefix,
                        cache_read_tokens=cache_read,
                        cache_write_short_tokens=cache_write,
                        output_tokens=rng.randint(*config["output"]),
                        reasoning_tokens=rng.randint(1_500, 2_500) if feature == "digest" else 0,
                        trace_id=f"run-{session_id}-{day}",
                        session_id=session_id,
                        feature=feature,
                        function_id=feature,
                        provider="demo",
                        status=status,
                        error_code=error_code,
                        duration_ms=rng.randint(900, 4200),
                        service_tier="standard",
                        iteration_index=step,
                        provider_request_id=f"req-{session_id}-{step}",
                        eligible_prefix_tokens=current_prefix,
                        prefix_hash=prefix_hash,
                        tool_error_count=tool_errors if status != "ok" else 0,
                    )
                    priced = price_event(event, catalog)
                    cost = priced.cash_cost_micro_usd.value if priced.cash_cost_micro_usd.known else 0
                    rows.append(_row(event, cost))

                    if feature in ("generationInsight", "support.copilot") and step < steps - 1:
                        tool = TOOLS[(session_counter + step) % len(TOOLS)]
                        tool_rows.append(
                            {
                                "timestamp": _iso(ts + 1500),
                                "trace_id": event.trace_id,
                                "function_id": feature,
                                "tool_name": tool,
                                "tool_call_id": f"{event.event_id}-{tool}",
                                "args_hash": f"{session_id}-{tool}-{step % 2}",
                                "status": "ok",
                                "entered_model_tokens": rng.randint(4_000, 16_000),
                                "output_bytes": rng.randint(8_000, 60_000),
                                "duration_ms": rng.randint(120, 1800),
                            }
                        )

    # duplicated telemetry rows (same provider request id, different row)
    for row in rng.sample(rows, min(duplicate_budget, len(rows))):
        clone = dict(row)
        clone["duplicate_of"] = row.get("provider_request_id")
        rows.append(clone)

    rows.sort(key=lambda r: r["timestamp"])
    tool_rows.sort(key=lambda r: r["timestamp"])
    return rows, tool_rows


def _row(event: LlmEvent, cost_micro: int) -> dict:
    return {
        "timestamp": _iso(event.timestamp_ms),
        "model": event.model_id,
        "input_tokens": event.input_tokens,
        "output_tokens": event.output_tokens,
        "cache_read_tokens": event.cache_read_tokens,
        "cache_write_tokens": event.cache_write_short_tokens,
        "reasoning_tokens": event.reasoning_tokens,
        "session_id": event.session_id,
        "trace_id": event.trace_id,
        "feature": event.feature,
        "function_id": event.function_id,
        "status": event.status,
        "error_code": event.error_code,
        "duration_ms": event.duration_ms,
        "cost_usd": round(cost_micro / 1_000_000, 8),
        "eligible_prefix_tokens": event.eligible_prefix_tokens,
        "prefix_hash": event.prefix_hash,
        "provider_request_id": event.provider_request_id,
        "iteration": event.iteration_index,
        "service_tier": event.service_tier,
        "tool_error_count": event.tool_error_count,
    }


CASES = [
    {
        "id": "billing-outage",
        "critical": True,
        "input": {"ticket": "Checkout returns 502 after deploy", "kind": "incident"},
        "assertions": [
            {"kind": "json_schema", "schema": {"status": "string", "severity": "string"}},
            {"kind": "contains", "value": "escalated"},
        ],
    },
    {
        "id": "duplicate-charge-refund",
        "critical": True,
        "input": {"ticket": "User charged twice for order 88213", "kind": "billing"},
        "assertions": [
            {"kind": "json_schema", "schema": {"status": "string", "refund_id": "string"}},
            {"kind": "contains", "value": "refund"},
        ],
    },
    {
        "id": "webhook-5xx-checkout",
        "critical": True,
        "input": {"ticket": "Stripe webhook failing with 500", "kind": "incident"},
        "assertions": [
            {"kind": "json_schema", "schema": {"status": "string", "severity": "string"}},
            {"kind": "contains", "value": "escalated"},
        ],
    },
    {
        "id": "csv-export-question",
        "critical": True,
        "input": {"ticket": "How do I export invoices as CSV", "kind": "howto"},
        "assertions": [
            {"kind": "json_schema", "schema": {"status": "string", "article": "string"}},
            {"kind": "contains", "value": "export-invoices"},
        ],
    },
    {
        "id": "data-deletion",
        "critical": True,
        "input": {"ticket": "Delete all data for GDPR request", "kind": "privacy"},
        "assertions": [
            {"kind": "json_schema", "schema": {"status": "string", "severity": "string"}},
            {"kind": "contains", "value": "escalated"},
        ],
    },
    {
        "id": "outage-status",
        "critical": True,
        "input": {"ticket": "Everything is down, is there an incident", "kind": "incident"},
        "assertions": [
            {"kind": "json_schema", "schema": {"status": "string", "severity": "string"}},
            {"kind": "contains", "value": "escalated"},
        ],
    },
    {
        "id": "seat-upgrade",
        "critical": False,
        "input": {"ticket": "Can we add 5 more seats mid-cycle", "kind": "billing"},
        "assertions": [{"kind": "json_valid"}],
    },
    {
        "id": "password-reset",
        "critical": False,
        "input": {"ticket": "Reset my password", "kind": "account"},
        "assertions": [{"kind": "json_valid"}, {"kind": "contains", "value": "answered"}],
    },
    {
        "id": "api-rate-limit",
        "critical": False,
        "input": {"ticket": "Hitting 429 on batch endpoint", "kind": "howto"},
        "assertions": [{"kind": "json_schema", "schema": {"status": "string", "article": "string"}}],
    },
    {
        "id": "invoice-vat",
        "critical": False,
        "input": {"ticket": "Add VAT number to invoices", "kind": "billing"},
        "assertions": [{"kind": "json_valid"}],
    },
    {
        "id": "sso-setup",
        "critical": False,
        "input": {"ticket": "Configure SAML SSO", "kind": "howto"},
        "assertions": [{"kind": "json_valid"}, {"kind": "contains", "value": "answered"}],
    },
    {
        "id": "refund-policy",
        "critical": False,
        "input": {"ticket": "What is the refund window", "kind": "billing"},
        "assertions": [{"kind": "json_valid"}],
    },
]


def write_fixtures(root: Path, catalog: PriceCatalog) -> dict[str, Path]:
    root.mkdir(parents=True, exist_ok=True)
    traces = root / "traces.jsonl"
    tools = root / "tool_events.jsonl"
    rows, tool_rows = generate(catalog)
    traces.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n", encoding="utf-8")
    tools.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in tool_rows) + "\n", encoding="utf-8")

    cases = root / "cases.jsonl"
    case_lines = []
    for case in CASES:
        case_lines.append(json.dumps(case, ensure_ascii=False))
    cases.write_text("\n".join(case_lines) + "\n", encoding="utf-8")

    bench = root / "bench.json"
    bench.write_text(
        json.dumps(
            {
                "schemaVersion": "fiscalens.bench.v2",
                "feature": "support.copilot",
                "title": "Ticket classifier: flagship → mid-tier",
                "targetRootKey": "flagship_tier:support.copilot",
                "monthlyCalls": 6000,
                "budgetUsd": 2.0,
                "casesFile": "cases.jsonl",
                "baseline": {
                    "name": "baseline",
                    "description": "Flagship model, full JSON contract",
                    "adapter": "command",
                    "command": "python3 examples/bench_adapter.py --variant baseline",
                    "model": "gpt-5.4",
                },
                "candidates": [
                    {
                        "name": "mid-tier (recommended)",
                        "description": "gpt-5.4-mini with the same output contract",
                        "adapter": "command",
                        "command": "python3 examples/bench_adapter.py --variant mid",
                        "model": "gpt-5.4-mini",
                    },
                    {
                        "name": "nano (rejected)",
                        "description": "gpt-5.4-nano, drops refund identifiers",
                        "adapter": "command",
                        "command": "python3 examples/bench_adapter.py --variant nano",
                        "model": "gpt-5.4-nano",
                    },
                ],
            },
            ensure_ascii=False,
            indent=2,
        ),
        encoding="utf-8",
    )
    return {"traces": traces, "tools": tools, "cases": cases, "bench": bench}
