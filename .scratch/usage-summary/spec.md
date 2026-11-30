# 用量汇总：视图只带几个数，不保留明细数组

Status: done
日期：2026-11-30（六张票全部 resolved：01 核心 / 02 窗口 / 03 夹具 / 04 文档 / 05 全量验收 / 06 code-review 修复）
范围：domain / infra / web 的 usage 形状与消费点；不改 `.jsonl` 行格式。

## 一句话

把 `SessionLedgerView.usageRecords: Usage[]`（以及 `Session.usageRecords`）换成一份由 infra 在重放时算好的
`UsageSummary`——总 token、缓存命中率、未缓存输入、缓存读取、输出五个值；domain 不再求和，只把
`contextTokens` / `contextWindow` 补上去。

## 执行前读

- 先跑一次 `npm run check` 确认基线是绿的（0097 落地的状态）。
- `docs/architecture.md` 的 *谁拥有一个会话* 与 *用量是按文件记的账* 两段。
- `docs/adr/0035-ledger-sinks-below-port.md`（视图形状的来源）、`docs/adr/0097-message-carries-its-entry-id.md`
  （最近一次同类收敛：能挂在事实上就别开平行结构）。
- `docs/agents/issue-tracker.md`（本文件为什么在 `.scratch/` 下）。

新窗口的开场白可以直接是：**「读 `.scratch/usage-summary/spec.md`，按步骤执行；有歧义先问，不要自行扩大范围。」**

## 现在的形状

- infra 的 `projectView` 遍历**整份文件**，把每条 `jsonUsage` 收进 `usageRecords: Usage[]`。
- `Session.usageRecords` 跟着视图走；`fillSession` / `adoptView` 整体替换；`adoptAppend` 在追加 assistant
  消息时自己 push 一份；`appendUsage` push 非消息行的一份；不落盘会话的压缩在 `ContextManager` 里 push。
- 唯一消费者是 `agent.ts` 的 `sessionUsage(session, contextWindow)`：把数组求和成 `UsageTotals`，再从
  活跃分支最后一条 assistant 消息取 `contextTokens`。
- 加起来是二十来行机械代码，换来一个每份视图都要携带、却只被求和一次的数组。

## 目标形状

```ts
/** 一份账本（整份文件、文件序）的用量汇总，重放时算好。 */
export interface UsageSummary {
	/** 总用量：uncachedInput + cacheRead + output。 */
	totalTokens: number;
	/** cacheRead / (uncachedInput + cacheRead)；没有 prompt token 时缺席（0–1，不是百分数）。 */
	cacheHitRate?: number;
	/** 未命中缓存的输入：provider 的 input_tokens + cache_creation_input_tokens。 */
	uncachedInput: number;
	/** 从供应商缓存读回的输入。 */
	cacheRead: number;
	/** 生成的输出。 */
	output: number;
}

/** 快照上的用量：汇总 + 上下文表要的两个值。 */
export interface UsageTotals extends UsageSummary {
	/** 活跃分支最后一次请求的上下文占用（不是累计值）。 */
	contextTokens: number;
	contextWindow: number;
}
```

口径（必须按这个写，否则数字对不上）：

```
prompt      = input + cacheWrite + cacheRead
uncached    = input + cacheWrite          // 「未缓存输入」含写缓存的那部分
totalTokens = uncached + cacheRead + output
cacheHitRate = cacheRead / (uncached + cacheRead)
```

- **`cacheWrite` 折进 `uncachedInput`，不再单独出现。** 这样五个值闭合：`totalTokens` 恰好等于另外三个
  分量之和，命中率的分母也完整。代价是状态栏 tooltip 里「written」那一行消失。
- 若一定要保留 `cacheWrite` 可见：加第 6 个字段，`uncachedInput` 改回 `input`，命中率分母改回三项——
  两处改动，见文末「可选变体」。
- **`cost` 不进汇总。** 模型行没有价格，它恒为 0，且没有读者（`web` 里只读 `input/output/cacheRead/
  cacheWrite`）。`Usage` 上的 `cost` / `cacheWrite` 字段保留不动——那是消息按 provider 原样存的部分。
- **`contextTokens` / `contextWindow` 不属于汇总。** 前者是分支相对的当前占用，后者是模型设置；由 domain
  在拼快照时补上（沿用 `branchContextTokens`）。
- **汇总仍按整份文件。** 被切走的分支、压缩之前、压缩摘要那次调用、`usage` 行（委派）都算——这条口径
  从今天原样搬进端口的契约，infra 只是执行它。

## 步骤

### 1. `packages/domain/src/agent/types.ts`

1. 加 `UsageSummary`、`EMPTY_USAGE_SUMMARY`、`addUsageSummary(summary, usage)`：

```ts
export const EMPTY_USAGE_SUMMARY: UsageSummary = { totalTokens: 0, uncachedInput: 0, cacheRead: 0, output: 0 };

export function addUsageSummary(usageSummary: UsageSummary, usage: Usage): UsageSummary {
	const uncachedInput = usageSummary.uncachedInput + usage.input + usage.cacheWrite;
	const cacheRead = usageSummary.cacheRead + usage.cacheRead;
	const output = usageSummary.output + usage.output;
	const promptTokens = uncachedInput + cacheRead;
	return {
		uncachedInput,
		cacheRead,
		output,
		totalTokens: promptTokens + output,
		...(promptTokens === 0 ? {} : { cacheHitRate: cacheRead / promptTokens }),
	};
}
```

2. `UsageTotals` 改成 `extends UsageSummary`，删掉 `input` / `cacheWrite` / `cost`，保留
   `contextTokens` / `contextWindow`。
3. `SessionLedgerView`：`readonly usageRecords: Usage[]` → `readonly usage: UsageSummary`；文档写清
   「整份文件、文件序、写在端口契约里」。
4. `Session`：`usageRecords: Usage[]` → `usage: UsageSummary`；更新类文档里「usageRecords 按文件序收…」
   那一句。
5. 更新 `SessionSnapshot.usage` 的注释（形状是 `UsageTotals`，字段含义见上）。

### 2. `packages/infra/src/agent-repository.ts`

`projectView`：

- 删 `usageList: Usage[]`，改成 `let usage = EMPTY_USAGE_SUMMARY;`。
- 文件序循环里 `const usageRecord = jsonUsage(json); if (usageRecord) usage = addUsageSummary(usage, usageRecord);`。
- 返回 `usage`。
- 从 `@my-agent/domain` 的导入里加 `addUsageSummary`、`EMPTY_USAGE_SUMMARY`（infra → domain 方向合法）。

`jsonUsage` 不动（assistant 消息 / compaction / usage 三处来源已经是它）。

写侧不动：`.jsonl` 里的消息与行保持原样。

### 3. `packages/domain/src/agent/session/session-manager.ts`

- `inMemorySession` / `createSession`：`usageRecords: []` → `usage: { ...EMPTY_USAGE_SUMMARY }`。
- `newSession`：`session.usageRecords = []` → `session.usage = { ...EMPTY_USAGE_SUMMARY }`。
- `fillSession`：`usageRecords: view.usageRecords` → `usage: view.usage`。
- `adoptAppend`：删 `session.usageRecords = [...session.usageRecords, usage]`，改
  `session.usage = addUsageSummary(session.usage, usage)`。
- `adoptView`：`session.usageRecords = view.usageRecords` → `session.usage = view.usage`。
- `appendUsage`：落盘分支不变（`recordUsage` 返回的视图自带汇总）；内存分支
  `session.usage = addUsageSummary(session.usage, usage)`。
- 文档里「usageRecords」的提法一并换掉。

### 4. `packages/domain/src/agent/context/manager.ts`

`recordCompaction` 的内存分支：

```ts
usage:
	compactionResult.usage === undefined
		? sessionLedgerView.usage
		: addUsageSummary(sessionLedgerView.usage, compactionResult.usage),
```

其余不动（落盘分支由 `recordCompaction` 重投影带回汇总）。

### 5. `packages/domain/src/agent/agent.ts`

- `EMPTY_USAGE`：`{ ...EMPTY_USAGE_SUMMARY, contextTokens: 0, contextWindow: 0 }`。
- `addUsage(usageTotals, usage, contextWindow)`：

```ts
const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
return {
	...addUsageSummary(usageTotals, usage),
	contextTokens: promptTokens + usage.output,
	contextWindow,
};
```

- `sessionUsage(session, contextWindow)`：

```ts
return { ...session.usage, contextTokens: branchContextTokens(session.messages), contextWindow };
```

- `branchContextTokens` 原样保留（仍从 `messages` 的最后一条 assistant usage 取）。
- 删掉文档里「求和遍历 usageRecords」的叙述，改成「infra 在重放时折好，这里只补上下文两个值」。

### 6. `packages/domain/src/index.ts`

- 导出 `UsageSummary` 类型（`UsageTotals` 已有）。
- **必须**导出 `addUsageSummary` 与 `EMPTY_USAGE_SUMMARY`：infra 只从 `@my-agent/domain` 的包入口导入
  （`packages/infra/src/agent-repository.ts` 现有导入就是这个方向），不走深路径。
- `addUsage` / `EMPTY_USAGE` 继续出门面（窗口客户端还在用）。

### 7. `packages/web/src/render/statusbar.ts`

- 删本地 `totalTokens()` / `cacheHitRate()` / `promptTokens()` 的求和实现，改成读字段：
  `usage.totalTokens`、`usage.cacheHitRate`、`usage.uncachedInput`、`usage.cacheRead`、`usage.output`。
- tooltip 文案改口径（`fresh input` → `uncached input`，删 `written`），其余（context 百分比、token 总数）
  不动。

### 8. `packages/web/src/state.ts` / `types.ts`

- `EMPTY_USAGE`、`addUsage` 的导入与调用签名不变（`addUsage(viewState.usage, usage, contextWindow)`）。
- `ViewState.usage` 类型仍是 `UsageTotals`，字段自动跟着变。
- `MessageUsage`（每条回答的 `用量 N tok` 小标签）**不动**：它是一次消息自己的 `input/output/cacheRead/
  cacheWrite`，与汇总无关。
- 检查 `state.ts` 里有无 `usage.cost` / `usage.input` 的旧字段读法；没有就只改类型。

### 9. smoke

按 grep 结果改：

- `scripts/smoke-ledger-view.ts`：`checkViewAligned` 里对比 `session.usage` 与 `view.usage`；
  「assistant 消息的 usage 进视图」改成 `view.usage.totalTokens >= 2`；「袋的 usage 合计与视图一致」
  改成比较 `usage` 对象。文件里那几处 `usage: { input, output, cacheRead, cacheWrite, totalTokens,
  cost }` 是**消息级** `Usage`，不用动。
- 构造 **wire `UsageTotals`** 的夹具要换字段（`input/cacheWrite/cost` → `uncachedInput/totalTokens/
  cacheHitRate`）：
  - `scripts/smoke-replay.ts` 的 `USAGE`；
  - `scripts/smoke-mux-client.ts` 的 `snapshot()`；
  - `scripts/smoke-projection.ts` 的 `status` 帧；
  - `scripts/smoke-backpressure.ts` 的 `ZERO_USAGE`。
- 全仓 grep `usageRecords` / `\.cost\b` / `usage\.input` / `usage\.cacheWrite`，逐个判断；`fake-transport.ts`
  与 `fake-model-port.ts` 造的是**消息级** `Usage`，不动。
- `scripts/smoke-sessions.ts` 的 `fromLog` 字段表里仍有 `"usage"`，不用改（冷读与活读都走同一个汇总）。

### 10. 文档与 ADR

- `docs/architecture.md`：
  - 会话视图那句「整份文件的 `usageRecords`」→「整份文件的用量汇总 `usage`」。
  - 「用量是按文件记的账」一段：总数由 **infra 在重放时折成 `UsageSummary`**，domain 只补
    `contextTokens` / `contextWindow`；`cacheWrite` 折进未缓存输入、`cost` 不汇总，写明口径。
- 新建 `docs/adr/0098-usage-folds-into-a-summary.md`（0097 是刚落的，0098 是下一个号；动笔前确认没有
  并发占用）：背景（数组只被求和一次）、决定（五个值 + 闭合口径 + context 留在 totals）、后果
  （线协议字段变化、cost 不再汇总、`usage` 行仍支持）、不可逆性（旧客户端读不到 `input`/`cacheWrite`）。
- `docs/adr/README.md` 加一行；在 0035 顶部追加注记指向新 ADR（与 0097 同一写法）。
- `CONTEXT.md` / `AGENTS.md` 若出现「usageRecords」才改；当前没有。

## 容易踩的点

1. **`adoptAppend` 必须折。** 落盘路径的 `appendMessage` 只返回收据，不返回视图；袋里的汇总只能自己加，
   否则运行中状态行少算当前这一轮。
2. **不落盘会话的压缩**也走 `recordCompaction` 的内存分支，漏了它，`openAgent` 的 smoke 会看见少一笔。
3. **`EMPTY_USAGE_SUMMARY` 是共享常量**，初始化时一律 `{ ...EMPTY_USAGE_SUMMARY }`，不要把常量本身
   赋给多个会话。
4. **命中率必须是 0–1 的原始比值**，格式化留在 `statusbar`；不要存百分数。
5. **`Usage` 不动。** `Usage.cost` / `Usage.cacheWrite` 仍是消息上的 provider 原样事实；只是不再汇总。
6. **`recordUsage` / `appendUsage` 的 `usage` 行保留**：本构建没有写入方，但读者与端口契约还在；删行
   种类要换版本号并会删旧会话，这次不做。
7. **`SessionRow` 不带 token** 是刻意的，不要顺手把汇总抬到行上。

## 验证

```bash
npm run check
node scripts/smoke-ledger-view.ts
node scripts/smoke-sessions.ts
node scripts/smoke-tools.ts
node scripts/smoke-mux.ts
node scripts/smoke-replay.ts
node scripts/smoke-subscribe.ts
node scripts/smoke-mux-client.ts
node scripts/smoke-projection.ts
node scripts/smoke-backpressure.ts
```

- `smoke-api.ts` 需要 `127.0.0.1:8080` 上有服务，按 README 的验证清单决定跑不跑。
- `smoke-projection.ts` 有一条票前既有失败（「a new root is named from the message it started with」），
  与本次无关，不要把它算进回归；改完只应有这一条红。

手工核对一次：

1. 起一个会话，问一句，记下状态行的总数、命中率、context 百分比。
2. 再问一句，确认总数只增不减、命中率按累计口径变化。
3. 重开会话（冷读），确认状态行数字与刚才一致——这是「汇总落盘后可重建」的验收。
4. 压缩一次或移一次分支，确认总数不回退。

数字闭合自检：任取一条 provider 报告 `input=100, cacheWrite=50, cacheRead=900, output=20`，则
`uncachedInput=150`、`cacheRead=900`、`output=20`、`totalTokens=1070`、`cacheHitRate=900/1050≈0.857`。

## 不做什么

- 不改 `.jsonl` 的行格式、版本号、fork 复制逻辑。
- 不删 `Usage` 上的 `cost` / `cacheWrite` / `cacheWrite1h` / `reasoning`。
- 不把 `contextTokens` 搬进 infra（需要模型窗口，属于设置）。
- 不动每条消息的 `MessageUsage` 小标签。
- 不改压缩触发：它用字符估算，从来不看 usage。

## 可选变体：保留 cacheWrite

如果希望「写入缓存」仍可见、分项完全对得上：

- `UsageSummary` 加 `cacheWrite: number`，`uncachedInput` 的语义改回 provider 的 `input`；
- `addUsageSummary` 的分母改为 `uncachedInput + cacheRead + cacheWrite`；
- `statusbar` 的 tooltip 恢复 `written`。

其余步骤不变。两处加减，执行窗口可以按这个变体直接做，不必回来问。
