from __future__ import annotations

import json
import sys
import textwrap

from fiscalens.bench import run_bench


def adapter(tmp_path, name: str, body: str):
    path = tmp_path / f"{name}.py"
    path.write_text(textwrap.dedent(body), encoding="utf-8")
    return f"{sys.executable} {path}"


def test_cheaper_variant_with_a_missing_field_is_vetoed(tmp_path):
    baseline = adapter(
        tmp_path,
        "baseline",
        """
        import json, sys
        case = json.loads(sys.stdin.read())["input"]
        print(json.dumps({"output": json.dumps({"status": "ok", "id": case["id"]}),
                          "cost_usd": 0.02, "tokens": {"input": 100, "output": 20}}))
        """,
    )
    cheap = adapter(
        tmp_path,
        "cheap",
        """
        import json, sys
        json.loads(sys.stdin.read())
        print(json.dumps({"output": json.dumps({"status": "ok"}),
                          "cost_usd": 0.002, "tokens": {"input": 100, "output": 10}}))
        """,
    )
    payload = {
        "feature": "tickets",
        "budgetUsd": 1.0,
        "baseline": {"name": "baseline", "adapter": "command", "command": baseline},
        "candidates": [{"name": "cheap", "adapter": "command", "command": cheap}],
        "cases": [
            {"id": "c1", "critical": True, "input": {"id": "7"},
             "assertions": [{"kind": "json_schema", "schema": {"status": "string", "id": "string"}}]},
            {"id": "c2", "critical": False, "input": {"id": "8"},
             "assertions": [{"kind": "json_valid"}]},
        ],
    }
    result = run_bench(payload, tmp_path)
    assert result.baseline.passed == 2
    assert result.candidates[0].passed == 1
    assert result.verdicts[0].verdict == "REGRESSED"
    assert "hard veto" in result.verdicts[0].reasons[0]


def test_equal_quality_and_lower_cost_is_improved(tmp_path):
    script = """
    import json, sys
    case = json.loads(sys.stdin.read())["input"]
    print(json.dumps({"output": json.dumps({"status": "ok", "id": case["id"]}),
                      "cost_usd": float(CASE_COST)}))
    """
    baseline = adapter(tmp_path, "b", script.replace("CASE_COST", "0.02"))
    cheap = adapter(tmp_path, "c", script.replace("CASE_COST", "0.004"))
    payload = {
        "feature": "tickets",
        "budgetUsd": 1.0,
        "monthlyCalls": 10_000,
        "baseline": {"name": "baseline", "command": baseline},
        "candidates": [{"name": "cheap", "command": cheap}],
        "cases": [
            {"id": "c1", "critical": True, "input": {"id": "7"},
             "assertions": [{"kind": "json_schema", "schema": {"status": "string", "id": "string"}}]},
        ],
    }
    result = run_bench(payload, tmp_path)
    assert result.verdicts[0].verdict == "IMPROVED"
    assert result.verdicts[0].monthly_savings_micro_usd is not None
    assert result.verdicts[0].monthly_savings_micro_usd < 0


def test_tool_assertions_and_not_contains():
    from fiscalens.bench import Assertion, _check

    payload = {"tool_calls": ["search"], "tokens": {"output": 10}}
    assert _check(Assertion("tool_called", "search"), "x", payload) is None
    assert _check(Assertion("tool_not_called", "delete"), "x", payload) is None
    assert _check(Assertion("not_contains", "secret"), "public", payload) is None
    assert _check(Assertion("max_output_tokens", 5), "x", payload) is not None
