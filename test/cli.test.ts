import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["src/cli.ts", ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function writeTraces(dir: string): string {
  const rows = [];
  for (let i = 0; i < 30; i += 1) {
    rows.push({
      timestamp: `2026-12-0${1 + (i % 9)}T10:00:${String(i).padStart(2, "0")}Z`,
      model: "gpt-4o",
      input_tokens: 4000,
      output_tokens: 200,
      cache_read_tokens: 0,
      session_id: `s${i}`,
      trace_id: `t${i}`,
      feature: "support",
      function_id: "support",
      cost_usd: 0.012,
    });
  }
  const path = join(dir, "traces.jsonl");
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n"), "utf8");
  return path;
}

test("rules command lists tiers", () => {
  const { status, stdout } = runCli(["rules"]);
  assert.equal(status, 0);
  assert.ok(stdout.includes("L0-01"));
  assert.ok(stdout.includes("L2-01"));
  assert.ok(stdout.includes("bench-gated"));
});

test("audit json output is machine readable", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const traces = writeTraces(dir);
  const { status, stdout } = runCli([
    "audit",
    dir,
    "--traces",
    traces,
    "--format",
    "json",
  ]);
  assert.equal(status, 0);
  const payload = JSON.parse(stdout) as {
    schemaVersion: string;
    ledger: { overall: { calls: number } };
    findings: unknown[];
  };
  assert.equal(payload.schemaVersion, "fiscalens.audit.v1");
  assert.equal(payload.ledger.overall.calls, 30);
  assert.ok(payload.findings.length > 0);
});

test("audit markdown contains accounting basis", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const traces = writeTraces(dir);
  const { status, stdout } = runCli([
    "audit",
    dir,
    "--traces",
    traces,
    "--format",
    "markdown",
    "--lang",
    "zh",
  ]);
  assert.equal(status, 0);
  assert.ok(stdout.includes("fiscalens"));
  assert.ok(stdout.includes("| # |"));
});

test("missing traces returns usage error", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const { status } = runCli(["audit", dir]);
  assert.equal(status, 2);
});

test("missing trace file reports a clean error without a stack trace", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const { status, stderr } = runCli(["audit", dir, "--traces", join(dir, "nope.jsonl")]);
  assert.equal(status, 2);
  assert.match(stderr, /fiscalens: ENOENT/);
  assert.ok(!stderr.includes("at readFileSync"));
});

test("project path may appear after --traces", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const traces = writeTraces(dir);
  const { status, stdout } = runCli(["audit", "--traces", traces, dir, "--format", "json"]);
  assert.equal(status, 0);
  const payload = JSON.parse(stdout) as { ledger: { overall: { calls: number } } };
  assert.equal(payload.ledger.overall.calls, 30);
});
