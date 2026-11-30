# 01 核心：`UsageSummary` 的形状、infra 重放折叠、domain 补两个值

Type: task
Status: ready
Blocked by: 无（前沿起点）

## 目标（一句话）

把 `SessionLedgerView.usageRecords: Usage[]` / `Session.usageRecords` 换成 `usage: UsageSummary`——infra
在 `projectView` 的重放里折好五个数，domain 只在拼快照时补 `contextTokens` / `contextWindow`，不再求和。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/usage-summary/spec.md` —— 「目标形状」（口径与两段代码逐字照抄）、步骤 1–6、步骤 9 的
  `smoke-ledger-view` 部分、「容易踩的点」1–6、「验证」里的数字闭合自检。
- `packages/domain/src/agent/types.ts`
  - `SessionLedgerView` 与它的文档：约 `:660-686`（`usageRecords` 在 `:681`）。
  - `UsageTotals`：约 `:1212-1221`。
  - `SessionSnapshot.usage`：约 `:1303`（文档见该接口头部 `:1246-1313`）。
  - `Session` 的文档与字段：约 `:1796-1883`（「`usageRecords` 按文件序收整份文件的开销事实」在 `:1806-1807`，
    字段在 `:1878`）。
  - `Usage`（消息级、**不动**）：搜 `export interface Usage`。
- `packages/domain/src/index.ts`：`UsageTotals` 的类型导入在约 `:41`；`addUsage` / `EMPTY_USAGE` 的值出口在
  约 `:220-232`（那段注释说明它们为什么出包门面）。
- `packages/infra/src/agent-repository.ts`
  - `@my-agent/domain` 的导入块：约 `:40-70`。
  - `jsonUsage`：约 `:615-624`（**不动**：assistant 消息 / compaction / usage 三处来源已经是它）。
  - `projectView`：约 `:638-694`（`usageList` 声明 `:664`、文件序循环 `:665-671`、返回 `:685-693`）。
- `packages/domain/src/agent/session/session-manager.ts`：`:209`（`inMemorySession`）、`:235-256`（`fillSession`，
  `:252`）、`:263-281`（`newSession`，`:274`）、`:298-318`（`adoptAppend`，`:311`）、`:360-396`（`createSession`，
  `:391`）、`:551-568`（`adoptView`，`:564`）、`:570-582`（`appendUsage`，`:581`）。
- `packages/domain/src/agent/context/manager.ts`：`recordCompaction` 的内存分支 `:229-252`（`usageRecords` 在
  `:249`）。
- `packages/domain/src/agent/agent.ts`：本节头部注释 `:3405-3412`、`EMPTY_USAGE` `:3414-3422`、`addUsage`
  `:3424-3436`、`sessionUsage` 及其文档 `:3494-3509`、`branchContextTokens` `:3511-3521`。
- 夹具（本票要改，因为它们在 `tsc -p tsconfig.json` 的 include 里）：`scripts/smoke-projection.ts` `:307`、
  `scripts/smoke-backpressure.ts` `:109` 与 `ZERO_USAGE` `:113`。
- 对照 ADR：`docs/adr/0035-ledger-sinks-below-port.md`（视图形状的来源）、
  `docs/adr/0097-message-carries-its-entry-id.md`（同类收敛的写法）。

## 改动（逐条，按 spec 步骤 1–6）

1. `types.ts`：加 `UsageSummary`、`EMPTY_USAGE_SUMMARY`、`addUsageSummary`（代码逐字取 spec「步骤 1」，
   口径见 spec「目标形状」）；`UsageTotals extends UsageSummary` 并删掉 `input` / `cacheWrite` / `cost`
   （保留 `contextTokens` / `contextWindow`）；`SessionLedgerView.usageRecords` → `readonly usage: UsageSummary`；
   `Session.usageRecords` → `usage: UsageSummary`；三处文档（视图接口头、`Session` 的头、字段本身）改成
   「整份文件、文件序的用量汇总，重放时由 infra 折好」并写明口径。`SessionSnapshot.usage` 的注释补一句形状
   是 `UsageTotals`、分项含义见 `UsageSummary`。
2. `index.ts`：导出 `type UsageSummary`，**必须**同时导出值 `addUsageSummary` 与 `EMPTY_USAGE_SUMMARY`
   （infra 只走包入口）。`addUsage` / `EMPTY_USAGE` 继续出门面。
3. `infra/agent-repository.ts`：`projectView` 里 `usageList` → `let usage = EMPTY_USAGE_SUMMARY;`，文件序
   循环里 `const usageRecord = jsonUsage(json); if (usageRecord) usage = addUsageSummary(usage, usageRecord);`，
   返回 `usage`。从 `@my-agent/domain` 的导入里加这两个名字（infra → domain 合法）。`jsonUsage` 与写侧一律不动。
4. `session/session-manager.ts`：六处 `usageRecords` 按 spec 步骤 3 逐个替换；`adoptAppend` 改
   `session.usage = addUsageSummary(session.usage, usage)`（**必须折**，见「容易踩的点」1）；`appendUsage` 的
   落盘分支不变、内存分支改 `addUsageSummary`；`adoptView` 的文档里「usageRecords」换掉。
5. `context/manager.ts`：`recordCompaction` 内存分支按 spec 步骤 4 的文字改。
6. `agent.ts`：`EMPTY_USAGE` 改成 `{ ...EMPTY_USAGE_SUMMARY, contextTokens: 0, contextWindow: 0 }`；
   `addUsage` 用 `addUsageSummary` 折后再补 `contextTokens: promptTokens + usage.output`（spec 步骤 5 的代码）；
   `sessionUsage` 改成 `{ ...session.usage, contextTokens: branchContextTokens(session.messages), contextWindow }`；
   `branchContextTokens` 原样保留；删掉「求和遍历 usageRecords」的叙述，改成「infra 在重放时折好，这里只补
   上下文两个值」。
7. `scripts/smoke-ledger-view.ts`（**先写断言、看着它红，再实施**）：
   - `checkViewAligned` 的 `usageRecords` 那行改成比 `session.usage` 与 `sessionLedgerView.usage`（`JSON.stringify`
     比较，标签写 `usage`）。
   - `:285` 改 `check("assistant 消息的 usage 进视图", view.usage.totalTokens >= 2)`；
     `:286` 改 `check("袋的 usage 合计与视图一致", JSON.stringify(forkParent.usage) === JSON.stringify(view.usage))`。
   - **新增**一条数字闭合断言（spec「验证」末尾的自检）：一份带 `input: 100, cacheWrite: 50, cacheRead: 900,
     output: 20` 的 assistant 消息落账后，视图汇总须为 `uncachedInput === 150`、`cacheRead === 900`、
     `output === 20`、`totalTokens === 1070`、`cacheHitRate` 约 `900 / 1050`（按 1e-9 比较）。放在既有的
     「usage 事实按文件序跨分支」那一节里最自然。
   - 文件里那几处 `usage: { input, output, cacheRead, cacheWrite, totalTokens, cost }` 是**消息级** `Usage`，不动。
8. `scripts/smoke-projection.ts` `:307` 与 `scripts/smoke-backpressure.ts` `:109`/`:113`：wire 的 `UsageTotals`
   夹具换成新字段（`uncachedInput` / `cacheRead` / `output` / `totalTokens` / `contextTokens` / `contextWindow`；
   有值就用原口径换算，零值夹具就全零）。**只换夹具、不改断言。**

## 不要做

- 不改 `packages/web/**`（票 02）、不改 `scripts/smoke-replay.ts` / `smoke-mux-client.ts`（票 03）、
  不写文档与 ADR（票 04）。
- 不动 `Usage` 接口（`cost` / `cacheWrite` / `cacheWrite1h` / `reasoning` 全留）、不动 `.jsonl` 行格式与版本号、
  不动 `jsonUsage`、不动 fork 复制逻辑。
- 不把 `contextTokens` 抬进 infra；不给 `SessionRow` 加 token；不删 `usage` 行种类。
- 缓存命中率存 0–1 原始比值，不存百分数。
- 初始化一律 `{ ...EMPTY_USAGE_SUMMARY }`，不要把共享常量本体赋给会话。

## 验收

```bash
npx tsc -p tsconfig.json          # 必须绿（web 工程由票 02 收，不在本票范围）
node scripts/smoke-ledger-view.ts # 必须绿，含新增的闭合断言
node scripts/smoke-sessions.ts
node scripts/smoke-tools.ts
node scripts/smoke-mux.ts
```

- 逐条跑，**不要并行跑 smoke**（并行负载会造成 mux 握手假超时）。
- `tsc -p packages/web/tsconfig.json` 此刻预期红在 `render/statusbar.ts`（票 02 修）；把它跑一遍、把红的位置
  写进结果里，证明红的只有那一处。
- 收尾：`Status: done`，在文件底部 `## 结果` 记下改了哪些行、跑了哪些命令、每条 exit code、以及与票面的偏差。

## 结果

