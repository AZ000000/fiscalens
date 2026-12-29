import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkCode, scanFile } from "../src/check.ts";
import { PriceCatalog } from "../src/pricing.ts";

const CATALOG = PriceCatalog.load();

function git(root: string, ...args: string[]): void {
  execFileSync("git", args, { cwd: root, stdio: "pipe" });
}

function makeRepo(root: string): void {
  git(root, "init");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "test");
  writeFileSync(
    join(root, "app.py"),
    "client.chat.completions.create(model='gpt-4o', max_steps=8)\n",
    "utf8",
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "base");
}

test("downgrading a flagship model passes", () => {
  const root = mkdtempSync(join(tmpdir(), "fiscalens-"));
  makeRepo(root);
  writeFileSync(
    join(root, "app.py"),
    "client.chat.completions.create(model='gpt-4o-mini', max_steps=8)\n",
    "utf8",
  );
  const result = checkCode(root, "HEAD", CATALOG);
  assert.equal(result.verdict, "PASS");
  assert.ok(result.resolved.some((f) => f.title.includes("gpt-4o")));
});

test("upgrading to a pricier model is a regression", () => {
  const root = mkdtempSync(join(tmpdir(), "fiscalens-"));
  makeRepo(root);
  writeFileSync(
    join(root, "app.py"),
    "client.chat.completions.create(model='claude-opus-4-5', max_steps=8)\n",
    "utf8",
  );
  const result = checkCode(root, "HEAD", CATALOG);
  assert.equal(result.verdict, "REGRESSION");
  assert.ok(result.model_shifts.some((shift) => shift.direction === "pricier"));
});

test("missing step cap and pretty json are flagged", () => {
  const text =
    "const r = await generateText({ model: 'gpt-4o', prompt: JSON.stringify(x, null, 2) })";
  const findings = scanFile("app.ts", text, CATALOG);
  const rules = new Set(findings.map((f) => f.rule_id));
  assert.ok(rules.has("L1-01"));
  assert.ok(rules.has("L0-10"));
  assert.ok(rules.has("L2-01"));
});

test("clean diff reports pass", () => {
  const root = mkdtempSync(join(tmpdir(), "fiscalens-"));
  makeRepo(root);
  writeFileSync(join(root, "README.md"), "docs only\n", "utf8");
  const result = checkCode(root, "HEAD", CATALOG);
  assert.equal(result.verdict, "PASS");
  assert.deepEqual(result.changed_files, []);
});
