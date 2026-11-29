# 原子工具批：一批调用是一个决定

Status: done

## 问题

现在一批调用（同一条 assistant 消息里的全部 `toolCall`）走三步：准备 → 审批 → 执行
（`packages/domain/src/agent/tool/manager.ts:427-445`，ADR-0086 / 0087 / 0089）。缺陷在**短路方式**：
前两步各自只处理"有问题的那个调用"，其余照跑。

- 准备阶段：B 参数不合法 → B 写错误结果，A、C 照跑。
- 审批阶段：B 要审批 → B 悬空等答案，A、C **在用户看到卡片之前就已经执行完**。

于是两种事故：

1. 用户拒绝 B，但 C 早已跑出去。`A 改文件 / B 跑测试 / C git push`，拒了测试，push 照样发生。
2. B 参数写错，C 照样执行——而 C 的语义前提（B 成功）从未成立。

用户已决定接受保守语义：**一批要么全跑，要么一个都不跑**；逐调用卡片保留，但**拒绝任意一条等于
放弃整批**。

## 决定（五条不变量）

1. **批是一个决定。** 一批调用要么全部执行，要么一个都不执行；不存在"跑了两个"的中间态。
2. **准备失败 = 批作废（abort）。** 任一调用准备不出来（名字不在声明面、参数过不了 schema、已中止）
   → 整批不执行，逐个写错误结果，**不弹审批卡片**，运行继续（模型收到结果后重发）。
3. **有受闸调用 = 批停驻（suspend）。** 任一调用受审批映射管辖 → 整批不执行，**一个结果都不写**，
   全部调用留作悬空，`ExecutedToolCallBatch.suspended: true`，运行结束等答案。
4. **任一 deny = 批作废。** 答案里只要有一条 `approved: false`，整批关闭：被拒的写它自己的理由，
   其余写"同批被否决"。已 grant 的也不执行。
5. **卡片集合 = 悬空 ∩ 受闸。** 停驻时未受闸的兄弟调用也悬空，但它们不是问题；`pendingApprovals`
   只报受闸的。派生仍是账本 + 快照设置，不新增簿记字段。

中止（`abort`）不属于以上两者：中止不写结果、不留批状态，悬空调用由下一次运行的恢复遍接手
（ADR-0005 §5 的"只停不弃"）。

## 行为表

| 场景 | 现在 | 改后 |
|---|---|---|
| `read` + `bash`(受闸) + `read` | 两个 `read` 先跑完；只问 `bash` | 三条都不跑；只问 `bash`；批了之后三条一起跑 |
| 同上，拒绝 `bash` | 两个 `read` 已有结果；`bash` 写拒绝 | 三条都没有结果；`bash` 写拒绝理由；两个 `read` 写"批被否决" |
| `read` + `bash`(参数坏) + `read` | `bash` 写参数错误；两个 `read` 照跑 | 三条都不跑；`bash` 写参数错误；两个 `read` 写"批未执行" |
| 三条都受闸，两条 deny | 各自独立处置（现状逐调用） | 整批作废，三条都写结果，不执行任何工具 |
| 输出 token 截断 | `failToolCalls` 整批判失败（**不变**） | 不变 |
| 准备中途 `abort` | 已准备的写 `Operation aborted`，其余悬空 | **一条结果都不写**，全部悬空，由下一次运行接手 |

## 实现

### 1. `ToolManager.executeToolCalls`

文件：`packages/domain/src/agent/tool/manager.ts:427-445`。

```
preparedToolCallList = []
for (toolCall of toolCalls):
    if (batch.signal?.aborted) break
    preparedToolCallList.push(prepareToolCall(...))

if (batch.signal?.aborted) return { messages: [] }        // 中止：不写结果、不执行

failed = preparedToolCallList.filter(p => p.failure !== undefined)
if (failed.length > 0):
    return { messages: abortBatch(preparedToolCallList, failed) }   // 作废

awaiting = toolCallIdsAwaitingApproval(batch.approval, {}, preparedToolCallList)
if (awaiting.size > 0) return { messages: [], suspended: true }      // 停驻

return executeAll(preparedToolCallList, batch)            // 串行/并行选择不变
```

- `abortBatch`：对每个 prepared 发 `tool_execution_start` / `tool_execution_end` / `message_start` /
  `message_end`（与 `failToolCalls` 同形，`:371-403`），结果取 `prepared.failure`，其余用
  `createErrorToolResult` 合成：
  `Tool call "<name>" was not executed: another call in the same batch could not run (A, B). Re-issue the batch once the arguments are valid.`
- 执行路径现在**进入即全跑**，`executeToolCallsSequential` / `executeToolCallsParallel`
  （`:516-638`）的 `awaitingApprovalToolCallIds` 形参与跳过分支可以整个删掉；`suspended` 的返回值固定
  为 `undefined`。
- `hasSequentialToolCall` 的判断位置不变（全跑之前判一次）。

### 2. `ToolManager.recoverPendingToolCalls`

文件：`manager.ts:463-514`。恢复遍面对的是"上一次停驻留下的全部悬空调用"，所以它也要原子：

```
gated(call) = batch.approval[call.name] === true

denied = dangling.filter(d => answers[d.toolCall.id]?.approved === false)
if (denied.length > 0):                       // 否决整批
    for d in dangling: 写结果
        被拒的 → 它的 reason ?? 默认那句（现状）
        其余   → `Tool call "<name>" was not executed: the batch was vetoed because "<denied>" was denied.`
    return { messages }

unansweredGated = dangling.filter(d => gated(d) && answers[d.id] === undefined)
if (!resume && unansweredGated.length > 0):   // 崩溃留下的半套答案
    for d in dangling: 写 "was left unanswered"（现状的孤儿文本）
    return { messages }

if (resume):                                  // 纯「继续」
    if (dangling.some(d => gated(d))): return { messages: [], suspended: true }   // 重新过闸门
    // 全部非受闸 → 继续往下走

// 执行：全部调用一起（非受闸的自动放行，这是新规则）
for d in dangling:
    prepare(d) → 有 failure 则整批作废（同第 1 节 abortBatch 的合成文本）
    执行 + 发事件 + 写结果（现状的逐条形态保持不变）
```

要点：

- **非受闸的悬空调用自动放行**。这是"停驻时兄弟调用也不跑"的必然配套：它们没被问，不可能有答案，
  恢复遍不能把它们当孤儿。
- **拒绝的判定先于一切**：即使只 deny 一条，grant 的那几条也不执行。
- 恢复遍里的准备失败仍按"整批作废"处理（工具可能在停驻期间被停用）。

### 3. 投影：`pendingApprovals` 只报受闸调用

文件：`packages/domain/src/agent/agent.ts`。

- `danglingApprovalsOf(messages)`（`:2987-3001`）→ 增加一个 `gatedToolNames: ReadonlySet<string>` 形参，
  只返回 `toolName` 在该集合里的悬空调用。`danglingToolCallsOf`（`:2966-2975`）不变——恢复遍需要**全部**
  悬空调用。
- `Agent.danglingApprovals(session)`（`:2568-2570`）构造受闸名集合：
  `approvalToolsOf(this.approvalsOf(session))`（`approvalToolsOf` 在 `:3244`）。
- `snapshot` 的派生（`:337`）现在直接调 `danglingApprovalsOf(session.messages)`，改成走
  `this.danglingApprovals(session)`，与 `pendingApprovals(id)` 同源。
- `pendingApprovals` / `hasPendingApproval` / `respondApprovals` / `phaseOf` 的代码都不变，语义自动跟着变：
  停驻的批里只有受闸调用是"问题"。
- 端点的覆盖校验（`packages/trigger/src/controllers/sessions.ts:476-509`）不用改：它对着同一份
  `pendingApprovals` 核对，多发的非受闸 id 会被 409 拒绝。

### 4. 类型与注释

- `ExecutedToolCallBatch.suspended` 的文档（`packages/domain/src/agent/types.ts:2121-2129`）现在写着
  "批里其余调用照常执行并留下结果"，改成"整批一条都不执行"。
- `approveToolCalls` / `toolCallIdsAwaitingApproval` 的文档（`manager.ts:679-707`）里"其余照跑"的句子
  要跟着改；三条规则本身不变。

### 5. 窗口文案（建议，不阻塞）

`packages/web/src/main.ts:1401-1470` 的 `approvalBatchCard` 已经是"一张卡片 + 逐条允许/拒绝"。加一句
说明（例如卡片底部："拒绝任意一条将放弃本批全部操作"），并在任一选择被设为拒绝时把其余"允许"
置灰。只改文案与禁用态，不改协议——客户端本来就一次发全批答案（`:1439-1441`）。

## 测试

### 必须改写

- `scripts/smoke-approval.ts`
  - 「a batch asks only about the calls that need approval」整节（约 `:950-1060`）：现在的断言是"停驻时
    未受闸的调用已有 toolResult"。改成：停驻时**没有**任何 toolResult、`pendingApprovals` 只有受闸的那
    一条；批了之后两条都跑出结果（顺序按调用顺序）。
  - 「three gated calls travel as one batch」（约 `:885-940`）不用改。
- `scripts/smoke-approval-recovery.ts`
  - 恢复遍单元段（约 `:335-369`）：纯「继续」时无答案的受闸调用 → 整批 `suspended: true` 且零消息
    （现有断言方向一致，但要确认非受闸的兄弟也留在悬空、不被提前放行）。
  - 新增：deny 一条 → 全部悬空调用都关闭（含 grant 的那些），且没有任何工具真的执行。
  - 新增：非受闸的悬空调用在恢复遍历被自动放行。
- `scripts/smoke-approval-queue.ts` / `smoke-approval-endpoint.ts`：grep `toolResult` 与
  `pendingApprovals.length === 3` 的断言，确认没有"同批其余先跑"的假设；有则改。

### 必须新增（可放进 `smoke-approval.ts` 的新一节）

1. **坏参数批不弹卡片**：A、B(坏参数)、C → `pendingApprovals` 始终为 0；三条 toolResult 都在
   （B 是参数错误，A/C 是"批未执行"）；同一轮里模型收到后重发。
2. **拒绝即作废**：A、B(受闸)、C → 停驻时零结果；deny B → 三条结果齐全、无 pending、文本含 "vetoed"。
3. **abort 不写结果**：批准备中途 abort → 账本里没有任何 toolResult，调用全部悬空。
4. **混批卡片只剩受闸**：A(非受闸)、B(受闸)、C(非受闸) → `pendingApprovals.length === 1`。

### 验收

```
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
```

全部 exit 0。`smoke-projection` 一条与 `smoke-stream` 三条是票前既有失败，改动前后同色，不算回归。

## 文档

- **新 ADR `docs/adr/0090-atomic-tool-batch.md`**：标题「一批调用是一个决定——作废与停驻两条短路」。
  取代 0086 决定 3 / 4（"其余照跑"与"逐调用裁决"）、0087 决定 2 里"只关闭它点名的那一个"的半、
  0089 决定 1 里 `executeToolCalls` 的语义句；0005 §5 的派生化改成"悬空 = 全部调用，问题 = 悬空 ∩ 受闸"。
  写清与同行的对照（Gemini CLI 默认整批级联但可关、Claude Code 无理由拒绝=停轮、Codex 逐调用+显式
  Abort）与本文选择的理由。
- `docs/adr/README.md` 表里加一行；0086 / 0087 / 0089 顶部各加一条当日注记（沿用现有"**2026-11-29 注**"
  格式）。
- `docs/architecture.md`：循环第 5 步（`:228`）、扩展点一节（`:256`）、决策表（`:609`）。
- `AGENTS.md` 的 approval 条目：加一句"一批是一个决定：任一步短路则整批不跑；拒绝任意一条等于放弃整批"。
- `CONTEXT.md`：没有 approval 条目，若有跨引用则同步措辞。

## 边界

- **E1 中止落在准备中**：不写任何结果、不执行、不留批状态。这是有意的行为变化（现在会给已准备的写
  `Operation aborted`），smoke 要跟上。
- **E2 截断**：`failToolCalls` 已经是整批判失败，不动。
- **E3 崩溃留下半套答案**：整批按"未答"关闭，不留半执行的批。
- **E4 停驻期间改模式**：B 从受闸改成不受闸 → 卡片消失、答案 409；点「继续」让恢复遍把它当非受闸自动
  放行。写进 ADR 的后果。
- **E5 停驻期间工具被停用**：恢复时准备失败 → 整批作废。
- **E6 三条都受闸**：停驻卡片三条；任一条 deny → 整批作废。

## 不做

- 不改成一键批批准（保留逐条卡片，靠文案表达否决即整批）。
- 不恢复 `ToolChain` / 不引入调用依赖图。
- 不动 `failToolCalls`（截断）、hook 面、mux 与 wire 协议（帧字段不变）。

## 风险

- **可观察的变慢**：默认模式下 `read` 与 `bash` 混批时，`read` 也要等你批 `bash`。这是这个决定的
  直接代价，ADR 后果一节要正面写。
- 原子语义让一次参数笔误多花一轮往返。
- 改动横跨 domain（批执行 + 投影）与 trigger（端点语义）、testing 面很大；恢复遍的三条新规则
  （否决优先、自动放行、准备失败作废）必须逐条写进 smoke，否则很容易只改对一半。

## 收尾

2026-11-29 · 票 06（`ticket/06-acceptance`）· 全量验收完成，`Status: done`。

**逐条验证**（逐条跑，未并行；合入 `integration/atomic-tool-batch` 后重跑，结果相同）

| 命令 | exit | 备注 |
|---|---|---|
| `npm run check` | 0 | tsc（五模块 + web）、`tokens ok: 137 defined, 111 referenced`、`layering ok` |
| `node scripts/smoke-approval.ts` | 0 | 含「坏参数批不弹卡片」「abort 不写结果」「拒绝即作废」与混批卡片只剩受闸 |
| `node scripts/smoke-approval-recovery.ts` | 0 | 否决优先、非受闸自动放行、半套答案、准备失败作废各节 |
| `node scripts/smoke-approval-queue.ts` | 0 | |
| `node scripts/smoke-approval-endpoint.ts` | 0 | |
| `node scripts/smoke-tools.ts` | 0 | |
| `node scripts/smoke-modes.ts` | 0 | |
| `node scripts/smoke-session.ts` | 0 | |
| `node scripts/smoke-resume.ts` | 0 | |
| `node scripts/smoke-replay.ts` | 0 | |

**既有红（票前既有失败，同色、不算回归）**

- `node scripts/smoke-projection.ts` → exit 1，一条：`a new root is named from the message it started
  with the conversation starts here`。
- `node scripts/smoke-stream.ts` → exit 1，三条：`a cold read answers 405`、`an unknown session is a
  404 405`、`TypeError: Cannot read properties of undefined (reading 'messages')`。
- 同色判据：对票前基线 `b7c0e4f` 另起 worktree 重跑这两条，得到的节名与条数逐条一致；票 01–06 未改
  `scripts/smoke-projection.ts` / `scripts/smoke-stream.ts`。

**回归修复**：无。十条命令首轮即全绿，无需按「实现漏了 spec / 脚本仍按旧语义」二选一动手。

**票 07（E4 补票）与最终复跑**：停驻期间把闸打开后「继续」仍可达（`ticket/07-e4`，结果见
`issues/07-e4-resume-after-ungate.md` 的「结果」）。07 合入后再跑一次全量：`npm run check` exit 0，
十条 smoke 全绿，两条既有红与上表同名同数。

**本票的文档改动**

- 交叉引用卫生：`packages/domain/src/agent/tool/manager.ts`、`packages/domain/src/agent/agent.ts`
  里描述作废 / 停驻 / 「问题 = 悬空 ∩ 受闸」的注释补上 `docs/adr/0090-atomic-tool-batch.md` 的引用
  （只加引用，语义未动）。
- `docs/adr/0090-atomic-tool-batch.md`：状态行改为「已接受，已落地」，证据即上表；两处把 spec 的 E2
  误写成「0086 E2」的地方改为「spec 的 E2」。
