# 05 — 审查修复：过期注释、术语表 `_Avoid_` 冲突、`runFromStart` 的实参名与一处过头注释

Type: task
Status: done
Blocked-by: （无——两轴审查已跑完，问题已定位）

## 背景

`bd58627...5e63079` 的 Standards 与 Spec 两轴审查都跑完了。两轴各自独立地指到了**同一批过期注释**
（spec「文档与源码注释用中文」+ User Story 19「『在取走点写』被改写成『在交棒之前写』」），
外加三处措辞/命名问题。本票一次修完，**不改任何行为**。

## 改动清单（逐条；行号是 `5e63079` 上的）

### A. 过期注释：仍说「引擎在第一个取走点写起点消息」

每一处都改成新事实：**运行自己的那条消息由入口在循环之前写（`runFromStart`）；排队消息仍在各自的
取走点写（`drainTranscribed`）**。链接按语境挂 `ADR-0066` / `ADR-0002` / `ADR-0080`（不要只挂 0066）。

1. `packages/domain/src/agent/agent.ts:1067-1068`（`createAndPrompt` 文档）——
   「引擎在第一个取走点追加它，此刻文件出生」与「落盘只发生在第一次 drain」。
2. `packages/domain/src/agent/agent.ts:1078`（同文档）——「出生写入发生在引擎的第一个取走点」。
3. `packages/domain/src/agent/agent.ts:2648-2649`（`drainTranscribed` 文档）——
   「运行自己的 prompt 走同一条规则……引擎在第一个取走点写它」。
4. `packages/domain/src/agent/agent.ts:3180-3181`（`dispatchEvent` 的 `message_end`）——
   「运行自己的 prompt 与排队消息都在各自的取走点写（ADR-0066、ADR-0002）」。
5. `packages/trigger/src/controllers/sessions.ts:374`——「消息本身在引擎的第一个取走点落盘」。
6. `packages/trigger/src/controllers/sessions.ts:383`——「消息在第一个取走点才落盘」。
7. `packages/web/src/state.ts:577-578`——「一条落在 prompt 的写入（引擎的第一个取走点，ADR-0066）与
   循环自己的回显之间」。
8. `scripts/smoke-stream.ts:139`——「它在引擎的第一个取走点写（ADR-0066）」。
9. `scripts/smoke-session.ts:741-742`（`exerciseEventStream` 文档第一段）——「the run's prompt and every
   drained message land at their drain」与同一注释 745-748 已改的说法自相矛盾；按新顺序拆开写。

不要顺手改 `docs/adr/0066|0071|0079` 等历史决定记录里的原句（票 03 已用注记处理）；也不改
`docs/adr/0071`、`0073` 里的「四个/四槽」——那是历史记录。

### B. 一处过头的注释

`packages/domain/src/agent/agent.ts:1641-1642`（`runFromStart` 文档）说挂起「在任何请求**与任何写入**
之前」结束这次运行。**不成立**：恢复遍自己会经 `dispatchEvent` 的 `message_end` 落账被关闭的工具结果
（只有被自定义 hook 拦下的调用才会返回挂起）。改成「在任何请求与**起点消息的写入**之前」——spec 里
那句的宾语也只是起点消息。

### C. `runFromStart` 的实参名

`agent.ts:1653` 的 `prompt: Message | undefined` 装的是 `Message`，而 `prompt` 正是 0079/0080 刚退役的
槽名（`AGENTS.md`「参数与局部变量尽量取类型名的首字母小写」）。改名为 `message`，同步函数文档、调用点
（`startRun` 里 1562 一带的实参）与函数体里的引用。**签名里只改参数名，不改顺序、不打包。**

### D. `runFromStart` 里会话 id 的两个来源

`agent.ts:1672` 用 `input.sessionId`、`1696` 用 `session.sessionId`。统一成 `input.sessionId`（它是这次
运行的键；`session.sessionId` 只是同值）。只改这一处引用。

### E. `CONTEXT.md` 的 `_Avoid_` 与字段名打架

`CONTEXT.md:114` 现在写「把它叫成「上下文」「context」（那是容器与策略的名字）」，但同一批改动里
`RunInput` 的第三槽字段就叫 `context`（ADR-0080 决定 1 明文保留字段名）。术语表自己踩了自己的
`_Avoid_`。改写成说明**抽象与字段名是两件事**：`_Avoid_` 针对的是概念（不要把它说成「上下文策略」、
不要拿它当容器），字段名 `context` 是 ADR-0080 保留的命名。不改字段名、不改 `RunInput` 词条里的字段名。

### F. `docs/adr/0080-runinput-frozen-half.md` 补一句

在决定 1 或「后果」里补明：术语表把「上下文」「context」列为 `_Avoid_` 指的是**概念**，`RunInput` 的
第三槽仍叫 `context`（`Omit<Context, "messages">`）是记录在案的例外。不要重写别的段落。

## 判据（DoD）

- 全仓 `grep -rn "第一个取走点" packages scripts` **零命中**（`docs/adr/**` 的历史原句不在此列）。
- `grep -rn "第一次 drain" packages scripts` 零命中。
- 上面 A 的 9 处、B、C、D、E、F 全部改完；`git diff` 里**没有**任何行为改动（只注释 / 命名 / 文档）。
- `npm run check` 绿。
- `node scripts/smoke-session.ts` 绿，仍含 `ok the prompt entry lands before the first turn_start`；
  `node scripts/smoke-stream.ts` 与 `smoke-projection` 的**票前既有红不变**（1 条 + 3 条，不要修）。
- 抽样回归：`smoke-subscribe`、`smoke-approval-recovery`、`smoke-prompt-content` 绿。

## 提交与合并

- 分支：`ticket/05-review-fixes`；worktree 由 lead 建好，基点 = `integration/runloop-input-shrink` 的
  tip（`5e63079`）。
- 完成前把 integration tip merge 进本票分支。
- 票 `Status:` 改 `done`，追加 `## Result`（逐条对照 A–F、grep 结果、check 与 smoke 结论）。
- **不要** merge 到 integration。

## Result

A–F 全部完成，零行为改动（只动注释、文档与一个参数名）；行号是改后文件的当前行号。

### A. 过期注释（票列 9 处，全改）

1. `packages/domain/src/agent/agent.ts:1067-1069`（`createAndPrompt`）：出生写入改为「入口的
   `runFromStart` 在循环之前追加」，落盘改为「进入循环之前」；挂 `ADR-0066`、`ADR-0080`。
2. `agent.ts:1078-1080`（同文档）：出生写入改为由入口在循环之前做、不排在任何取走点；挂 `ADR-0080`。
3. `agent.ts:2648-2651`（`drainTranscribed`）：运行自己的那条 user 消息不在这里写（入口在循环之前写，
   `runFromStart`，ADR-0080），排队消息仍在各自的取走点写（ADR-0002）。
4. `agent.ts:3180-3182`（`dispatchEvent` 的 `message_end`）：拆成「运行自己的那条 user 消息由入口在
   循环之前写（`runFromStart`，ADR-0080）」与「排队消息仍在各自的取走点写（ADR-0002）」两句。
5. `packages/trigger/src/controllers/sessions.ts:374`：改为「消息本身由入口在循环之前落盘
   （`runFromStart`，ADR-0066、ADR-0080）」。
6. `sessions.ts:383`：改为「消息由入口在循环之前落盘（ADR-0080）」。
7. `packages/web/src/state.ts:577-578`：改为「入口在循环之前落盘（ADR-0080）」。
8. `scripts/smoke-stream.ts:139-140`：改为「运行自己的那条由入口在循环之前写（ADR-0080），排队的
   仍在各自取走点写（ADR-0002）」。
9. `scripts/smoke-session.ts:739-748`（`exerciseEventStream` 文档）：删掉「prompt 与 drained message
   都落在 drain」的自相矛盾说法，按新顺序拆成：入口先写运行自己的 prompt（早于循环的回显）、
   drained 消息在各自 drain 落地（队列先报接受，再 entry，再回显）。

### B. 过头注释

`agent.ts:1641`：「任何请求与任何写入之前」→「任何请求与起点消息的写入之前」。

### C. `runFromStart` 的实参名

`agent.ts:1653`：`prompt` → `message`；函数体引用同步（`1689`、`1691`、`1699`、`1700`），函数文档
`1644` 点名 `message` 实参。恢复遍循环的局部变量顺手改为 `recoveredMessage`（`1679`），避免与新参数
遮蔽。签名顺序、七样实参、没有打包，全部不变。

### D. 会话 id 的单一来源

`agent.ts:1696`：`session.sessionId` → `input.sessionId`；只改这一处引用。

### E. `CONTEXT.md` 的 `_Avoid_`

`CONTEXT.md:114-115`：改写为「这条针对的是概念：不要叫成『上下文』或『上下文策略』、不要拿它当容器；
`RunInput` 第三槽的字段名 `context` 是另一件事（ADR-0080 保留的命名，不违反本条）」。字段名与
`RunInput` 词条未动。

### F. ADR-0080 补一句

`docs/adr/0080-runinput-frozen-half.md:47-49`（决定 1）：补明术语表把「上下文」「context」列为
`_Avoid_` 指概念，`RunInput` 第三槽字段名 `context` 是记录在案的例外（本 ADR 保留）。其余段落未动。

### 验收

- `grep -rn "第一个取走点" packages scripts`：**零命中**。
- `grep -rn "第一次 drain" packages scripts`：**零命中**。
- `npm run check`：**exit 0**（根 tsc + web tsc + `tokens ok: 137 defined, 111 referenced` +
  `layering ok`）。
- `node scripts/smoke-session.ts`：**exit 0**，含 `ok the prompt entry lands before the first turn_start`。
- `node scripts/smoke-subscribe.ts` / `smoke-approval-recovery.ts` / `smoke-prompt-content.ts`：**全部
  exit 0**。
- 票前既有红**不变**：`smoke-projection` exit 1（1 failure：`a new root is named from the message it
  started with`）；`smoke-stream` exit 1（3 failures：`a cold read answers 405`、`an unknown session is
  a 404` 实得 405、其后 `TypeError: Cannot read properties of undefined (reading 'messages')`）。
- `git diff --stat`：只含 `packages/domain/src/agent/agent.ts`、`packages/trigger/src/controllers/
  sessions.ts`、`packages/web/src/state.ts`、`scripts/smoke-stream.ts`、`scripts/smoke-session.ts`、
  `CONTEXT.md`、`docs/adr/0080-runinput-frozen-half.md` 与本票。
- 合并：`integration/runloop-input-shrink` 的 tip 就是本票基点（`075c96d`），merge 为空操作，无冲突。
