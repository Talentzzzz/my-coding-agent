# 02 — 先把顺序钉住：起点消息的 entry 早于第一个 `turn_start`

Type: task
Status: done
Blocked-by: （无——这是图的根之一，与 01 并行；本票必须**先红**）

## 目标

在 `scripts/smoke-session.ts` 那条既有的「一个 listener 看见整个会话词汇」的节里，加一条**只断言对外
行为**的顺序断言：**起点消息的 `entry_appended` 早于第一个 `turn_start`**。这是本 spec 唯一的可见变化，
也是「写盘被挪回循环里」这件事的报警器。

**本票自身不要求绿**：它在未改实现的代码上必须是红的（spec Testing Decisions 最后一条、Further Notes
完成定义：「新断言在旧代码上必须红」）。它由**票 01** 合并后转绿——那是 merger / lead 的验证点，不是本票的。

## 指针

- Spec：`.scratch/runloop-input-shrink/spec.md` 的 **Testing Decisions**（好测试的标准、唯一接缝、先例）
  与 **User Stories 14–16 / 7**。
- 唯一接缝：`scripts/smoke-session.ts` 的 `exerciseEventStream()`（约 L739–822），它已经有
  `agent_start` 在最前、每条消息的 entry 按 store 序被宣告、起点写早于回显、排队消息的写就是 drain 本身
  这些断言。**复用这一节、这一份 `agentSessionEventList` trace、这同一个 listener**。
- 仓库 smoke 惯例：`check(label, cond, detail)`、失败时把带下标的线索打印出来（这一节已有 `trace`）。

## 改动（只动一个文件、一节）

1. **新增断言**（spec Testing Decisions 的「新增一条断言」）：
   - 取 `promptWrite`（已有，L788–790）与 `firstTurnStart`（`agentSessionEventList.findIndex(event.type === "turn_start")`）。
   - 断言 `firstTurnStart > promptWrite`，label 写明事实，例如
     `"the prompt entry lands before the first turn_start"`；`detail` 打印
     `write=${promptWrite} turn=${firstTurnStart}` 以及（失败时最有用的）`trace`。
2. **改既有断言的措辞，不改它的事实**（spec：「既有那条保留其事实（写仍早于回显），改名字与注释为
   『在循环开始之前写』」）：
   - L791–795 的 label `"the prompt is written at the first drain, ahead of the echo it precedes"` →
     `"the prompt is written before the loop starts, ahead of the echo it precedes"`；条件 `promptWrite > 0 && asked > promptWrite`
     原样保留。
   - `exerciseEventStream` 的文档注释（L739–749）：把「For the message that started the run that means the
     entry lands at the first drain, ahead of the loop's own echo of it」改成「在循环开始之前、由入口写，
     早于循环自己的回显」；排队消息那一半（queue 报告接受 → entry 在 drain 落 → 回显跟随）**一字不动**。
3. **不动**：其他任何断言、`whenStreaming` / `gatedTransport` 装置、fixture、其他 smoke、生产代码
   （`packages/**` 一个字不改）。不新增脚本、不新增 fixture。

## 判据（DoD）

- 在**未改实现**的 integration tip 上跑 `node scripts/smoke-session.ts`，**新断言必须红**，且红的原因正是
  `turn_start` 在前（把输出粘进 `## Result`）。
- 除这条新断言外，该脚本的其余断言仍然全绿（即：本票没有把别的东西弄红）。
- `npm run check` 绿（脚本在根 tsconfig 的 `include` 里，两次 tsc 都会编它）。
- 本票分支合并后，integration 上 `smoke-session` 是**预期红**（只这一条），由票 01 合并转绿；在
  `## Result` 里写清这一点，免得 merger 把它当成回归。

## 提交与合并

- 分支：`ticket/02-smoke-order-assertion`；worktree 由 lead 建好。开工前确认基点就是
  `integration/runloop-input-shrink` 的 tip。
- 先调 `tdd` skill：先写断言、看它红、记录输出，再改 label/注释（红的状态不变）。
- 完成前把 integration tip merge 进本票分支（本票与 01 并行，冲突只在 `smoke-session.ts`——01 不碰它，
  所以正常情况下无冲突）。
- 把本票 `Status:` 改成 `done`，追加 `## Result`（红的那段输出、check 结论、merge 过的 integration 提交）。
  不要 merge 到 integration。

## Result

### 新断言原文

```ts
	const firstTurnStart = agentSessionEventList.findIndex((event) => event.type === "turn_start");
	check(
		"the prompt entry lands before the first turn_start",
		firstTurnStart > promptWrite,
		`write=${promptWrite} turn=${firstTurnStart} ${trace}`,
	);
```

### 红的那段输出（未改实现的 integration tip `e63467e` 上）

```text
session events
  ok   the run announces agent_start before anything is written
  ok   every persisted message entry was announced, in store order
  ok   the prompt is written before the loop starts, ahead of the echo it precedes
  FAIL the prompt entry lands before the first turn_start write=2 turn=1 ["agent_start","turn_start","entry_appended","message_start:user","message_end:user","queue_update","message_start:assistant","message_update","entry_appended","message_end:assistant","turn_end","entry_appended","queue_update","turn_start","message_start:user","message_end:user","message_start:assistant","message_update","entry_appended","message_end:assistant","turn_end","agent_end"]
  ok   the loop's own message_start reaches the same listener
  ok   and so does its message_end
  ok   the queue reports the message while nothing is written yet
  ok   the write is the drain itself, ahead of the echo it precedes
  ok   and the queue returns to empty once drained
```

红的原因正是 `turn_start`（下标 1）在起点消息的 `entry_appended`（下标 2）之前：`write=2 turn=1`。
整个脚本共 268 条 `ok`、1 条 `FAIL`，末尾为 `1 session checks failed`——除这条新断言外其余断言全绿。

### check 结论

`npm run check` 绿（两次 tsc + token 审计 + 分层守卫；exit 0）。

### merge 过的 integration 提交

`git merge integration/runloop-input-shrink` → `Already up to date.`，integration tip 仍是 `e63467e`。
因此本票分支上的 `smoke-session` **预期红**（只这一条新断言），由票 01 合并后转绿；这不是回归。
