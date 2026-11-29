# 03 恢复遍原子化：否决优先、非受闸自动放行、准备失败作废

Type: task
Status: done
Blocked by: 02

## 目标（一句话）

恢复遍面对的是一整批悬空调用，所以它也按「一批是一个决定」收尾：任一条 deny → 整批关闭（grant 的
也不执行）；崩溃留下的半套答案 → 整批按「未答」关闭；纯「继续」仍受闸 → 整批重新挂起；其余情况
整批一起执行（非受闸的悬空兄弟自动放行）；准备失败 → 整批作废。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/atomic-tool-batch/spec.md` —— 读「决定」2/3/4、「实现」§2、「边界」E3/E4/E5、
  「测试」里 `smoke-approval-recovery` 与新增项 2/3。
- `packages/domain/src/agent/tool/manager.ts`
  - `recoverPendingToolCalls`：约 `:447-514`（要重写的方法与文档；注意现状「批里其余照跑」的句子）。
  - `toolCallIdsAwaitingApproval`：约 `:679-707`（`batch.approval` 按工具名、`answers` 按 toolCallId）。
  - `prepareToolCall`：约 `:658-677`；`synthesizeToolResult`：约 `:750` 起；`executePreparedToolCall`：
    约 `:718-748`。
  - 票 02 新增的作废辅助（整批写错误结果 + 事件），恢复遍的准备失败路径复用它——**不要各写一份**。
- `packages/domain/src/agent/agent.ts`：`runFromStart` 的恢复调用点（约 `:1650-1669`）——**不改**；
  `sessionState.suspended` 的置位与 `agent_end` 收尾也不改。
- `scripts/smoke-approval-recovery.ts`：恢复遍单元段（约 `:270-393`，直接经
  `internalsOf(agent).toolManager.recoverPendingToolCalls` + `toolBatchOf` 驱动；`faKeToolCall`/
  `danglingToolCallsOf`/`gateFixture` 都在那一节）。4 个整跑场景在它之前。
- `scripts/smoke-approval.ts`：第 8 节「one denial closes one call while the rest still run」（约
  `:1017-1075`）现在是旧语义，**本票重写它**。器械区在 `:1080` 之后。
- `scripts/smoke-approval-queue.ts` / `scripts/smoke-approval-endpoint.ts`：只需审计——它们用的是
  单受闸批与三受闸批，预期零改动。

## 改动（逐条）

### 1. `recoverPendingToolCalls` 的新顺序

按 spec §2 的伪代码，严格按这个顺序：

```
answers = recovery?.answers ?? {}
resume  = recovery?.resume === true
gated(d) = batch.approval[d.toolCall.name] === true

denied = dangling.filter(d => answers[d.toolCall.id]?.approved === false)
if (denied.length > 0):                     // 否决整批：grant 的也不执行
    对每个 d 合成结果：
        d ∈ denied → answers[d.toolCall.id].reason ?? `The user denied permission to run ${d.toolCall.name}.`
        其余      → `Tool call "<name>" was not executed: the batch was vetoed because "<被拒的名字，逗号分隔>" was denied.`
    return { messages }

unansweredGated = dangling.filter(d => gated(d) && answers[d.toolCall.id] === undefined)
if (!resume && unansweredGated.length > 0): // 崩溃/半套答案：整批按「未答」关闭
    对每个 d 写现状的孤儿文本（`was left unanswered`），一条都不执行
    return { messages }

if (resume && dangling.some(d => gated(d))): // 纯「继续」：整批重新过闸门
    return { messages: [], suspended: true }

// 准备整批：任一 failure → 整批作废（票 02 的作废辅助与同一套合成文本），返回
// 执行整批：逐条 start → execute/failure → end → message_start → message_end（现状的逐条形态保持不变）
```

- 非受闸的悬空调用在此**自动放行**（没有答案、也不受闸，不再当孤儿）；受闸且 grant 的照跑。
- 删掉逐调用重读审批映射、逐调用决定「继续悬空」的旧结构；`suspended` 不再在循环里累加。
- 方法文档重写：否决优先、非受闸自动放行、准备失败整批作废、纯「继续」整批挂起；顺带写清 E3/E5。

### 2. `scripts/smoke-approval-recovery.ts` 的单元段

- 把「an unanswered orphan is closed with the sweep's sentence」改成**受闸**孤儿（先
  `gateFixture(true)`）：无答案、非 resume → 整批按「未答」关闭、fixture 未进入。
- 「re-suspended：纯继续 → `suspended: true` 且零消息」保留，并补一条：同批放一条**非受闸**兄弟，
  挂起时它也没有结果（零消息 = 整批都不动）。
- 新增：deny 一条 → 全部悬空调用都关闭（含 grant 的那些），fixture 一次都没进入，被拒的那条带
  reason、其余含 `vetoed`。
- 新增：非受闸的悬空调用在恢复遍被自动放行（无答案、非 resume、不受闸 → 真的执行、留下成功结果）。
- 新增：半套答案（两个受闸调用只有一个有 grant）→ 整批按「未答」关闭，一个都不执行（E3）。
- 新增（可选但推荐）：恢复遍准备失败 → 整批作废（E5，例如 grant 的调用指向已从声明面消失的工具）。

### 3. `scripts/smoke-approval.ts` 第 8 节重写为「拒绝即作废」

用「三件合法、只有一件受闸」的 rig（票 02 第 7 节那个即可）：

- 停驻时零 `toolResult`（票 02 已断言，这里保留一句作为前提）。
- 回答 deny 受闸那条 → 三条结果齐全：被拒那条带用户/默认拒绝理由，另两条含 `vetoed`；`pendingApprovals`
  归零；模型在恢复运行里继续作答。
- **一条都不执行**：非受闸的两件本来会跑，现在没有它们的真实内容（用可辨认的真文件/匹配断言"未读到"）。

### 4. 改 `scripts/smoke-approval-recovery.ts` 的全跑第 3 节「孤儿」（约 `:226-269`）

它现在造的是**不受闸**的两个悬空 `read`，靠 prompt 的恢复遍把它们当孤儿关闭。新规则下非受闸的悬空
调用会**自动放行**（真的执行），所以这一节要么把两个调用设成受闸（保留「孤儿清扫」的演示，
`openSession({ approval: { read: true } })`），要么改断言成「下一次运行自动跑掉它们」。选前者，并在
注释里写清新规则为什么让非受闸的悬空兄弟不再是孤儿。

### 5. 审计

`scripts/smoke-approval-queue.ts` / `scripts/smoke-approval-endpoint.ts`：逐条 grep
`toolResult`、`pendingApprovals.length === 3` 相关断言，确认没有「同批其余先跑」的假设；有就改，没有
就在结果里写明「审计过、零改动」。

## 不要做

- 不改 `executeToolCalls` / `failToolCalls`、不改投影（票 01/02 已定）。
- 不改 trigger 端点、wire/mux、`sessionState.suspended` 的置位点。
- 不把「非受闸自动放行」实现成一次隐式 grant 记账——答案表只装用户真的答过的。

## 验收

```bash
npm run check
node scripts/smoke-approval-recovery.ts
node scripts/smoke-approval.ts
node scripts/smoke-approval-queue.ts
node scripts/smoke-approval-endpoint.ts
node scripts/smoke-resume.ts
node scripts/smoke-session.ts
node scripts/smoke-replay.ts
```

- 全绿。逐条跑，别并行。
- 收尾：`Status: done`，`## 结果` 写改动、命令、结果与审计结论。

## 结果

**实现**

- `recoverPendingToolCalls` 按判定顺序重写为五段：否决优先（deny 一条 → 整批关闭：被拒的写自己的
  `reason`，没有就用「用户拒绝」那句；其余写点名被拒工具的 `vetoed` 句子）→ 半套答案整批按「未答」
  关闭（E3）→ 纯「继续」仍有受闸调用则整批挂起（零消息、`suspended: true`）→ 整批准备，任一失败
  复用票 02 的 `abortToolCallBatch` 整批作废（E5，同一套合成文本）→ 整批执行，非受闸的悬空调用自动
  放行、受闸而 grant 的照跑。
- 删掉逐调用重读审批映射、逐调用决定「继续悬空」的旧结构；`suspended` 不再在循环里累加。答案表只
  装用户真的答过的：自动放行不写隐式 grant。
- 方法文档重写：四条短路的次序、自动放行与停驻的配套关系、E3/E5。

**smoke**

- `smoke-approval-recovery.ts` 单元段：孤儿用例改为受闸孤儿；纯「继续」补一条非受闸兄弟（挂起时它
  也没有结果）；新增否决整批、非受闸自动放行、半套答案（E3）、准备失败整批作废（E5）四组断言，
  全部以 fixture 自己的进入次数作为「跑了没有」的证据。
- `smoke-approval-recovery.ts` 全跑第 3 节：两个悬空 `read` 先 `openSession({ approval: { read: true } })`
  闸上，保留孤儿清扫的演示；注释写清新规则为什么让非受闸的悬空兄弟不再是孤儿。
- `smoke-approval.ts` 第 8 节重写为「拒绝即作废」：用 `openSuspendedBatchRig`（`read` 读 `gated.txt`
  受闸，`glob` / `grep` 不受闸）。停驻时零结果作为前提 → deny → 三条结果齐全、被拒那条带拒绝理由、
  另两条含 `vetoed`、`pendingApprovals` 归零、模型在恢复运行里继续作答；并用「glob 没看到 `note.md`、
  grep 没读到 `note`」钉住「一条都不执行」。
- `smoke-approval.ts` 第 7 节（`and every one of them succeeded`）转绿：grant 之后的恢复遍把非受闸的
  `glob` / `grep` 自动放行，三条结果都成功。

**审计**

- `smoke-approval-queue.ts` / `smoke-approval-endpoint.ts`：逐条 grep `toolResult` 与
  `pendingApprovals.length` 相关断言，只有单受闸批与三受闸批的停驻/应答/拒绝形状，没有「同批其余
  先跑」的假设 —— 审计过、零改动。

**偏离票**

1. 单元段的夹具拆成两个（`read_fixture` 受闸、`sibling_fixture` 非受闸），闸门助手扩成两个名字：
   审批映射按工具名闸门，同一个名字造不出「批里一条受闸、一条不受闸」。
2. E5 用例把声明面收成 `[siblingTool]`：grant 的 `read_fixture` 以 `Tool read_fixture not found` 失败、
   已能准备的兄弟写「同批没跑」，正是「停驻期间工具从声明面消失」的形状。
3. 其余按票逐条落地，未改 `executeToolCalls` / `failToolCalls`、投影、端点与 `sessionState.suspended`
   的置位点。

**验证**（逐条、未并行；merge `integration/atomic-tool-batch` 为 Already up to date，之后在同一棵树上重跑）

- `npm run check` → 0
- `node scripts/smoke-approval-recovery.ts` → 0
- `node scripts/smoke-approval.ts` → 0（含转绿的第 7 节）
- `node scripts/smoke-approval-queue.ts` → 0
- `node scripts/smoke-approval-endpoint.ts` → 0
- `node scripts/smoke-resume.ts` → 0
- `node scripts/smoke-session.ts` → 0
- `node scripts/smoke-replay.ts` → 0
