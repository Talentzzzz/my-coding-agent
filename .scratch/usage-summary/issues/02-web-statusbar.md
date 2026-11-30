# 02 窗口：状态行读汇总字段，不再自己求和

Type: task
Status: done
Blocked by: 01

## 目标（一句话）

`statusbar.ts` 读 `UsageTotals` 上已经折好的字段（`totalTokens` / `cacheHitRate` / `uncachedInput` /
`cacheRead` / `output`），删掉三个本地求和函数；tooltip 口径改成新术语（`uncached input`，不再有 `written`）。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/usage-summary/spec.md` —— 步骤 7、8，「目标形状」的口径段，「不做什么」里关于 `MessageUsage`
  的两条。
- `packages/web/src/render/statusbar.ts`（全文 106 行）：`totalTokens` `:82-84`、`cacheHitRate` `:92-95`、
  `promptTokens` `:98-100`；`render` 里 total 席位 `:43-49`、cache 席位 `:51-62`、context 席位 `:64-71`。
- `packages/web/src/state.ts`：`EMPTY_USAGE` / `addUsage` 的导入 `:1-6`、`initialState` 的 `:111`、
  `turn_end` 的折入 `:294-297`、`assistantUsage` `:868-872`、`usageTotal` `:880-884`、`messageUsageOf`
  `:889-899`。
- `packages/web/src/types.ts`：`ViewState.usage` `:300`、`StatusState.usage` `:685`、`MessageUsage`（搜
  `interface MessageUsage`）。
- 形状来源：`packages/domain/src/agent/types.ts` 的 `UsageSummary` / `UsageTotals`（票 01 已改）。

## 改动（逐条）

1. `statusbar.ts`：删 `totalTokens` / `cacheHitRate` 两个函数；total 席位读 `usage.totalTokens`，cache 席位读
   `usage.cacheHitRate`（缺席就 `cache —`），context 席位不变（仍读 `contextTokens` / `contextWindow`）。
2. total 席位的 tooltip 改口径：`${uncachedInput} uncached input, ${cacheRead} read from cache, ${output} output`
   —— `fresh input` 改叫 `uncached input`，**删掉 `${cacheWrite} written`**。
3. cache 席位的 tooltip 同样改：分母用 `uncachedInput + cacheRead`（这是「prompt token」的唯一算法，允许留一个
   一行函数并就地注释它是命中率的分母）；文案 `${cacheRead} read, ${uncachedInput} uncached`，删 `written`。
   百分数格式化仍在本文件（汇总里存的是 0–1 原始比值）。
4. `state.ts` / `types.ts`：类型跟着 domain 自动变；`EMPTY_USAGE`、`addUsage(viewState.usage, usage,
   contextWindow)` 的签名与调用**不动**。全文件检查有没有 `usage.cost` / `usage.input` / `usage.cacheWrite`
   的旧字段读法——只在 `assistantUsage` 那一片出现，那是**消息级** `Usage`，不动。
5. `MessageUsage`（每条回答的 `用量 N tok` 小标签，`usageTotal` / `messageUsageOf`）**一律不动**：它是一次消息
   自己的四字段，与汇总无关。
6. 顺手检查：本文件里出现「fresh」「written」的注释/文案一并改成新口径，不留两个叫法。

## 不要做

- 不动 `packages/domain/**`、`packages/infra/**`、`scripts/**`（分别是票 01 / 03）。
- 不引入字面颜色、不新增 `--dsw-*` 名字（`npm run check` 的 token 审计会拒）。
- 不改 context 席位的百分比算法、不改三个席位的布局与 `warn` 阈值。
- 不给 `ViewState` 加字段、不缓存汇总。

## 验收

```bash
npx tsc -p packages/web/tsconfig.json   # 见下方「编译单元」注记
npm run check                           # 同上，会停在 web 工程这一棒
node scripts/smoke-mux.ts
node scripts/smoke-projection.ts
```

- **编译单元注记（实测确认）**：`packages/web/tsconfig.json` 的 `include` 里还带着
  `../../scripts/smoke-mux-client.ts` 与 `../../scripts/smoke-replay.ts`，那两个旧 `UsageTotals` 夹具是**票 03**
  的地盘。所以本票合入前，web 工程的红是「本票的 `statusbar.ts` + 票 03 的两个夹具」。判定标准是**自己地盘零错**：
  `statusbar.ts` 一条不剩，剩下的错误只许出现在那两个脚本里，逐条记进结果；全绿由 02、03 都合入后的那次合并确认。
- `smoke-projection` 有一条**票前既有**失败（「a new root is named from the message it started with」），与本次无关：
  改完只应有这一条红，把它逐条记进结果，别当回归。
- 本票是纯读侧改动，没有新的算术：改完 `statusbar.ts` 里不应再出现 `usage.input` / `usage.cacheWrite` / `cost`。
- 逐条跑，不要并行跑 smoke。
- 收尾：`Status: done`，`## 结果` 记改动、命令、exit code、与票面的偏差。

## 结果

改动全部在 `packages/web/src/render/statusbar.ts`（13 insertions / 28 deletions）：

- `:45-50` total 席位：读 `usage.totalTokens`；tooltip 改成 `<uncachedInput> uncached input, <cacheRead> read
  from cache, <output> output`，`written` 那行删除。
- `:52,57-63` cache 席位：读 `usage.cacheHitRate`（缺席仍是 `cache —`）；tooltip 分母走 `promptTokens()`，
  文案 `<cacheRead> read, <uncachedInput> uncached`，`fresh` / `written` 都不再出现。
- `:65-73` context 席位与 `warn` 阈值：未动。
- `:77-85` 删 `totalTokens()` / `cacheHitRate()` 两个本地求和函数；保留一行 `promptTokens()`
  （`uncachedInput + cacheRead`），注释写明它是命中率的分母（票面「改动」第 3 条允许）。类文档补一句
  「数字由 infra 在重放时折好，这里只格式化，不求和」。
- `state.ts` / `types.ts` 零改动：`ViewState.usage` / `StatusState.usage` 都是 `UsageTotals`，随 domain
  自动变；`EMPTY_USAGE`、`addUsage(viewState.usage, usage, contextWindow)` 的导入与调用签名不变；
  `MessageUsage` / `usageTotal` / `messageUsageOf`（消息级 `Usage`）未动，`state.ts:882` 的
  `usage.input + …` 属于那一片。
- grep 自检：`statusbar.ts` 里无 `usage.input` / `usage.cacheWrite` / `cost` / `fresh` / `written`。

命令与 exit code（逐条跑，smoke 未并行）：

| 命令 | exit |
| --- | --- |
| `npx tsc -p packages/web/tsconfig.json`（改前，红） | 2 |
| `npx tsc -p packages/web/tsconfig.json`（改后） | 2（仅票 03 两处） |
| `npm run check` | 2（根 tsc 绿，停在 web tsc 这一棒） |
| `node scripts/check-tokens.ts packages/web/src/tokens.css packages/web/src/style.css` | 0（137 defined / 111 referenced） |
| `node scripts/check-layering.ts` | 0 |
| `node scripts/smoke-mux.ts` | 0 |
| `node scripts/smoke-projection.ts` | 1（唯一失败是票前既有那条） |

`statusbar.ts` 现在读的字段：`usage.totalTokens`、`usage.cacheHitRate`、`usage.uncachedInput`、
`usage.cacheRead`、`usage.output`、`usage.contextTokens`、`usage.contextWindow`。

web tsc 剩余错误（两条，都在票 03 的地盘，未碰）：

- `scripts/smoke-mux-client.ts(126,12): error TS2353: … 'input' does not exist in type 'UsageTotals'.`
- `scripts/smoke-replay.ts(19,2): error TS2353: … 'input' does not exist in type 'UsageTotals'.`

`npm run check` 的 `&&` 链在 web tsc 短路，token 审计与分层守卫因此单独跑，均 exit 0。

`smoke-projection` 唯一失败：`a new root is named from the message it started with`（票前既有，非回归）。

偏差：

- 票面「改动」1 点名删 `totalTokens` / `cacheHitRate` 两个函数，spec 步骤 7 说三个都删；按票面第 3 条
  保留了一行 `promptTokens()`——它已改为读 `uncachedInput + cacheRead`，不再是旧的
  `input + cacheRead + cacheWrite` 求和，tooltip 分母用它。
- 其余无偏差：未动 `packages/domain/**`、`packages/infra/**`、`scripts/**`、`docs/**`，未加字面颜色或
  新 `--dsw-*` 名字。

