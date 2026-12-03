# 02 缓存过期判定只读消息时间

Type: task
Status: resolved
Blocked by: —

## Question

`isCacheProbablyExpired` 不再收那条与 `messages` 对齐的 `stamps`，改为直接读消息自己的 `timestamp`。
本票不动任何字段形状——`Session.stamps` / `SessionLedgerView.stamps` 还在，只是不再被这个判定消费
（删它们是票 03）。

范围（spec「缓存过期判定」+ Testing Decisions 接缝 2）：

- `packages/domain/src/agent/context/clear.ts`：新签名 `isCacheProbablyExpired(messages, now)`；仍只看
  assistant 消息、取最后一条的时间；**非有限值仍跳过**（手改过的文件可能带脏值）；注释里关于 `stamps`
  与「与它对齐」的说法删掉，改成「消息自己的时间就是最后一次 provider 调用的时刻（响应开始那一刻）」
  （spec「唯一的行为变化」）。
- `packages/domain/src/agent/context/manager.ts` 的调用点（117 行）：`isCacheProbablyExpired(view.messages, contextRequest.now)`。
- `scripts/smoke-tools.ts` 的 `exercisePruning` 块（1512–1573 行）：
  - 三条断言**原地保留**：刚调用完不算过期、闲置一小时算过期、只有 user 消息时不算过期；签名改 `(messages, now)`；
  - `lastCall` 今天取 `store2.stamps.at(-1)`（最后一行）——改成「最后一条 assistant 消息的 `timestamp`」
    （缓存是那次调用建立的，spec「唯一的行为变化」）；
  - `writeIdleSession` 夹具（1512–1529 行）今天按行改写 `timestamp`；**改成同时/改为改写消息体自己的
    `timestamp`**（只对 `type: "message"` 的行），让「闲置两小时」落在消息时间上。行时间保留与否无害。

## TDD

先把断言改成新签名并看它红（或者先改 `lastCall` 的取法看它红），再改实现。用 `tdd` skill。

## 验收

- `& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1`（在 worktree 根目录跑）
- `node scripts/smoke-tools.ts` 与 `node scripts/smoke-ledger-view.ts` exit 0（不需要供应商密钥）

## Answer

动过的文件（仅票面点名的三处）：

- `packages/domain/src/agent/context/clear.ts`：`isCacheProbablyExpired` 改为 `(messages, now)`，直接读消息自己的
  `timestamp`；仍只看 assistant、非有限值跳过；注释删掉 `stamps` 与对齐说法，改成「消息自己的时间就是最后一次
  provider 调用的时刻（响应开始那一刻）」。
- `packages/domain/src/agent/context/manager.ts`：调用点改为 `isCacheProbablyExpired(view.messages, contextRequest.now)`。
- `scripts/smoke-tools.ts`：`lastCall` 改取最后一条 assistant 消息的 `timestamp`；`writeIdleSession` 对
  `type: "message"` 的行同时改写消息体的 `timestamp`（行时间仍写，状态行只改行时间）；块内一条过时注释
  （"today's stamps"）随之改成 "today's clock"。

断言：三条既有断言**原地保留**、未新增、未删除，只改成新签名与新的 `lastCall` 取法——「刚调用完不算过期」、
「闲置一小时算过期」、「只有 user 消息时不算过期」。红：改断言后 `smoke-tools` 在「闲置一小时算过期」失败
（exit 1）；绿：改实现后全绿。

命令 exit code（worktree 根目录）：

- `& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1` → 0（tsc 五模块 + web、token 审计、分层守卫）
- `node scripts/smoke-tools.ts` → 0
- `node scripts/smoke-ledger-view.ts` → 0

`git merge integration/message-entry-time` 为 Already up to date；commit `c4ad101`。未删 `Session.stamps` /
`SessionLedgerView.stamps`，未动 `packages/infra/src/agent-repository.ts`。
