# 0089：工具批收进 `ToolManager`——每批一只执行上下文，事件仍归引擎

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0；`smoke-tools` / `smoke-tool-settings` /
`smoke-modes` / `smoke-approval` / `smoke-approval-endpoint` / `smoke-approval-queue` /
`smoke-approval-recovery` / `smoke-resume` / `smoke-session` / `smoke-replay` / `smoke-ledger-view` /
`smoke-prompt-content` / `smoke-sessions` / `smoke-skills` / `smoke-settings` 全绿；`smoke-projection`
一条与 `smoke-stream` 三条仍红，与改动前同色）

取代：[0016](0016-loop-is-orchestration.md) 的「工具批的三步（准备、审批、执行）与两个结果闸门写在
`Agent`」措辞、[0072](0072-tool-chain-retired.md) 决定 2 的「七个收链的机件转为 `Agent` 私有方法」
里的工具批半、[0083](0083-dispatch-event-only-outlet.md) 的「工具链只收会话状态、自己调
`this.dispatchEvent`」字面（唯一出口仍是 `dispatchEvent`，改由上下文里的 `emit` 闭包携带）、
[0087](0087-approval-is-an-explicit-step.md) 决定 1 / 2 的**住址**（`Agent.approveToolCalls` →
`ToolManager.toolCallIdsAwaitingApproval`；「审批是显式一步」、三条规则与返回值形状不变）。

没有被取代的：[0005](0005-stateless-session-architecture.md) §5 的恢复与结束重启语义、
[0011](0011-tool-manager-instance-table.md) 的一张实例表与「生产代码唯一 `Tool.execute` 调用点」、
[0070](0070-resume-run-start-and-live-approvals.md) 的「继续」、[0083](0083-dispatch-event-only-outlet.md)
的事件唯一出口、[0086](0086-batch-approval-per-call-decisions.md) 的批语义、
[0088](0088-hook-surface-retired.md) 的 hook 面退场。

**2026-11-29 同日改名**：私有步骤 `approveToolCalls` → `toolCallIdsAwaitingApproval`，形参同步为
`approvalByToolName` / `answersByToolCallId` / `preparedToolCallList`，返回值叫
`awaitingApprovalToolCallIds`。决定 1–7、三条规则与 `ReadonlySet<string>` 形状不变——旧名字读起来像
「去批准这些调用」，而它只回答「哪些要问人」。本篇与 0087 里描述过去的句子保留旧名。

**2026-11-29 注（[0090](0090-atomic-tool-batch.md)）**：决定 1 里 `executeToolCalls` 的语义句由 0090
取代——三步变成「准备 → 判定（作废 / 停驻 / 全跑）」：准备失败即整批作废，有受闸调用即整批停驻，两条
短路都不发生才执行，进入即全跑。住址、`ToolBatchContext`、`emit` 出口与恢复遍的配对续跑不变。

**2026-12-01 注（[0104](0104-flat-batch-args-and-loader-policy.md)）**：决定 2、决定 3 的 `toolBatchOf`
打包点、决定 6 的类型导出与决定 7 的探针形状由 0104 取代——`ToolBatchContext` 撤掉，三个入口改收平铺
实参，事件出口是 `Agent.handleEvent` 本身（类字段箭头函数）与会话状态、账本一起直接递进去。**决定 1 的
批住址与决定 4 的「审批映射每批现读一次」不变。** 代价照 0104 记：`ToolManager` 现在收
`SessionState` / `Session`——它一个字都不读，只为转交给出口，所以本篇决定 2 的「不 import
`SessionState` / `Session`」字面失效，边界从「不认识会话」退成「不读会话」。

**同日再注（0104 的第二次形状调整）**：决定 1 的**三个入口**拆成五个——`beforeExecuteToolCalls`（判定：解析、
校验、审批）、`executeToolCalls`（执行）、`abortToolCallBatch`（参数有错时整批作废）分家，
`failToolCalls` / `recoverPendingToolCalls` 不动；判定段只交回 `BeforeToolCallResult`（`suspended` /
`hasArgumentError`），事件与错误结果都留在执行段产生。判定顺序、三条短路与批的住址都不变；
`PreparedToolCall` 仍在本子包内，不导出。

**2026-11-29 注（[0091](0091-tool-progress-updates-retired.md)）**：决定 1 里的 `toolUpdateSinkOf`、
决定 5 里的 `appendableTextOf`、决定 6 里的 `ToolUpdateSink` 三个名字随工具进度上报一起删除——工具执行
不再有中途帧。批的三个入口、`ToolBatchContext`、`PreparedToolCall` 与其余私有步骤都不变。

**2026-12-01 注（[0102](0102-event-outlet-renamed.md)）**：决定 2 的形状里 `emit(agentEvent)` 字段改名
**`handleEvent(agentEvent)`**，它落回的 `Agent.dispatchEvent` 改名 **`Agent.handleEvent`**——字段与落点
同名，一次跳转就到位；决定 3 里的 `emit` 捕获同此。形状、三个入口、打包住址与「落账、`adoptAppend`、
扇出都在那里」一字不变。原名见 0102 的改名表。

## 背景

[0072](0072-tool-chain-retired.md) 把 `ToolChain` 收回 `Agent` 私有方法之后，`agent.ts` 里留下一整段
工具批机件：update sink、合成结果、恢复遍、截断判失败、活跃批、串行 / 并行两条执行路径、准备、
审批、单调用执行。它们回答的都是「工具」的事——解析、校验、执行模式、结果消息、把一次抛出变成
模型可读的错误结果、关闭悬空调用——却住在编排层，因为当时它们读的是 `this`：`dispatchEvent`、
`approvalsOf`、`SessionState` 与 `Session`。

[0086](0086-batch-approval-per-call-decisions.md) 与 [0087](0087-approval-is-an-explicit-step.md) 之后，
形状变了：审批已经是批自己的一步、不再是 hook；批的每一件变化项都是纯数据；事件只是一只
`AgentEvent` 值。于是「批」与「会话」可以拆开——只要把三样引擎事实（声明面、cwd / 审批映射 / signal、
事件出口）打包随批递进去。

## 决定

1. **批的入口与步骤住 `ToolManager`。** 公开面新增三个入口：`executeToolCalls(toolCalls, batch)`（活跃批：
   准备 → 审批 → 串行 / 并行执行）、`failToolCalls(toolCalls, batch)`（截断判失败）、
   `recoverPendingToolCalls(dangling, recovery, batch)`（恢复遍）。私有步骤
   `prepareToolCall` / `toolCallIdsAwaitingApproval` / `executeToolCallsSequential` / `executeToolCallsParallel` /
   `executePreparedToolCall` / `toolUpdateSinkOf` / `synthesizeToolResult` 随它们同址。返回类型
   `ExecutedToolCallBatch`（消息 + `suspended`）仍是批的产物。
2. **一只 `ToolBatchContext` 是批与会话之间的全部接口。** 形状：
   `declaredTools`（本轮声明面，判活结果由引擎给定）、`cwd`、`approval`（本批有效映射，引擎现读一次）、
   `signal`、`emit(agentEvent)`。`ToolManager` 不 import `SessionState` / `Session`，也不认识账本；
   `emit` 是引擎的闭包，落回唯一的 `Agent.dispatchEvent`（落账、`adoptAppend`、扇出都在那里）。
3. **引擎保留的只有三处。** ① `Agent.toolBatchOf` 打包上下文：cwd 从账本现读、`approval` 经
   `approvalsOf` 现读、`emit` 捕获会话状态与账本；② `runLoop` 与 `runFromStart` 里的调用点；
   ③ `sessionState.suspended = true` 的置位与 `agent_end` 的收尾。判活、冻结语义、起点兑现都不动。
4. **审批映射每批现读一次。** 过去 `approveToolCalls` 每次调用重开账本；现在恢复遍与活跃批都在打包
   上下文时读一次、整批共用——与「同一批里设置不会变」一致（[ADR-0069](0069-run-settings-frozen-per-run.md)
   的同一口径）。恢复遍因此也从逐调用重读变成每批一次。
5. **结果投影随批搬迁。** `createToolResultMessage` 与 `appendableTextOf` 从 `agent.ts` 搬进
   `tool/result.ts`：它们描述的是工具结果，不是编排。
6. **类型与导出的住址。** `ToolBatchContext` / `ExecutedToolCallBatch` 住 agent 根的 `types.ts`
   （ADR-0055 的唯一类型之家，与 `ToolManagerOptions` 同节），经 `tool/index.ts` 与 domain 的
   `index.ts` 转出（引擎要消费它们，按公开面处理）；`PreparedToolCall` / `ToolUpdateSink` /
   `ToolResultMessageEntry` 是不导出的批内形状，住 `manager.ts` 底部。
7. **测试缝跟着走。** `agent-internals.ts` 的恢复探针改为暴露 `toolManager` 与 `toolBatchOf`；
   `smoke-approval-recovery` 直接用工具服务的恢复入口，事件仍经真实的 `dispatchEvent`。探针不再需要
   一份与 `Agent` 私有签名同步的复本。

## 后果

- **好的：** 工具语义与工具服务同址，读「一次调用怎么跑完」不必跨 4000 行的 `agent.ts`；轮内判活仍
  只有一处（声明面由引擎放进上下文，`prepareToolCall` 只照它查）；事件仍旧只有一个出口；活跃批与
  恢复遍共用同一套准备与执行步骤，不会各写一份。
- **好的：** `agent.ts` 少了约 490 行，循环开头只剩「这一批的上下文」与两条分支；恢复遍的调用点与
  起点写盘仍住在入口（2026-11-30 起是 `startRun` 里的一段直线，不再是 `runFromStart`，见
  [0093](0093-start-inlined-into-the-entry.md)），[0079](0079-start-fenced-off-from-the-loop.md) 的分层没变。
- **代价一：** `emit` 是一只随批旅行的回调值。0083 的「没有 sink 值在方法之间旅行」在 `Agent` 内部
  原样成立（`prepareRequest` / `runLoop` 仍直接调 `this.dispatchEvent`），但跨到工具服务必须有一只
  出口；它只捕获两个值，不携带任何可写状态。
- **代价二：** `ToolManager` 不再是「纯表 + 设置」：公开面从六个方法变成「查表/执行六法 + 批三入口 +
  设置两动词」。0011 的公开面清单要按本篇续读。
- **代价三：** 审批映射的读取点从「每次调用」变成「每批一次」。批内不会变（设置不参与批），但一个
  在极短窗口里改了设置文件的外部进程，其改动不再影响同一批里尚未执行的调用——这与整轮冻结一致，
  只是过去的行为其实更松。

## 不可逆性与代价

这是一次住址变更：回滚就是把方法搬回 `Agent`、把上下文拆成实参。没有协议或磁盘格式变化，
smoke 的探针形状变了一处。`ToolBatchContext` 成为公开类型，以后扩展它要按公开面处理——这正是
「每批的会话事实走一只值」的代价，也是它的价值：新增一项批级事实（例如未来的并行上限）只改这只
类型与打包点，不把又一个参数塞进七个方法。
