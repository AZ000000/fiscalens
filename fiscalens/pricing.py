"""Model price book.

Prices are USD per million tokens, published list prices. They are only used to
turn token counts into money, so keeping the book editable (``--pricing`` JSON
override) is part of the contract: nobody should have to read code to fix a price.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, replace
from pathlib import Path


@dataclass(frozen=True)
class Price:
    model: str
    input: float
    output: float
    cached_input: float
    tier: str = "standard"

    def input_cost(self, tokens: int) -> float:
        return tokens / 1_000_000 * self.input

    def output_cost(self, tokens: int) -> float:
        return tokens / 1_000_000 * self.output

    def cache_credit(self, tokens: int) -> float:
        """Money saved per token that moves from fresh input to cached input."""
        return max(0.0, tokens / 1_000_000 * (self.input - self.cached_input))

    def to_dict(self) -> dict:
        return {
            "model": self.model,
            "input": self.input,
            "output": self.output,
            "cached_input": self.cached_input,
            "tier": self.tier,
        }


# long context / premium models cost more per token than their compact siblings
PRICES: dict[str, Price] = {
    "gpt-4o": Price("gpt-4o", 2.50, 10.00, 1.25, "premium"),
    "gpt-4o-mini": Price("gpt-4o-mini", 0.15, 0.60, 0.075, "economy"),
    "gpt-4.1": Price("gpt-4.1", 2.00, 8.00, 0.50, "premium"),
    "gpt-4.1-mini": Price("gpt-4.1-mini", 0.40, 1.60, 0.10, "standard"),
    "o4-mini": Price("o4-mini", 1.10, 4.40, 0.275, "standard"),
    "claude-sonnet-4": Price("claude-sonnet-4", 3.00, 15.00, 0.30, "premium"),
    "claude-haiku-3.5": Price("claude-haiku-3.5", 0.80, 4.00, 0.08, "economy"),
    "deepseek-chat": Price("deepseek-chat", 0.27, 1.10, 0.027, "economy"),
    "qwen-max": Price("qwen-max", 1.60, 6.40, 0.40, "premium"),
}

# used when a log references a model that is not in the book
FALLBACK = Price("unknown", 2.00, 8.00, 1.00, "standard")

# cheap sibling suggested for over-provisioned premium traffic
DOWNGRADE: dict[str, str] = {
    "gpt-4o": "gpt-4o-mini",
    "gpt-4.1": "gpt-4.1-mini",
    "claude-sonnet-4": "claude-haiku-3.5",
    "qwen-max": "gpt-4.1-mini",
    "o4-mini": "gpt-4.1-mini",
}


def load_prices(path: str | Path | None = None) -> dict[str, Price]:
    prices = dict(PRICES)
    if path is None:
        return prices
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    for model, entry in payload.items():
        base = prices.get(model, replace(FALLBACK, model=model))
        prices[model] = Price(
            model=model,
            input=float(entry.get("input", base.input)),
            output=float(entry.get("output", base.output)),
            cached_input=float(entry.get("cached_input", base.cached_input)),
            tier=entry.get("tier", base.tier),
        )
    return prices


def get_price(prices: dict[str, Price], model: str) -> Price:
    if model in prices:
        return prices[model]
    for known, price in prices.items():
        if known in model or model in known:
            return price
    return replace(FALLBACK, model=model)
