"""Token accounting.

Uses ``tiktoken`` when it is installed, otherwise a deterministic heuristic that
stays within a few percent of cl100k_base for prose, code and CJK text.
"""

from __future__ import annotations

import functools
import re

_CJK = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]")
_PIECE = re.compile(r"[A-Za-z0-9_]+|[^\sA-Za-z0-9_]")

# per-message framing overhead used by chat APIs (roles, separators, delimiters)
MESSAGE_OVERHEAD = 4


@functools.lru_cache(maxsize=1)
def _encoder():
    try:  # pragma: no cover - depends on optional dependency
        import tiktoken

        return tiktoken.get_encoding("cl100k_base")
    except Exception:
        return None


def count_tokens(text: str) -> int:
    """Estimate the number of tokens in ``text``."""
    if not text:
        return 0
    encoder = _encoder()
    if encoder is not None:  # pragma: no cover - depends on optional dependency
        return len(encoder.encode(text, disallowed_special=()))
    cjk = len(_CJK.findall(text))
    latin = 0
    for piece in _PIECE.findall(_CJK.sub(" ", text)):
        if piece.isalnum() and len(piece) > 4:
            latin += max(1, round(len(piece) / 4))
        else:
            latin += 1
    return max(1, round(cjk + latin))


def count_message(message: dict) -> int:
    """Tokens for one chat message, including framing overhead."""
    return MESSAGE_OVERHEAD + count_tokens(message.get("content", ""))


def count_messages(messages: list[dict]) -> int:
    return sum(count_message(m) for m in messages)
