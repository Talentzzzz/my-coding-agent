# 0083：事件出口只有 `this.dispatchEvent`——`AgentEventSink` 退场，工具链只收会话状态

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0；`smoke-session` / `smoke-tools` /
`smoke-subscribe` / `smoke-approval-recovery` / `smoke-approval-queue` / `smoke-resume` / `smoke-replay` /
`smoke-prompt-content` / `smoke-ledger-view` 全 exit 0；`smoke-projection` 一条、`smoke-stream` 三条为票前
既有失败）

取代：[0082](0082-runinput-retired-two-arguments.md) 决定 3 的**注记半**——那句「只有需要 `AgentEventSink`
值的地方（`recoverPendingToolCalls` 与文件级的三处）传一次性箭头」的那个例外退场。

延伸：[0074](0074-runinput-scope-scalars.md) 与 [0078](0078-runinput-carries-no-live-half.md) 的「入参只带
值，没有方法、没有回调」——这条判据从运行入参往下走一层，落到循环自己调用的机件上。

没有被取代的：0082 的决定 1 / 2 / 4（`RunInput` 退场、id 与 cwd 从账本现读、两条守卫）；0081 的窗口与写
目标决定；[0079](0079-start-fenced-off-from-the-loop.md) 与 [0080](0080-runinput-frozen-half.md) 的起点
顺序契约；[0072](0072-tool-chain-retired.md) 的「工具链是 `Agent` 的私有方法」与 [0016](0016-loop-is-orchestration.md)
的引擎住址。一个字都不动。

注记（2026-11-29）：决定 2 的「工具链只收会话状态」与决定 4 的探针形状由
[0084](0084-run-ledger-is-a-parameter.md) 取代——工具链收 `(会话状态, 账本, …)`，探针直接递账本、不再
往 live 半上挂；决定 1 / 3 / 5 与「出口只有 `this.dispatchEvent`」不变。

注记（2026-11-29）：决定 5 的同一刀补到外层——`executeToolCalls` 也不再收 `assistantMessage`，改收调用点
已经派生好的 `ToolCall[]`。派生原先在调用点（判 `hasMoreToolCalls`、走截断分支的 `failToolCalls`）与
本方法里各 filter 一遍；现在只留在调用点一处，形参只说它读的东西。

注记（2026-11-29，[0089](0089-tool-batch-into-tool-manager.md)）：工具批与恢复遍迁入 `ToolManager`，
所以决定 1 的工具批半、决定 2 / 3 与决定 4 的住址不再成立——出口随批变成
`ToolBatchContext.emit`，引擎在 `toolBatchOf` 里用一个闭包把它接回 **`this.dispatchEvent`**。
「事件的唯一出口仍是 `dispatchEvent`」与「没有第二份落盘/扇出」这两条不变；变的只是「工具批机件是
`Agent` 私有方法」这一句——它不再是本类的方法，因此需要一只显式的出口值跨服务边界。

注记（2026-11-29，[0091](0091-tool-progress-updates-retired.md)）：上面两条注记里的 update sink 已不再
存在——工具执行中途没有要转发的东西，`executePreparedToolCall` 只剩一次 `Tool.execute` 与一个 `catch`。
「出口只有 `this.dispatchEvent`」与「没有第二份落盘/扇出」仍然成立，且现在少了一条要跨边界转发的事件。

注记（2026-12-01，[0102](0102-event-outlet-renamed.md)）：名字改了，决定没变。决定 3 点名的
`Agent.dispatchEvent`（连同本篇其余各处的 `this.dispatchEvent`）现在叫 **`Agent.handleEvent`**；出口随批
的那个 `ToolBatchContext.emit` 字段也一并改名 **`ToolBatchContext.handleEvent`**（与落点同名）；
`emitEvent` / `emitQueueUpdate` / `emitConfigChanged` 改名 `publishEvent` / `publishQueueUpdate` /
`publishConfigChanged`。**「事件出口只有一个」「没有第二份落盘 / 扇出」仍然成立**——换的是名字，落账、
扇出与投影一字未动。旧名 → 新名的对照表在 0102。

## 背景

0082 落地之后，事件出口还剩五处不直接：`runFromStart` 一处、`runLoop` 两处（`streamAssistantResponse`
的两个闭包、以及截断分支与工具批各一个箭头），加上文件级的六个机件——`streamAssistantResponse`、
`failToolCallsFromTruncatedMessage`、`synthesizeToolResult`、`emitToolExecutionUpdate`、
`emitToolExecutionEnd`、`emitToolResultMessage`——每个都收一个 `AgentEventSink`。

它们不是本类的方法，所以只能**被喂**一个出口；于是同一条调用链上，每一层都要把闭包往下递。读的人要
在三个名字之间跳（sink、emit、`dispatchEvent`），而出口从 [0072](0072-tool-chain-retired.md) 起本来就只有
一个：`this.dispatchEvent(sessionState, event)`。0082 已经把「循环直接调它」写进决定，剩下的箭头不是
另一条路，只是同一件事的旧形状。

同一批还有两处空转实参，形状与 0082 在 `runLoop` 上收掉的是同一种：工具链的方法收 `sessionId` 与
`cwd`，而这两个值都写在会话状态挂着的账本上——0082 决定 2 的规则没有往下一层走。

## 决定

1. **文件级六个机件收回 `Agent` 的私有方法。** `streamAssistantResponse`、`failToolCallsFromTruncatedMessage`、
   `synthesizeToolResult`、`emitToolExecutionUpdate` / `emitToolExecutionEnd` / `emitToolResultMessage`
   与工具批、恢复遍、闸门排在同一节里，直接调 `this.dispatchEvent(sessionState, …)`。这是 0072 与 0016
   同一条线的下一步：引擎及其机件是本类的方法。
2. **工具链的方法收 `(SessionState, …)`。** `recoverPendingToolCalls`、`executeToolCalls`、
   `executeToolCallsSequential` / `Parallel`、`executePreparedToolCall` 不再收 `AgentEventSink`、
   `sessionId`、`cwd`：会话状态是这次调用的作用域，id 与 cwd 从账本现读（0082 决定 2 的同一规则）；
   `executePreparedToolCall` 的 update sink 由它自己现造（`this.emitToolExecutionUpdate(sessionState, toolCall)`）。
3. **`AgentEventSink` 类型删除。** 没有值再需要它，事件出口的唯一名字是 `Agent.dispatchEvent`。
4. **探针跟着改形状。** `recoverPendingToolCalls` 现在要一只挂着账本的会话状态，所以
   `smoke-approval-recovery` 自己造一只不进表的 live 半（`sessionStateOf`）并把账本挂上——恢复遍照生产
   写事件与结果，只是没有编排层、也没有一次运行。
5. **两个从不读的实参随签名退场。** `executeToolCallsSequential` / `Parallel` 收着 `assistantMessage`
   却只读 `toolCalls`，它是 0079 那批签名收缩的漏网。

## 被否决的选项

- **保留 sink 参数，只把箭头写短。** 那正是这次要消的形态：短箭头仍然是「把出口作为值递给下一层」，而
  下一层就是本类自己的方法。
- **传 `Agent` 自身（`(agent, event) => agent.dispatchEvent(...)`）。** 用一个对象换一个方法，等于在签名里
  说「这里需要一个出口」——而出口就是 `this`。
- **让文件级函数收会话状态，回调一个模块级 dispatcher。** 多一层间接，且 dispatcher 还是要把 `Agent`
  递进去；同一件事两个入口。
- **只改 `streamAssistantResponse` 一处。** 剩下四处的箭头是同一形状，改一半只会让下一刀再改一遍。
- **保留 `AgentEventSink` 作为别名供探针使用。** 探针现在交的是会话状态（它要 id、cwd 与写目标），不再
  需要一个回调形状；留一个没人实参化的类型只会让人以为还有第二条出口。

## 后果

换来的：

- **出口只剩一个名字**：`this.dispatchEvent(sessionState, event)`。读一条运行从上往下，不再出现
  「这个 sink 是谁造的」这种要往回翻的问题。
- **工具链的签名每一项都被读**：会话状态是作用域，其余是这次调用自己的东西（调用、声明数组、signal）。
- **一层调用少一个参数**：`runLoop` 与 `runFromStart` 里不再有 `(event) => this.dispatchEvent(...)`。

背上的：

- **`Agent` 又多六个私有方法**，本文件更长——ADR-0016 从一开始就付这笔账（引擎住类里），这次只是把
  剩余的机件补齐。
- **探针要多做两步**（造 live 半、挂账本），同时把「恢复遍需要一个写目标」这个事实摆到测试面上：它本来
  就写事件与结果，只是从前被空 sink 藏住了。
- **`AgentEventSink` 从 domain 的类型之家消失**。没有外部读者（trigger / app / web 都没 import 过它），
  所以这是删掉一个只服务旧形状的导出，不是公开面的收缩。

## 不可逆性

反悔要把六个方法搬回文件级、给每个收事件的函数补一个 sink 实参、在五个调用点现造箭头、把 `sessionId`
与 `cwd` 加回工具链的签名，再把 `AgentEventSink` 加回 `types.ts` 并给探针换回回调形状。等于把 0082 的
注记与这一刀一起往回走，而下一层（`dispatchEvent` 直调）已经是更短的那条路。

## 验证

- `npm run check`：**exit 0**（两次 tsc、token 审计 `137 defined, 111 referenced`、分层守卫 `ok`）。
- 九条 smoke 全绿（exit 0）：`smoke-session`、`smoke-tools`、`smoke-subscribe`、`smoke-approval-recovery`、
  `smoke-approval-queue`、`smoke-resume`、`smoke-replay`、`smoke-prompt-content`、`smoke-ledger-view`。
- 票前既有、与本篇无关：`smoke-projection` exit 1（一条 `a new root is named from the message it started
  with`）、`smoke-stream` exit 1（三条：`GET /api/sessions/:id` 退场后留下的 405 与随后读
  `payload.session.messages` 的 `TypeError`）。
- 线上帧形状与顺序零变化：这次只换了事件的**制造住址**，`dispatchEvent` 的落盘、扇出与投影一字未动。
