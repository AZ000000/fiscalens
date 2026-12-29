# fiscalens

Find LLM cost waste. Prove the savings. Keep answer quality.

`fiscalens` audits LLM spend across logs and code, replays multi-day traffic offline to price
counterfactual policies, benchmarks candidate changes on business cases, and only reports a saving
once the evidence tier behind it is satisfied. It is a local Node.js CLI (Node 22.18+), has no
backend, no database and no telemetry, reads numeric traces only, and never calls a model for the
audit, replay or CI paths.

The pipeline follows the four documented stages: **Diagnose → Verify → Ship PR-by-PR → Prove in prod.**

## Quick start

Requires Node.js 22.18+ (Node 24 runs the TypeScript sources directly via type stripping).

```bash
npm run demo          # synthetic 14-day workload, full pipeline, HTML report
node src/cli.ts audit . --traces traces.jsonl --replay --bench bench.json
node src/cli.ts rules # list built-in rules
```

`npm install` is only needed for typechecking (`npm run typecheck`); there are no runtime
dependencies.

The demo writes fixtures and reports under `.fiscalens/` (git-ignored):

```
.fiscalens/traces/traces.jsonl       14 days of numeric call records
.fiscalens/traces/tool_events.jsonl  tool calls with tokens re-entering the context
.fiscalens/traces/cases.jsonl        12 business cases, 6 of them critical
.fiscalens/traces/bench.json         baseline + candidate bench config
.fiscalens/reports/audit-*.html      A4 report: summary, Gate 1 replay, Gate 2 matrix
```

## Commands

| Command | What it does | Cost |
|---|---|---|
| `fiscalens audit . --traces f` | Ledger + rules, optional `--replay`, optional `--bench`, one report | local |
| `fiscalens replay --traces f` | Chronological prefix-cache replay of TTL / window / compaction / step / model policies | local |
| `fiscalens bench --config c.json` | Runs baseline and candidates through local command adapters, hard-vetoes critical failures | local adapter |
| `fiscalens compare --traces f --split-at ISO` | Post-deploy `$/1k calls` with Laspeyres mix adjustment | local |
| `fiscalens check . --base origin/main` | Static pre-merge guard: new cost findings, pricier model shifts | local, ~1s |
| `fiscalens rules` | Built-in rule catalog with tiers and evidence basis | local |

All commands accept `--lang zh` for Chinese reports, `--price-catalog` to override rates, and
`--format json|markdown` where machine-readable or CI output is wanted.

## How savings stay honest

Findings are ordered by user impact and never mixed:

- **L0** — zero user-visible change: cache drops, duplicate billing, lossless tool projection,
  terminal 4xx retries, long-context cliff crossings, telemetry gaps.
- **L1** — architecture or latency tradeoff: step explosion, repeated identical tool calls.
- **L2** — quality-sensitive: model downgrade, reasoning budget, history compaction.

Each finding carries an accounting basis:

| Basis | Meaning | Shippable? |
|---|---|---|
| `E` | exact arithmetic over priced buckets | yes, as `SHIP` |
| `S` | offline chronological replay | yes only when the matching policy verifies |
| `A` | addressable spend pool only | no, shown as pool, never as savings |
| `B` | benchmark-gated | yes only when Gate 2 returns `IMPROVED` |

Other rules that keep the numbers defensible:

- Money is integer micro-USD end to end, so rounding never leaks into a total.
- Duplicate telemetry (`providerRequestId` + iteration) is removed before anything is counted.
- Fixed-quota subscription calls are counted but not billed.
- Unpriced models are reported as unattributed instead of being priced by guesswork.
- Replay marks `MODEL_MISMATCH` when its simulated baseline drifts more than 15% from the real bill.
- A bench candidate that fails any `critical` case is `REGRESSED` no matter how cheap it is.

## Input format

CSV or JSONL, numeric only. Canonical columns (aliases for OpenAI/Anthropic SDK logs, Langfuse,
PostHog, Helicone/Portkey, OpenTelemetry dumps are built in):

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

Rows that carry `tool_name` are ingested as tool events (`entered_model_tokens`, `args_hash`,
`output_bytes`). Prompt and completion text are never required or stored.

## Built-in rules

`L0-01` mid-run cache collapse · `L0-02` short-TTL misses · `L0-03` cache writes never read ·
`L0-04` oversized tool payloads · `L0-05` terminal 4xx retries · `L0-06` tool error storms ·
`L0-07` long-context cliffs · `L0-08` duplicate telemetry · `L0-09` telemetry gaps ·
`L1-01` step explosion · `L1-02` repeated identical tool calls · `L2-01` flagship on light traffic ·
`L2-02` reasoning-heavy outputs · `L2-03` history bloat.

## Layout

```
src/
  traces.ts     CSV/JSONL ingestion and alias normalization
  pricing.ts    price catalog matching, cache/cliff buckets, micro-USD
  ledger.ts     dedupe, per-feature/per-model spend, outlier runs, steady state
  rules.ts      detectors, risk tiers, evidence basis, ranking
  replay.ts     chronological cache simulation and policy verdicts
  bench.ts      assertion runner, critical veto, budget cap
  compare.ts    post-deploy windows and mix adjustment
  check.ts      static diff guard
  report.ts     A4 HTML, Markdown, terminal
  demo.ts       synthetic workload and fixtures
  cli.ts        command line
examples/
  bench-adapter.ts   deterministic stand-in adapter for `fiscalens bench`
test/                  node:test suites
```

## Scope and limits

- Bench variants run through a **local command adapter** (`stdin` case JSON → `stdout` JSON with
  `output`, `tokens`, `cost_usd`). Live provider calls belong in your adapter and its own budget,
  which is why `budgetUsd` is enforced per run.
- The report is A4 HTML; print to PDF from any browser (no headless PDF dependency is bundled).
- 14 rules are implemented from the documented 84-rule catalog; adding one is a function in
  `rules.ts` plus a row in `fiscalens rules`.
- Logs must report uncached input and cache buckets separately; inclusive-input providers are
  handled at pricing time but prefix-size metrics assume the canonical shape.

Public price catalog (`src/data/prices.json`) is adapted from the Apache-2.0 licensed
[trimto](https://github.com/polebug/trimto) catalog. Everything else here is original.

## License

Apache-2.0. See [LICENSE](LICENSE).
