# 02 批作废与停驻：`executeToolCalls` 进入即全跑

Type: task
Status: done
Blocked by: 01

## 目标（一句话）

活的一批调用不再「有问题的那个停下、其余照跑」：准备失败 → 整批作废（逐个写错误结果，不弹卡片，
运行继续）；任一调用受闸 → 整批停驻（一个结果都不写，全部悬空）；中止 → 一条结果都不写。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/atomic-tool-batch/spec.md` —— 读「决定」1/2/3、完整「行为表」、「实现」§1 与 §4。
- `packages/domain/src/agent/tool/manager.ts`
  - `executeToolCalls`：约 `:405-445`（要重写的入口与其文档）。
  - `failToolCalls`：约 `:365-403`（**同形事件的样板**：start → end → message_start → message_end；
    整批判失败的既有语义，**不改**）。
  - `executeToolCallsSequential` / `executeToolCallsParallel`：约 `:516-638`（删形参与跳过分支）。
  - `prepareToolCall`：约 `:658-677`（`failure` 是数据、不抛）。
  - `toolCallIdsAwaitingApproval`：约 `:679-707`（三条规则不变，文档要跟着改）。
  - `synthesizeToolResult`：约 `:750` 起（合成错误结果 + 事件的现成机件，作废路径可复用）。
- `packages/domain/src/agent/tool/result.ts`：`createErrorToolResult` / `createToolResultMessage`。
- `packages/domain/src/agent/types.ts`：`ExecutedToolCallBatch.suspended` 的文档（约 `:2121-2129`，
  现在写着「批里其余调用照常执行并留下结果」）。
- `scripts/smoke-approval.ts`：第 6 节「three gated calls travel as one batch」（约 `:880-941`，
  **不用改**）、第 7 节「a batch asks only about the calls that need approval」（约 `:943-1015`，
  **要重写**）、第 8 节（约 `:1017-1075`，**本票不动**，票 03 重写）、器械区（`:1080` 起，
  `openBatchRig` / `openMixedBatchRig` / `seedApprovalGate` / `statusesOf` / `waitForApprovalCount`）。

## 改动（逐条）

### 1. `executeToolCalls`：三段变成「准备 → 判定 → 全跑 / 停驻 / 作废」

按 spec §1 的伪代码：

```
preparedToolCallList = []
for (toolCall of toolCalls):
    if (batch.signal?.aborted) break
    preparedToolCallList.push(this.prepareToolCall(batch.declaredTools, toolCall, batch.signal))

if (batch.signal?.aborted) return { messages: [] }          // 中止：不写结果、不执行

failed = prepared.filter(p => p.failure !== undefined)
if (failed.length > 0) return { messages: await abortBatch(prepared, failed, batch) }

awaiting = this.toolCallIdsAwaitingApproval(batch.approval, {}, prepared)
if (awaiting.size > 0) return { messages: [], suspended: true }

return executeAll(prepared, batch)                          // 串行/并行选择不变
```

- 新增私有 `abortBatch`（名字可读即可，例如 `abortToolCallBatch`）：对**每个** prepared 按
  `failToolCalls` 的事件序发 `tool_execution_start` / `tool_execution_end` / `message_start` /
  `message_end` 并收集消息；结果取 `prepared.failure`，其余用 `createErrorToolResult` 合成，文本逐字为：

  `Tool call "<name>" was not executed: another call in the same batch could not run (<失败的名字，逗号分隔>). Re-issue the batch once the arguments are valid.`

  失败名字按调用顺序、去重。合成结果与 `failToolCalls` 同形（`isError: true`）。
- 停驻分支**不发任何事件、不写任何结果**：悬空的调用集合 = 整批，问题集合 = 受闸子集（票 01 的派生）。
- 删掉两条执行路径的 `awaitingApprovalToolCallIds` 形参与 `if (awaiting…has(id)) continue` 分支；
  两条路径现在进入即全跑，`suspended` 的返回值固定 `undefined`。
- **执行阶段的中止处理原样保留**（`Operation aborted` 结果与 `break`）：spec 的 E1 只改「中止落在
  **准备**中」那一拍，已经开始执行的批还是「跑完能跑的、剩下的留悬空」。原子准备之后
  `prepared.failure` 分支在执行路径里已不可达，删掉可以，但要在 `## 结果` 里说明。
- `hasSequentialToolCall` 的判断位置不变（全跑之前判一次）。

### 2. 文档

- `executeToolCalls` 的方法文档重写为两条短路：准备失败 = 作废、有受闸 = 停驻；并写清「停驻时一个
  结果都不写」与「作废时不弹卡片、运行继续」。删掉「要问人的调用不执行…同批其余照跑」那几段。
- `toolCallIdsAwaitingApproval` 文档里「调用方让这些调用悬空、照跑批里其余调用」这类句子改成
  「调用方据此让整批悬空」；三条规则本身不动。
- `types.ts` 的 `ExecutedToolCallBatch.suspended` 文档改成：整批一条都不执行、一个结果都不写，运行
  不发请求就结束，等答案从运行之外抵达；答案由一次恢复运行续上。

### 3. `scripts/smoke-approval.ts`

**(a) 重写第 7 节**（现在写的是旧语义）。要点：

- 新增/改写一个「三件都合法、只有一件受闸」的 rig：`read`（受闸，读 `gated.txt`）、`glob`（不受闸）、
  `read`（不受闸，读 `note.md`）。需要真文件，三件的结局才各自可辨。
- 停驻时断言：`pendingApprovals.length === 1`、且是受闸那条（`toolName` + 参数点名 `gated.txt`）；
  账本里**没有任何 `toolResult`**（一条都没有，不是「未受闸的已经有结果」）。
- 回答 grant 后断言：三条结果齐全、都是成功、模型收到三条之后作答（第二段剧本）。

**(b) 新增「坏参数批不弹卡片」一节**：复用现有 `openMixedBatchRig`（受闸 `read` + 不受闸 `glob` +
参数坏的 `read`）。断言：

- 全程 `pendingApprovals` 始终为 0（不要只读一次快照；用帧/轮询确认它从未变成 1）；
- 三条 `toolResult` 齐全：坏参数那条是参数校验错误；另外两条含
  `another call in the same batch`（整批未执行）；
- 运行没有停：模型在**同一轮**里收到结果后重发，第二段剧本的回复落地。

**(c) 新增「abort 不写结果」一节**：批准备中途中止 → 零消息、零事件、没有任何工具真的执行。

- 现实里准备是同步的，可观察的入口是「signal 已中止时进入 `executeToolCalls`」：用
  `scripts/agent-internals.ts` 的 `internalsOf(agent).toolManager` + `toolBatchOf(...)` 直接驱动，
  传一只已 abort 的 `AbortController` 的 signal；用 fixture 工具计执行次数。断言
  `messages.length === 0`、没有 `tool_execution_start` 事件、fixture 未进入。
- 若你能用真实运行更完整地演示（账本里没有任何 toolResult、调用全部悬空），优先那样；不行就用上面
  这条并写清为什么。

**(d) 改 `scripts/smoke-session.ts` 的 `exerciseDeactivatedToolBatch`**（约 `:1380-1417`）：它那条批是
`[read, bash]`，而 `bash` 被模式停用（不在声明面）——按新语义这**整批作废**：两条都不跑、`bash` 以
`not found` 收场、`read` 以「同批未执行」收场，原来「全部 start 先于任何 end」的调度断言随之失效。
把这一节改写成钉住新结局（批作废、没有工具真的跑、两条结果都在），节名与注释一起改；不要删掉这个
场景。

## 不要做

- 不改 `failToolCalls`（截断整批判失败，spec E2）、不动 wire/mux 帧、不动 trigger 端点。
- 不改恢复遍（`recoverPendingToolCalls`）——票 03 的事。**第 8 节「one denial closes one call while
  the rest still run」在本票之后会变红**（否决现在整批作废），这是预期的，票 03 会重写它；别为了让它
  绿而保留旧语义。

## 验收

```bash
npm run check
node scripts/smoke-approval.ts        # 只允许第 8 节按预期红，其余全绿
node scripts/smoke-tools.ts
node scripts/smoke-modes.ts
node scripts/smoke-session.ts
node scripts/smoke-approval-queue.ts
node scripts/smoke-approval-endpoint.ts
```

- 逐条跑，别并行。报告里列出「哪一节红、为什么它是预期的」。
- 收尾：`Status: done`，`## 结果` 写改动、命令、结果（含预期红的明确说明）。

## 结果

**实现**

- `executeToolCalls` 重写为三段：整批准备 → 判定（准备失败 = 作废，有受闸 = 停驻）→ 整批全跑；
  中止在准备之后直接返回 `{ messages: [] }`。新增私有 `abortToolCallBatch`：对每个 prepared 发
  start → end → message_start → message_end（与 `failToolCalls` 同形），失败的名字按调用顺序去重，
  其余合成「同批没跑」的错误结果。
- `executeToolCallsSequential` / `executeToolCallsParallel` 删掉 `awaitingApprovalToolCallIds` 形参、
  跳过分支，以及原子准备之后已不可达的 `prepared.failure` 分支；`suspended` 固定 `undefined`。
  并行路径执行阶段的 `Operation aborted` 与中止那处 `break` 原样保留（spec E1 只改「中止落在准备
  中」）；失败分支的那处 `break` 随分支一起删除。
- 文档：`executeToolCalls` 的两条短路（作废 / 停驻）、`abortToolCallBatch`、两条执行路径、
  `toolCallIdsAwaitingApproval`（「据此让整批悬空」）、`ExecutedToolCallBatch.suspended`（整批不执行、
  零结果）。

**smoke**

- `smoke-approval.ts` 第 7 节重写：三件合法、只有一件受闸 → 停驻时 `pendingApprovals` 只有受闸的
  `read`（`gated.txt`），账本里一条 `toolResult` 都没有；grant 后三条结果齐全。
- 新增第 9 节「坏参数批不弹卡片」：复用 `openMixedBatchRig`；通道上每一帧都无待审批、快照无 pending；
  三条结果齐全（坏那条是校验错误，另两条含 `another call in the same batch`）；运行继续到第二段剧本。
- 新增第 10 节「abort 不写结果」：已中止的 signal 进入 → 零消息、零事件、fixture 未进入；另用参数
  getter 在准备第一件时同步中止，造出「中止落在准备中」——旧实现会给它写 `Operation aborted`，
  新实现零结果。
- `smoke-session.ts` 的 `exerciseDeactivatedToolBatch` 改写：批提及被停用的 `bash` → 整批作废，
  两条结果都在且都是错误（`bash` 是 not found，`read` 是「同批未执行」），模型照常作答；原来
  「全部 start 先于任何 end」的调度断言删除。

**偏离票**

1. 第 7 节的 rig 第三件用 `grep`（不受闸）而不是第二次 `read`：审批映射按**工具名**闸门，
   同名两次 `read` 不可能一件受闸、一件不受闸。受闸的仍是 `read` 读 `gated.txt`。
2. 第 10 节在票给的「进入时已中止」之外补了「中止落在准备中」的判别用例：前者对旧实现同样零产物，
   不能当红灯用。

**验证**（逐条、未并行；merge `integration/atomic-tool-batch` 后重跑）

- `npm run check` → 0
- `node scripts/smoke-approval.ts` → **1，预期红**：第 7 节 `and every one of them succeeded`。
  停驻后 grant 只放行受闸那条，未受闸的两条兄弟在恢复遍里仍按孤儿关闭（`was left unanswered`）；
  「非受闸自动放行」属于票 03 的 `recoverPendingToolCalls`，本票按要求不动它。该断言钉的是最终语义，
  票 03 落地后转绿。
- 第 8 节 `one denial closes one call while the rest still run` 在本票后**仍是绿的**（与票的预期
  相反）：否决整批同样住在恢复遍，票 03 重写它之后才会变红。
- `node scripts/smoke-tools.ts` → 0
- `node scripts/smoke-modes.ts` → 0
- `node scripts/smoke-session.ts` → 0
- `node scripts/smoke-approval-queue.ts` → 0
- `node scripts/smoke-approval-endpoint.ts` → 0
