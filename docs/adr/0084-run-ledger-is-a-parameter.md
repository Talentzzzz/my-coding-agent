# 0084：账本是运行实参——`SessionState.session` 退场，`runLoop` 收三个实参

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0；`smoke-session` / `smoke-tools` /
`smoke-subscribe` / `smoke-approval-recovery` / `smoke-approval-queue` / `smoke-resume` / `smoke-replay` /
`smoke-prompt-content` / `smoke-ledger-view` 全 exit 0）

取代：[0081](0081-context-is-the-run-window.md) 决定 5（账本挂会话状态）；[0082](0082-runinput-retired-two-arguments.md)
决定 2 的**取法半**（「从会话状态挂着的账本上现读」——「从账本现读」本身不动）；
[0083](0083-dispatch-event-only-outlet.md) 决定 2 的「工具链只收会话状态」与决定 4 的探针形状（「造一只
live 半、把账本挂上」）。

没有被取代的：0081 决定 1 / 2 / 3 / 4 / 6（窗口就是账本投影的那只数组、落账即入窗、`prepareRequest` 把压缩
结果写回窗口与两处同源守卫）；0082 决定 1 / 3 / 4（`RunInput` 退场、内部方法逐项收实参、两条守卫）；
[0076](0076-run-bag-is-a-parameter.md) 的「不能按 id 重开副本」「袋是写目标而不是副本」；
[0074](0074-runinput-scope-scalars.md) / [0078](0078-runinput-carries-no-live-half.md) 的「入参只带值」；
[0079](0079-start-fenced-off-from-the-loop.md) / [0080](0080-runinput-frozen-half.md) 的起点写盘与顺序契约；
[0069](0069-run-settings-frozen-per-run.md) 的整轮冻结；[0077](0077-session-state-named-and-born-on-write.md)
的出生规则与 [0075](0075-live-half-carries-no-id.md) 的「袋不携带 id」。

## 背景

0081 把账本从 `runLoop` 的实参挪到 `SessionState.session`，头号理由是「循环只剩一个入参」。同一天的
[0082](0082-runinput-retired-two-arguments.md) 把 `RunInput` 整个删掉、循环改收 `(sessionState, context)`——
一个入参的理由当场消失，剩下的只是「深链不必递实参」。

那个「剩下」有它的代价，而且写在类型上：`SessionState` 的寿命比运行宽（驻留、排队、停在审批闸门、
显式激活、一次性命令都要它，0077），账本的寿命恰好是运行。两种寿命挤在一只类型里，于是字段只能可选，
运行内的每个读者都要为「运行以外才可能为空」的形状写一次守卫：

- `ledgerOf(sessionState)` 在 9 处被调用（`runFromStart`、`runLoop`、`streamAssistantResponse`、
  `recoverPendingToolCalls`、`executeToolCallsSequential` / `Parallel`、`executePreparedToolCall`、
  `prepareRequest`、`dispatchEvent`），每次都是一次 `undefined` 检查加一句「这是引擎自己的 bug」；
- `finishRun` 要额外负责清掉它，忘了就是一个把下一次运行写进上一本账的 bug；
- 探针为了驱动恢复遍，得造一只 live 半再把账本挂上去（0083 决定 4 自己记下了这一步「手术」）。

0081 落点本身的论证（「写目标挂在会话状态上更准确」）在 0082 之后只剩一句：循环与它的机件都收会话状态，
从它上面取写目标不必扩签名。这条仍然成立——只是它换来的是一个可选字段、九处守卫与一条清除纪律。

## 决定

1. **`SessionState.session` 删除。** 会话状态不再有运行账本的槽位；`ledgerOf` 一并删除。
2. **账本是运行动词的显式实参。** `runLoop(sessionState, session, context)`、
   `runFromStart(start, message, sessionState, session, context, signal)`；入口 `startRun` 本来就拿着它
   （它是入口的实参），直接递下去。
3. **引擎机件收 `(SessionState, Session, …)`。** `recoverPendingToolCalls`、`executeToolCalls` /
   `Sequential` / `Parallel`、`executePreparedToolCall`、`prepareRequest`、`streamAssistantResponse`、
   `dispatchEvent`，以及工具链的 `emitToolExecutionUpdate` / `emitToolExecutionEnd` /
   `emitToolResultMessage` / `synthesizeToolResult` / `failToolCallsFromTruncatedMessage`。会话 id 与 cwd
   仍从同一只账本现读（0082 决定 2 的「值从账本来」不动，变的只是它怎么到手上）。
4. **`finishRun` 只交还槽位。** 它不再负责清账本——账本随实参走到运行结束，不需要谁记得清。
5. **探针直接递账本。** `smoke-approval-recovery` 造一只不进表的 live 半之后，把这次练习的账本作为实参
   交给 `recoverPendingToolCalls`，不再往状态上挂。

## 被否决的选项

- **只给 `runLoop` 加实参，深处继续从会话状态取。** 字段、守卫与清除纪律全都还在，等于什么都没改；只因
  为 `dispatchEvent` 与工具链也读账本，这件事必须是全链的。
- **保留字段、在入口收窄类型**（`SessionState & { session: Session }`，`Object.assign` 一次拿到窄类型）。
  不扩签名，但同一个对象要有两个名字，而且「运行期才有」这件事被藏进一个类型别名里；读者仍需知道那个
  别名从哪来。
- **把四个运行期字段（账本、`activeRun`、`model`、`partial`）一起搬成 `RunState`。** 更纯，但那是 0076
  量过的账：`dispatchEvent` 会同时要袋与运行，`settle` 的 `stillBusy` 在运行槽为空时求值、重试那一条会
  失真。这次只搬真正被深链依赖的那一个，改动面与收益在同一量级；`SessionState` 仍带三个运行期字段，
  本篇不假装它变纯了。
- **账本挂回 `ActiveRun` 句柄。** 0076 否决过（每个下游方法多拿一个 handle）；这次选实参，至少它在签名上
  看得见，而 `ActiveRun` 继续只做结构约束。

## 后果

换来的：

- **「这次运行写哪本账」写在签名上。** 不是运行的方法拿不到它：它必须被递进来，存在性由签名而不是
  运行时守卫保证。
- **会话状态少一条纪律。** 没有「入口放、收尾拿」的字段，也就没有忘清的可能；空闲的会话状态回到只回答
  「这个会话此刻没在做什么」。
- **探针不再做手术。** 恢复遍收的账本就是调用方要递的那一只，少一步「挂上」。

背上的：

- **`(sessionState, session)` 必须配对。** 改之前，配对由 `startRun` 的一行放进同一只对象上建立，结构上
  不可能错；改之后，它由每个调用点传递来维持。链是私有的、线性的，风险低——但保证从「结构上」退化成
  「纪律上」。
- **签名多一个实参。** `dispatchEvent` 有 31 个调用点，工具链与填充链各有几处；这是本篇的主要改动面。
- **`SessionState` 仍是混合寿命的类型。** `activeRun` / `model` / `partial` 还在上面（见「被否决的选项」），
  所以「运行期的东西归运行」这件事只完成了一格。

## 不可逆性

反悔要把 `session` 加回 `SessionState`、把 `ledgerOf` 加回 `Agent`、给 `finishRun` 补回清除那一行、把 9 处
读者改回从类型上取、把探针改回挂账本；文档侧要恢复 0081 决定 5、0082 决定 2 的措辞与 0083 决定 2 / 4 的
形状。等于把 0081 与这一篇再走一遍，两条路都已在同一周里走过一次——下一次改动应当先读这两篇。

## 验证

- `npm run check`：**exit 0**（两次 tsc、token 审计 `137 defined, 111 referenced`、分层守卫 `ok`）。
- 九条核心 smoke 全绿（exit 0）：`smoke-session`、`smoke-tools`、`smoke-subscribe`、
  `smoke-approval-recovery`、`smoke-approval-queue`、`smoke-resume`、`smoke-replay`、`smoke-prompt-content`、
  `smoke-ledger-view`。
- 行为零变化：这次只换账本到达读者的路径，落盘、扇出、投影、窗口与协议一字未动。
