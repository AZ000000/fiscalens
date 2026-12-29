import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runBench } from "../src/bench.ts";

function adapter(dir: string, name: string, body: string): string {
  const path = join(dir, `${name}.mjs`);
  writeFileSync(path, body, "utf8");
  return `${process.execPath} ${path}`;
}

test("cheaper variant with a missing field is vetoed", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const baseline = adapter(
    dir,
    "baseline",
    `import { readFileSync } from "node:fs";
const payload = JSON.parse(readFileSync(0, "utf8"));
const input = payload.input;
console.log(JSON.stringify({
  output: JSON.stringify({ status: "ok", id: input.id }),
  cost_usd: 0.02,
  tokens: { input: 100, output: 20 },
}));
`,
  );
  const cheap = adapter(
    dir,
    "cheap",
    `import { readFileSync } from "node:fs";
readFileSync(0, "utf8");
console.log(JSON.stringify({
  output: JSON.stringify({ status: "ok" }),
  cost_usd: 0.002,
  tokens: { input: 100, output: 10 },
}));
`,
  );
  const payload = {
    feature: "tickets",
    budgetUsd: 1.0,
    baseline: { name: "baseline", adapter: "command", command: baseline },
    candidates: [{ name: "cheap", adapter: "command", command: cheap }],
    cases: [
      {
        id: "c1",
        critical: true,
        input: { id: "7" },
        assertions: [{ kind: "json_schema", schema: { status: "string", id: "string" } }],
      },
      {
        id: "c2",
        critical: false,
        input: { id: "8" },
        assertions: [{ kind: "json_valid" }],
      },
    ],
  };
  const result = runBench(payload, dir);
  assert.equal(result.baseline.passed, 2);
  assert.equal(result.candidates[0].passed, 1);
  assert.equal(result.verdicts[0].verdict, "REGRESSED");
  assert.ok(result.verdicts[0].reasons[0].includes("hard veto"));
});

test("equal quality and lower cost is improved", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const script = (cost: number): string => `import { readFileSync } from "node:fs";
const payload = JSON.parse(readFileSync(0, "utf8"));
const input = payload.input;
console.log(JSON.stringify({
  output: JSON.stringify({ status: "ok", id: input.id }),
  cost_usd: ${cost},
}));
`;
  const baseline = adapter(dir, "b", script(0.02));
  const cheap = adapter(dir, "c", script(0.004));
  const payload = {
    feature: "tickets",
    budgetUsd: 1.0,
    monthlyCalls: 10_000,
    baseline: { name: "baseline", command: baseline },
    candidates: [{ name: "cheap", command: cheap }],
    cases: [
      {
        id: "c1",
        critical: true,
        input: { id: "7" },
        assertions: [{ kind: "json_schema", schema: { status: "string", id: "string" } }],
      },
    ],
  };
  const result = runBench(payload, dir);
  assert.equal(result.verdicts[0].verdict, "IMPROVED");
  assert.notEqual(result.verdicts[0].monthly_savings_micro_usd, null);
  assert.ok((result.verdicts[0].monthly_savings_micro_usd ?? 0) < 0);
});

test("tool assertions and not_contains", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const script = adapter(
    dir,
    "tools",
    `import { readFileSync } from "node:fs";
readFileSync(0, "utf8");
console.log(JSON.stringify({
  output: "public",
  tool_calls: ["search"],
  tokens: { output: 10 },
}));
`,
  );
  const payload = {
    feature: "tickets",
    budgetUsd: 1.0,
    baseline: { name: "baseline", command: script },
    candidates: [],
    cases: [
      {
        id: "pass",
        critical: false,
        input: {},
        assertions: [
          { kind: "tool_called", value: "search" },
          { kind: "tool_not_called", value: "delete" },
          { kind: "not_contains", value: "secret" },
        ],
      },
      {
        id: "fail",
        critical: false,
        input: {},
        assertions: [{ kind: "max_output_tokens", value: 5 }],
      },
    ],
  };
  const result = runBench(payload, dir);
  assert.equal(result.baseline.outcomes[0].passed, true);
  assert.equal(result.baseline.outcomes[1].passed, false);
  assert.ok(result.baseline.outcomes[1].failed[0].includes("max_output_tokens"));
});
