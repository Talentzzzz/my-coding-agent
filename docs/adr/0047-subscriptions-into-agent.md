# 0047：订阅与行并入 `Agent`——`SessionEvents` 退场，hub 的能力落在编排层自己身上

日期：2026-11-23 · 状态：已接受，**已落地**（决定 2 的公开面清单由
[0056](0056-failure-reported-by-orchestrator.md) **部分调整**：`publishFailure` 已私有化，订阅表与
`subscribe` / `snapshotFor` / `subscribeGlobal` 不动）。交付顺序半由
[0062](0062-subscriptions-own-delivery-order.md) 补齐：订阅表形状、`GlobalSubscription.baseline` 与
`snapshotFor` 退场。
取代：[0046](0046-case-layer-retired.md) 的决定 2、3（订阅表与行折算住 trigger 的 `SessionEvents`；组合根调 `bind`）；
[0015](0015-snapshot-suspended-marker.md) 族「per-session 的分发表归宿主」那一半，
[0017](0017-fanout-folded-into-agent.md) 只把 fanout 收进编排层、订阅者表仍留宿主的边界

## 背景

[0046](0046-case-layer-retired.md) 删掉 `SessionHub` 时，把它拆成了两半：**转发动词**回 `Agent`（controller
直接拼），**订阅表、baseline 交付、行折算**搬进 trigger 的 `SessionEvents`。当时给的理由是分层：
订阅是「谁在看」而不是「会话发生了什么」，`Agent` 的契约到发布为止，`SessionSink` 是它唯一的出口。

这个安排能用，但留下三处别扭：

1. **`Agent` 与 `SessionEvents` 互相需要，靠一次 `bind` 接上**：agent 的构造要 sink，sink 就是总线本身，
   于是组合根先造总线、把它递给 `createSessionAgent`、再 `bind(agent)` 交回来，第二次绑定还要抛。
   一个必须在构造之后补一次指针的对象图，说明这两半本来就是同一件东西。
2. **`SessionSink` 变成了自我闭合的接缝**：它的唯一生产实现就是同一进程里那张表，而它的存在理由是
   「让 domain 不认识订阅者」——可分发、行折算与 baseline 交付全都是围绕会话记录做的，用的是
   `snapshot` / `snapshotOf` / `titleOf` / `hasLiveHalf` 这些编排层自己的动词。把它们的调用方放在
   隔壁包，只是一种住址选择，不是一条边界。
3. **`hub` 的读动词被拆成两处**：`rows` / `groups` / `row` / `refreshRow` 留在 trigger 的 `rows.ts`，
   而它们读的全是 `Agent` 的公开面、叠的是 `Agent` 的活半——没有一行是传输知识。controller 因此要
   同时认识 `agent` 与 `events` 两样东西，`sessionListeners` 还要把 `publishRow` 当参数穿过去。

用户的判断比这份分层更直接：**删掉 hub 的意图就是把 hub 的能力放到 `Agent` 上**，而不是把它们
拆给两个包。

## 决定

**订阅表、baseline 交付、行折算与行的读动词全部住 `Agent`；`SessionEvents` 与 `SessionSink` 删除。**

1. **两张表成为 `Agent` 的私有字段**：`subscribers: Map<string, Set<SessionSubscription>>` 与
   `globalSubscribers: Set<GlobalSubscription>`。语义一字未动（订阅不是计数、不让会话存活、最后一个
   退订清条目）。

2. **公开面新增（hub 的原能力）**：`subscribe` / `snapshotFor` / `subscribeGlobal` / `publishFailure` /
   `endSession` / `forgetRow` / `rows` / `groups` / `row` / `refreshRow`。`deliverBaseline`、
   `publishRow`、`withLiveFields`、`onRowEvent` 是私有——**交付契约与行折算的机制只在编排层内部**
   （活半同步交付、冷半异步恰好一次、退订闸；事件的两种行增量）。

3. **`SessionSink` 与 `sink` 选项删除**。`AgentConfig` / `CreateSessionAgentOptions` /
   `OpenAgentOptions` 都不再收它：`emitEvent` 与 `publishState` 在**同一拍**里完成「折算行 → 扇给全局
   通道 → 交给这条会话的订阅者」，不再经一次注入的回调转手。没有订阅者时，两层遍历都退化为空——
   「没人听就什么也不发生」由空集合本身表达，不需要一个 no-op 实现。

4. **收摊合并**：`closeAll()` 先停每只在飞的运行（原语义），再让每个订阅元素收到 `gone`、清空两张表。
   进程退出的告别因此不再需要第二个对象上的 `close()`。

5. **`SessionSubscription` / `GlobalSubscription` / `SubscriptionSink` 三个形状住 domain 的
   `agent/types.ts`**（与 `SessionSnapshot`、`SessionRow` 同一个类型之家），从 `@my-agent/domain` 出口。
   trigger 的 `types.ts` 只剩 `SessionDeps { agent, workDirAbsPath, sessionId? }` 与
   `MuxDeps { agent }`——两个默认值是服务器自己的，编排层不拥有。

6. **被删的文件**：`packages/trigger/src/events.ts`、`packages/trigger/src/rows.ts`、
   `packages/app/src/surface.ts`。组合根与自建对象图的 smoke 都回到一行
   `createSessionAgent({ agentRepository, chatTransport? })`。

## 后果

- **`Agent` 的公开面变大**：多了十个动词，其中一半是订阅与行的簿记。这是用户明确要的形态——一个
  进程一个服务，抓到这个对象就能抓到这个进程关于会话的一切；代价是「编排层」这个词现在也覆盖
  分发与侧栏行的推导。
- **domain 认识「订阅者 / baseline / 告别」这些词**，但只作为**它自己的**词汇：它不认识连接、帧、
  WebSocket，也不 import 任何本仓包（R1/R3 不变，`check-layering` 四模块全绿）。`MuxConnection`
  仍是唯一持有「连接 × 会话」事实的地方（观看表、审批差集、baseline 前的扣帧队列，ADR-0025）——
  两处状态改动仍在同一拍：`open()` 里 `agent.subscribe(...)` 与 `watcher.undo.push(...)` 相邻。
- **`smoke-session` 的 capture-sink shim 删除**：它当初正是因为「订阅表离开了 agent」才存在
  （原注释：the shim the exercises below use instead of the removed `Agent.onEvent`）；现在
  `onSessionEvent` 就是 `agent.subscribe(sid, { event })`。
- **没有变的东西**：wire 信封仍在 domain 的 `wire.ts`（[0046](0046-case-layer-retired.md) 的决定 5）；
  trigger 仍直接对着 domain 说话、四模块与 R1 方向不变；baseline 的 no-gap 两半、行的现算不落内存、
  订阅不占闸、删除的顺序不变量（流先 `end`、行后 `session_gone`）逐条不变。
- 验证：`npm run check` 绿（tsc 两工程 + layering）；smoke-boot / session / mux / mux-live / stream /
  subscribe / sessions / approval / approval-endpoint / liveness / tools 全绿，build:web 绿。
  `smoke-projection` 仍有一条与本次无关的红（`a new root is named from the message it started with`）：
  工作区里未提交的 domain 重构把 title 改成了首次 user 消息写一次的 sticky 值，分支回根不再改名。
