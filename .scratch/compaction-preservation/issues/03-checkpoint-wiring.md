# 03：检查点接进压缩——续传、闸门、事件

Status: resolved

Blocked by: 01, 02

Type: task

## 范围

把 02 的纯函数接进 `compact()`：摘要响应的正文不再直接当检查点，而是装进四块；`summary` 字段
从此是**最终检查点正文**（含各块），模型与界面看到同一份。

先读 [`../decisions.md`](../decisions.md) §1、§3、§4（尤其"只扫被摘要段"与"没变小就不写"），
以及 01 / 02 的票面。

## 要点

`packages/domain/src/agent/context/compaction.ts`：

- `compact()` 里，摘要响应校验通过之后：
  - `previous` = `messages[0]` 若是检查点，取 `compactionSummaryOf(messages[0])`（正文，含各块）；
  - 预算 = `checkpointBudgetFor(model.contextWindow)`（02 的常量，decisions §3）；
  - 检查点 = `buildCheckpoint({ summary, messages: messagesToSummarize, previous, budgetTokens })`。
- **没变小就不写**：`estimateTextTokens(检查点) + estimateTokens(保留段) >= preparation.tokensBefore`
  时抛错（由 `ContextManager.prepare` 收成 `compaction_failed`，message 里带两个数字）。
  保留段 = 从 `firstKeptEntryId` 那一条起的消息。
- `CompactionResult.summary` = 检查点正文；`tokensBefore`、`summarized`、`firstKeptEntryId`、
  `usage` 全不变。
- 账本零改形：`recordCompaction` 的入参、entry 形状、投影、`compactionSummaryOf` 都不动。
- 事件形状不动：`compaction.summary` 现在是这段正文；`compaction_failed` 多一条"没变小"的
  message 文本（英文，与其他失败文本同形）。

`packages/domain/src/agent/context/manager.ts`：除了把 `header` / `tools` 递下去（01 已做），
这里不需要别的；确认 `contextTokens` 口径仍用 `estimateTokens(view.messages)`。

## 断言

`scripts/smoke-session.ts`（真会话）：

- 压缩之后的请求里，用户原话回来了：`texts` 包含第一问与第二问的原文（改掉 899-903 的旧口径）；
  检查点文本里四块标签齐全；用户原话与账本里的原文逐字相等。
- **项目指示不变式**：压缩之后的那一轮请求仍以项目指示那条 user 消息打头，文本与压缩前那一轮
  相同（`<system-reminder>` 块在 `messages[0]`），且账本里没有它。
- 压缩期间排队中的 steer / followUp 不丢（03 之前的既有行为，加一条断言钉住）。

`scripts/smoke-tools.ts`：

- `exerciseCannedCompaction`：`compaction` 事件的 `summary` 含四块（`<compaction-summary>` /
  `<user-messages>` / `<loaded-skills>` / `<recent-reads>` 按场景出现）、`summarized` 不变、
  账本 entry 仍是 1 条、重放读到的正文与内存视图一致。
- **没变小就不写**：剧本给一份超长摘要正文，断言 `compaction_failed`（新文本）、没有
  `compaction` entry、视图与账本原样。
- **旧检查点兼容**：手写一条无块标签的 `compaction` entry，`prepareCompaction` 照旧认得切点、
  下一次压缩不合并任何块（不报错）。
- 既有失败五分支、`8_192` / `13_107` 预算、aborted 抑制保持绿。

`scripts/smoke-ledger-view.ts`：记录动词 + `prepare` 两条路径的"重放 == 袋"不变式保持绿；
旧的 `compactionSummaryText(...) === "..."` 改成"包含"。

## 验收

```bash
npm run check
node scripts/smoke-tools.ts
node scripts/smoke-session.ts
node scripts/smoke-ledger-view.ts
node scripts/smoke-replay.ts
```

五条全绿（exit 0）。注意 `smoke-replay.ts` 会从快照重开并看到检查点。

## 结果

Status: resolved（分支 `ticket/03-checkpoint-wiring`，提交 `ce5cd46`；merge 集成分支 tip 时
"Already up to date"，合入基线仍是 `170f660`）

改动（4 个文件）：

- `packages/domain/src/agent/context/compaction.ts`：`compact()` 校验摘要响应之后，用
  `buildCheckpoint({ summary, messages: preparation.messagesToSummarize, previous: preparation.previousSummary,
  budgetTokens: checkpointBudgetFor(model.contextWindow) })` 拼出检查点正文（`previousSummary` 就是
  `prepareCompaction` 记下的 `compactionSummaryOf(messages[0])`，与票面口径同一件事）；`CompactionResult.summary`
  改为这段正文，其余四个字段不动。新增「没变小就不写」闸门：保留段从 `firstKeptEntryId` 那条消息起，
  `estimateTextTokens(检查点) + estimateTokens(保留段) >= preparation.tokensBefore` 时抛
  `Summarization failed: the checkpoint plus the kept messages estimate <N> tokens, no smaller than the
  <M> tokens before compaction`（英文、两个数字），由 `ContextManager.prepare` 收成 `compaction_failed`，
  不写任何 entry。`manager.ts` 零改（`header`/`tools` 01 已递；`contextTokens` 仍用 `estimateTokens(view.messages)`）。
  账本 entry 形状、投影、`compactionSummaryOf`、事件形状都没动（只有 `summary` 的内容变了）。
- `scripts/smoke-tools.ts`：`exerciseCannedCompaction` 里事件 summary 的旧 pin（`=== "第一版摘要"`）改成
  「含 `<compaction-summary>`/`<user-messages>` + 第一问原文」；重载断言改成「与第二次事件 body 逐字相等」。
  新增三段场景：四块（读 `skills/deploy/SKILL.md` 与 `scripts/deploy.ts` 的工具轮）→ 事件 body 四块齐全、
  skill 不进 `<recent-reads>`、重载 == 事件 body；没变小（30k 字摘要）→ 新失败文本带两个数字、无
  `compaction` entry、视图原样；手写无块标签的旧 `compaction` entry → 切点照认、不合并任何块、两条
  compaction entry。
- `scripts/smoke-session.ts`：`openSession` 增可选 `cwd`（项目指示夹具用）。`exerciseCompactionEvent`
  改为「问题短、回答长」的夹具（检查点的用户原话份额装得下两问，且被摘要段确实缩小上下文），并在第三问
  之前把一段「读技能 + 读文件」工具轮写进账本（四块来源；选取只扫账本视图）。断言：事件 body 四块齐全、
  用户原话与账本逐字相等、第一/第二问回来了而回答没了、`summarized === 8`；项目指示那一轮请求以同一条
  `<system-reminder>` user 消息打头、文本前后逐字相同、账本里没有它；前缀断言按 `header` 两条（system +
  项目指示）起算。新增 `exerciseCompactionQueue`：用 `gatedTransport(3)` 拦住摘要调用，压缩在飞时排队
  steer 与 followUp，两者都写一次、落在压缩保留下来的回答之后、五次剧本调用全用掉。
- `scripts/smoke-ledger-view.ts`：`outcome.compaction?.summary === "canned 摘要正文"` 改为
  `.includes(...)`；记录动词 + `prepare` 两条路径的「重放 == 袋」不变式保持原样。

命令与 exit code（merge 之后复跑，全部 0）：

```
npm run check                       -> 0
node scripts/smoke-tools.ts         -> 0
node scripts/smoke-session.ts       -> 0
node scripts/smoke-ledger-view.ts   -> 0
node scripts/smoke-replay.ts        -> 0
node scripts/smoke-prompt-content.ts -> 0
node scripts/smoke-skills.ts        -> 0
```

偏差（请 merger 留意）：

- `previous` 取 `preparation.previousSummary`（`prepareCompaction` 在视图以检查点打头时记下的
  `compactionSummaryOf(messages[0])`），不是再读一次 `messages[0]`——同一个值的两个入口，避免重复调用。
- 票面「`<system-reminder>` 块在 `messages[0]`」按**第一条 user 消息**落实：`prepareRequest` 的骨架是
  `[system, 项目指示]`，所以 raw 请求里 `messages[0]` 是 system、项目指示在 `messages[1]`。断言钉的是
  「每条请求的第一条 user 消息都是同一条项目指示、文本前后逐字相同、账本里没有它」。
- smoke-session 的夹具尺寸变了（问题 8,000 → 750 字符、回答 11,000 字符，另加三行 seed 工具轮），
  因为 2,000 token 预算的用户原话份额只有 800 token：问题太大时第一问会被中段丢弃，两条都留下就
  不再逐字可断言；同时被摘要段需要足够多的「会消失的 assistant 正文」才能过闸门。`summarized`
  5 → 8、账本消息 6 → 9 随之调整。
- 队列断言没用 `whenStreaming`：`gate.held` 是累计值（释放后不回落），第二/三问必须等「自己那一次」
  到达，改用 `until(() => gate.held >= N)`。
- 闸门按票面在 `compact()` 抛错，所以真实会话里「没变小」的那次压缩不写 entry、视图保持超线，`prepare`
  返回 `failure` 后本轮照常发请求（spec：压缩失败不抛到运行）。这是决定本身，不是实现偏差。
