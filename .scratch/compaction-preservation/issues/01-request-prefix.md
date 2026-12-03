# 01：压缩请求复用本请求的前缀

Status: resolved

Blocked by: —

Type: task

## 范围

压缩不再另起一只请求。它把这一轮本来要发的那只请求原样发出去，只在末尾追加一条"把上面总结成检查点"的 user 指令。system 文本、工具声明、项目指示消息、账本投影出的消息一个字都不变，所以缓存前缀照旧命中。

先读 [`../decisions.md`](../decisions.md) §2 与 §5，以及勘察笔记
`C:\Users\a1368\Desktop\mc-worktrees\notes\exploration-tests.md` §1、§4、
`C:\Users\a1368\Desktop\mc-worktrees\notes\exploration-docs.md` §4。

改这些文件：

- `packages/domain/src/agent/types.ts`
  - `ContextRequest` 增 `header: Message[]` 与 `tools: Tool<any>[]`（形状见 decisions §2）。
  - `pairLateToolResults` 从 `agent.ts` 的私有函数**原样**搬到这里并导出（纯消息变换，与
    `contentText` 同一层）；`agent.ts` 改为 import。注释跟着搬。
- `packages/domain/src/agent/context/compaction.ts`
  - `compact()` 收骨架：`compact(view, header, tools, model, signal, modelPort)`——具体签名由实现
    定，但摘要请求必须是 `{ messages: [...header, ...pairLateToolResults(messages 去掉 system), 指令], tools }`，
    **不设 `context.system`**。
  - 删 `SUMMARIZATION_SYSTEM_PROMPT`、`serializeConversation`、`truncateForSummary`、
    `TOOL_RESULT_MAX_CHARS`、`<conversation>` / `<previous-summary>` 的拼装。
  - `SUMMARIZATION_PROMPT` / `UPDATE_SUMMARIZATION_PROMPT` 名字保留、文本改写成"末尾指令"：
    边界（最后一条 user 消息是在飞的请求，不回答、不总结）、结构化输出格式不变；UPDATE 变体说
    "上面开头那份检查点是你以前写的，在它基础上精修而不是重来"。
  - `cacheRetention` 不再传（省略即实现缺省 `"short"`）；`apiKey`、`maxTokens`、失败校验全不变。
  - `CompactionPreparation.previousSummary` 保留（03 的续传要用），只是不再塞进提示词。
- `packages/domain/src/agent/context/manager.ts`：`prepare` 把 `contextRequest.header` 与
  `contextRequest.tools` 递给 `compact`。
- `packages/domain/src/agent/agent.ts`
  - `prepareRequest`：**先**用冻结的 system 文本与项目指示拼出 `header`，量 overhead，再
    `compactFor(..., header, tools)`，最后用压缩后的视图组装
    `{ messages: [...header, ...pairLateToolResults(新视图去掉 system)], tools }`。
  - `compactFor` / 探针 `compact` 传骨架；探针传 `header: []`、`tools: []`（与既有
    `overheadTokens: 0` 同一纪律：这条路不装配请求），注释写明。
  - 删除本文件的 `pairLateToolResults`（已搬走）。
- `packages/domain/src/index.ts`：摘掉 `SUMMARIZATION_SYSTEM_PROMPT` 的导出。
- `scripts/fake-model-port.ts` 与 `scripts/fake-transport.ts`：记录面补
  `messages`（`structuredClone`）、`tools`（**声明形状**，`toToolDeclaration` 之后序列化可比）、
  `cacheRetention`；`systemPrompt` 改为从 `getInitialSystemMessage(context.messages)` 折出
  （两条路都不再有 `context.system`）。
- `scripts/agent-internals.ts`：`maybeCompact` 增一个可选的骨架实参（canned 冒烟用它递一只
  合成骨架，从而真的断言"system / 工具 / 消息原样复用"）。

## 断言

- `scripts/smoke-session.ts` 的 `exerciseCompactionEvent`：新增主断言（decisions §5）——
  摘要请求与本轮普通请求共享前缀：system 文本相同、工具声明相同、`cacheRetention` 都是
  `undefined`、消息逐条相同，只在尾部多一条指令。`SentRequest` 记录面按 decisions §5 补齐。
- `scripts/smoke-tools.ts` 的 `exerciseCannedCompaction`：删掉 `<conversation>` golden 与
  `SUMMARIZATION_SYSTEM_PROMPT` / `systemPrompt` 的旧 pin；改为断言摘要请求 =
  骨架（system 消息 + 工具声明，用探针递进的那只合成骨架）→ 账本消息 → 末尾一条指令，
  且 `cacheRetention === undefined`。
- `scripts/smoke-ledger-view.ts:187` 的 `SUMMARIZATION_SYSTEM_PROMPT` pin 改写为
  "收到的是递给它的骨架 system 文本"。
- `scripts/smoke-tools.ts` 的 `exerciseCompaction` 里 `<conversation>` 相关注释与字面量清掉。
- 必须继续绿：`maxTokens` 8_192 / 13_107、`firstKeptEntryId`、账本 entry 数、五个
  `compaction_failed` 文本、失败不抛出、aborted 不报失败。

这一步**不改变模型看到的内容**（检查点正文还是模型原文，没有分块），所以
`smoke-session.ts:899-903`「不再带着它替换掉的东西」这一步仍应绿——它留给 03 改。

## 验收

```bash
npm run check
node scripts/smoke-tools.ts
node scripts/smoke-session.ts
node scripts/smoke-ledger-view.ts
```

四条全绿（exit 0），结果与命令记进本票末尾。

## 结果

改动（11 个文件；票提交 `24f4bb9`，合并提交 `a2676f4`）：

- `packages/domain/src/agent/types.ts`：`ContextRequest` 增 `header: Message[]` 与 `tools: Tool<any>[]`；
  `pairLateToolResults` 从 `agent.ts` **原样**搬来并导出（注释跟着搬，`agent.ts` 改为 import）。
- `packages/domain/src/agent/context/compaction.ts`：`compact(messages, header, tools, model, signal, modelPort)`
  发 `{ messages: [...header, ...pairLateToolResults(messages 去 system), 指令], tools: 声明化 }`，
  **不设 `context.system`**、不再传 `cacheRetention`；删 `SUMMARIZATION_SYSTEM_PROMPT`、
  `summarizationPrompt`、`serializeConversation`、`truncateForSummary`、`TOOL_RESULT_MAX_CHARS` 与
  `<conversation>` / `<previous-summary>` 拼装；两段 prompt 改写成末尾指令（加"最后一条 user 是在飞的
  请求、别回答也别总结"的边界，UPDATE 变体说"开头那份检查点是你以前写的，在它上面精修"），结构化
  输出格式不变；预算、失败判别、`previousSummary` 保留。
- `packages/domain/src/agent/context/manager.ts`：`prepare` 把 `header` / `tools` 递给 `compact`。
- `packages/domain/src/agent/agent.ts`：`prepareRequest` 先拼 header（system + 项目指示）、量 overhead、
  再压缩，最后用同一 header 组装；`compactFor` 收 `header`/`tools`；探针 `compact` 默认空骨架，注释
  写明"这条路不装配请求"。
- `packages/domain/src/index.ts`：摘掉 `SUMMARIZATION_SYSTEM_PROMPT`；转出 `toToolDeclaration`
  （假件按"声明化之后"记录工具需要它，此前只在 model-wire 内部可达）。
- `scripts/fake-model-port.ts` / `scripts/fake-transport.ts`：记录面补 `messages`（`structuredClone`）、
  `tools`（`toToolDeclaration` 之后，`JSON.stringify` 可比）、`cacheRetention`；`systemPrompt` 改从
  `getInitialSystemMessage(context.messages)` 折出。fake-model-port 删掉旧口径的 `prompt` 字段（消费者
  只有本次改写的断言）与死掉的 `userTextMessage`。
- `scripts/agent-internals.ts`：`maybeCompact` 增可选骨架实参，转给 `Agent.compact`。
- `scripts/smoke-session.ts`：`SentRequest` 补 messages / toolDeclarations / cacheRetention；
  `exerciseCompactionEvent` 新增主断言：摘要请求以上一只普通请求的消息为前缀、system 文本 / 工具声明 /
  `cacheRetention`（两者 `undefined`）相同、并且正好是本轮请求 + 末尾一条指令（文本等于
  `SUMMARIZATION_PROMPT`）。
- `scripts/smoke-tools.ts`：`exerciseCannedCompaction` 删 `<conversation>` golden 与
  `SUMMARIZATION_SYSTEM_PROMPT` pin，改为断言摘要请求 = 探针递进的合成骨架（system 消息 + `read` 工具
  声明）→ 账本消息 → 末尾指令；两次压缩与五个失败分支的请求逐字节相同且 `cacheRetention === undefined`；
  预算 8_192 / 13_107、`firstKeptEntryId`、entry 数、五条失败文本、aborted 不报失败等旧断言全保留。
- `scripts/smoke-ledger-view.ts`：`prepare` 字面量补 header/tools（顺手删掉两个 `ContextRequest` 没有的
  陈旧键 `contextWindow`/`maxTokens`），187 行的 pin 改为"收到的是递给它的骨架 system 文本"。

验证（均 exit 0；合并前后各跑一遍）：

```
npm run check                         -> 0
node scripts/smoke-tools.ts           -> 0
node scripts/smoke-session.ts         -> 0
node scripts/smoke-ledger-view.ts     -> 0
```

合并：`git merge integration/compaction-preservation` 自动合并 4 个文件、**无冲突**；合入 tip
`7717301`（含 02/04/05）后复跑上面四条仍全绿。

偏差（请 merger 留意）：

- decisions §5 的字面"`summaryRequest.messages` 只多末尾一条指令"对着**上一只普通请求**不成立：第三个
  问题在 `prepareRequest` 之前就写进账本（ADR-0093），所以摘要请求比上一只请求多出"上一轮的 answer +
  这一轮的问题"，然后才是指令。实现保留 decisions 的 slice 断言（`slice(0, previous.messages.length)`
  与上一只请求逐条相等），并用开跑第三问之前捕获的账本快照重建"这一轮本要发的请求"，断言去掉末尾指令
  后与它完全一致——意图（前缀逐字节复用、只多一条末尾指令）比字面更强。
- `toToolDeclaration` 经根门面转出（见上）；若 merger 认为公开面应收紧，可以改成假件本地按同形序列化。
- fake-transport 的三个记录字段按 decisions §5 补齐，但 smoke-session 的前缀断言走的是它自己的
  `SentRequest`（同样按票补齐）；`FakeState` 的新字段目前没有消费者，留给后续票据。

