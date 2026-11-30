# 0092：排队的是内容，不是消息——戳在取走点才盖，入队不打开会话

日期：2026-11-30 · 状态：已接受，已落地

## 背景

运行在飞时发出的一条 prompt 走 `Agent.enqueuePrompt`，它当时做三件事：

```ts
const message = this.userMessageOf(session, userContent);   // 读 lastStamp 盖章
…
this.emitQueueUpdate(session.sessionId, sessionState);
this.publishState(sessionState, session);                   // 整份重投影
```

`session` 由调用方 `this.sessionManager.open(id)` 现开。`open` 是一次完整重放（`locate` + 读
`.json` + 解析整份 `.jsonl` + 投影），所以**每一条排队消息都要把整个会话重新读一遍**；会话越长，
一次 followUp 越贵，而它是热路径。

三个用参各有各的故事：

1. **`publishState` 在这里是空转。** 在 `activeRun !== undefined` 的分支里，快照的每个字段都不因
   入队而变：`phase` 由 `phaseOf(activeRun !== undefined, retrying, pendingApprovals.length)` 算，
   `pendingApprovals` 在运行在飞时恒空，`resumable` 在运行在飞时恒 false，`partial` / `model` /
   `retryAttempt` 是运行自己的。唯一会变的 `queued` 已经由紧随其前的 `emitQueueUpdate` 送到
   （窗口收到 `queue_update` 就连带更新 `snapshot.queued`）。那次发布发出的帧与上一帧完全相同。
2. **`nextStamp` 的下限只在写入时抬升。** `session.lastStamp` 由 `adoptAppend` 推进，而**入队不
   写盘**。于是同一毫秒内连续入队的两条消息拿到同一个戳——巡回正要防的那种碰撞，在入队这条路上
   恰好没被防住。
3. **消息本身其实要到取走点才成立。** 队列里的东西既不在账本里、也不在窗口的 transcript 里：
   它只在 composer 的「排队」列表上，而那只画文本。

## 决定

1. **`PendingMessageQueue` 装 `UserContent`，不装 `Message`。** 队列上的是「用户说的那段话」，
   不是一条账本消息。
2. **时间戳在取走点盖。** `drainTranscribed` 逐条「造 → 写」：先 `userMessageOf(session, content)`
   铸戳并追加进账本，再处理下一条。逐条而不是先全造后全写，因为 `lastStamp` 只在写入时抬升——
   `mode: "all"` 一次取走多条时，先全造会让它们领到同一个戳。
3. **`enqueuePrompt` 不再收账本，改收 `sessionId`。** 调用方本来就有那个字符串；在飞分支不再
   `open`，排队这一步不再有重放。（随消息到达的模型选择仍在 `applyModelSelection` 里读一次——那是
   选择写入的既有路径，对**每一条** prompt 都成立，不属本篇；见「后果」最后一条。）
4. **入队不再 `publishState`。** 唯一变化的事实是队列本身，而它有自己的事件。`steer` 入队连
   `queue_update` 都不发（它不进 `queued`），所以那一支入队后什么也不发布。
5. **`QueuedPrompt` 去掉 `timestamp`，只剩 `text`。** 排队中的东西还不是一条消息，没有时刻可报；
   窗口画队列时也只读文本（`composer.setQueue` 只拼「排队」+ 首行）。留一个「入队时刻」会造出同一条
   消息的两个时刻，读者要重新猜哪个才是账本里那个。

## 被取代的是什么

- **`QueuedPrompt` 的 wire 形状**：`{ text, timestamp }` → `{ text }`。快照、`status` 帧与
  `queue_update` 三处一起收窄。旧客户端本来就不读那个字段，所以是加法式兼容的删减。
- **「入队即盖章」这一步**：0067 把 `timestamp` 定为编排层的不变量，这一点没变；变的是它**在哪一刻**
  盖上——从入队挪到写入，即与 `role` / `content` 一起在消息诞生处一次成型。
- **「一次入队 = 一次重放」的隐含前提**：0084 已经把账本从会话状态上拿走（它是运行的实参），本篇
  只是把这个结论推到底——入队这条路上根本没有账本，而它也不需要。

## 没有被取代的

- **0002 的落盘点**：排队消息仍在取走点写进账本，文件顺序 = 循环回放顺序。本篇只是把「写」扩成
  「造、盖戳、写」，三者同在取走那一刻。
- **fire-and-forget**：没被取走的消息仍随运行丢弃，排队从不许诺落盘。
- **0075 / 0076 / 0084**：账本不挂在 live 半上这条不变——本篇没有为了盖章而给 `SessionState` 加
  任何字段（那是被否决的选项 B）。
- **`settle()` 等队列取空**、`steeringMode` / `followUpMode` 的语义、`snapshot.queued` 只算
  follow-up。

## 被否决的选项

- **在 `SessionState` 上加一个 `lastStamp` 镜像。** 入队就不必打开账本，但那是把记录上的一个标量
  抄到活半上，还要在每次追加时把它抬起来——正是 0013 / 0075 一直在拒绝的「同一事实两份，靠纪律
  维持一致」。
- **把账本挂回运行句柄再让入队去读。** 0076 / 0084 已经否决过（每个下游方法多拿一个 handle，
  配对退化成纪律）；为了省一次重放而反转两篇，代价不对等。
- **入队时 `Date.now()` 盖章、只是不再读 `lastStamp`。** 解决了 I/O，却把同毫秒碰撞留在原地，而
  它正是这条戳存在的理由。
- **保留 `QueuedPrompt.timestamp` 当「排队时长」显示。** 今天没有读者；真要做时它该是一个新字段、
  新语义（「入队时刻」），而不是借用消息的时刻。

## 后果

换来的：

- **排队那一步零磁盘读。** 在此之前，一条排队消息要为队列打开两次会话（`applyModelSelection`
  一次、`enqueuePrompt` 一次）；本篇去掉的是后者，长会话里连续发 followUp 的代价减半。
- **同毫秒入队不再撞戳。** 戳在写入时铸，而写入逐条进行，`lastStamp` 每条都抬一格。
- **一次入队少发一帧**（内容与上一帧相同的那一帧）。

背上的：

- **还剩一次重放在同一条路径上。** `prompt` 开头的 `applyModelSelection` 仍为随消息到达的选择
  `open` 一次，而窗口每条消息都带选择——所以「排队消息零重放」并不成立，成立的是「少一半」。把它
  也去掉需要另一条读路径（只读 `.json` 快照比较现行值），是下一个决定。
- **队列里的东西说不出「什么时候接受的」。** 真想显示排队时长，得新造一个字段。
- **戳的含义从「用户说的时刻」变成「进入对话的时刻」。** 排队很久的消息在 transcript 上的时钟时间
  是它被取走的时刻——这与它在账本里的位置一致，与「用户敲下它的时刻」不一致。
- **wire 少一个字段**，三处文档（`architecture.md` 的事件表、`status` 帧、`Streaming input` 一节）
  要跟着改。

## 不可逆性

改回来要同时动：`queues.ts` 的元素类型与 `previews()`、`enqueuePrompt` 的签名与两处调用点、
`drainTranscribed` 的形状、`QueuedPrompt` 的 wire 字段与 `web` 的类型、`architecture.md` 三处，
以及任何按「排队中的消息已经带戳」写的断言。行为上没有一条是难以恢复的，但那是五个文件加一处
协议——下次要重开时先读这一篇的「被否决的选项」。

## 验证

- `npm run check`（两次 tsc、token 审计、分层守卫）。
- 相关 smoke：`smoke-session`（排队 / 取走 / 写盘顺序与事件序）、`smoke-approval-queue`（停驻期间
  队列存活）、`smoke-sessions`（快照字段）、`smoke-mux` / `smoke-mux-client` / `smoke-replay`（帧与
  窗口折叠）。
