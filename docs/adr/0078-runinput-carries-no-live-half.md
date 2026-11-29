# 0078：`RunInput` 不装会话状态——循环按 id 现取

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` 绿；smoke 见「验证」）

取代：[0071](0071-runinput-four-slots.md) 决定 1 的**第一个槽**（`agentState` / `sessionState`）——它从
入参退场，改由循环开头按 `sessionId` 从表里现取。0071 决定 2 的派生住址、[0074](0074-runinput-scope-scalars.md)
「入参只带值」与 [0076](0076-run-bag-is-a-parameter.md)「账本是参数」原样保留。

取代者：[0079](0079-start-fenced-off-from-the-loop.md)（同日）把本篇四槽里的 `start` 换成 `prompt`——起点由
入口兑现、恢复遍搬出循环；本篇的其余决定（会话状态不进入参、两处空转参数、`prepareRequest` 收实参）不变。

注记（2026-11-29）：决定 1 与决定 2 的**会话状态半**由 [0082](0082-runinput-retired-two-arguments.md) 取代
——会话状态回到循环的实参（`runLoop(sessionState, context)`），`RunInput` 整个退场；「两处空转参数」、
决定 3 的「内部方法逐项收实参」与 [0074](0074-runinput-scope-scalars.md)「入参只带值」不变。

## 背景

0071 把 live 半留成第一个槽，理由写在它的「背景」里：入参只该装四样不可推导的东西，live 半是其中之
一。这个判断在当时是对的——那批字段里有 `model`、`signal`、`emit` 三个派生品，留着袋比拆散了递省事。

但 0074 和 0076 随后把**入参形状**的判据写清楚了：入参里不该出现一只读者从签名上看不出用量的袋。
`sessionState` 正是这样一只袋。逐字段量一遍循环的身体：

- **循环自己直读五个**：`model`（模型槽位，ADR-0071 的冻结值）、`activeRun`（取 `abortController.signal`）、
  `steeringQueue` / `followUpQueue`（两个取走点排空它）、`suspended`（写挂起位）。
- **另外三个循环从不读**：`partial`、`retrying`、`retryAttempt` 只被它接上的事件 sink
  （`dispatchEvent` → `publishState` → `projectionOf`）与重试泵（`pumpAttempts` / `retryCallbacks` /
  `endRetry`）读写。它们是「这个会话在做什么」的观测面，不是这次运行的开跑条件。

于是签名说了两件它不该说的话：它替循环宣称 `partial` / `retrying` / `retryAttempt` 是运行入参；又让
「会话在进程里的那一半」看起来像一次运行的输入。

顺带量出一处真空转：`appendMessageEntry(sessionState, session, message)` 收了会话状态却从不读它——
三条调用点（循环里的 prompt 写入、`drainTranscribed` 的排队消息写入、`dispatchEvent` 的消息落地）全
是白传；`drainTranscribed` 的那个参数只为转手而存在。

## 决定

1. **`RunInput = { sessionId, cwd, context, start }`，四槽，全是值。** 会话状态不是槽位。
2. **`runLoop` 开头按 `sessionId` 从 `this.sessionStateMap` 取它**，与 `model` / `activeRun` 的缺失合并
   成同一条引擎 bug 抛错（`startRun` 把这三样备好之后才调循环）。安全性有据：入口先登记 `activeRun`
   再调循环；运行在飞期间这张表只有两个删除者——运行自己的结束路径（在循环返回之后）与
   `deleteSessionBySessionId`（先 abort、等运行安顿）——而结束路径的注释里早写着「表里这只 id 下只可
   能是本运行自己的 live 半」。
3. **内部方法照旧收会话状态。** `prepareRequest` 多收一个 `sessionState` 实参。它们是 `this.*` 的内部
   方法，不是运行入参——与 0074 决定 3 给 `prepareRequest` 加 `session` 参数是同一模式。
4. **两处空转参数删掉**：`appendMessageEntry(session, message)`、`drainTranscribed(queue, session)`。

## 被否决的选项

- **留在入参里，只删空转参数**：这一票要消的正是「签名替循环宣称它不做的读」，最小改动不解决它。
- **把 `emit` 当槽位**（入口 `startRun` 已经有一份同样的箭头）：入参里出现回调，违反 0074 决定 1；
  而且 `emit` 围着的正是那只袋，0071 当年就是把它作为派生物从入参删掉的。
- **只递循环直读的五个字段**（窄袋）：一只袋拆成两只，`suspended` 与两条队列的写者仍要找到那只真袋
  ——同一事实两个入口，正是 0076 否决 `RunInput.session` 的那条理由。
- **`runLoop(input, session, sessionState)`**：袋还在参数上，只是换了位置。
- **把 `partial` / `retrying` / `retryAttempt` 搬进 `ActiveRun`**：0076 已否决过——`settle()` 的
  `stillBusy` 在 `activeRun` 为空时求值，重试那一条会恒为 false，等于删掉注释里明说的保险。

## 后果

换来的：

- **入参四槽，每槽都是循环自己读的值。** 「会话状态是会话在进程里的那一半」不再借运行入参示人。
- **取状态的方式统一**：循环与快照、abort、命令面一样按 id 读表——这张表本来就是它的唯一主人
  （[0075](0075-live-half-carries-no-id.md)、[0077](0077-session-state-named-and-born-on-write.md)）。
- **`appendMessageEntry` 的签名只说它做的事**：往账本写一条消息并宣布它。

背上的：

- 循环对表多一条隐含契约（入口已登记）。它与 0071 给模型槽位的隐含契约同性质：错在入口，错起来是
  引擎 bug，不是一次运行输入。
- `runLoop(input, session)` 的签名与 0076 的说明仍成立（一个记录 + 一个对象），只是「这次运行的写目
  标」现在有两个来源：账本是实参，会话状态是表里那一只——要知道这条，得看开头那三行。

## 验证

- `npm run check` 绿（两次 tsc + token 审计 + 分层守卫）。
- `smoke-session` / `smoke-tools` / `smoke-ledger-view` / `smoke-replay` / `smoke-approval-queue` /
  `smoke-approval-recovery` / `smoke-resume` / `smoke-prompt-content` 全绿。
- 票前既有、与本篇无关：`smoke-projection` 一条（`a new root is named from the message it started
  with`）与 `smoke-stream` 三条（`a cold read answers 405`、`an unknown session is a 404`、以及随后
  读 `payload.session.messages` 撞上的 `TypeError`）——都是 `GET /api/sessions/:id` 退场后路由答 405
  留下的（见 0070、0077）。
