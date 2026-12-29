<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/fiscalens-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/fiscalens.svg" />
    <img src="./docs/assets/fiscalens.svg" alt="fiscalens" width="260" />
  </picture>
</p>

<h3 align="center">找到浪费 · 证明节省 · 守住质量</h3>

<p align="center">
  从纯数值 trace 审计 LLM 花费，用离线时序回放与关键用例基准验证每一项修复，
  只交付同时通过两道闸门的节省。
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-FF5E18?style=flat-square" alt="Apache-2.0 License" /></a>
  <img src="https://img.shields.io/badge/Node-%3E%3D22.18-475569?style=flat-square" alt="Node >= 22.18" />
  <img src="https://img.shields.io/badge/Rules-14%20built--in-0B1220?style=flat-square" alt="14 built-in rules" />
  <img src="https://img.shields.io/badge/Runtime%20deps-0-34D399?style=flat-square" alt="Zero runtime dependencies" />
  <img src="https://img.shields.io/badge/Runs-100%25%20local-FB923C?style=flat-square" alt="100% local" />
</p>

<p align="center">
  <a href="#它做什么">概述</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#如何保证节省是真实的">口径与闸门</a> ·
  <a href="#它能发现什么">规则</a> ·
  <a href="#命令与-ci">CLI 与 CI</a> ·
  <a href="#输入格式">输入格式</a> ·
  <a href="./README.md">English</a>
</p>

<br/>

<p align="center">
  <img src="./docs/assets/report-showcase.svg" alt="fiscalens 审计报告、Gate 1 回放、Gate 2 质量矩阵与 CLI 输出" width="100%" />
</p>

<p align="center">
  <em>示例报告由 <code>npm run demo</code> 本地生成（14 天合成负载：51,632 次调用，$20,845 花费）。</em>
</p>

> [!NOTE]
> **Demo 说明了什么** —— 仓库内置一份合成的 14 天负载，以下数字无需 API Key、完全离线可复现：
> 经质量闸门后已证节省 `$4,314–$6,418`；回放基线相对真实账单拟合误差 **0.9%**；
> 一个更便宜的模型候选因关键用例失败被**硬性否决**。仓库不包含任何生产数据。

---

## 它做什么

随着 Agent 接入更多工具、上下文越来越长，LLM 账单会在不易察觉的地方膨胀：运行中段突然失效的前缀缓存、每一步都重复带入的工具输出、注定失败的 4xx 重试、与任务复杂度不匹配的模型档位。`fiscalens` 把降本变成一个本地、有证据门槛的闭环：

- **纯数值 trace 账本**：读取 CSV/JSONL 日志（兼容常见导出器列名），按 `(providerRequestId, iteration)` 去除重复遥测、区分订阅调用，并把每次调用拆成未缓存输入、缓存读、缓存写、输出、长上下文附加费等桶，以整数微美元计价。
- **14 条内置审计规则**：覆盖前缀缓存、工具 payload、重试与循环、历史膨胀、长上下文悬崖、可观测性缺口、模型档位与推理预算，严格按用户影响排序（`L0 → L1 → L2`）。
- **离线时序回放**：按会话时间顺序在多天日志上模拟前缀缓存，上线前即可给 TTL、窗口裁剪、冷压缩、步数上限、模型替换等策略定价。
- **质量硬否决基准**：在同一批业务用例上对比基线与候选方案（通过本地命令适配器执行）；任何 `critical` 用例失败都会否决候选，无论它多便宜。
- **一份自包含 A4 报告**：摘要、带口径标注的发现项、Gate 1 回放结论与 Gate 2 逐用例矩阵；本地 HTML，浏览器直接打印为 PDF。

没有后端、没有数据库、没有遥测。审计、回放、对比与 PR 守卫完全离线，**不调用任何 LLM**。

---

## 快速开始

需要 **Node.js 22.18+**（Node 24 可直接通过类型剥离运行 TypeScript 源码）。**零运行时依赖**。

```bash
npm run demo          # 14 天合成负载 → .fiscalens/reports/audit-<ts>.html
node src/cli.ts rules # 查看内置规则目录
```

`npm link` 可将 `fiscalens` 暴露为全局命令；`npm install` 仅用于类型检查（`npm run typecheck`）。

**`npm run demo` 做了什么：**
1. 在 `.fiscalens/traces/` 写入数值 fixture（该目录自动生成 `.gitignore`，不会进 git）。
2. 构建账本、运行全部规则，并按本地价格目录为每条发现定价。
3. 对每个会话按时间顺序回放候选缓存策略（`$0`）。
4. 在 12 个业务用例上基准测试推荐的模型变更和一个更便宜但被拒绝的候选。
5. 渲染一份 A4 报告，并在终端打印排序后的摘要。

**运行成本：** 审计、回放、对比与守卫都不调用模型。只有 `fiscalens bench` 会执行你配置的本地适配器命令，并在上报花费达到 `budgetUsd`（默认 `$2`）时停止。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workflow-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./docs/assets/workflow.svg" />
    <img src="./docs/assets/workflow.svg" alt="fiscalens 四阶段工作流：诊断、验证、交付、证明" width="100%" />
  </picture>
</p>

---

## 工作方式

`fiscalens` 是一个确定性的本地引擎，四个命令对应四个阶段：

| 阶段 | 命令 | 输入 | 输出 |
|---|---|---|---|
| **诊断** | `fiscalens audit --traces f` | 数值 trace + 可选工具事件 | 账本、排序后的发现项、报告 |
| **验证** | `fiscalens replay` / `fiscalens bench` | trace / bench 配置 + 本地适配器 | `COST_VERIFIED` / `IMPROVED` 或被否决 |
| **交付** | `fiscalens check --base` | 改动代码文件的 git diff | `PASS` / `WARN` / `REGRESSION` |
| **证明** | `fiscalens compare` | 上线前后的生产 trace | `$/1k calls` 变化与结论 |

全部基于文件、结果确定。Bench 候选通过本地命令适配器执行（`stdin` 传入用例 JSON → `stdout` 返回含 `output`、`tokens`、`cost_usd` 的 JSON），因此真实模型调用只存在于你的适配器与你自己的预算里。

---

## 如何保证节省是真实的

### 1. 先修纯浪费，再动用户体验

发现项按对终端用户的风险自动排序：

- **最前 —— `L0` 零用户影响：** 缓存塌陷、重复计费、无损工具投影、终态 4xx 重试、长上下文悬崖、遥测缺口。
- **其次 —— `L1` 架构/延迟权衡：** 步数爆炸、同一工具重复调用。
- **最后 —— `L2` 质量敏感：** 模型降档、推理预算、历史压缩。

### 2. 不给“猜出来的节省百分比”

每条发现都带记账口径，未验证的钱永远不会被当作节省：

| 口径 | 含义 | 是否计入节省 |
|---|---|---|
| `E` | 基于分桶价格的精确算术 | 是 —— `SHIP` |
| `S` | 离线时序回放验证 | 仅当对应策略返回 `COST_VERIFIED` |
| `A` | 仅可优化花费池 | 否 —— 单独列示，不计入节省 |
| `B` | 需要基准验收 | 仅当 Gate 2 返回 `IMPROVED` |

其他保护措施：

- **全链路使用整数微美元**，舍入不会泄漏到总额。
- **重复遥测在任何计算前剔除**（按 `(providerRequestId, iteration)`）。
- **订阅调用**计数但不计费。
- **未定价模型**如实标为不可归因，而不是靠猜定价。
- **回放自检：** 模拟基线相对真实账单偏差超过 15% 时标记 `MODEL_MISMATCH`，不宣称节省。
- **Bench 硬否决：** 任何 `critical` 用例失败即判定候选 `REGRESSED`，无论多便宜。
- **`compare` 结构校正：** 当流量构成偏移 ≥20% 时，`$/1k calls` 采用 Laspeyres 校正，避免“更多便宜调用”被误当节省。

<details>
<summary>风险层级与证据代号速查</summary>

- **风险层级：** `L0` 零用户影响 · `L1` 架构/延迟权衡 · `L2` 质量敏感（必须 bench）。
- **记账口径：** `E` 精确算术 · `S` 多天回放模拟 · `A` 未验证可优化池 · `B` 基准验收。
- **发现项状态：** `SHIP`、`VERIFIED · SHIP`、`NEEDS REPLAY`、`NEEDS BENCH`、`VERIFIED · BLOCKED`、`TELEMETRY`。

</details>

---

## 它能发现什么

全部 14 条内置规则，按领域分组：

| 领域 | 规则 | 例子 |
|---|---|---|
| 前缀缓存 | `L0-01` `L0-02` `L0-03` | 运行中段缓存塌陷、5 分钟 TTL 未覆盖 1 小时间隔、写了缓存从未读到 |
| 工具与载荷 | `L0-04` `L1-02` | 超大工具输出反复进入上下文、同一轨迹内相同工具调用重复执行 |
| 重试与循环 | `L0-05` `L0-06` `L1-01` | 终态 4xx 重试、工具错误风暴、单次运行达 15+ 步 |
| 上下文增长 | `L2-03` | 历史上下文膨胀到首轮 4 倍以上 |
| 长上下文定价 | `L0-07` | 调用越过长上下文价格悬崖 |
| 可观测性 | `L0-08` `L0-09` | 遥测重复行、缺 usage 字段 / 未定价模型 |
| 模型与推理 | `L2-01` `L2-02` | 轻量流量跑旗舰模型、推理 token 占据输出成本主体 |

运行 `fiscalens rules` 可查看带层级与口径的完整目录。新增一条规则 = 在 `src/rules.ts` 写一个函数，并在 CLI 列表加一行。

---

## 命令与 CI

| 命令 | 说明 | 成本 |
|---|---|---|
| `fiscalens audit . --traces f` | 完整审计；加 `--replay` 和/或 `--bench bench.json` 附带验证页 | 本地 |
| `fiscalens replay --traces f` | 回放 TTL、窗口裁剪、冷压缩、长上下文上限、步数上限策略 | 本地，`$0` |
| `fiscalens bench --config c.json` | 质量硬否决基准；`--fail-on-regression` 在否决时返回非零 | 本地适配器，有预算上限 |
| `fiscalens compare --traces f --split-at ISO` | 上线后 `$/1k calls`、缓存命中、步数、错误率与 30 天外推 | 本地 |
| `fiscalens check . --base origin/main` | 快速静态守卫：新成本发现与更贵模型切换 | 本地，约 1 秒 |
| `fiscalens rules` | 列出内置规则与价格目录版本 | 本地 |
| `fiscalens demo` | 用内置合成负载跑完整流水线 | 本地 |

<details>
<summary>参数、语言与直接 CLI 用法</summary>

```bash
# 中文报告与机器可读输出
fiscalens audit . --traces traces.jsonl --replay --bench bench.json --lang zh
fiscalens audit . --traces traces.jsonl --format json --out audit.html
fiscalens audit . --traces traces.jsonl --format markdown > cost-summary.md

# 指定 feature 与自定义价格目录回放
fiscalens replay --traces traces.jsonl --feature support.copilot --ttl 5m \
  --price-catalog prices.json --out replay.json

# 基准测试，出现回归直接失败
fiscalens bench --config bench.json --fail-on-regression --format json

# 针对部署时间点做上线后对比
fiscalens compare --traces prod-14d.csv --split-at 2026-12-27T12:00:00Z \
  --expected-delta-pct -0.2

# 作为 PR 评论的 markdown 守卫输出
fiscalens check . --base origin/main --format markdown
```

全部参数：`audit --traces <files…> --replay --feature <name> --bench <json> --out <path> --format html|markdown|json --lang en|zh --price-catalog <json>` ·
`replay --traces <files…> --feature <name> --ttl 5m|1h --max-fit-error <pct> --min-savings-pct <pct> --out <json> --format text|json` ·
`bench --config <json> --timeout <s> --fail-on-regression --out <json> --format text|json` ·
`compare --traces <files…> --split-at <ISO> --expected-delta-pct <n> --out <json> --format text|json` ·
`check [path] --base <ref> --format text|markdown`。

</details>

### GitHub Actions 成本守卫

审计、回放、对比与守卫全部离线且无需 API Key。最小 PR 任务示例：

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

`fiscalens check` 在 `REGRESSION`（新增高危发现或切换到更贵模型）时退出码为 `1`，否则为 `0`。

---

## 输入格式

CSV 或 JSONL，仅数值。规范列如下（已内置 OpenAI/Anthropic SDK 日志、Langfuse、PostHog、Helicone/Portkey 与 OpenTelemetry 属性导出的列名别名）：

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

带 `tool_name` 的行会被识别为工具事件，包含 `entered_model_tokens`、`args_hash`、`output_bytes` 与 `status`。不需要也不存储 prompt / completion 文本。

<details>
<summary>可识别的列别名</summary>

- **时间：** `timestamp`、`ts`、`time`、`created_at`、`startTimeUnixNano`、`observed_at`
- **模型：** `model`、`model_id`、`gen_ai.request.model`、`gen_ai.response.model`、`$ai_model`
- **Token：** `input_tokens`、`prompt_tokens`、`usage.prompt_tokens`、`output_tokens`、`completion_tokens`、`cached_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens`
- **身份：** `session_id`、`conversation_id`、`user_id`、`trace_id`、`run_id`、`generation_id`
- **归因：** `feature`、`feature_key`、`surface`、`function_id`、`span_name`、`name`
- **成本与健康：** `cost_usd`、`total_cost_usd`、`duration_ms`、`status`、`error_code`、`provider_request_id`、`iteration`、`prefix_hash`、`service_tier`、`billing_mode`

</details>

---

## 仓库结构

```
src/
  traces.ts     CSV/JSONL 摄入与列名归一化
  pricing.ts    价格目录匹配、缓存/悬崖分桶、微美元计价
  ledger.ts     去重、按 feature/model 汇总、异常运行、稳态日花费
  rules.ts      检测规则、风险层级、证据口径、排序
  replay.ts     时序缓存模拟与策略结论
  bench.ts      断言执行、critical 硬否决、预算上限
  compare.ts    上线前后窗口与 Laspeyres 结构校正
  check.ts      静态 diff 守卫
  report.ts     A4 HTML、Markdown、终端摘要
  demo.ts       合成负载与 fixture
  cli.ts        命令行入口
  data/         公开价格目录
examples/
  bench-adapter.ts   `fiscalens bench` 的确定性示例适配器
test/                38 个 node:test 套件
docs/assets/         标志、流程图与报告示意图
```

---

## 范围与限制

- 已实现 **84 条文档规则中的 14 条**（见[规则](#它能发现什么)）；新增一条是小而可测的改动。
- **输出 HTML 而非 PDF。** 报告按 A4 排版，浏览器直接打印；不捆绑无头浏览器依赖。
- **Bench 使用本地适配器。** 真实厂商调用属于你的适配器、你的 Key 和你的预算；`budgetUsd` 在上报花费触顶时停止。
- **日志需分别上报未缓存输入与缓存桶。** inclusive 口径模型会在计价时归一化，但前缀大小启发式假设规范结构。
- **静态守卫有意保持窄范围。** 它只扫描改动过的 JS/TS/Python 文件中的模型字面量、缺失步数上限与提示词里的 pretty JSON，是 PR 级棘轮，不是完整 AST 审计。
- **Trace 摄入只保留数值字段。** 审计路径不采集 prompt、不读取 `.env`、不发起网络请求。

---

## 开发

```bash
npm test            # 38 个 node:test 用例，无需安装依赖
npm run typecheck   # tsc --noEmit（需先 npm install 安装开发依赖）
npm run demo        # 端到端合成流水线
```

公开价格目录（`src/data/prices.json`）改编自 Apache-2.0 许可的
[trimto](https://github.com/polebug/trimto) 目录；其余实现均为原创。

## License

[Apache-2.0](./LICENSE)
