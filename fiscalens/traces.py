"""Trace ingestion.

Numeric-only logs in CSV or JSONL. Column names are aliased across the common
platforms (OpenAI/Anthropic SDK logs, Langfuse, PostHog, Helicone/Portkey,
OpenTelemetry attribute dumps) and normalized into canonical events. Prompt and
completion text never enters this module — only tokens, identifiers and timing.
"""

from __future__ import annotations

import csv
import hashlib
import json
import re
from datetime import datetime, timezone
from pathlib import Path

from .types import LlmEvent, ToolEvent, TraceSet

ALIASES: dict[str, list[str]] = {
    "timestamp": [
        "timestamp", "ts", "time", "created_at", "createdAt", "start_time",
        "request_time", "startTimeUnixNano", "observed_at",
    ],
    "model": [
        "model", "model_id", "modelId", "request_model", "response_model",
        "gen_ai.request.model", "gen_ai.response.model", "ai_model", "$ai_model",
    ],
    "input": [
        "input_tokens", "inputTokens", "prompt_tokens", "promptTokens",
        "usage.prompt_tokens", "usage.input", "usage_input_tokens",
        "gen_ai.usage.input_tokens", "$ai_input_tokens", "usage_prompt_tokens",
        "input_tokens_uncached",
    ],
    "output": [
        "output_tokens", "outputTokens", "completion_tokens", "completionTokens",
        "usage.completion_tokens", "usage.output", "usage_output_tokens",
        "gen_ai.usage.output_tokens", "$ai_output_tokens", "usage_completion_tokens",
    ],
    "cache_read": [
        "cache_read_tokens", "cache_read_input_tokens", "cacheReadInputTokens",
        "cached_tokens", "prompt_tokens_details.cached_tokens", "usage.input_cache",
        "usage.cache_read_input_tokens", "cache_read_tokens_cached", "cached_input_tokens",
        "$ai_cache_read_input_tokens",
    ],
    "cache_write": [
        "cache_write_tokens", "cache_write_input_tokens", "cacheWriteTokens",
        "cache_creation_input_tokens", "cacheCreationInputTokens",
        "usage.cache_creation_input_tokens", "$ai_cache_write_input_tokens",
    ],
    "cache_write_short": ["cache_write_5m_tokens", "cache_write_short_tokens", "cache_creation_5m"],
    "cache_write_long": ["cache_write_1h_tokens", "cache_write_long_tokens", "cache_creation_1h"],
    "reasoning": [
        "reasoning_tokens", "completion_tokens_details.reasoning_tokens",
        "usage.reasoning_tokens", "$ai_reasoning_tokens",
    ],
    "session": [
        "session_id", "sessionId", "conversation_id", "conversationId", "chat_id",
        "trace.session_id", "user_id",
    ],
    "trace": ["trace_id", "traceId", "run_id", "runId", "generation_id", "observation_id"],
    "feature": ["feature", "feature_key", "featureKey", "surface", "app", "service"],
    "function": ["function_id", "functionId", "function", "operation", "span_name", "name"],
    "status": ["status", "response_status", "level", "outcome"],
    "error_code": ["error_code", "errorCode", "status_code", "http_status"],
    "duration": ["duration_ms", "latency_ms", "durationMs", "latency", "$ai_latency",
                 "gen_ai.server.request.duration"],
    "cost": ["cost_usd", "cost", "total_cost_usd", "reported_cost_usd", "$ai_cost", "usd_cost"],
    "request_id": ["provider_request_id", "request_id", "requestId", "id", "generation_id"],
    "iteration": ["iteration_index", "iterationIndex", "iteration", "attempt"],
    "eligible_prefix": ["eligible_prefix_tokens", "prefix_tokens", "cached_prefix_tokens"],
    "prefix_hash": ["prefix_hash", "prompt_cache_key", "system_fingerprint", "prefixHash"],
    "billing": ["billing_mode", "billingMode", "plan"],
    "service_tier": ["service_tier", "serviceTier", "tier"],
    "deployment": ["deployment_id", "deploymentId", "release", "version"],
    "tool_errors": ["tool_error_count", "toolErrorCount"],
    "usage_completeness": ["usage_completeness", "usageCompleteness"],
    "cache_miss_reason": ["cache_miss_reason", "cacheMissReason"],
    "tool_name": ["tool_name", "toolName", "tool"],
    "entered_model_tokens": ["entered_model_tokens", "tool_result_tokens"],
    "output_bytes": ["output_bytes", "outputBytes", "result_bytes"],
}

NUMBER_FIELDS = {
    "input", "output", "cache_read", "cache_write", "cache_write_short", "cache_write_long",
    "reasoning", "duration", "cost", "iteration", "eligible_prefix", "tool_errors",
    "entered_model_tokens", "output_bytes",
}


def _flatten(record: dict) -> dict:
    flat: dict = {}
    for key, value in record.items():
        if isinstance(value, dict):
            for inner_key, inner_value in value.items():
                if not isinstance(inner_value, (dict, list)):
                    flat[f"{key}.{inner_key}"] = inner_value
            flat[key] = value
        else:
            flat[key] = value
    return flat


def _get(record: dict, field: str):
    for alias in ALIASES[field]:
        if alias in record and record[alias] not in (None, ""):
            return record[alias]
    return None


def _to_int(value) -> int:
    if value is None or value == "":
        return 0
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return 0


def _to_float(value) -> float | None:
    if value is None or value == "":
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def parse_timestamp(value) -> int:
    if value is None:
        return 0
    if isinstance(value, (int, float)):
        number = float(value)
        return int(number / 1_000_000) if number > 1e15 else int(number)  # ns -> ms
    text = str(value).strip()
    if re.fullmatch(r"\d+(\.\d+)?", text):
        return parse_timestamp(float(text))
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S", "%Y-%m-%d"):
            try:
                parsed = datetime.strptime(text, fmt)
                break
            except ValueError:
                continue
        else:
            return 0
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return int(parsed.timestamp() * 1000)


def _status_from(record: dict) -> tuple[str, str | None]:
    raw = _get(record, "status")
    error_code = _get(record, "error_code")
    code = str(error_code) if error_code is not None else ""
    text = str(raw or "").strip().lower()
    if code.startswith("4") or code.startswith("5"):
        return ("timeout" if code in ("408", "504") else "error"), code
    if text in ("error", "failed", "failure", "exception"):
        return "error", code or None
    if text in ("timeout", "deadline_exceeded"):
        return "timeout", code or None
    if text in ("length", "length_limit", "max_tokens"):
        return "length_limit", code or None
    if text in ("content_filter", "filtered"):
        return "content_filter", code or None
    return "ok", code or None


def _event_from(record: dict, index: int, source: str) -> LlmEvent | None:
    flat = _flatten(record)
    if "resourceSpans" in flat or "scopeSpans" in flat:
        return None
    timestamp = parse_timestamp(_get(flat, "timestamp"))
    model = _get(flat, "model")
    if not model and not _get(flat, "input"):
        return None
    status, error_code = _status_from(flat)
    input_tokens = _to_int(_get(flat, "input"))
    cache_read = _to_int(_get(flat, "cache_read"))
    cache_write = _to_int(_get(flat, "cache_write"))
    short = _to_int(_get(flat, "cache_write_short"))
    long_ = _to_int(_get(flat, "cache_write_long"))
    if short or long_:
        cache_write = short + long_
    trace = _get(flat, "trace")
    session = _get(flat, "session")
    event_id = f"{source}:{index}"
    prefix_hash = _get(flat, "prefix_hash")
    if prefix_hash is None and trace:
        prefix_hash = hashlib.sha1(f"{trace}:{_to_int(_get(flat, 'iteration'))}".encode()).hexdigest()[:16]
    return LlmEvent(
        event_id=event_id,
        timestamp_ms=timestamp,
        model_id=str(model or "unknown"),
        input_tokens=input_tokens,
        total_input_tokens=input_tokens + cache_read + cache_write,
        cache_read_tokens=cache_read,
        cache_write_short_tokens=short or cache_write,
        cache_write_long_tokens=long_,
        output_tokens=_to_int(_get(flat, "output")),
        reasoning_tokens=_to_int(_get(flat, "reasoning")),
        trace_id=str(trace) if trace else None,
        session_id=str(session) if session else None,
        feature=str(_get(flat, "feature")) if _get(flat, "feature") else None,
        function_id=str(_get(flat, "function")) if _get(flat, "function") else None,
        status=status,
        error_code=error_code,
        duration_ms=_to_int(_get(flat, "duration")) if _get(flat, "duration") is not None else None,
        reported_cost_usd=_to_float(_get(flat, "cost")),
        service_tier=str(_get(flat, "service_tier") or "standard").lower(),
        iteration_index=_to_int(_get(flat, "iteration")),
        provider_request_id=str(_get(flat, "request_id")) if _get(flat, "request_id") else None,
        eligible_prefix_tokens=_to_int(_get(flat, "eligible_prefix")) or None,
        prefix_hash=str(prefix_hash) if prefix_hash else None,
        billing_mode=str(_get(flat, "billing") or "payg").lower(),
        usage_completeness=str(_get(flat, "usage_completeness") or "complete"),
        cache_miss_reason=str(_get(flat, "cache_miss_reason")) if _get(flat, "cache_miss_reason") else None,
        deployment_id=str(_get(flat, "deployment")) if _get(flat, "deployment") else None,
        tool_error_count=_to_int(_get(flat, "tool_errors")),
    )


def _tool_event_from(record: dict, index: int) -> ToolEvent | None:
    flat = _flatten(record)
    name = _get(flat, "tool_name")
    if not name:
        return None
    return ToolEvent(
        timestamp_ms=parse_timestamp(_get(flat, "timestamp")),
        tool_name=str(name),
        trace_id=str(_get(flat, "trace")) if _get(flat, "trace") else None,
        function_id=str(_get(flat, "function")) if _get(flat, "function") else None,
        tool_call_id=str(flat.get("tool_call_id") or ""),
        args_hash=flat.get("args_hash"),
        result_hash=flat.get("result_hash"),
        error_code=str(flat.get("error_code") or "") or None,
        entered_model_tokens=_to_int(_get(flat, "entered_model_tokens")) or None,
        duration_ms=_to_int(_get(flat, "duration")) or None,
        output_bytes=_to_int(_get(flat, "output_bytes")) or None,
        status="error" if str(flat.get("status", "ok")).lower() == "error" else "ok",
    )


def _rows(path: Path) -> tuple[list[dict], str, int]:
    text = path.read_text(encoding="utf-8").strip()
    if not text:
        return [], "jsonl", 0
    if path.suffix.lower() in (".csv", ".tsv"):
        delimiter = "\t" if path.suffix.lower() == ".tsv" else ","
        reader = csv.DictReader(text.splitlines(), delimiter=delimiter)
        return [dict(row) for row in reader], "csv", 0
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        payload = None
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)], "jsonl", 0
    if isinstance(payload, dict):
        for key in ("events", "data", "results", "observations", "logs"):
            if isinstance(payload.get(key), list):
                return [item for item in payload[key] if isinstance(item, dict)], "jsonl", 0
        return [payload], "jsonl", 0
    rows, skipped = [], 0
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            parsed = json.loads(line)
        except json.JSONDecodeError:
            skipped += 1
            continue
        if isinstance(parsed, dict):
            rows.append(parsed)
        else:
            skipped += 1
    return rows, "jsonl", skipped


def load_traces(path: str | Path, fmt: str | None = None) -> TraceSet:
    path = Path(path)
    rows, detected, skipped = _rows(path)
    events: list[LlmEvent] = []
    tool_events: list[ToolEvent] = []
    for index, row in enumerate(rows):
        tool = _tool_event_from(row, index)
        if tool is not None:
            tool_events.append(tool)
            continue
        event = _event_from(row, index, path.name)
        if event is None:
            skipped += 1
            continue
        events.append(event)
    events.sort(key=lambda e: e.timestamp_ms)
    window_start = min((e.timestamp_ms for e in events), default=None)
    window_end = max((e.timestamp_ms for e in events), default=None)
    return TraceSet(
        format=fmt or detected,
        source_path=str(path),
        events=events,
        tool_events=tool_events,
        skipped_rows=skipped,
        window_start_ms=window_start,
        window_end_ms=window_end,
    )


def load_many(paths: list[str | Path]) -> TraceSet:
    merged: TraceSet | None = None
    for path in paths:
        part = load_traces(path)
        if merged is None:
            merged = part
        else:
            merged.events.extend(part.events)
            merged.tool_events.extend(part.tool_events)
            merged.skipped_rows += part.skipped_rows
            merged.events.sort(key=lambda e: e.timestamp_ms)
            starts = [x for x in (merged.window_start_ms, part.window_start_ms) if x is not None]
            ends = [x for x in (merged.window_end_ms, part.window_end_ms) if x is not None]
            merged.window_start_ms = min(starts) if starts else None
            merged.window_end_ms = max(ends) if ends else None
    if merged is None:
        raise ValueError("no trace files")
    return merged
