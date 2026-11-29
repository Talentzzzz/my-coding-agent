# 07 E4 兑现：停驻期间改模式后「继续」必须可达

Type: task
Status: ready-for-agent
Blocked by: 01（投影已合入；本票改 `agent.ts` 的 `resume` 与 `smoke-approval.ts`）

## 问题（为什么补这张票）

Spec 的边界 **E4** 写着：「停驻期间改模式：B 从受闸改成不受闸 → 卡片消失、答案 409；点「继续」让恢复
遍把它当非受闸自动放行。」ADR-0090 的「后果」也把它记成已成立的行为。

实际不成立：`Agent.resume(id)` 的拒绝条件是 **live 半上的 `sessionState.suspended` 标志**（约
`packages/domain/src/agent/agent.ts:2666-2683`，`if (sessionState.suspended) throw …`）。停驻时该标志
为真，而它只有 `startRun`（每次运行开头）与 `abort` 会清。于是：

1. 一批调用停驻 → `suspended = true`、卡片出现；
2. 用户在设置里把该工具改回不受闸 → 派生立刻变：`snapshot.pendingApprovals` 为空、`phase` 回到
   `idle`、`resumable` 为真（账本里仍有悬空调用）——卡片消失，侧边栏给「继续」；
3. 点「继续」→ `resume` 因 `suspended` 为真拒绝，409 说「answer it instead of resuming」——而已经没有
   任何东西可答。

冷启动后的 `resume` 不受影响（新装配的 live 半 `suspended` 为 false）。

## 决定（本票要落的修法）

拒绝的条件应当与「真的有问题在等」同源，而不是与标志位同源：

```
if (sessionState.suspended && this.danglingApprovals(session).length > 0) throw …
```

- 正常停驻：标志真、问题非空 → 照旧拒绝（必须作答，不是继续）。
- E4：标志真、问题为空 → **允许**「继续」；`startRun` 开头把标志清掉，恢复遍按新规则把非受闸的悬空
  调用自动放行。
- 冷启动：标志假 → 允许（与今天一致，ADR-0070）。

`Agent.danglingApprovals(session)` 已在票 01 里收窄成「悬空 ∩ 受闸」，正是这里要的问题集；不要再读
`sessionState.suspended` 之外的任何簿记。

## 改动（逐条）

1. `agent.ts` 的 `resume`：按上面的条件替换；方法与类文档里「停在闸门的运行不能继续」的措辞改成
   「真有受闸的问题在等才不能继续」，并写清 E4（停驻期间改模式 → 卡片消失 → 「继续」由恢复遍自动放行）。
2. `scripts/smoke-approval.ts` 新增一节（放在第 10 节之后、汇总行之前），用 `openSuspendedBatchRig`
   （`read` 受闸 + `glob` + `grep`）：
   - prompt 后停驻：`pendingApprovals.length === 1`、零 `toolResult`；
   - 此刻 `POST /api/sessions/{id}/resume` → 409（钉住「真有问题时不能继续」）；
   - 把闸打开（`internalsOf(agent).toolManager.applyToolDefaults({ approval: { read: false } })`，
     与 `smoke-approval-recovery.ts` 的 `gateFixture` 同一手法），断言派生：`pendingApprovals` 空、
     `phase === "idle"`、`resumable === true`；
   - `POST …/resume` → 202；settle 之后三条 `toolResult` 齐全、全部成功、没有
     `was left unanswered`、模型作答（第二段剧本）。
   - 另断言：闸打开之后对旧 `toolCallId` 的审批答案仍被 409 拒绝（端点覆盖校验不变）。

## 不要做

- 不改 `suspended` 的置位/清除点，不在设置变更时清标志（停驻的 live 半要留住队列）。
- 不改投影、`respondApprovals`、端点、ToolManager；不放松「真有问题时不能继续」。

## 验收

```bash
npm run check
node scripts/smoke-approval.ts
node scripts/smoke-approval-queue.ts
node scripts/smoke-resume.ts
node scripts/smoke-session.ts
```

- 全绿；逐条跑，别并行。
- 收尾：`Status: done` + `## 结果`（含 E4 三步的断言证据）。
