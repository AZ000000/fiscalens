"""Pre-merge static cost guard (``fiscalens check``).

Scans the changed callsites at the base ref and in the working tree, diffs the
static findings, and flags model shifts toward a pricier model. This runs offline
in about a second — it is the PR-level ratchet, not a full audit.
"""

from __future__ import annotations

import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path

from .pricing import PriceCatalog

MODEL_LITERAL = re.compile(r"""["']([A-Za-z][A-Za-z0-9._:\-/]{2,60})["']""")
SDK_CALL = re.compile(
    r"(chat\.completions\.create|messages\.create|responses\.create|generateText|streamText|"
    r"generateObject|streamObject|litellm\.(completion|acompletion)|GenerativeModel|"
    r"client\.chat\.completions|anthropic\.messages|ChatCompletion\.create)"
)
STEP_CAP = re.compile(r"(maxSteps|max_steps|stepLimit|maxIterations|max_iterations)\s*[:=]")
PRETTY_JSON = re.compile(r"(JSON\.stringify\([^)]*,\s*null\s*,\s*2\)|json\.dumps\([^)]*indent\s*=\s*2)")
RETRY = re.compile(r"(retry|backoff|tenacity|p-retry|withRetry)", re.I)

CODE_SUFFIXES = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"}


@dataclass
class StaticFinding:
    rule_id: str
    root_key: str
    file: str
    line: int
    title: str
    severity: str
    model: str | None = None

    def to_dict(self) -> dict:
        return {
            "ruleId": self.rule_id,
            "rootKey": self.root_key,
            "file": self.file,
            "line": self.line,
            "title": self.title,
            "severity": self.severity,
            "model": self.model,
        }


@dataclass
class ModelShift:
    file: str
    line: int
    before: str
    after: str
    direction: str
    multiplier: float | None = None

    def to_dict(self) -> dict:
        return {
            "file": self.file,
            "line": self.line,
            "beforeModel": self.before,
            "afterModel": self.after,
            "direction": self.direction,
            "costMultiplier": None if self.multiplier is None else round(self.multiplier, 3),
        }


@dataclass
class CheckResult:
    base_ref: str
    changed_files: list[str]
    verdict: str
    resolved: list[StaticFinding] = field(default_factory=list)
    regressions: list[StaticFinding] = field(default_factory=list)
    unchanged: list[StaticFinding] = field(default_factory=list)
    model_shifts: list[ModelShift] = field(default_factory=list)
    reasons: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "schemaVersion": "fiscalens.check.v1",
            "baseRef": self.base_ref,
            "changedCodeFiles": self.changed_files,
            "verdict": self.verdict,
            "resolved": [f.to_dict() for f in self.resolved],
            "regressions": [f.to_dict() for f in self.regressions],
            "unchanged": [f.to_dict() for f in self.unchanged],
            "modelShifts": [s.to_dict() for s in self.model_shifts],
            "reasons": self.reasons,
        }


def _git(args: list[str], cwd: Path) -> str:
    completed = subprocess.run(["git", *args], cwd=cwd, text=True, capture_output=True)
    return completed.stdout if completed.returncode == 0 else ""


def _model_literals(text: str, catalog: PriceCatalog) -> list[tuple[str, int]]:
    found = []
    for match in MODEL_LITERAL.finditer(text):
        candidate = match.group(1)
        entry = catalog.match(candidate)
        if entry is not None:
            line = text[: match.start()].count("\n") + 1
            found.append((candidate, line))
    return found


def scan_file(rel_path: str, text: str, catalog: PriceCatalog) -> list[StaticFinding]:
    findings: list[StaticFinding] = []
    if not SDK_CALL.search(text):
        # no LLM callsite in this file: price strings here are catalog data, not routing
        return findings
    models = _model_literals(text, catalog)
    for model, line in models:
        entry = catalog.match(model)
        if entry and entry.tier == "flagship":
            findings.append(
                StaticFinding(
                    rule_id="L2-01",
                    root_key=f"flagship_model:{rel_path}:{line}",
                    file=rel_path,
                    line=line,
                    title=f"Flagship model hard-coded: {model}",
                    severity="medium",
                    model=model,
                )
            )
    if SDK_CALL.search(text) and not STEP_CAP.search(text):
        first = SDK_CALL.search(text)
        line = text[: first.start()].count("\n") + 1 if first else 1
        findings.append(
            StaticFinding(
                rule_id="L1-01",
                root_key=f"no_step_cap:{rel_path}:{line}",
                file=rel_path,
                line=line,
                title="Agent loop has no step cap",
                severity="medium",
            )
        )
    if PRETTY_JSON.search(text):
        match = PRETTY_JSON.search(text)
        line = text[: match.start()].count("\n") + 1 if match else 1
        findings.append(
            StaticFinding(
                rule_id="L0-10",
                root_key=f"pretty_json:{rel_path}:{line}",
                file=rel_path,
                line=line,
                title="Pretty-printed JSON injected into a prompt",
                severity="low",
            )
        )
    return findings


def check_code(project_path: str | Path, base_ref: str, catalog: PriceCatalog) -> CheckResult:
    root = Path(project_path)
    changed = [
        line.strip()
        for line in _git(["diff", "--name-only", base_ref, "--"], root).splitlines()
        if line.strip() and Path(line.strip()).suffix in CODE_SUFFIXES
    ]
    before: list[StaticFinding] = []
    after: list[StaticFinding] = []
    shifts: list[ModelShift] = []

    for rel in changed:
        head_text = ""
        head_file = root / rel
        if head_file.exists():
            head_text = head_file.read_text(encoding="utf-8", errors="ignore")
        base_text = _git(["show", f"{base_ref}:{rel}"], root)
        before.extend(scan_file(rel, base_text, catalog))
        after.extend(scan_file(rel, head_text, catalog))

        base_models = dict(_model_literals(base_text, catalog))
        head_models = dict(_model_literals(head_text, catalog))
        for model, line in head_models.items():
            if model in base_models:
                continue
            previous = next((m for m in base_models if m not in head_models), None)
            if previous is None:
                continue
            before_entry = catalog.match(previous)
            after_entry = catalog.match(model)
            multiplier = None
            if before_entry and after_entry and before_entry.input_per_mtok:
                multiplier = after_entry.input_per_mtok / before_entry.input_per_mtok
            direction = "changed"
            if multiplier is not None:
                direction = "pricier" if multiplier > 1.05 else ("cheaper" if multiplier < 0.95 else "changed")
            shifts.append(ModelShift(rel, line, previous, model, direction, multiplier))

    before_keys = {f.root_key for f in before}
    after_keys = {f.root_key for f in after}
    resolved = [f for f in before if f.root_key not in after_keys]
    regressions = [f for f in after if f.root_key not in before_keys]
    unchanged = [f for f in after if f.root_key in before_keys]

    reasons: list[str] = []
    if any(shift.direction == "pricier" for shift in shifts):
        verdict = "REGRESSION"
        reasons.append("model shifted to a pricier tier")
    elif any(f.severity == "high" for f in regressions):
        verdict = "REGRESSION"
        reasons.append("new high-severity cost findings")
    elif regressions:
        verdict = "WARN"
        reasons.append(f"{len(regressions)} new static cost finding(s)")
    else:
        verdict = "PASS"
        reasons.append("no new cost findings and no pricier model shift")

    return CheckResult(
        base_ref=base_ref,
        changed_files=changed,
        verdict=verdict,
        resolved=resolved,
        regressions=regressions,
        unchanged=unchanged,
        model_shifts=shifts,
        reasons=reasons,
    )
