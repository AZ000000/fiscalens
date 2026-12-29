from __future__ import annotations

import subprocess

from fiscalens.check import check_code, scan_file
from fiscalens.pricing import PriceCatalog

CATALOG = PriceCatalog.load()


def git(root, *args):
    subprocess.run(["git", *args], cwd=root, check=True, capture_output=True, text=True)


def make_repo(tmp_path):
    git(tmp_path, "init")
    git(tmp_path, "config", "user.email", "test@example.com")
    git(tmp_path, "config", "user.name", "test")
    (tmp_path / "app.py").write_text(
        "client.chat.completions.create(model='gpt-4o', max_steps=8)\n", encoding="utf-8"
    )
    git(tmp_path, "add", ".")
    git(tmp_path, "commit", "-m", "base")


def test_downgrading_a_flagship_model_passes(tmp_path):
    make_repo(tmp_path)
    (tmp_path / "app.py").write_text(
        "client.chat.completions.create(model='gpt-4o-mini', max_steps=8)\n", encoding="utf-8"
    )
    result = check_code(tmp_path, "HEAD", CATALOG)
    assert result.verdict == "PASS"
    assert any("gpt-4o" in f.title for f in result.resolved)


def test_upgrading_to_a_pricier_model_is_a_regression(tmp_path):
    make_repo(tmp_path)
    (tmp_path / "app.py").write_text(
        "client.chat.completions.create(model='claude-opus-4-5', max_steps=8)\n", encoding="utf-8"
    )
    result = check_code(tmp_path, "HEAD", CATALOG)
    assert result.verdict == "REGRESSION"
    assert any(shift.direction == "pricier" for shift in result.model_shifts)


def test_missing_step_cap_and_pretty_json_are_flagged():
    text = "const r = await generateText({ model: 'gpt-4o', prompt: JSON.stringify(x, null, 2) })"
    findings = scan_file("app.ts", text, CATALOG)
    rules = {f.rule_id for f in findings}
    assert "L1-01" in rules
    assert "L0-10" in rules
    assert "L2-01" in rules


def test_clean_diff_reports_pass(tmp_path):
    make_repo(tmp_path)
    (tmp_path / "README.md").write_text("docs only\n", encoding="utf-8")
    result = check_code(tmp_path, "HEAD", CATALOG)
    assert result.verdict == "PASS"
    assert result.changed_files == []
