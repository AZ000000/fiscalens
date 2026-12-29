"""Request-log ingestion.

One JSON object per line. OpenAI-style payloads (``messages`` with a system
turn) and Anthropic-style payloads (top level ``system`` plus ``messages``) both
work; content may be a plain string or a list of typed blocks.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path

from .pricing import Price, get_price
from .tokens import count_messages, count_tokens


@dataclass
class Request:
    id: str
    model: str
    messages: list[dict]
    output_tokens: int = 0
    metadata: dict = field(default_factory=dict)
    source: str = ""
    line: int = 0

    @property
    def input_tokens(self) -> int:
        return count_messages(self.messages)

    @property
    def task(self) -> str:
        return str(self.metadata.get("task", "")).strip().lower()

    def baseline_cost(self, price: Price) -> float:
        return price.input_cost(self.input_tokens) + price.output_cost(self.output_tokens)

    def text(self) -> str:
        return "\n".join(m.get("content", "") for m in self.messages)


def _flatten_content(content) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict):
                if block.get("type") in (None, "text"):
                    parts.append(str(block.get("text", "")))
                elif "content" in block:
                    parts.append(_flatten_content(block["content"]))
        return "\n".join(p for p in parts if p)
    if isinstance(content, dict):
        return _flatten_content(content.get("content", ""))
    return str(content)


def _normalise_messages(payload: dict) -> list[dict]:
    messages: list[dict] = []
    system = payload.get("system")
    if system:
        messages.append({"role": "system", "content": _flatten_content(system)})
    for raw in payload.get("messages", []):
        role = str(raw.get("role", "user"))
        messages.append({"role": role, "content": _flatten_content(raw.get("content"))})
    return [m for m in messages if m["content"]]


def parse_request(payload: dict, source: str = "", line: int = 0) -> Request:
    request_id = str(payload.get("id") or payload.get("request_id") or f"{source}:{line}")
    metadata = dict(payload.get("metadata") or {})
    if "task" in payload and "task" not in metadata:
        metadata["task"] = payload["task"]
    output_tokens = payload.get("output_tokens")
    if output_tokens is None:
        completion = payload.get("completion") or payload.get("output") or ""
        output_tokens = count_tokens(_flatten_content(completion))
    return Request(
        id=request_id,
        model=str(payload.get("model", "unknown")),
        messages=_normalise_messages(payload),
        output_tokens=int(output_tokens),
        metadata=metadata,
        source=source,
        line=line,
    )


def load_requests(path: str | Path) -> list[Request]:
    path = Path(path)
    requests = []
    with path.open(encoding="utf-8") as handle:
        for number, raw in enumerate(handle, start=1):
            raw = raw.strip()
            if not raw or raw.startswith("#"):
                continue
            requests.append(parse_request(json.loads(raw), str(path), number))
    return requests


def cost_of(prices: dict[str, Price], request: Request) -> Price:
    return get_price(prices, request.model)
