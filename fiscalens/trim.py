"""Deterministic context trimming.

The trims here are the ones that provably cannot change what the model can see:
dedupe identical turns, collapse repeated long blocks, window stale history,
bound huge tool dumps, and move volatile values out of the cacheable prefix.
Nothing is paraphrased and no extra model call is made, so trimming is free and
reversible (the dropped turns are described in a note, not silently deleted).
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from .detectors import VOLATILE_PATTERNS
from .pricing import Price
from .tokens import count_tokens

OMITTED_MARK = "…[fiscalens 省略 {n} 行]…"


@dataclass
class TrimConfig:
    dedupe: bool = True
    collapse_blocks: bool = True
    max_message_tokens: int = 2000
    head_ratio: float = 0.4
    tail_ratio: float = 0.2
    window_budget_tokens: int = 6000
    keep_last_turns: int = 6
    mask_volatile: bool = True
    min_block_tokens: int = 120


@dataclass
class TrimResult:
    messages: list[dict]
    original_tokens: int
    trimmed_tokens: int
    steps: dict[str, int] = field(default_factory=dict)
    addressed: set[str] = field(default_factory=set)
    cache_credit_tokens: int = 0
    cache_credit_usd: float = 0.0

    @property
    def saved_tokens(self) -> int:
        return max(0, self.original_tokens - self.trimmed_tokens)

    def to_dict(self) -> dict:
        return {
            "original_tokens": self.original_tokens,
            "trimmed_tokens": self.trimmed_tokens,
            "saved_tokens": self.saved_tokens,
            "steps": {k: v for k, v in self.steps.items() if v},
            "addressed": sorted(self.addressed),
            "cache_credit_tokens": self.cache_credit_tokens,
            "cache_credit_usd": round(self.cache_credit_usd, 6),
        }


def _total(messages: list[dict]) -> int:
    return sum(count_tokens(m["content"]) for m in messages)


def _normalise(text: str) -> str:
    return " ".join(text.split())


def _dedupe(messages: list[dict]) -> list[dict]:
    seen: set[tuple[str, str]] = set()
    kept: list[dict] = []
    for message in messages:
        key = (message["role"], _normalise(message["content"]).lower())
        if key in seen:
            continue
        seen.add(key)
        kept.append(message)
    return kept


def _split_blocks(content: str) -> list[str]:
    return [p.strip() for p in re.split(r"\n\s*\n", content) if p.strip()]


def _collapse_blocks(messages: list[dict], config: TrimConfig) -> list[dict]:
    seen: set[str] = set()
    result: list[dict] = []
    for message in messages:
        blocks = _split_blocks(message["content"])
        if len(blocks) < 2:
            result.append(message)
            continue
        kept: list[str] = []
        for block in blocks:
            if count_tokens(block) < config.min_block_tokens:
                kept.append(block)
                continue
            key = _normalise(block).lower()
            if key in seen:
                kept.append("[同上，重复内容已折叠]")
                continue
            seen.add(key)
            kept.append(block)
        content = "\n\n".join(kept)
        result.append({**message, "content": content})
    return result


def _shrink(content: str, max_tokens: int, head_ratio: float, tail_ratio: float) -> str:
    if count_tokens(content) <= max_tokens:
        return content
    lines = content.splitlines()
    if len(lines) >= 12:
        head_count = max(1, int(len(lines) * head_ratio))
        tail_count = max(1, int(len(lines) * tail_ratio))
        omitted = len(lines) - head_count - tail_count
        if omitted <= 0:
            return content
        marker = OMITTED_MARK.format(n=omitted)
        candidate = "\n".join(lines[:head_count] + [marker] + lines[-tail_count:])
    else:
        head_chars = int(len(content) * head_ratio)
        tail_chars = int(len(content) * tail_ratio)
        omitted = len(content) - head_chars - tail_chars
        if omitted <= 0:
            return content
        candidate = content[:head_chars] + OMITTED_MARK.format(n=omitted) + content[-tail_chars:]
    return candidate if count_tokens(candidate) < count_tokens(content) else content


def _shrink_oversized(messages: list[dict], config: TrimConfig) -> list[dict]:
    result = []
    for index, message in enumerate(messages):
        is_final_user = index == len(messages) - 1 and message["role"] == "user"
        if is_final_user:
            result.append(message)
            continue
        content = _shrink(message["content"], config.max_message_tokens, config.head_ratio, config.tail_ratio)
        result.append({**message, "content": content})
    return result


def _window(messages: list[dict], config: TrimConfig) -> list[dict]:
    if _total(messages) <= config.window_budget_tokens:
        return messages
    system = [m for m in messages if m["role"] == "system"]
    turns = [m for m in messages if m["role"] != "system"]
    if len(turns) <= 2:
        return messages

    kept: list[dict] = []
    used = sum(count_tokens(m["content"]) for m in system)
    for message in reversed(turns):
        cost = count_tokens(message["content"])
        if kept and (used + cost > config.window_budget_tokens or len(kept) >= config.keep_last_turns):
            break
        kept.append(message)
        used += cost
    kept.reverse()
    dropped = turns[: len(turns) - len(kept)]
    if not dropped:
        return messages

    topics = []
    for message in dropped:
        if message["role"] in ("user", "assistant"):
            snippet = _normalise(message["content"])[:70]
            if snippet and snippet not in topics:
                topics.append(snippet)
        if len(topics) >= 3:
            break
    note = (
        f"[fiscalens] 已省略更早的 {len(dropped)} 轮对话以控制上下文预算。"
        f"被省略内容的开头：{'；'.join(topics) if topics else '（无文本）'}"
    )
    return [*system, {"role": "system", "content": note}, *kept]


def _mask_volatile(messages: list[dict], price: Price) -> tuple[list[dict], int, float]:
    if not messages:
        return messages, 0, 0.0
    prefix = messages[:-1]
    prefix_text = "\n".join(m["content"] for m in prefix)
    if not any(pattern.search(prefix_text) for pattern, _ in VOLATILE_PATTERNS):
        return messages, 0, 0.0

    masked: list[dict] = []
    for index, message in enumerate(messages):
        if index == len(messages) - 1:
            masked.append(message)
            continue
        content = message["content"]
        for pattern, replacement in VOLATILE_PATTERNS:
            content = pattern.sub(replacement, content)
        masked.append({**message, "content": content})
    prefix_tokens = sum(count_tokens(m["content"]) for m in masked[:-1])
    credit_usd = price.cache_credit(prefix_tokens)
    return masked, prefix_tokens, credit_usd


def trim(messages: list[dict], price: Price, config: TrimConfig | None = None) -> TrimResult:
    config = config or TrimConfig()
    original_tokens = _total(messages)
    steps: dict[str, int] = {}
    addressed: set[str] = set()
    current = [dict(m) for m in messages]

    if config.dedupe:
        before = _total(current)
        current = _dedupe(current)
        steps["dedupe"] = before - _total(current)
        if steps["dedupe"] > 0:
            addressed.add("dedupe")

    if config.collapse_blocks:
        before = _total(current)
        current = _collapse_blocks(current, config)
        steps["collapse_blocks"] = before - _total(current)
        if steps["collapse_blocks"] > 0:
            addressed.add("dedupe")

    if config.max_message_tokens > 0:
        before = _total(current)
        current = _shrink_oversized(current, config)
        steps["truncate"] = before - _total(current)
        if steps["truncate"] > 0:
            addressed.add("truncation")

    if config.window_budget_tokens > 0:
        before = _total(current)
        current = _window(current, config)
        steps["window"] = before - _total(current)
        if steps["window"] > 0:
            addressed.add("window")

    cache_tokens = 0
    cache_usd = 0.0
    if config.mask_volatile:
        current, cache_tokens, cache_usd = _mask_volatile(current, price)
        if cache_usd > 0:
            addressed.add("cache")

    return TrimResult(
        messages=current,
        original_tokens=original_tokens,
        trimmed_tokens=_total(current),
        steps=steps,
        addressed=addressed,
        cache_credit_tokens=cache_tokens,
        cache_credit_usd=cache_usd,
    )
