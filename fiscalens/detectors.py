"""Waste detectors.

Each detector answers one question: *where did this request pay for tokens that
cannot change the answer?* Every finding carries a token count and a dollar
figure derived from the price book, so a report can be argued with line by line.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from .pricing import DOWNGRADE, Price, get_price
from .schema import Request
from .tokens import count_tokens

# ---- volatility patterns that defeat prompt caching on the prefix ----
VOLATILE_PATTERNS = [
    (re.compile(r"\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?\b"), "<timestamp>"),
    (re.compile(r"\b\d{8}T\d{6}Z\b"), "<timestamp>"),
    (re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I), "<uuid>"),
    (re.compile(r"\b[0-9a-f]{24,}\b", re.I), "<hash>"),
    (re.compile(r"\b(?:req|trace|span|session|run)[_-][A-Za-z0-9]{6,}\b", re.I), "<id>"),
]

TRIVIAL_TASKS = {
    "classify",
    "label",
    "route",
    "tag",
    "format",
    "extract",
    "translate-field",
    "spellcheck",
}


@dataclass
class DetectConfig:
    """Thresholds are deliberately explicit: a finding must be explainable."""

    duplicate_min_tokens: int = 40
    block_min_tokens: int = 120
    oversized_turn_tokens: int = 3000
    oversized_keep_tokens: int = 1200
    history_budget_tokens: int = 6000
    stale_turn_count: int = 4
    final_user_tokens: int = 400
    overkill_input_tokens: int = 2000
    overkill_output_tokens: int = 400
    history_backstop_tokens: int = 500  # ignore findings whose fix saves less


@dataclass
class Finding:
    code: str
    category: str
    title: str
    request_id: str
    model: str
    detail: str
    fix: str
    wasted_tokens: int
    wasted_usd: float
    evidence: str = ""
    verified: bool = False
    severity: str = "low"
    extra: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {
            "code": self.code,
            "category": self.category,
            "title": self.title,
            "request_id": self.request_id,
            "model": self.model,
            "detail": self.detail,
            "fix": self.fix,
            "wasted_tokens": self.wasted_tokens,
            "wasted_usd": round(self.wasted_usd, 6),
            "evidence": self.evidence,
            "verified": self.verified,
            "severity": self.severity,
            "extra": self.extra,
        }


def _severity(usd: float) -> str:
    if usd >= 0.05:
        return "high"
    if usd >= 0.01:
        return "medium"
    return "low"


def _snippet(text: str, limit: int = 160) -> str:
    flat = " ".join(text.split())
    return flat[:limit] + ("…" if len(flat) > limit else "")


def _key(content: str) -> str:
    return " ".join(content.split()).lower()


def _blocks(content: str) -> list[str]:
    parts = re.split(r"\n\s*\n", content)
    return [p.strip() for p in parts if p.strip()]


def _duplicate_turns(request: Request, config: DetectConfig) -> list[Finding]:
    seen: dict[tuple[str, str], int] = {}
    wasted = 0
    samples: list[str] = []
    for message in request.messages:
        key = (message["role"], _key(message["content"]))
        tokens = count_tokens(message["content"])
        if tokens < config.duplicate_min_tokens:
            continue
        if key in seen:
            seen[key] += 1
            wasted += tokens
            if len(samples) < 2:
                samples.append(f"{message['role']}: {_snippet(message['content'], 90)}")
        else:
            seen[key] = 1
    if not wasted:
        return []
    copies = sum(v - 1 for v in seen.values() if v > 1)
    return [
        Finding(
            code="duplicate_turns",
            category="dedupe",
            title=f"{copies} 条重复消息被原样重发",
            request_id=request.id,
            model=request.model,
            detail=(
                f"同一条消息（相同角色与内容）在上下文中出现多次，共多付 {wasted} tokens。"
                "重复内容不改变模型的可见信息，属于纯浪费。"
            ),
            fix="发送前按 (role, content_hash) 去重，只保留首次出现。",
            wasted_tokens=wasted,
            wasted_usd=0.0,
            evidence=" | ".join(samples),
        )
    ]


def _repeated_blocks(request: Request, config: DetectConfig) -> list[Finding]:
    counts: dict[str, int] = {}
    tokens_by_key: dict[str, int] = {}
    sample: dict[str, str] = {}
    message_keys: dict[str, int] = {}
    for message in request.messages:
        message_keys[_key(message["content"])] = message_keys.get(_key(message["content"]), 0) + 1

    for message in request.messages:
        # a whole-message duplicate is already priced by _duplicate_turns
        if message_keys[_key(message["content"])] > 1 and count_tokens(message["content"]) >= config.duplicate_min_tokens:
            continue
        for block in _blocks(message["content"]):
            tokens = count_tokens(block)
            if tokens < config.block_min_tokens:
                continue
            key = _key(block)
            counts[key] = counts.get(key, 0) + 1
            tokens_by_key[key] = tokens
            sample.setdefault(key, block)

    wasted = 0
    hits = 0
    evidence = ""
    for key, count in counts.items():
        if count > 1:
            wasted += (count - 1) * tokens_by_key[key]
            hits += count - 1
            if not evidence:
                evidence = _snippet(sample[key], 150)
    if not wasted or wasted < config.history_backstop_tokens:
        return []
    return [
        Finding(
            code="repeated_blocks",
            category="dedupe",
            title=f"{hits} 个长文本块在上下文中重复出现",
            request_id=request.id,
            model=request.model,
            detail=(
                f"文件片段、工具输出等长块被多次粘贴，多付 {wasted} tokens。"
                "同一块内容只保留一次即可，模型仍能看到全部信息。"
            ),
            fix="对长块做内容寻址去重：同一 hash 只保留一份，其余替换为引用标记。",
            wasted_tokens=wasted,
            wasted_usd=0.0,
            evidence=evidence,
        )
    ]


def _oversized_turns(request: Request, config: DetectConfig) -> list[Finding]:
    wasted = 0
    offenders: list[str] = []
    for index, message in enumerate(request.messages):
        tokens = count_tokens(message["content"])
        if index == len(request.messages) - 1 and message["role"] == "user":
            continue
        if tokens <= config.oversized_turn_tokens:
            continue
        wasted += tokens - config.oversized_keep_tokens
        offenders.append(f"#{index} {message['role']} {tokens} tokens")
    if not wasted:
        return []
    return [
        Finding(
            code="oversized_turn",
            category="truncation",
            title=f"{len(offenders)} 条超长消息可压缩到头部+尾部",
            request_id=request.id,
            model=request.model,
            detail=(
                f"单条消息远超正常对话长度（{'、'.join(offenders[:3])}）。"
                f"压缩到 {config.oversized_keep_tokens} tokens 的头部+尾部窗口可省 {wasted} tokens。"
            ),
            fix="对日志/文件类内容做 head+tail 截断，中间用行数标记省略。",
            wasted_tokens=wasted,
            wasted_usd=0.0,
            evidence=_snippet(request.messages[0]["content"], 120),
        )
    ]


def _stale_history(request: Request, config: DetectConfig) -> list[Finding]:
    turns = [m for m in request.messages if m["role"] != "system"]
    if len(turns) < config.stale_turn_count:
        return []
    last_user = next((m for m in reversed(turns) if m["role"] == "user"), None)
    if last_user is None:
        return []
    last_tokens = count_tokens(last_user["content"])
    history_tokens = request.input_tokens - last_tokens
    if last_tokens > config.final_user_tokens:
        return []
    if history_tokens <= config.history_budget_tokens:
        return []
    wasted = history_tokens - config.history_budget_tokens
    if wasted < config.history_backstop_tokens:
        return []
    return [
        Finding(
            code="stale_history",
            category="window",
            title=f"历史 {history_tokens} tokens 远超本轮问题所需",
            request_id=request.id,
            model=request.model,
            detail=(
                f"最后一轮用户问题只有 {last_tokens} tokens，却带着 {len(turns)} 轮、"
                f"{history_tokens} tokens 的历史。滚动窗口到 {config.history_budget_tokens} tokens "
                f"并保留最近若干轮即可，多付 {wasted} tokens。"
            ),
            fix="按 token 预算做滚动窗口：保留 system + 最近 N 轮 + 丢弃摘要。",
            wasted_tokens=wasted,
            wasted_usd=0.0,
            evidence=_snippet(last_user["content"], 120),
        )
    ]


def volatile_hits(text: str) -> list[str]:
    hits = []
    for pattern, replacement in VOLATILE_PATTERNS:
        for match in pattern.finditer(text):
            snippet = f"{match.group(0)} → {replacement}"
            if snippet not in hits:
                hits.append(snippet)
            if len(hits) >= 6:
                return hits
    return hits


def _cache_buster(request: Request, price: Price) -> list[Finding]:
    prefix = [m for m in request.messages[:-1]]
    prefix_text = "\n".join(m["content"] for m in prefix)
    if not prefix_text:
        return []
    hits = volatile_hits(prefix_text)
    if not hits:
        return []
    prefix_tokens = sum(count_tokens(m["content"]) for m in prefix)
    credit = price.cache_credit(prefix_tokens)
    if credit <= 0:
        return []
    return [
        Finding(
            code="cache_buster",
            category="cache",
            title="前缀含易变字段，prompt cache 基本无法命中",
            request_id=request.id,
            model=request.model,
            detail=(
                f"system/历史前缀里有 {len(hits)} 个每次都会变化的值（时间戳、UUID、请求 ID 等），"
                f"破掉 {prefix_tokens} tokens 的前缀缓存。按缓存价计，每次多付 ${credit:.6f}。"
            ),
            fix="把易变字段下沉到最后一条用户消息，前缀保持字节级稳定。",
            wasted_tokens=prefix_tokens,
            wasted_usd=credit,
            evidence=" | ".join(hits[:4]),
        )
    ]


def _model_overkill(request: Request, price: Price, prices: dict[str, Price], config: DetectConfig) -> list[Finding]:
    if price.tier != "premium":
        return []
    cheaper_name = DOWNGRADE.get(request.model)
    if not cheaper_name:
        return []
    cheaper = get_price(prices, cheaper_name)
    trivial = request.task in TRIVIAL_TASKS
    tiny = request.input_tokens <= config.overkill_input_tokens and request.output_tokens <= config.overkill_output_tokens
    if not (trivial or tiny):
        return []
    baseline = request.baseline_cost(price)
    alternative = request.baseline_cost(cheaper)
    delta = baseline - alternative
    if delta <= 0 or delta < 0.005:
        return []
    why = f"任务类型为 {request.task}" if trivial else (
        f"输入 {request.input_tokens} tokens / 输出 {request.output_tokens} tokens"
    )
    return [
        Finding(
            code="model_overkill",
            category="routing",
            title=f"{request.model} 对该请求过配，可路由到 {cheaper_name}",
            request_id=request.id,
            model=request.model,
            detail=(
                f"{why}，却使用了 premium 档模型。同 token 量改用 {cheaper_name} 每次省 ${delta:.6f}。"
                "此项必须经质量闸门验证后才算已证节省。"
            ),
            fix=f"低复杂度请求路由到 {cheaper_name}，并用评测集比对答案。",
            wasted_tokens=0,
            wasted_usd=delta,
            verified=False,
            extra={"downgrade_to": cheaper_name},
        )
    ]


def detect(request: Request, prices: dict[str, Price], config: DetectConfig | None = None) -> list[Finding]:
    config = config or DetectConfig()
    price = get_price(prices, request.model)
    findings = [
        *_duplicate_turns(request, config),
        *_repeated_blocks(request, config),
        *_oversized_turns(request, config),
        *_stale_history(request, config),
        *_cache_buster(request, price),
        *_model_overkill(request, price, prices, config),
    ]
    for finding in findings:
        if finding.category != "cache":
            finding.wasted_usd = price.input_cost(finding.wasted_tokens)
        finding.severity = _severity(finding.wasted_usd)
    return findings


def detect_all(requests: list[Request], prices: dict[str, Price], config: DetectConfig | None = None) -> list[Finding]:
    findings: list[Finding] = []
    for request in requests:
        findings.extend(detect(request, prices, config))
    return findings
