# 0082：删掉 `RunInput`——循环收 `(SessionState, Context)` 两个实参

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0；`smoke-session` / `smoke-tools` /
`smoke-subscribe` / `smoke-approval-recovery` / `smoke-approval-queue` / `smoke-resume` / `smoke-replay` /
`smoke-prompt-content` / `smoke-ledger-view` 全 exit 0；票前既有：`smoke-projection` 一条、`smoke-stream`
三条、`smoke-boot` 一条（同族的 405）仍红）

取代：[0078](0078-runinput-carries-no-live-half.md) 决定 1（`RunInput` 四槽、会话状态不是槽位）与决定 2
（循环开头按 `sessionId` 从表里现取会话状态）的会话状态半；[0081](0081-context-is-the-run-window.md)
决定 3 与 5 里「`runLoop(input)` 只有一个入参」的字面。

没有被取代的：0081 的决定 1 / 2 / 4 / 6（窗口就是账本投影的那只数组、落账即入窗、`prepareRequest` 从窗口
出发并把压缩结果写回、两处同源守卫）；0079 与 0080 的「起点在入口兑现、写盘与回显在循环之前」；0075 / 0077
的「`SessionState` 不携带 id、第一次写入时出生」；0074 与 0078 的「入参只带纯数据——没有方法、没有回调」；
0069 的整轮冻结。

注记（2026-11-29）：决定 2 的**取法半**由 [0084](0084-run-ledger-is-a-parameter.md) 取代——会话 id 与 cwd
仍「从账本上现读」，账本改为运行实参而不是会话状态上的字段；决定 1 / 3 / 4 与上面「没有被取代的」清单
全部成立。

## 背景

0081 之后，`RunInput` 只剩三槽：`sessionId`、`cwd` 与整只 `Context` 请求窗口。前两个槽在入口
（`startRun`）都是**从账本上直接抄下来的**——`session.sessionId` 与 `session.settings.cwd`——却被装进记录
再旅行一次；循环拿到它们之后做的第一件事，还是按 `sessionId` 回到 `sessionStateMap` 把会话状态取回来，
然后从它挂着的账本上取写目标。

于是同一件事有三个入口：`sessionId` 既是取表键、又是工具执行的键；`cwd` 在账本上；窗口在第三槽。签名读起
来像在回答「这次运行用哪个会话、什么工作目录、带什么窗口」，而前两个答案账本上已经写着。0078 当初把会话
状态赶出槽位，理由是「签名替循环宣称它不做的读」（`partial` / `retrying` / `retryAttempt`）；但 0081 把
账本挂到会话状态上之后，循环本来就要拿它来写、来发事件、来压缩——那只袋不再是「一次运行的输入值」，而是
这次运行的机械本身。

## 决定

1. **`RunInput` 整个删除，`runLoop(sessionState, context)` 两个实参。** 没有包装记录。一个只有两个属性的
   记录不命名任何新事实：它的形状就是 `(SessionState, Context)`，多一层类型只让读者多跳一次。
2. **会话 id 与 cwd 不再递入。** 循环开头从 `this.ledgerOf(sessionState)` 现读 `session.sessionId` 与
   `session.settings.cwd`。入口放账本与登记运行在同一条同步链上，两个值在那一刻就定了；`startRun` 里的
   `cwd` 本来就取自同一个 `session.settings.cwd`。账本是这次运行的**写目标**，不是从它身上取值的副本，
   所以这条不违反 0076 的「一个事实一个来源」。
3. **内部方法逐项收实参。** `runFromStart(start, message, sessionState, context, signal)`、
   `prepareRequest(context, sessionState, model, signal)`——都不再经过那只记录；`sessionId`
   与 `cwd` 在 `runFromStart` 里同样从账本现读。事件出口也不再在运行作用域里造 `emit` 闭包：循环与起点
   直接调 `this.dispatchEvent(sessionState, …)`，只有需要 `AgentEventSink` 值的地方（`recoverPendingToolCalls`
   与文件级的三处）传一次性箭头。（2026-11-29 注记：`prepareRequest` 的 `overheadTokens` 实参随后退场——
   这个数改在它自己的填充链开头量，见 [0071](0071-runinput-four-slots.md) 文首注记。）（2026-11-29 注记：
   那些一次性箭头也退场了——文件级的三处与 `recoverPendingToolCalls` 收回本类的私有方法，工具链只收
   会话状态，见 [0083](0083-dispatch-event-only-outlet.md)。）
4. **循环开头的守卫保留「模型与在飞运行缺一即 bug」**；会话状态的存在性检查随传参消失，账本的缺失仍由
   `ledgerOf` 守。

## 被否决的选项

- **保留 `RunInput = { sessionState, context }`。** 两槽包装就是那两个实参的别名，读者要多跳一层、多认一个
  类型，换不到任何可命名的东西——正是本篇要删的形态。
- **`RunInput` 再加回 `sessionId` / `cwd` 槽。** 与账本上的同名字段是同一事实两个入口，0076 否决
  `RunInput.session` 时的那条理由原样适用。
- **只把会话状态加进 `RunInput`，id / cwd 继续按 id 查表取。** 状态已经在手里，再按 id 查表找回同一个
  对象，是把同一件事做两遍；签名里的 `sessionId` 也就只剩「查表键」这一个用途。
- **循环从 `session.sessionId` 反查表拿会话状态。** 同一事实两个来源，而且那次查找可能失配——入口与结束
  路径那套「运行在飞期间表不会换条目」的论证要再写一遍。
- **保留外面那层包装，只改 `prepareRequest` 的形参。** 循环入口的问题在签名本身，不在某一个下游调用。

## 后果

换来的：

- **签名只说两件事**：会话在进程里的那一半、这次运行读写的那只窗口。没有为打包而存在的类型。
- **入口少一次对象字面量**：`runFromStart(start, message, sessionState, context, signal)` 直接转交；
  `prepareRequest` 不再写 `input.context.messages` / `input.context.tools` 这类两层解引用。
- **会话 id 与 cwd 只剩账本一个来源**，两个值不再同时出现在「入参」与「账本」两处。

背上的：

- **0078 想避免的事回来了**：实参里出现整只 `SessionState`。不同的是这次它准确——那只袋的字段（模型槽位、
  在飞运行、两条队列、挂起位，以及事件 sink 与重试泵读的 `partial` / `retrying` / `retryAttempt`）本来就是
  这次运行的机械，循环不再替它宣称「我只用五个字段」。
- **隐含契约从「按 id 查表」变成「实参就是入口登记的那一只」**：同一会话若在运行中途被换掉一只
  `SessionState`，循环不会察觉。入口的同步链与表规则（运行在飞期间不替换条目）继续兜住这条；错起来仍是
  引擎 bug，不是运行输入。
- **`CONTEXT.md` 的 `RunInput` 条目退场**：那个词进了 `_Avoid_`，文档里剩下的是「运行入参」这个描述。

## 不可逆性

反悔要同时恢复三样：给 `runLoop` 加回两个作用域值、重建那只两槽（或三槽）的记录、让循环开头重新按 id
从表里取会话状态。三者一起动，等于把 0078 与 0081 的一截再走一遍；文档侧要恢复 `RunInput` 条目与
`architecture.md` 里的「入参只有三样值」表述。

## 验证

- `npm run check`：**exit 0**（两种 tsc + token 审计 `137 defined, 111 referenced` + 分层守卫 `ok`）。
- 九条 smoke 全绿（exit 0）：`smoke-session`、`smoke-tools`、`smoke-subscribe`、`smoke-approval-recovery`、
  `smoke-approval-queue`、`smoke-resume`、`smoke-replay`、`smoke-prompt-content`、`smoke-ledger-view`。
- 票前既有、与本篇无关：`smoke-projection` exit 1（一条 `a new root is named from the message it started
  with` 标题断言）、`smoke-stream` exit 1（三条：`GET /api/sessions/:id` 退场后留下的 405 与随后读
  `payload.session.messages` 的 `TypeError`）、`smoke-boot` exit 1（一条 `there is no landing question`：
  `/api/sessions/current` 答 405 而非 404，同一个退场端点的遗留）。
