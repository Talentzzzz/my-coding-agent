# 0081：Context 就是运行窗口——循环不再从账本重放，账本退回写目标

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0；`smoke-session` / `smoke-tools` /
`smoke-subscribe` / `smoke-approval-recovery` / `smoke-approval-queue` / `smoke-resume` / `smoke-replay` /
`smoke-prompt-content` / `smoke-ledger-view` 全 exit 0；票前既有：`smoke-projection` 一条、`smoke-stream`
三条仍红）

取代：[0080](0080-runinput-frozen-half.md) 决定 1 的**槽形状**（`context` 从「冻结半」回到整只
`Context`）与决定 3 的「`messages` 每轮由 `prepareRequest` 从账本重放」；[0076](0076-run-bag-is-a-parameter.md)
的「运行袋作为 `runLoop` 的实参」；[0071](0071-runinput-four-slots.md) 里 `context` 槽只剩两样的那一格；
[0035](0035-ledger-sinks-below-port.md) 的「请求从账本重放出来」这一半。

取代者：[0108](0108-two-field-context-and-persisted-system-message.md)（部分，2026-12-02——决定 1 里
「`Context` = `messages` + `system` + `tools`」那句形状描述：窗口仍是 `Context`、仍是循环的读写面，
但 system prompt 成了 `messages[0]`、工具成了 `toolDefinitions`；窗口语义本身不变）

没有被取代的：0080 的起点写盘与顺序契约（入口在循环之前写 `message`、回显、再进循环）一个字不动；
0002 的排队消息落盘点、0066 的 `InputWriteError`、0078 的「入参只带值、不带句柄与状态」、0079 的恢复遍
与三变体、0035 的「视图由 infra 投影、记录动词住 context 包」全部成立。

注记（2026-11-29）：决定 3 与决定 5 里「`runLoop(input)` 只有一个入参」的字面由
[0082](0082-runinput-retired-two-arguments.md) 取代——循环收 `(sessionState, context)` 两个实参，会话状态
不再按 id 从表里现取；上面「没有被取代的」列举里 0078 的「不带状态」半也随之退场（「不带句柄与回调」不变）。
决定 5 的其余（账本挂会话状态、入口放 `finishRun` 拿）与决定 1 / 2 / 4 / 6 不变。

注记（2026-11-29）：决定 5 的**落点**随后也由 [0084](0084-run-ledger-is-a-parameter.md) 取代——账本从
`SessionState.session` 移出，成为 `runLoop` 与其机件的实参；决定 1 / 2 / 3 / 4 / 6（窗口、落账即入窗、
压缩写回、两处守卫）全部成立。

注记（2026-11-29）：决定 3 里「`newMessageList` 仍是『这次运行产出的消息』」那一句由
[0085](0085-agent-end-carries-nothing.md) 取代——清单与返回值一起退场，`agent_end` 不再带载荷；决定 3
的「循环只读写窗口」本身不变。

注记（2026-12-01）：决定 4 与「被否决的选项」里「阶梯要 `messageIds` / `stamps`，那两样只在袋上」这句
的两个字段都已不在视图上——`messageIds` 由 [0097](0097-message-carries-its-entry-id.md) 收进
`Message.id`，`stamps` 由 [0103](0103-one-message-one-timestamp.md) 删掉，阶梯现在只从视图读
`messages`（每条带自己的 `id` 与 `timestamp`）。决定 4 的「阶梯从窗口出发、压缩结果写回窗口」与其余
决定不变。

注记（2026-12-02）：决定 2 / 3 里「窗口的 `messages` 与账本投影是**同一只**数组、落账即入窗」的字面由
[0106](0106-session-entries-back-into-domain.md) 取代——袋不再持有消息数组，`prepareRequest` 在每次请求
开头从账本现算一次投影、压缩后再指向阶梯交回的那一份，两处「必须是同一只数组」的运行期断言随之删除。
窗口仍是这次运行的 `Context`、仍是循环唯一的读写面、仍不是账本的副本（每次重新投影，而不是缓存一份）。

## 背景

0080 把消息赶出了入参：`RunInput.context` 只剩 `system` + `tools`，`messages` 每轮由 `prepareRequest`
从账本重放。那一刀换来了干净的签名，却也留下三个别扭：

1. **窗口没有所有者。** `runLoop` 里有一只 `let context = { ...input.context, messages: [] }`，每轮被
   `prepareRequest` 的返回值整体覆盖；取走点与工具结果还往里 push——那些 push 对请求毫无影响，注释只好
   叫它「装饰性记账」并写进 Out of Scope。读代码的人要判断「这一行到底算不算数」。
2. **请求的来源是重放，不是运行自己。** 每轮从账本重新产出一个视图，而账本在运行期间本来就被这次运行
   推着走（`adoptAppend` 原地推进投影）。重放读的是刚被自己写过的数组，多出来的那一步只为了「证明」
   请求不是副本。
3. **循环有两个入参。** `runLoop(input, session)` 的第二个实参是可变袋（ADR-0076 的选择）。它确实是
   写目标，但把「一次运行的入参」与「这只运行要写的那份记录」并列递进去，签名就在替循环宣称两件不同
   的事。

## 决定

1. **`RunInput.context` 是整只 `Context`。** 三槽不变（`sessionId` / `cwd` / `context`），第三槽回到
   `messages` + `system` + `tools`；入口在循环之前把它拼齐。
2. **窗口的消息数组就是账本投影的那只数组**，`messages: session.messages`——不是副本、也不是每轮重放。
   每一次落账（`appendMessageEntry` → `sessionManager.appendMessage` → `adoptAppend`）都原地推进它，
   于是「落账即入窗」：写入方只有一处，窗口不可能落后于账本。
3. **循环只读写窗口。** `runLoop(input)` 从 `input.context` 取消息、往同一只数组里等落账；`newMessageList`
   仍是「这次运行产出的消息」（`agent_end` 与返回值读它），与窗口无关。
4. **`prepareRequest` 从窗口出发、把压缩结果写回窗口。** 阶梯仍读账本视图（它要 `messageIds` /
   `stamps`，那两样只在袋上），但它读到的 `messages` 与窗口是同一只；阶梯交回结果之后，窗口重新指向
   新视图（记录动词已经落盘）。`context` hook 的改写只服务这一次请求，**不回写窗口**——它是请求侧的
   定稿，不是账本的事实。
5. **账本挂会话状态。** `SessionState.session`：入口在登记运行的同一条同步链上放进、`finishRun` 拿掉
   （ADR-0076 的「不能按 id 重开副本」原样成立）。于是 `runLoop(input)` 只有一个入参，
   `runFromStart` / `prepareRequest` / `dispatchEvent` 都从状态上取写目标。
6. **两处显式守卫**：`prepareRequest` 进来时与压缩之后各检查一次窗口与账本投影是不是同一只数组。分开
   就不是同源——那是引擎自己的 bug，不是可以带着继续跑的偏差。

## 被否决的选项

- **循环自己维护一份窗口副本（显式 push 每条消息）。** 两个写者、两份数组，漂移只会在某次压缩之后
  以「模型看到的历史与账本不同」的形式浮出来。同源用同一只数组表达，比用纪律维持两份更便宜。
- **保持 0080 的「每轮重放」。** 窗口没有所有者，push 是装饰，且每轮多一次产出——换来的是「请求一定不
  是副本」的心理保证，而账本本来就跟着运行走，这份保证没有对应的事实。
- **袋继续当 `runLoop` 的第二个实参（ADR-0076）。** 签名把「入参」与「写目标」并列，而写目标只在运行
  期间存在；它挂在会话状态上更准确，也让循环的入参回到一个。
- **袋挂 `activeRun` 句柄。** 语义同样准确，但每个下游方法都要多拿一个 handle；`SessionState` 已经是
  这一层的共同名字，而且 `dispatchEvent` 本来就收它。
- **把 `messageIds` / `stamps` 也搬进 `Context`。** 请求容器是模型的词汇，不是账本的；那两样只在阶梯里
  用，跟着袋走。

## 后果

换来的：

- **一个窗口，一个写者。** 落账那一步同时是入窗那一步；不存在「窗口忘了跟上」这种状态。
- **每轮少一次产出。** 请求直接从窗口组装，阶梯只在需要时动它。
- **`runLoop` 一个入参**（`RunInput`），袋在状态上；`dispatchEvent` 也少一个实参。
- **`SessionState` 多一个运行期字段。** 它只在运行期间有值（入口放、`finishRun` 拿），空闲的会话状态
  仍然准确回答「这个会话此刻没在做什么」——0076 那句「表里不装会话记录」改口成「运行期间装写目标」。

背上的：

- **窗口与账本是同一只数组**，所以「谁都能改窗口」这件事必须靠纪律守住：只有 `adoptAppend`（落账）与
  `prepareRequest`（压缩）能动它，两处守卫兜住分家。
- **`RunInput` 又带上了消息数组**：0074 / 0078 的「入参只带值」不破（仍是值、仍是纯数据），但「入参
  里没有 `messages`」这条从此不成立——它是窗口，不是快照。
- **请求侧的改写与账本侧的事实分家**：`context` hook 的改写只活在本次请求里，读者要分清这两层。

## 不可逆性

反悔要把窗口重新变成每轮重放出来的副本，并让取走点与工具结果的 push 重新变成装饰——那正是 0080 的
形状，同时要给 `runLoop` 拿回第二个实参、给 `SessionState` 拿掉 `session`。三条一起动，等于再开一篇。

## 验证

- `npm run check`：**exit 0**（两种 tsc + token 审计 `137 defined, 111 referenced` + 分层守卫 `ok`）。
- 九条 smoke 全绿：`smoke-session`、`smoke-tools`（压缩三道阶梯与 spill）、`smoke-subscribe`、
  `smoke-approval-recovery`、`smoke-approval-queue`、`smoke-resume`、`smoke-replay`、
  `smoke-prompt-content`、`smoke-ledger-view`（袋就是重放）。
- 票前既有、与本篇无关：`smoke-projection` exit 1（一条标题断言）、`smoke-stream` exit 1（三条，
  `GET /api/sessions/:id` 退场后留下的 405 与随后读 `payload.session.messages` 的 `TypeError`）。
