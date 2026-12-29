"""Quality gate.

Savings only count once they survive a check that the answer still has its
evidence. For every evaluated request we take the facts the reference answer
depends on (numbers, identifiers, quoted strings, proper nouns) and confirm they
are still present after trimming. If a caller supplies a re-run answer, we also
score token F1 against the reference.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

from .pricing import Price, get_price
from .schema import Request
from .trim import TrimConfig, trim

_NUMBER = re.compile(r"\d+(?:[.,]\d+)?%?")
_QUOTED = re.compile(r"[\"'`“「]([^\"'`”」]{2,60})[\"'`”」]")
_IDENT = re.compile(r"\b[A-Za-z_][A-Za-z0-9_]*[A-Z0-9_][A-Za-z0-9_\-]*\b")
_PROPER = re.compile(r"\b[A-Z][a-z]{2,}\b")
_CJK_RUN = re.compile(r"[\u4e00-\u9fff]{2,8}")
_STOP_PROPER = {
    "the", "this", "that", "there", "then", "when", "with", "from", "your", "please",
    "note", "user", "assistant", "system", "yes", "no",
}


@dataclass
class EvalItem:
    request_id: str
    reference_answer: str = ""
    must_include: list[str] = field(default_factory=list)
    answer: str = ""


@dataclass
class QualityResult:
    request_id: str
    retention: float
    checked: int
    missing: list[str]
    passed: bool
    token_f1: float | None = None
    note: str = ""

    def to_dict(self) -> dict:
        return {
            "request_id": self.request_id,
            "retention": round(self.retention, 4),
            "checked": self.checked,
            "missing": self.missing,
            "passed": self.passed,
            "token_f1": None if self.token_f1 is None else round(self.token_f1, 4),
            "note": self.note,
        }


def load_eval(path: str | Path) -> list[EvalItem]:
    items = []
    with Path(path).open(encoding="utf-8") as handle:
        for raw in handle:
            raw = raw.strip()
            if not raw or raw.startswith("#"):
                continue
            payload = json.loads(raw)
            items.append(
                EvalItem(
                    request_id=str(payload.get("id") or payload.get("request_id")),
                    reference_answer=str(payload.get("reference_answer", "")),
                    must_include=[str(x) for x in payload.get("must_include", [])],
                    answer=str(payload.get("answer", "")),
                )
            )
    return items


def critical_terms(reference: str) -> list[str]:
    """Facts an answer cannot be right without."""
    terms: list[str] = []
    for pattern in (_NUMBER, _QUOTED, _IDENT):
        for match in pattern.finditer(reference):
            value = match.group(1) if match.groups() else match.group(0)
            if value not in terms:
                terms.append(value)
    for match in _PROPER.finditer(reference):
        value = match.group(0)
        if value.lower() not in _STOP_PROPER and value not in terms:
            terms.append(value)
    for match in _CJK_RUN.finditer(reference):
        value = match.group(0)
        if value not in terms and not any(value in t for t in terms):
            terms.append(value)
    return terms


def _contains(haystack: str, needle: str) -> bool:
    return needle.lower() in haystack.lower()


def evidence_retention(
    reference: str,
    original_text: str,
    trimmed_text: str,
    must_include: list[str],
    min_retention: float = 0.95,
) -> QualityResult:
    terms = critical_terms(reference)
    checked = [t for t in terms if _contains(original_text, t)]
    missing = [t for t in checked if not _contains(trimmed_text, t)]
    lost_mandatory = [t for t in must_include if not _contains(trimmed_text, t)]
    total = len(checked)
    retention = 1.0 if total == 0 else (total - len(missing)) / total
    passed = retention >= min_retention and not lost_mandatory
    note = ""
    if total == 0:
        note = "参考答中没有可核对的关键事实，改用 must_include 判定"
        passed = not lost_mandatory
    return QualityResult(
        request_id="",
        retention=retention,
        checked=total,
        missing=missing + [m for m in lost_mandatory if m not in missing],
        passed=passed,
        note=note,
    )


def _score_tokens(text: str) -> Counter:
    words = re.findall(r"[A-Za-z0-9_]+|[\u4e00-\u9fff]", text.lower())
    return Counter(words)


def token_f1(reference: str, answer: str) -> float:
    ref = _score_tokens(reference)
    got = _score_tokens(answer)
    if not ref or not got:
        return 0.0
    overlap = sum((ref & got).values())
    if not overlap:
        return 0.0
    precision = overlap / sum(got.values())
    recall = overlap / sum(ref.values())
    return 2 * precision * recall / (precision + recall)


@dataclass
class VerifiedRequest:
    request_id: str
    result: QualityResult
    original_tokens: int
    trimmed_tokens: int
    saved_usd: float
    cache_usd: float

    @property
    def total_saved_usd(self) -> float:
        return self.saved_usd + self.cache_usd


def verify_request(
    request: Request,
    price: Price,
    item: EvalItem,
    trim_config: TrimConfig | None = None,
    min_retention: float = 0.95,
) -> VerifiedRequest:
    trimmed = trim(request.messages, price, trim_config)
    trimmed_text = "\n".join(m["content"] for m in trimmed.messages)
    result = evidence_retention(
        item.reference_answer, request.text(), trimmed_text, item.must_include, min_retention
    )
    result.request_id = request.id
    if item.answer:
        result.token_f1 = token_f1(item.reference_answer, item.answer)
        if result.token_f1 < 0.8:
            result.passed = False
            result.note = (result.note + " " if result.note else "") + f"重跑答案 token F1={result.token_f1:.2f} 低于 0.80"
    saved_usd = price.input_cost(trimmed.saved_tokens)
    return VerifiedRequest(
        request_id=request.id,
        result=result,
        original_tokens=trimmed.original_tokens,
        trimmed_tokens=trimmed.trimmed_tokens,
        saved_usd=saved_usd,
        cache_usd=trimmed.cache_credit_usd,
    )


def verify_all(
    requests: list[Request],
    prices: dict[str, Price],
    items: list[EvalItem],
    trim_config: TrimConfig | None = None,
    min_retention: float = 0.95,
) -> list[VerifiedRequest]:
    by_id = {r.id: r for r in requests}
    results = []
    for item in items:
        request = by_id.get(item.request_id)
        if request is None:
            continue
        results.append(verify_request(request, get_price(prices, request.model), item, trim_config, min_retention))
    return results


__all__ = [
    "EvalItem",
    "QualityResult",
    "VerifiedRequest",
    "critical_terms",
    "evidence_retention",
    "load_eval",
    "token_f1",
    "verify_all",
    "verify_request",
]
