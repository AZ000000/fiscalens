from __future__ import annotations

import json

from fiscalens.cli import main


def test_rules_command_lists_tiers(capsys):
    assert main(["rules"]) == 0
    out = capsys.readouterr().out
    assert "L0-01" in out
    assert "L2-01" in out
    assert "bench-gated" in out


def write_traces(tmp_path):
    rows = []
    for i in range(30):
        rows.append(
            {
                "timestamp": f"2026-12-0{1 + i % 9}T10:00:{i:02d}Z",
                "model": "gpt-4o",
                "input_tokens": 4000,
                "output_tokens": 200,
                "cache_read_tokens": 0,
                "session_id": f"s{i}",
                "trace_id": f"t{i}",
                "feature": "support",
                "function_id": "support",
                "cost_usd": 0.012,
            }
        )
    path = tmp_path / "traces.jsonl"
    path.write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
    return path


def test_audit_json_output_is_machine_readable(tmp_path, capsys):
    traces = write_traces(tmp_path)
    code = main(["audit", str(tmp_path), "--traces", str(traces), "--format", "json"])
    assert code == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["schemaVersion"] == "fiscalens.audit.v1"
    assert payload["ledger"]["overall"]["calls"] == 30
    assert payload["findings"]


def test_audit_markdown_contains_accounting_basis(tmp_path, capsys):
    traces = write_traces(tmp_path)
    assert main(["audit", str(tmp_path), "--traces", str(traces), "--format", "markdown", "--lang", "zh"]) == 0
    out = capsys.readouterr().out
    assert "fiscalens" in out
    assert "| # |" in out


def test_missing_traces_returns_usage_error(tmp_path):
    assert main(["audit", str(tmp_path)]) == 2
