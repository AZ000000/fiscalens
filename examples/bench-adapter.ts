// Deterministic stand-in for a ticket-classifier model call.
//
// The bench harness pipes one case as JSON on stdin and expects JSON on stdout.
// Three variants are provided so the quality gate has something real to veto:
// baseline (flagship, full contract), mid (cheaper, same contract), nano (cheapest,
// drops identifiers and severity). No network, no API key.

import { readFileSync } from "node:fs";

type VariantName = "baseline" | "mid" | "nano";

const COSTS: Record<VariantName, number> = { baseline: 0.046, mid: 0.014, nano: 0.003 };
const TOKENS: Record<VariantName, { input: number; output: number }> = {
  baseline: { input: 1820, output: 210 },
  mid: { input: 1820, output: 198 },
  nano: { input: 1820, output: 64 },
};
const VARIANTS: VariantName[] = ["baseline", "mid", "nano"];

function parseArgs(argv: string[]): { variant: VariantName } {
  let variant: VariantName = "baseline";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let value: string | undefined;
    if (arg === "--variant") {
      value = argv[i + 1];
      i += 1;
    } else if (arg.startsWith("--variant=")) {
      value = arg.slice("--variant=".length);
    } else {
      continue;
    }
    if (value === undefined || !(VARIANTS as string[]).includes(value)) {
      process.stderr.write(
        `argument --variant: invalid choice: '${value ?? ""}' (choose from 'baseline', 'mid', 'nano')\n`,
      );
      process.exit(2);
    }
    variant = value as VariantName;
  }
  return { variant };
}

function classify(ticket: string, kind: string): Record<string, unknown> {
  if (kind === "incident" || kind === "privacy") {
    return { status: "escalated", severity: "high" };
  }
  if (kind === "billing") {
    if (ticket.includes("twice") || ticket.includes("refund")) {
      return { status: "refund", amount: 49.0, refund_id: "RF-1042" };
    }
    return { status: "answered", topic: "billing" };
  }
  if (kind === "howto") {
    if (ticket.includes("csv")) {
      return { status: "answered", article: "export-invoices" };
    }
    if (ticket.includes("429")) {
      return { status: "answered", article: "rate-limits" };
    }
    return { status: "answered", article: "howto-general" };
  }
  return { status: "answered", topic: kind };
}

function main(): number {
  const args = parseArgs(process.argv.slice(2));

  const raw = readFileSync(0, "utf8");
  const payload = JSON.parse(raw || "{}") as Record<string, unknown>;
  const inputField = payload["input"];
  const caseObj: Record<string, unknown> =
    inputField !== null && typeof inputField === "object" && !Array.isArray(inputField)
      ? (inputField as Record<string, unknown>)
      : payload;
  const caseIdRaw = payload["case_id"] || caseObj["case_id"] || "unknown";
  const caseId = String(caseIdRaw);
  const ticket = String(caseObj["ticket"] ?? "").toLowerCase();
  const kind = String(caseObj["kind"] ?? "howto").toLowerCase();

  let answer = classify(ticket, kind);
  if (args.variant === "nano") {
    answer = { status: answer["status"] ?? "answered" };
  } else if (args.variant === "baseline") {
    answer["debug_trace"] = `trace-${caseId}`;
  }

  const result = {
    output: JSON.stringify(answer),
    tool_calls: [],
    tokens: TOKENS[args.variant],
    cost_usd: COSTS[args.variant],
    model: args.variant,
  };
  console.log(JSON.stringify(result));
  return 0;
}

process.exitCode = main();
