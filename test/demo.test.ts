import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";

import { writeFixtures } from "../src/demo.ts";
import { PriceCatalog } from "../src/pricing.ts";

test("demo bench config points at the bundled adapter by absolute path", () => {
  const dir = mkdtempSync(join(tmpdir(), "fiscalens-"));
  const fixtures = writeFixtures(join(dir, "traces"), PriceCatalog.load());
  const bench = JSON.parse(readFileSync(fixtures.bench, "utf8")) as {
    baseline: { command: string };
    candidates: { command: string }[];
  };
  const commands = [bench.baseline.command, ...bench.candidates.map((c) => c.command)];
  for (const command of commands) {
    const adapter = /"([^"]*bench-adapter\.ts)"/.exec(command)?.[1] ?? "";
    assert.ok(adapter.length > 0, command);
    assert.ok(isAbsolute(adapter), adapter);
  }
});
