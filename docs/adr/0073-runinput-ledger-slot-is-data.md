# 0073：`RunInput` 的账本槽传数据——否决「句柄」这条路

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` 绿；smoke-tools / sessions / resume / replay /
ledger-view / approval-queue / approval-recovery / session-view / subscribe / prompt-content / modes 全绿；
`smoke-projection` 只剩本任务前既有的 `a new root is named from the message it started with` 一条失败）

说明：[0071](0071-runinput-four-slots.md) 的四槽、循环开头就地派生与整轮冻结语义全部不变；本 ADR 只
钉死其中**账本槽的形状**：`session: Session`——一只纯数据袋。

部分被 [0074](0074-runinput-scope-scalars.md) 取代（同日）：本篇的结论方式——「袋必须由入参递进来」——
改成「袋由 `live.session` 携带，入参只带 id 与 cwd」。本篇仍然有效的两条：入参里不带方法（句柄方案否
决）、袋是运行的写目标而非可重开的副本。

## 背景

0071 把每运行一次的准备收进四个槽，账本那一槽是整只袋。运行对它是**写者**（追加、压缩后整组替换），
所以这一槽不能退化成 `{ sessionId, cwd }`：写必须落在运行带进来的那一只袋上，而 `runLoop` 自己造不出
它——`Agent` 无状态（ADR-0006），`AgentState` 只装 live 半（ADR-0013），`sessionManager.open(id)` 会
重放出**另一只副本**（`persist: false` 的会话连文件都没有），往副本上写等于把账本弄丢。

带着这个约束，试过把槽换成一只**句柄**（`RunLedger`：`view()` / `append()` / `record()` /
`ledgerPath()` / `title()` / `createTime()` / `branchGraph()`），让引擎看不见文件身份
（`persist` / `fileCreated` / 两个路径 / 出生时间戳）。实现跑通了，`npm run check` 与全部 smoke 绿。它被
否决了，理由是形状而不是正确性：

- **它把行为塞进了参数。** 一次调用的入参从「值」变成「带九个方法的对象」，读 `runLoop` 的签名再也
  看不出它碰了账本的什么；
- **字段以 getter 的形式原样回来。** 组合设置（`resolveSettings`）要 `settings` 与 `messages`，快照要
  `title` / `createTime` / `branchGraph` / `view`——句柄必须把它们全部开出来，收窄只发生在文件身份这
  五个字段上；
- **它多一层而不减少调用点。** 命令路径与冷读为了共用投影，还得把袋现包成句柄（`ledgerOf(session)`），
  于是每个发布点多一跳。

## 决定

1. **账本槽是数据。** `RunInput = { agentState, session: Session, context, start }`——四个槽里没有任何
   方法、回调或包装对象。
2. **方法住 `this`，在用到它的那一行调。** 循环要写就在写的那一行 `this.sessionManager.appendMessage
   (session, …)`，要压缩就 `this.contextManager.prepare({ view: session, … })`，要投影就
   `this.projectionOf(agentState, session)`——袋只是这些调用的第一个实参，不是它们的主人。
3. **身份从 live 半取。** `sessionId` 一律用 `agentState.sessionId`（同一字符串只有一个来源）；
   `cwd` 只有袋有，向 `session.settings.cwd` 现取。
4. **运行局部的机械仍是 `this` 上的私有方法。** `appendMessageEntry` / `prepareRequest` /
   `compactFor` / `dispatchEvent` / `pumpAttempts` 这些是「方法在类上」而不是「方法在参数里」：它们
   与命令路径共用同一份落账、投影与发布政策，所以不复制进循环体。

## 被否决的方案

`RunLedger` 句柄（同日实现并回滚）。它换来的只有一处收窄——引擎看不见文件身份；代价是入参带行为、
字段以 getter 回来、命令路径多一跳。若将来引擎真的被抽出 `Agent` 的对象边界（那时「服务在 `this` 上」
不再成立），这条会回来：届时它不再是「多一层」，而是唯一能拿走账本的办法。

## 代价

- 引擎看得见袋上的文件身份字段（`persist` / `fileCreated` / 两个路径 / `timestamp`）。它们与请求无关，
  循环体里一行都不读；`fileCreated` 只在入口 `startRun` 的收尾读。这条靠约定与 code review 守，不再靠
  类型守。
- 想「只递 id、每次现取」是做不到的，理由见背景：那只袋是运行的写目标，必须由入口递进来。要改这条，
  先改 ADR-0013（把袋放进 `AgentState`）或让不落盘会话也有文件，两者都不是这一层能定的。
