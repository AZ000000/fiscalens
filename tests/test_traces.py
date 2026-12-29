from __future__ import annotations

import json

from fiscalens.traces import load_traces, parse_timestamp


def test_load_jsonl_with_aliases(tmp_path):
    rows = [
        {
            "timestamp": "2026-12-01T10:00:00Z",
            "model": "gpt-4o",
            "usage": {"prompt_tokens": 1200, "completion_tokens": 300, "input_cache": 800},
            "session_id": "s1",
            "trace_id": "t1",
            "feature": "support",
            "status": "ok",
            "cost_usd": 0.012,
        },
        {
            "timestamp": "2026-12-01T10:00:05Z",
            "model": "gpt-4o",
            "usage": {"prompt_tokens": 900, "completion_tokens": 200},
            "session_id": "s1",
            "trace_id": "t1",
            "status": "error",
            "error_code": "400",
        },
    ]
    path = tmp_path / "traces.jsonl"
    path.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")

    trace_set = load_traces(path)
    assert len(trace_set.events) == 2
    first = trace_set.events[0]
    assert first.input_tokens == 1200
    assert first.cache_read_tokens == 800
    assert first.total_input_tokens == 2000
    assert first.output_tokens == 300
    assert first.feature_key == "support"
    assert trace_set.events[1].status == "error"
    assert trace_set.events[1].error_code == "400"


def test_load_csv(tmp_path):
    path = tmp_path / "traces.csv"
    path.write_text(
        "timestamp,model,prompt_tokens,completion_tokens,cached_tokens,session_id,feature\n"
        "2026-12-01T10:00:00Z,claude-sonnet-4-5,5000,600,4000,s1,digest\n",
        encoding="utf-8",
    )
    trace_set = load_traces(path)
    assert len(trace_set.events) == 1
    event = trace_set.events[0]
    assert event.cache_read_tokens == 4000
    assert event.total_input_tokens == 9000


def test_tool_rows_are_separated(tmp_path):
    rows = [
        {"timestamp": "2026-12-01T10:00:00Z", "tool_name": "read_file", "entered_model_tokens": 9000,
         "trace_id": "t1", "function_id": "coding"},
        {"timestamp": "2026-12-01T10:00:01Z", "model": "gpt-4o", "input_tokens": 100, "output_tokens": 10},
    ]
    path = tmp_path / "mixed.jsonl"
    path.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
    trace_set = load_traces(path)
    assert len(trace_set.tool_events) == 1
    assert len(trace_set.events) == 1
    assert trace_set.tool_events[0].entered_model_tokens == 9000


def test_parse_timestamp_accepts_iso_epoch_and_nanos():
    iso = parse_timestamp("2026-12-01T00:00:00Z")
    assert iso > 0
    assert parse_timestamp(iso) == iso  # epoch milliseconds
    assert parse_timestamp(iso * 1_000_000) == iso  # epoch nanoseconds
    assert parse_timestamp("2026-12-01 00:00:00") == iso
