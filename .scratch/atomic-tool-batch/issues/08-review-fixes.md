# 08 code-review 修复：过时口径、settle 假忙、去重

Type: task
Status: ready-for-agent
Blocked by: 07（全部实现票已合入 integration）

## 背景

两轴 code review（Standards + Spec）在 `integration/atomic-tool-batch` 上对着 `b7c0e4f...HEAD`
跑完，本票**一次性修完**所有发现。审查原文要点在下面逐条给出；没列进来的就是审查确认无问题。

## 要修（逐条，含位置与验收方式）

### A. 功能性（最优先）

1. **`settle` 在 E4 形状下会永久等待**（spec 审查 (c)1，真 bug）。
   `packages/domain/src/agent/agent.ts` 的 `settle`（约 `:2712-2739`）里
   `stillBusy = (followUpQueue.size > 0 && this.danglingApprovals(...).length === 0) || retrying`。
   票 01 把 `danglingApprovals` 收窄成「问题集」之后，E4 形状（停驻 + 队列里有 followUp + 闸被打开）
   变成：队列非空、问题集空、没有运行会来排空 → `settle` / `closeAll` 永远不返回。
   **修法**：判据与「停驻」同源而不是与问题集同源——
   `(sessionState.followUpQueue.size > 0 && !sessionState.suspended) || sessionState.retrying === true`。
   理由写进注释：排队消息只有在**会被某个运行取走**时才是「忙」；停驻的会话（无论问题集是否还非空）
   把队列留给恢复运行，问题集空了也只是等待由人发起的那次运行，不是工作。
   自检四种形状都要成立：在跑 + 队列非空 → 忙；停驻 + 问题非空 → 不忙（现状）；停驻 + 问题空（E4）→
   不忙；abort 后 → 不忙。
2. **E4 + 队列的回归断言**：在 `scripts/smoke-approval-queue.ts` 加一节（照它既有的 `gatedApi` +
   `untilHeld` 手法造「流式期间排了 followUp、随后停驻」）：停驻后 `queued === 1`、
   `pendingApprovals === 1`；用 `applyToolDefaults({ approval: { read: false } })` 把闸打开；断言
   `pendingApprovals` 空、`queued` 仍为 1、`phase === "idle"`；然后 **`settle()` 必须在超时内返回**
   （用 `Promise.race` 加计时器造一个「5 秒不返回就 FAIL」的断言——不要直接 `await settle()`，否则
   回归时脚本会挂死）；最后 `resume` → 队列被排空、工具结果落地。

### B. 过时口径（hard）

3. **`AGENTS.md` 的 `approval` 条目**（约 `:51`）：仍写「`toolCallIdsAwaitingApproval`，
   `executeToolCalls` 的第二段与**恢复遍各显式调一次**」——恢复遍现在不调它（自己按
   `batch.approval[toolCall.name] === true` 判受闸）。改成事实：审批的「问谁」规则仍在
   `ToolManager.toolCallIdsAwaitingApproval`（`executeToolCalls` 的第二段调一次）；恢复遍不再经它，
   而是按同一张映射判受闸、并据答案 / 否决 / 停驻收尾。
4. **`agent.ts` 恢复遍停驻处的注释**（约 `:1667-1669`）：「被 grant 的调用由旁路放行，剩下的仍被审批
   映射拦着」——按 ADR-0090 决定 3/4，恢复遍只在纯「继续」时整批停驻，而 `RunStart` 保证那时没有任何
   grant；半套答案按 E3 整批关闭。改成实际语义。
5. **`agent.ts` 的 `respondApprovals` 文档两处**（约 `:2585-2587`「允许只兑现三分之一」、
   `:2623`「其余一律当孤儿关闭」）：按 spec E3，答案没点名的受闸调用会让**整批**按「未答」关闭，
   grant 的也不跑（兑现为零，不是三分之一）；非受闸的漏答悬空调用会被**自动放行**，不是孤儿。
   改成实际语义。

### C. 一致性 / 文档

6. **`docs/adr/README.md` 的 0090 行**（`:114`）仍写「已接受（…归 01–03 号票…04 号文档票只跑 check）」，
   与 ADR 正文「已接受，已落地」不一致。改成「已接受，已落地（2026-11-29；`npm run check` exit 0 与
   spec「验收」十条 smoke 全绿，既有红同色；实现与冒烟 01–03、E4 补票 07、文档 04、全量验收 06）」。
7. **ADR-0090 决定 2 的合成文本**：写的是单数 `(<失败的名字>)`，实现按 spec 的 `(A, B)` 连列所有
   失败名。改成「（失败的名字，逗号分隔）」，与 `abortToolCallBatch` 一致。
8. **spec 的 `## 收尾`**：补一句票 07（E4「继续」可达）与最终复跑（07 合入后 `check` + 十条 smoke
   再次全绿、既有红同色），并给 07 一个结果指针。
9. **票 02 的 `## 结果` 失实**：它写「并行路径两处 `break` 原样保留」，实际失败分支的那处随分支删除。
   改成实际。
10. 术语：`manager.ts` 恢复遍文档里「重新挂起」→「重新停驻」（全文与 AGENTS.md 用「停驻」）。
11. `packages/web/src/main.ts` 的 `choices` 数组元素是匿名三元组 `{ toolCallId, allow, deny }`：给它
    一个本文件内的非导出类型（按 AGENTS.md，class 与非导出类型不搬 `types.ts`）。

### D. 去重（judgement，但值得做）

12. `manager.ts` 里「关一个调用」的形状重复了多份：`failToolCalls`、`abortToolCallBatch`、恢复遍的
    执行段、`executeToolCallsSequential`、`executeToolCallsParallel` 各自发
    `tool_execution_end → message_start → message_end → createToolResultMessage`。抽一个私有
    `emitToolResult(toolCall, result, emit): Promise<ToolResultMessage>`（end + 两个 message 事件 +
    返回消息），上面几处与 `synthesizeToolResult` 共用；`tool_execution_start` 仍留各调用点（并行路径
    必须在 `Promise.all` 之前发）。**事件顺序必须与现在逐字相同**，现有 smoke 会检验。
13. `toolCallIdsAwaitingApproval` 的 `answersByToolCallId` 形参在 0090 之后唯一实参是 `{}`（恢复遍不再
    经它判答案）——删掉该形参与方法体里对应的一条规则，文档由「三条规则」改成两条（跑不了的调用不
    问、其余按映射问），并写清「答案点名的调用不问」这一半现在由恢复遍的否决/自动放行判定承担。
    同步把 `docs/adr/0087-...` 顶部 0090 注记里「三条规则不变」改成「两条规则与返回值不变；答案表
    形参随 0090 删除，第二条规则由恢复遍承担」。
14. `scripts/smoke-session.ts` 改写 `exerciseDeactivatedToolBatch` 时丢掉了「并行批先公告所有 start、
    再落 end」的断言（spec 审查 (b)1）。在 `scripts/smoke-session.ts` 或 `scripts/smoke-tools.ts` 用
    一个**合法的**两件并行批（例如 `read` + `glob`，都不受闸）补回这条调度断言：全部
    `tool_execution_start` 早于任何 `tool_execution_end`。

### E. 测试断言补强（spec 审查 (a)1）

15. `scripts/smoke-approval.ts` 第 7 节：补一条「作答后的三条结果按调用顺序排列」（`read`(gated) →
    `glob` → `grep`，按 `toolName`/参数断言顺序），因为 spec 明写「顺序按调用顺序」。

## 不要做

- 不弱化任何现有断言；不改行为语义（除 A1 的 settle 判据，那正是本票要修的 bug）。
- 不改 wire/mux、不改端点、不动 `failToolCalls`（截断）、不动 ADR 的既有决定。
- 名称 `abortToolCallBatch` 保留（spec 的「作废」就叫 abort；改名会与 ADR 用语脱节）。

## 验收

```bash
npm run check
node scripts/smoke-approval.ts
node scripts/smoke-approval-recovery.ts
node scripts/smoke-approval-queue.ts
node scripts/smoke-approval-endpoint.ts
node scripts/smoke-tools.ts
node scripts/smoke-modes.ts
node scripts/smoke-session.ts
node scripts/smoke-resume.ts
node scripts/smoke-replay.ts
node scripts/smoke-projection.ts   # 预期 1 条既有红（a new root is named…）
node scripts/smoke-stream.ts       # 预期 3 条既有红（cold read 405 / unknown session 404 405 / TypeError …messages）
```

- 前十条 + check 全绿；两条既有红与上面逐条同名同数。
- 逐条跑，别并行（并行负载会造成 mux 握手假超时）。
- 收尾：`Status: done` + `## 结果`：逐条命令 exit、每一条审查发现的处理（修了/为何不修）。
