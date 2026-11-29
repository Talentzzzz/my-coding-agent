# 0076：运行袋是参数，不是状态——`live.session` 退场

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` 绿；smoke 见「验证」）

取代：[0074](0074-runinput-scope-scalars.md) 决定 2 的**落点**——账本袋不再挂在 `live.session` 上，改为
运行入口的实参。0074 决定 1（入参只带值）与决定 3、4 不变；[0013](0013-table-holds-live-half-only.md)
「表里没有会话记录」这一条因此**恢复完整**，0074 开的那一格口子关回去。
更名：[0077](0077-session-state-named-and-born-on-write.md)（同日）把本篇正文里的 `Live` 改成
`SessionState`，决定不变。
取代者：[0078](0078-runinput-carries-no-live-half.md)（同日）取代决定 3 的**槽位清单**——会话状态从
`RunInput` 退场，循环按 `sessionId` 从表里现取；决定 1（袋是实参）、决定 2（`Live.session` 不存在）
与决定 4（`ActiveRun` 纯句柄）不变。

注记（2026-11-29）：决定 1 的**落点**由 [0081](0081-context-is-the-run-window.md) 取代——运行袋改挂
`SessionState.session`（入口放、`finishRun` 拿），于是 `runLoop(input)` 只有一个入参。本篇的
「不能按 id 重开副本」「袋是运行的写目标」两条前提原样成立，变的只是它放哪儿。

## 背景

0074 的形状判断是对的：`RunInput` 只装值，不装袋。它错的是落点——袋被挂到 `live.session` 上，于是
同一个事实出现了两个来源（`RunInput.sessionId` 与 `live.session.sessionId`，
`RunInput.cwd` 与 `live.session.settings.cwd`），表里也重新出现了一只 `Session`。0074 自己把这条记成
「放宽 0013 一格」。

事后量了一遍：全场对 `live.session` 的引用只有三处——入口写进去、循环读一次、`finally` 清掉。而入口
`startRun(live, session, start)` **自己就拿着那只袋**，它是参数，不是它需要记住的东西。槽位的存在没有
换来任何东西，只换来一个可能被外部读到的隐藏状态。

## 决定

1. **`runLoop(input, session)`。** 账本作为运行入口的实参递给循环，与 `prepareRequest(input, session, …)`
   今天已经采用的形状一致。
2. **删掉 `Live.session`。** 进程内不再有任何地方装着「本次运行的那只袋」：它不是表里的字段、不是
   live 半的槽位，也不进 `RunInput`。
3. **`RunInput` 五槽不变。** `live` / `sessionId` / `cwd` / `context` / `start`。id 与 cwd 仍是**值**，
   不从袋上派生——这正是 0074 的意图，只是不再靠一个槽位来兑现。
4. **`ActiveRun` 保持纯句柄。** `{ abortController, promise, resolve }`，不做数据容器。

## 被否决的选项

- **`RunInput.session`**（[0073](0073-runinput-ledger-slot-is-data.md) 的形态）：入参里出现一整只可变袋，
  读者无法从签名上看出运行只用了它的哪些值；且 id / cwd 与袋上的同名字段仍然并存。
- **每次请求现开一只袋**：每请求重放 O(n)，一次运行 O(n²)；`persist: false` 的会话没有文件可开
  （0073 已否决）。
- **`ActiveRun.session`**：把袋搬进运行对象。这样 `run.session.sessionId` 与 `RunInput.sessionId`
  又成了同一事实的两份，除非把 `RunInput` 砍成三槽、id 与 cwd 全从袋上取——那等于推翻 0074「循环不
  假设有袋」，是一条更长的回头路。
- **把 `partial` / `model` / `retrying` / `retryAttempt` 搬进 `ActiveRun`**：概念上它们确实是运行级的，
  但搬过去只换来 `live.activeRun?.x` 的链式读、`dispatchEvent` 多一个 run 参数，以及一个更糟的副作用
  ——`settle()` 的 `stillBusy` 在 `activeRun` 为空时求值（[agent.ts](../packages/domain/src/agent/agent.ts)），
  重试那一条就会恒为 false，等于删掉它注释里明说的保险。这些读数留在这只袋上，`ActiveRun` 只负责
  「至多一个运行」这个结构约束。

## 后果

换来的：

- **0013 的论证完整了**：表里任何时候都不装会话记录，`Map<string, Live>` 的值只回答「这个会话在做什么」。
- **一个事实一个来源**：会话 id 在这条链上只有 `session.sessionId` 与 `RunInput.sessionId`（后者是显式
  递的作用域值，0075 已说明为什么需要字符串），没有第三个副本。
- **`finally` 少一行**：袋不在这里被清，因为它从不在这里被放。

背上的：

- `runLoop` 的签名混了一个记录（`RunInput`）和一个对象（`Session`）。这是有意的：前者是这次运行的值，
  后者是这次运行的写目标，两者的区别正是这个签名要表达的。

## 验证

- `npm run check` 绿（两次 tsc + token 审计 + 分层守卫）。
- `smoke-session` / `smoke-sessions` / `smoke-approval` / `smoke-resume` / `smoke-replay` /
  `smoke-ledger-view` 全绿；`smoke-stream` 与 `smoke-projection` 的失败是票前既有（见 0070、0074）。
