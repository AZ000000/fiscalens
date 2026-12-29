<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/fiscalens-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/fiscalens.svg" />
    <img src="./docs/assets/fiscalens.svg" alt="fiscalens" width="260" />
  </picture>
</p>

<h3 align="center">Find the waste. Prove the savings. Keep the quality.</h3>

<p align="center">
  Audit LLM spend from numeric traces, verify fixes with an offline chronological replay and a
  critical-case benchmark, and ship only savings that survive both gates.
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-FF5E18?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-475569?style=flat-square" alt="Node >= 22.18" />
  <img src="https://img.shields.io/badge/Rules-14%20built--in-0B1220?style=flat-square" alt="14 built-in rules" />
  <img src="https://img.shields.io/badge/Runtime%20deps-0-34D399?style=flat-square" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/Runs-100%25%20local-FB923C?style=flat-square" alt="100% local" />
</p>

<p align="center">
  <a href="#what-fiscalens-does">Overview</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#how-fiscalens-keeps-savings-honest">Quality Controls</a> ·
  <a href="#what-it-catches">Rules</a> ·
  <a href="#commands-and-ci">CLI &amp; CI</a> ·
  <a href="#input-format">Input</a> ·
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<br/>

<p align="center">
  <img src="./docs/assets/report-showcase.svg" alt="fiscalens audit report, Gate 1 replay, Gate 2 quality matrix and CLI output" width="100%" />
</p>

<p align="center">
  <em>Sample report generated locally via <code>npm run demo</code> (14-day synthetic workload: 51,632 calls, $20,845 spend).</em>
</p>

> [!NOTE]
> **What the demo shows** — a synthetic 14-day workload built into the repo, so every number below is
> reproducible offline with no API key: `$4,314–$6,418` in verified savings after the quality gates, a
> replay baseline that fits the real bill within **0.9%**, and a cheaper model variant that is
> **hard-vetoed** because it fails critical business cases. No production data is bundled.

---

## What fiscalens does

As agents add tools and longer contexts, LLM bills grow in places that are easy to miss: prefixes
that stop caching mid-run, tool payloads re-sent every step, retries that can never succeed, and
models priced above the job. `fiscalens` turns cost reduction into a local, evidence-gated loop:

- **Numeric trace ledger:** ingests CSV/JSONL logs across common exporters, removes duplicate
  telemetry, separates subscription calls, and prices every bucket — uncached input, cache read,
  cache write, output, long-context surcharge — in integer micro-USD.
- **14 built-in audit rules:** covers prompt caching, tool payloads, retries and loops, history
  growth, long-context cliffs, observability gaps, model tiering and reasoning budgets, ranked
  strictly by user impact (`L0 → L1 → L2`).
- **Offline chronological replay:** replays multi-day sessions against a simulated prefix cache to
  price TTL, window-cut, compaction, step-cap and model policies before you touch production.
- **Quality hard-veto benchmark:** runs baseline and candidates on the same business cases through
  local command adapters; any failed `critical` case blocks the candidate regardless of price.
- **One self-contained A4 report:** summary, findings with accounting basis, Gate 1 replay verdicts
  and Gate 2 per-case matrix — local HTML, printable to PDF from any browser.

No backend, no database, no telemetry. Audit, replay, compare and the PR guard are fully offline and
make **zero LLM calls**.

---

## Quick start

Requires **Node.js 22.18+** (Node 24 runs the TypeScript sources directly via type stripping).
There are **no runtime dependencies**.

```bash
npm run demo          # synthetic 14-day workload → .fiscalens/reports/audit-<ts>.html
node src/cli.ts rules # inspect the built-in rule catalog
```

`npm link` exposes the `fiscalens` command globally; `npm install` is only needed for typechecking
(`npm run typecheck`).

**What `npm run demo` does:**
1. Writes numeric fixtures to `.fiscalens/traces/` (kept out of git by a generated `.gitignore`).
2. Builds the ledger, runs all rules, and prices each finding from the local price catalog.
3. Replays every session chronologically against candidate cache policies (`$0`).
4. Benchmarks the recommended model change and a cheaper rejected one on 12 business cases.
5. Renders one A4 report and prints the ranked summary to the terminal.

**Running cost:** audit, replay, compare and check never call a model. Only `fiscalens bench`
executes the local adapter commands you configure, and it stops when reported spend reaches
`budgetUsd` (default `$2`).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workflow.svg" />
    <img src="./docs/assets/workflow.svg" alt="fiscalens four-stage workflow: Diagnose, Verify, Ship, Prove" width="100%" />
  </picture>
</p>

---

## How it works

`fiscalens` is one deterministic local engine split into four commands that map to the four stages:

| Stage | Command | Input | Output |
|---|---|---|---|
| **Diagnose** | `fiscalens audit --traces f` | Numeric traces + optional tool events | Ledger, ranked findings, report |
| **Verify** | `fiscalens replay` / `fiscalens bench` | Traces / bench config + local adapter | `COST_VERIFIED` / `IMPROVED` or a veto |
| **Ship** | `fiscalens check --base` | Git diff of changed code files | `PASS` / `WARN` / `REGRESSION` |
| **Prove** | `fiscalens compare` | Before/after production traces | `$/1k calls` delta and verdict |

Everything is deterministic and file-based. Bench candidates are executed with a local command
adapter (`stdin` case JSON → `stdout` JSON with `output`, `tokens`, `cost_usd`), so a live provider
call — if you want one — lives in your adapter and in your budget.

---

## How fiscalens keeps savings honest

### 1. Fix pure waste before touching user experience

Findings are automatically ordered by risk to end users:

- **First — `L0` zero user impact:** cache drops, duplicate billing, lossless tool projection,
  terminal 4xx retries, long-context cliffs, telemetry gaps.
- **Next — `L1` architecture or latency tradeoffs:** step explosion, repeated identical tool calls.
- **Last — `L2` quality-sensitive:** model downgrades, reasoning budgets, history compaction.

### 2. No guessed savings percentages

Every finding carries an accounting basis, and unverified money is never reported as savings:

| Basis | Meaning | Counted as savings? |
|---|---|---|
| `E` | Exact arithmetic over priced token buckets | Yes — `SHIP` |
| `S` | Offline chronological replay | Only when the matching policy returns `COST_VERIFIED` |
| `A` | Addressable spend pool only | No — shown separately, never added to savings |
| `B` | Benchmark-gated | Only when Gate 2 returns `IMPROVED` |

Additional safeguards:

- **Money is integer micro-USD** end to end; rounding never leaks into a total.
- **Duplicate telemetry is removed** by `(providerRequestId, iteration)` before any math.
- **Subscription calls** are counted but not billed.
- **Unpriced models** are reported as unattributed instead of priced by guesswork.
- **Replay sanity check:** if the simulated baseline drifts more than 15% from the real bill, the
  run is marked `MODEL_MISMATCH` rather than claiming a saving.
- **Bench hard veto:** any failed `critical` case marks the candidate `REGRESSED`, no matter how
  cheap it is.
- **`compare` mix adjustment:** when traffic composition shifts by ≥20%, headline `$/1k calls` uses
  a Laspeyres adjustment so serving more cheap calls cannot masquerade as savings.

<details>
<summary>Report tiers and evidence codes at a glance</summary>

- **Risk tiers:** `L0` zero user impact · `L1` architecture/latency check · `L2` quality-sensitive
  (bench required).
- **Accounting basis:** `E` exact arithmetic · `S` multi-day replay simulation · `A` unverified
  addressable pool · `B` benchmark-gated.
- **Finding statuses:** `SHIP`, `VERIFIED · SHIP`, `NEEDS REPLAY`, `NEEDS BENCH`,
  `VERIFIED · BLOCKED`, `TELEMETRY`.

</details>

---

## What it catches

All 14 built-in rules, grouped by area:

| Area | Rules | Examples |
|---|---|---|
| Prompt caching | `L0-01` `L0-02` `L0-03` | mid-run cache collapse, 5-minute TTL misses covered by 1h, cache writes never read |
| Tool and payloads | `L0-04` `L1-02` | oversized tool output re-entering context, identical tool calls repeated in a run |
| Retries and loops | `L0-05` `L0-06` `L1-01` | terminal 4xx retried, tool error storms, runs reaching 15+ steps |
| Context growth | `L2-03` | history growing 4× beyond the first turn |
| Long-context pricing | `L0-07` | calls crossing the long-context price cliff |
| Observability | `L0-08` `L0-09` | duplicate telemetry rows, missing usage / unpriced models |
| Models and reasoning | `L2-01` `L2-02` | flagship model on light traffic, reasoning tokens dominating output cost |

Run `fiscalens rules` to print the catalog with tiers and evidence codes. A new rule is one
function in `src/rules.ts` plus a row in the CLI catalog.

---

## Commands and CI

| Command | Description | Cost |
|---|---|---|
| `fiscalens audit . --traces f` | Full audit; add `--replay` and/or `--bench bench.json` to attach verification pages | local |
| `fiscalens replay --traces f` | Timeline replay of TTL, window-cut, cold-compaction, long-context-cap and step-cap policies | local, `$0` |
| `fiscalens bench --config c.json` | Quality hard-veto benchmark; `--fail-on-regression` exits non-zero on a veto | local adapter, capped |
| `fiscalens compare --traces f --split-at ISO` | Post-deploy `$/1k calls`, cache hit, steps/run, error rate and 30-day projection | local |
| `fiscalens check . --base origin/main` | Fast static diff guard for new cost findings and pricier model shifts | local, ~1s |
| `fiscalens rules` | List built-in rules and the loaded price catalog version | local |
| `fiscalens demo` | Run the whole pipeline on the bundled synthetic workload | local |

<details>
<summary>Flags, languages and direct CLI usage</summary>

```bash
# Chinese report and machine-readable output
fiscalens audit . --traces traces.jsonl --replay --bench bench.json --lang zh
fiscalens audit . --traces traces.jsonl --format json --out audit.html
fiscalens audit . --traces traces.jsonl --format markdown > cost-summary.md

# Replay one feature with a custom price catalog
fiscalens replay --traces traces.jsonl --feature support.copilot --ttl 5m \
  --price-catalog prices.json --out replay.json

# Benchmark with a hard failure on regressions
fiscalens bench --config bench.json --fail-on-regression --format json

# Post-deploy comparison against a deploy timestamp
fiscalens compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z \
  --expected-delta-pct -0.2

# Pre-merge guard as markdown for a PR comment
fiscalens check . --base origin/main --format markdown
```

All flags: `audit --traces <files…> --replay --feature <name> --bench <json> --out <path> --format html|markdown|json --lang en|zh --price-catalog <json>` ·
`replay --traces <files…> --feature <name> --ttl 5m|1h --max-fit-error <pct> --min-savings-pct <pct> --out <json> --format text|json` ·
`bench --config <json> --timeout <s> --fail-on-regression --out <json> --format text|json` ·
`compare --traces <files…> --split-at <ISO> --expected-delta-pct <n> --out <json> --format text|json` ·
`check [path] --base <ref> --format text|markdown`.

</details>

### GitHub Actions cost guard

The audit, replay, compare and check paths are offline and need no API key. A minimal PR job:

```yaml
name: fiscalens cost guard
on: [pull_request]
jobs:
  cost-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - run: npm test
      - run: node src/cli.ts check . --base origin/${{ github.base_ref }} --format markdown
      - run: node src/cli.ts audit . --traces traces.jsonl --replay --format markdown >> "$GITHUB_STEP_SUMMARY"
```

`fiscalens check` exits `1` on `REGRESSION` (new high-severity finding or a pricier model shift) and
`0` otherwise.

---

## Input format

CSV or JSONL, numeric only. Canonical columns (aliases for OpenAI/Anthropic SDK logs, Langfuse,
PostHog, Helicone/Portkey and OpenTelemetry attribute dumps are built in):

```json
{
  "timestamp": "2026-12-01T10:00:00Z",
  "model": "claude-sonnet-4-5",
  "input_tokens": 4200,
  "cache_read_tokens": 151000,
  "cache_write_tokens": 800,
  "output_tokens": 640,
  "reasoning_tokens": 0,
  "session_id": "s-42",
  "trace_id": "run-42",
  "feature": "support.copilot",
  "function_id": "support.copilot",
  "status": "ok",
  "error_code": null,
  "duration_ms": 1840,
  "cost_usd": 0.0412,
  "eligible_prefix_tokens": 156000,
  "prefix_hash": "p-42-v3",
  "provider_request_id": "req-42-3",
  "iteration": 3
}
```

Rows carrying `tool_name` are ingested as tool events with `entered_model_tokens`, `args_hash`,
`output_bytes` and `status`. Prompt and completion text are never required or stored.

<details>
<summary>Recognized column aliases</summary>

- **Timestamp:** `timestamp`, `ts`, `time`, `created_at`, `startTimeUnixNano`, `observed_at`
- **Model:** `model`, `model_id`, `gen_ai.request.model`, `gen_ai.response.model`, `$ai_model`
- **Tokens:** `input_tokens`, `prompt_tokens`, `usage.prompt_tokens`, `output_tokens`,
  `completion_tokens`, `cached_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`
- **Identity:** `session_id`, `conversation_id`, `user_id`, `trace_id`, `run_id`, `generation_id`
- **Attribution:** `feature`, `feature_key`, `surface`, `function_id`, `span_name`, `name`
- **Cost and health:** `cost_usd`, `total_cost_usd`, `duration_ms`, `status`, `error_code`,
  `provider_request_id`, `iteration`, `prefix_hash`, `service_tier`, `billing_mode`

</details>

---

## Repository layout

```
src/
  traces.ts     CSV/JSONL ingestion and alias normalization
  pricing.ts    price catalog matching, cache/cliff buckets, micro-USD
  ledger.ts     dedupe, per-feature/per-model spend, outlier runs, steady state
  rules.ts      detectors, risk tiers, evidence basis, ranking
  replay.ts     chronological cache simulation and policy verdicts
  bench.ts      assertion runner, critical veto, budget cap
  compare.ts    post-deploy windows and Laspeyres mix adjustment
  check.ts      static diff guard
  report.ts     A4 HTML, Markdown, terminal
  demo.ts       synthetic workload and fixtures
  cli.ts        command line entry
  data/         public price catalog
examples/
  bench-adapter.ts   deterministic stand-in adapter for `fiscalens bench`
test/                38 node:test suites
docs/assets/         logo, workflow and report illustrations
```

---

## Scope and limits

- **14 of 84 rules** are implemented (see [Rules](#what-it-catches)); the engine makes adding one a
  small, testable change.
- **HTML, not PDF, output.** The report is A4-sized and print-ready; no headless browser dependency
  is bundled.
- **Bench uses local adapters.** Provider SDK calls belong in your adapter, with your keys and your
  budget; `budgetUsd` stops the run when reported spend reaches the cap.
- **Logs must report uncached input and cache buckets separately.** Inclusive-input providers are
  normalized at pricing time, but prefix-size heuristics assume the canonical shape.
- **The static guard is deliberately narrow.** It scans changed JS/TS/Python files for model
  literals, missing step caps and pretty-printed JSON in prompts; it is a PR ratchet, not a full
  AST audit.
- **Trace ingestion stores numeric fields only.** There is no prompt capture, no `.env` read and no
  network call in the audit path.

---

## Development

```bash
npm test            # 38 node:test cases, no install required
npm run typecheck   # tsc --noEmit (after npm install for dev dependencies)
npm run demo        # end-to-end synthetic pipeline
```

Public price catalog (`src/data/prices.json`) is adapted from the Apache-2.0 licensed
[trimto](https://github.com/polebug/trimto) catalog. Everything else is original.

## License

[Apache-2.0](./LICENSE)
