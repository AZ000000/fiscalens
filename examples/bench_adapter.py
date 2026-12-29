"""Deterministic stand-in for a ticket-classifier model call.

The bench harness pipes one case as JSON on stdin and expects JSON on stdout.
Three variants are provided so the quality gate has something real to veto:
baseline (flagship, full contract), mid (cheaper, same contract), nano (cheapest,
drops identifiers and severity). No network, no API key.
"""

from __future__ import annotations

import argparse
import json
import sys

COSTS = {"baseline": 0.046, "mid": 0.014, "nano": 0.003}
TOKENS = {
    "baseline": {"input": 1820, "output": 210},
    "mid": {"input": 1820, "output": 198},
    "nano": {"input": 1820, "output": 64},
}


def classify(ticket: str, kind: str) -> dict:
    if kind in ("incident", "privacy"):
        return {"status": "escalated", "severity": "high"}
    if kind == "billing":
        if "twice" in ticket or "refund" in ticket:
            return {"status": "refund", "amount": 49.0, "refund_id": "RF-1042"}
        return {"status": "answered", "topic": "billing"}
    if kind == "howto":
        if "csv" in ticket:
            return {"status": "answered", "article": "export-invoices"}
        if "429" in ticket:
            return {"status": "answered", "article": "rate-limits"}
        return {"status": "answered", "article": "howto-general"}
    return {"status": "answered", "topic": kind}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--variant", choices=sorted(COSTS), default="baseline")
    args = parser.parse_args()

    payload = json.loads(sys.stdin.read() or "{}")
    case = payload.get("input") or payload
    case_id = payload.get("case_id") or case.get("case_id") or "unknown"
    ticket = str(case.get("ticket", "")).lower()
    kind = str(case.get("kind", "howto")).lower()

    answer = classify(ticket, kind)
    if args.variant == "nano":
        answer = {"status": answer.get("status", "answered")}
    elif args.variant == "baseline":
        answer["debug_trace"] = f"trace-{case_id}"

    result = {
        "output": json.dumps(answer, ensure_ascii=False),
        "tool_calls": [],
        "tokens": TOKENS[args.variant],
        "cost_usd": COSTS[args.variant],
        "model": args.variant,
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
