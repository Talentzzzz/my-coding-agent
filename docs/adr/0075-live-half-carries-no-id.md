# 0075：live 半不携带会话 id——`AgentState` 那层外壳退场

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` 绿；`smoke-session` / `smoke-sessions` /
`smoke-approval` / `smoke-resume` / `smoke-ledger-view` / `smoke-tools` / `smoke-subscribe` /
`smoke-replay` 全绿；`smoke-stream` 的三条与 `smoke-projection` 的一条是本任务之前既有的失败，见「验证」）

部分取代：[0013](0013-table-holds-live-half-only.md) 决定 1 的**外壳形状**——表仍然只装 live 半，容器从
`{ sessionId, live }` 收成 `Live` 本身；[0074](0074-runinput-scope-scalars.md) 的槽名 `agentState` →
`live`。0013 的其余决定（每次操作现读、表不装会话记录）与 0074 的「入参只带值」全部不变。
更名：[0077](0077-session-state-named-and-born-on-write.md)（同日）把本篇正文里的 `Live` 改成
`SessionState`（盘上那份让路改叫 `SessionRecord`），形状与本篇的决定不变。
槽名再改（2026-11-29，纯重命名、未另立 ADR）：`RunInput` 的第一个槽 `live` → `sessionState`，让槽名与
它装的类型对上；同一条规则下 `agent.ts` 里 `SessionState` 类型的参数与局部变量也一并改叫
`sessionState`（147 处），`SessionRecord` 类型的参数叫 `sessionRecord`。`live` 只剩散文里的概念词
「live 半」。决定 4 的槽名以这条为准。

名字再改（2026-12-01，[0102](0102-event-outlet-renamed.md)）：决定 3 举的 `emitEvent(sessionId, event)` /
`emitQueueUpdate(sessionId, live)` / `emitConfigChanged(sessionId, changes)` 已改名 `publishEvent` /
`publishQueueUpdate` / `publishConfigChanged`。决定 3 说的是「哪些方法显式收 id」，不随名字变；其余照旧。

## 背景

从 0013 起，表里的值是一层壳 `AgentState = { sessionId, live }`：外面那张 `Map` 拿 id 当键，壳里再存
一遍同一个 id。理由写在那个字段的注释里——**袋会单独旅行**：`emitEvent`、`publishState`、
`publishFailure` 这些内部方法只收这一只，要把事件路由到某个会话的订阅表就得从它自己身上读 id；而且
`liveHalfOf` 造的临时壳根本不进表，没有键可反查。所以「键已经知道了」在那些路径上不成立——这句话是
对的，本篇不改这个事实，只改它的表达方式。

代价是**同一个身份存了两份**，靠一条纪律维持一致（键从壳上取：`set(agentState.sessionId, agentState)`）。
这不是错，但它让一个类型同时回答两个问题：这是哪个会话、它此刻在做什么。这一篇的判断是：只有第二问
值得进类型；第一问在需要它的每一行都有更好的来源——调用方手里的 `Session`（`session.sessionId`）或
`id`。

命名上做过一次横向对照（2026-11-29，看的是当时各家主干）：OpenAI codex 是
`Session { thread_id, …, state: Mutex<SessionState> }` 加 `ActiveTurn` / `TurnState`——身份在**外层**
`Session` 上，运行期状态叫 `SessionState`；goose 与 crush 的 `Session` 是持久记录、自带 `id`；
pydantic-ai 的运行期状态叫 `GraphAgentState`。**没有一家在运行期容器里存 id、再让外层 map 也拿 id 当
键**：codex 把身份放在持有者上，与本篇的结论同向。本仓库因此不改 `Live` 这个名字（它已经是一等术语
「live 半」），只把外面那一层删掉。

## 决定

1. **删掉 `AgentState`。** 类型只剩 `Live`；`createAgentState` 一并删除，`createLive` 是唯一的工厂。
2. **表是 `Map<string, Live>`（`Agent.liveMap`）。** 插入点 `insert(id, live)` 收两个参数；装配门
   `assembleLiveBySession(options)` 返回 `Live`；`AssembleAgentStateOptions` 更名 `AssembleLiveOptions`。
3. **需要 id 的方法显式收它。** `emitEvent(sessionId, event)`、`emitQueueUpdate(sessionId, live)`、
   `emitConfigChanged(sessionId, changes)`、`publishFailure(sessionId, …)`、`insert(id, live)`；其余方法
   收 `(live, session)`，id 在用到它的那一行从 `session.sessionId` 现读。
4. **`RunInput` 的第一个槽更名 `live: Live`。** 它与 `sessionId` 并排、同值——0074 关于「两个作用域值」的
   说明原样成立，只是不再有一层壳。
5. **探针跟着改。** `scripts/agent-internals.ts` 的 `liveMap` / `liveHalfOf()` / `compact(live, …)` 与四个
   smoke 的 cast 同步。

## 后果

换来的：

- **身份与内容在类型上分开。** `Live` 只回答「在做什么」，`sessionId` / `Session` 回答「是谁」；错配要
  显式写出来才可能发生，而不是藏在两层同名字段里。
- **表与值不可能再各执一词。** `set(id, live)` 的 id 就是 id，不再从值上抄一遍。
- **少一个类型、少一次包装。** 阅读一个 live 半不再需要先剥一层。

背上的：

- 三个 fanout 私有方法多一个参数；调用点写 `session.sessionId` 而不是 `live.sessionId`——读起来更长，
  但每个都指向这次调用真正在操作的那份记录。
- 「壳随身携带身份」这种便利没有了：以后若有人想让 live 半带着 id 走，得改这一篇。

## 被否决的选项

- **保留壳**（本篇之前）：唯一的好处是省掉几十个调用点的 `session.sessionId`，代价是一个类型同时承担
  身份与内容，以及一条只能靠纪律维持的键值一致。
- **反向查表**：live 半不带 id、需要时遍历 `liveMap` 找值。O(n)，且对不进表的临时 live 半无效。
- **`(id, live)` 一律成对传**：签名统一，但每个方法都拖一个只为路由服务的字符串，`liveHalfOf` 的调用点
  还要自己保证配对——比现在更差，因为配对错误仍然可能。

## 代价

一次机械重构：五个源文件、四个探针脚本、三处文档。行为、wire 与盘上格式零变化；`npm run check` 与冒烟
是唯一的闸。

## 验证

- `npm run check` 绿（两次 tsc + token 审计 + 分层守卫）。
- 全绿：`smoke-session` / `smoke-sessions` / `smoke-approval` / `smoke-resume` / `smoke-ledger-view` /
  `smoke-tools` / `smoke-subscribe` / `smoke-replay`。
- `smoke-stream` 三条失败（`a cold read answers 405`、`an unknown session is a 404 405`，以及由前者引发的
  `TypeError: Cannot read properties of undefined (reading 'messages')`）：它仍在调已经退场的
  `GET /api/sessions/{id}` 读端点，与本次改动无关，[0070](0070-resume-run-start-and-live-approvals.md)
  已记为票前既有。
- `smoke-projection` 一条失败（`a new root is named from the message it started with`）：[0074](0074-runinput-scope-scalars.md)
  已记为票前既有。
