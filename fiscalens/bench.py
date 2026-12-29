"""Quality hard-veto benchmark (Gate 2).

Runs the current setup and each candidate on the same business cases through a
local command adapter, checks assertions (including JSON schema and required tool
calls), and never lets a cheaper variant ship when a case marked ``critical``
fails. Live model cost is capped by ``budgetUsd``; the adapter reports its own
token and cost telemetry.
"""

from __future__ import annotations

import json
import re
import statistics
import subprocess
import time
from dataclasses import dataclass, field
from pathlib import Path

MICRO = 1_000_000


@dataclass
class Assertion:
    kind: str
    value: str | int | float | None = None
    schema: dict | None = None
    command: str | None = None


@dataclass
class BenchCase:
    id: str
    input: dict
    assertions: list[Assertion] = field(default_factory=list)
    critical: bool = False


@dataclass
class Variant:
    name: str
    adapter: str = "command"
    command: str | None = None
    env: dict = field(default_factory=dict)
    cwd: str | None = None
    description: str = ""
    model: str | None = None


@dataclass
class CaseOutcome:
    case_id: str
    critical: bool
    passed: bool
    failed: list[str]
    duration_ms: int
    cost_micro_usd: int | None
    total_tokens: int
    output_preview: str = ""
    error: str = ""

    def to_dict(self) -> dict:
        return {
            "caseId": self.case_id,
            "critical": self.critical,
            "passed": self.passed,
            "failedAssertions": self.failed,
            "durationMs": self.duration_ms,
            "costMicroUsd": self.cost_micro_usd,
            "totalTokens": self.total_tokens,
            "outputPreview": self.output_preview,
            "error": self.error,
        }


@dataclass
class VariantSummary:
    name: str
    description: str
    model: str
    passed: int = 0
    total: int = 0
    critical_passed: int = 0
    critical_total: int = 0
    cost_micro_usd: int = 0
    has_cost: bool = False
    total_tokens: int = 0
    durations: list[int] = field(default_factory=list)
    outcomes: list[CaseOutcome] = field(default_factory=list)

    @property
    def pass_rate(self) -> float:
        return self.passed / self.total if self.total else 0.0

    @property
    def cost_per_passed(self) -> int | None:
        return int(self.cost_micro_usd / self.passed) if self.passed else None

    @property
    def p50(self) -> int:
        return int(statistics.median(self.durations)) if self.durations else 0

    @property
    def p95(self) -> int:
        if not self.durations:
            return 0
        ordered = sorted(self.durations)
        index = min(len(ordered) - 1, int(round(0.95 * (len(ordered) - 1))))
        return ordered[index]

    def to_dict(self) -> dict:
        return {
            "name": self.name,
            "description": self.description,
            "modelLabel": self.model,
            "passed": self.passed,
            "total": self.total,
            "passRate": round(self.pass_rate, 4),
            "criticalPassed": self.critical_passed,
            "criticalTotal": self.critical_total,
            "totalTokens": self.total_tokens,
            "totalCostMicroUsd": {"kind": "known", "value": self.cost_micro_usd} if self.has_cost else {
                "kind": "unavailable", "value": None, "reason": "adapter_missing_cost"
            },
            "costPerPassedMicroUsd": self.cost_per_passed,
            "p50Ms": self.p50,
            "p95Ms": self.p95,
            "outcomes": [o.to_dict() for o in self.outcomes],
        }


@dataclass
class Verdict:
    variant: str
    verdict: str
    reasons: list[str]
    pass_delta: float
    cost_per_passed_delta_pct: float | None
    monthly_savings_micro_usd: int | None

    def to_dict(self) -> dict:
        return {
            "variantName": self.variant,
            "verdict": self.verdict,
            "reasons": self.reasons,
            "passDelta": round(self.pass_delta, 4),
            "costPerPassedDeltaPct": None
            if self.cost_per_passed_delta_pct is None
            else round(self.cost_per_passed_delta_pct, 4),
            "projectedMonthlySavingsMicroUsd": self.monthly_savings_micro_usd,
        }


@dataclass
class BenchResult:
    feature: str
    title: str
    budget_usd: float
    budget_tripped: bool
    spend_micro_usd: int
    baseline: VariantSummary
    candidates: list[VariantSummary]
    verdicts: list[Verdict]
    target_root_key: str = ""
    monthly_calls: int = 0

    def to_dict(self) -> dict:
        return {
            "schemaVersion": "fiscalens.bench.v2",
            "feature": self.feature,
            "title": self.title,
            "targetRootKey": self.target_root_key,
            "budgetUsd": self.budget_usd,
            "budgetTripped": self.budget_tripped,
            "totalSpendMicroUsd": self.spend_micro_usd,
            "baseline": self.baseline.to_dict(),
            "candidates": [c.to_dict() for c in self.candidates],
            "verdicts": [v.to_dict() for v in self.verdicts],
        }


def load_cases(payload: dict, base: Path | None = None) -> list[BenchCase]:
    cases = []
    raw_cases = payload.get("cases") or []
    if not raw_cases and payload.get("casesFile") and base is not None:
        path = (base / payload["casesFile"]).resolve()
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                raw_cases.append(json.loads(line))
    for raw in raw_cases:
        cases.append(
            BenchCase(
                id=str(raw.get("id")),
                input=raw.get("input", {}),
                critical=bool(raw.get("critical", False)),
                assertions=[
                    Assertion(
                        kind=a.get("kind", "contains"),
                        value=a.get("value"),
                        schema=a.get("schema"),
                        command=a.get("command"),
                    )
                    for a in raw.get("assertions", [])
                ],
            )
        )
    return cases


def _check(assertion: Assertion, output: str, payload: dict) -> str | None:
    """Return a failure message, or None when the assertion holds."""
    kind = assertion.kind
    value = assertion.value
    if kind == "contains":
        return None if str(value) in output else f"missing text: {value}"
    if kind == "not_contains":
        return None if str(value) not in output else f"forbidden text: {value}"
    if kind == "regex":
        return None if re.search(str(value), output) else f"regex not matched: {value}"
    if kind == "exact":
        return None if output.strip() == str(value).strip() else "output differs from exact expectation"
    if kind == "json_valid":
        try:
            json.loads(output)
            return None
        except json.JSONDecodeError:
            return "output is not valid JSON"
    if kind == "json_schema":
        try:
            data = json.loads(output)
        except json.JSONDecodeError:
            return "output is not valid JSON"
        for key, expected_type in (assertion.schema or {}).items():
            if key not in data:
                return f"missing key: {key}"
            if expected_type == "number" and not isinstance(data[key], (int, float)):
                return f"key {key} is not a number"
            if expected_type == "string" and not isinstance(data[key], str):
                return f"key {key} is not a string"
            if expected_type == "array" and not isinstance(data[key], list):
                return f"key {key} is not an array"
        return None
    if kind == "tool_called":
        calls = payload.get("tool_calls") or []
        return None if str(value) in calls else f"tool not called: {value}"
    if kind == "tool_not_called":
        calls = payload.get("tool_calls") or []
        return None if str(value) not in calls else f"tool should not be called: {value}"
    if kind == "max_output_tokens":
        tokens = int((payload.get("tokens") or {}).get("output", 0) or 0)
        return None if tokens <= int(value or 0) else f"output tokens {tokens} > {value}"
    if kind == "custom_command":
        try:
            completed = subprocess.run(
                str(assertion.command), shell=True, input=output, text=True,
                capture_output=True, timeout=30,
            )
        except subprocess.TimeoutExpired:
            return "custom assertion timed out"
        return None if completed.returncode == 0 else f"custom assertion failed: {completed.stderr.strip()[:120]}"
    return f"unknown assertion kind: {kind}"


def _run_case(variant: Variant, case: BenchCase, timeout: int) -> CaseOutcome:
    started = time.time()
    if not variant.command:
        return CaseOutcome(case.id, case.critical, False, ["variant has no command"], 0, None, 0,
                           error="missing_command")
    payload = json.dumps({"case_id": case.id, "input": case.input})
    env = None
    if variant.env:
        import os

        env = {**os.environ, **{str(k): str(v) for k, v in variant.env.items()}}
    try:
        completed = subprocess.run(
            variant.command,
            shell=True,
            input=payload,
            text=True,
            capture_output=True,
            timeout=timeout,
            cwd=variant.cwd,
            env=env,
        )
    except subprocess.TimeoutExpired:
        return CaseOutcome(case.id, case.critical, False, ["timeout"], timeout * 1000, None, 0, error="timeout")
    duration = int((time.time() - started) * 1000)
    if completed.returncode != 0:
        return CaseOutcome(case.id, case.critical, False, ["adapter exited non-zero"], duration, None, 0,
                           error=completed.stderr.strip()[:200])

    try:
        result = json.loads(completed.stdout.strip() or "{}")
    except json.JSONDecodeError:
        return CaseOutcome(case.id, case.critical, False, ["adapter output is not JSON"], duration, None, 0,
                           error="bad_adapter_output")

    output = result.get("output", "")
    if not isinstance(output, str):
        output = json.dumps(output, ensure_ascii=False)
    tokens = result.get("tokens") or {}
    total_tokens = int(tokens.get("input", 0) or 0) + int(tokens.get("output", 0) or 0)
    cost = result.get("cost_usd")
    cost_micro = int(round(float(cost) * MICRO)) if cost is not None else None
    failures = []
    for assertion in case.assertions:
        failure = _check(assertion, output, result)
        if failure:
            failures.append(f"{assertion.kind}: {failure}")
    return CaseOutcome(
        case_id=case.id,
        critical=case.critical,
        passed=not failures,
        failed=failures,
        duration_ms=duration,
        cost_micro_usd=cost_micro,
        total_tokens=total_tokens,
        output_preview=output[:200],
    )


def run_bench(payload: dict, base: Path | None = None, timeout: int = 30) -> BenchResult:
    cases = load_cases(payload, base)
    budget = float(payload.get("budgetUsd", 2.0))
    variants = [
        Variant(
            name=item.get("name", "baseline"),
            adapter=item.get("adapter", "command"),
            command=item.get("command"),
            env=item.get("env") or {},
            cwd=item.get("cwd"),
            description=item.get("description", ""),
            model=item.get("model") or "",
        )
        for item in [payload["baseline"], *payload.get("candidates", [])]
    ]

    spend = 0
    tripped = False
    summaries: list[VariantSummary] = []
    for variant in variants:
        summary = VariantSummary(
            name=variant.name, description=variant.description, model=variant.model or variant.name
        )
        for case in cases:
            if spend >= budget * MICRO:
                tripped = True
                break
            outcome = _run_case(variant, case, int(payload.get("timeoutSec", timeout)))
            summary.total += 1
            summary.outcomes.append(outcome)
            summary.durations.append(outcome.duration_ms)
            summary.total_tokens += outcome.total_tokens
            if outcome.cost_micro_usd is not None:
                summary.has_cost = True
                summary.cost_micro_usd += outcome.cost_micro_usd
                spend += outcome.cost_micro_usd
            if outcome.passed:
                summary.passed += 1
                if case.critical:
                    summary.critical_passed += 1
            if case.critical:
                summary.critical_total += 1
        summaries.append(summary)

    baseline = summaries[0]
    verdicts: list[Verdict] = []
    monthly_calls = int(payload.get("monthlyCalls", 0) or 0)
    for candidate in summaries[1:]:
        reasons = []
        critical_failed = candidate.critical_total - candidate.critical_passed
        if critical_failed > 0:
            verdict = "REGRESSED"
            reasons.append(f"{critical_failed} critical case(s) failed — hard veto")
        elif candidate.total < len(cases):
            verdict = "INCOMPLETE"
            reasons.append("budget tripped before all cases ran")
        elif candidate.pass_rate + 1e-9 < baseline.pass_rate:
            verdict = "REGRESSED"
            reasons.append(f"pass rate dropped {baseline.pass_rate:.1%} → {candidate.pass_rate:.1%}")
        elif (
            baseline.cost_per_passed
            and candidate.cost_per_passed
            and candidate.cost_per_passed < baseline.cost_per_passed
        ):
            verdict = "IMPROVED"
            reasons.append("same or better quality at lower cost per passed case")
        else:
            verdict = "NEUTRAL_OR_TRADEOFF"
            reasons.append("no cost advantage at equal quality")
        cost_delta = None
        if baseline.cost_per_passed and candidate.cost_per_passed:
            cost_delta = (candidate.cost_per_passed - baseline.cost_per_passed) / baseline.cost_per_passed
        monthly = None
        if monthly_calls and baseline.cost_per_passed and candidate.cost_per_passed:
            monthly = (candidate.cost_per_passed - baseline.cost_per_passed) * monthly_calls
        verdicts.append(Verdict(candidate.name, verdict, reasons, candidate.pass_rate - baseline.pass_rate, cost_delta, monthly))

    return BenchResult(
        feature=str(payload.get("feature", "unknown")),
        title=str(payload.get("title", "")),
        budget_usd=budget,
        budget_tripped=tripped,
        spend_micro_usd=spend,
        baseline=baseline,
        candidates=summaries[1:],
        verdicts=verdicts,
        target_root_key=str(payload.get("targetRootKey", "")),
        monthly_calls=monthly_calls,
    )
