# 0103：一条消息一个时间戳——账本行原样采用，不再维护平行的时间数组

日期：2026-12-01 · 状态：已接受，已落地（同日；四步检查全绿、exit 0：
`node node_modules/typescript/bin/tsc -p tsconfig.json`、
`node node_modules/typescript/bin/tsc -p packages/web/tsconfig.json`、
`node scripts/check-tokens.ts packages/web/src/tokens.css packages/web/src/style.css`（`137 defined, 111
referenced`）、`node scripts/check-layering.ts`（`ok`）。本机当时的 `npm run check` 因
`node_modules/.bin` 垫片缺失（依赖由 `scripts/install-deps.ts` 解包，不走 `npm install`）跑不起来，
与本次改动无关；上面四条就是它包着的四步。smoke 全 exit 0：`smoke-ledger-view` 与 `smoke-instructions-nested` 本票
实跑，票 05 在集成 tip 上复跑全套十一条，`smoke-tools` / `smoke-session` / `smoke-replay` /
`smoke-sessions` 由实现票 01–03 在同一集成分支上实跑）

取代：[0035](0035-ledger-sinks-below-port.md) 里会话视图的「`messages` + 与它逐位对齐的 `stamps`」这条
形状（以及袋 v2 字段表里的 `stamps`、追加收据的 `at`）——继 [0097](0097-message-carries-its-entry-id.md)
把 `messageIds` 收进 `Message.id` 之后，同一形状里剩下的**最后一条平行数组**。0035 的其余裁定（账本下沉
infra、施加半只有一个家、记录动词返回视图、视图整体替换袋）不变；[0092](0092-queued-input-is-content.md)
的「时间戳在取走点才盖」原样成立。

## 背景

0035 把账本投影成会话视图时，时间被复制成了两条：

- `Message.timestamp`——消息自己的必填字段，由编排层在造消息时盖（user 走 `nextStamp()`，assistant 由
  响应流盖）；
- `SessionLedgerView.stamps` / `Session.stamps`——一个与 `messages` **逐位对齐**的数字数组，记的是那一条
  消息对应的 `.jsonl` 行写进文件的那一刻，由 infra 在追加时 `new Date()` 生成。

两个值通常只差几毫秒，却来自两个写者、两个时刻。盘上因此一行存两个时间：行 JSON 的 `timestamp` 与
消息体自己的 `timestamp`，而没有任何一处说明该信哪个。代价有三笔：

1. **一条必须手工维护的对齐约定。** `stamps` 与 `messages` 必须等长同序：投影、装袋（`fillSession` /
   `adoptView` / `adoptAppend` / `inMemorySession`）、不落盘的追加与压缩、懒加载合成消息，每个碰
   `messages` 的地方都要同时搬 `stamps`，漏一处就是静默错位。0097 已经证明过这条约定的价钱。
2. **同一件事有两个字段。** `stamps` 按数组对齐、`lastStamp` 按整份文件取最大消息时间戳；读代码的人
   要先分辨哪个才是「消息的时间」。`Session` 十几个字段里与时间有关的三个各按各的规则，这就是用户说的
   「乱」。
3. **一个事实两个来源。** 缓存过期判定读 `stamps`（行时间），其余一切读消息时间。两者本来可以分叉——
   排队消息从入队到取走可以差几分钟——而今天没有任何一处定义该读哪个。

## 决定

1. **一条消息只带一个时间戳，`stamps` 退场。** `Session.stamps`、`SessionLedgerView.stamps`、
   `SessionAppendResult.at` 一起删除；投影里逐条的 `stamps.push(Date.parse(row.timestamp))` 与装袋、
   清空、重放、不落盘压缩路径里的全部搬运一并删除。视图只剩 `messages`，每条带着自己的 `timestamp`。
2. **账本行原样采用消息体的时间，写盘不盖第二个时刻。** 端口的 `appendMessage` 把消息行的 `timestamp`
   写成 `new Date(message.timestamp).toISOString()`；行的其余形状（`id` / `parentId` / 消息体）一个字节
   不变。于是「一行一个时间」成为文件自己的性质，不再需要注释来维持。
3. **盖章点只有一个，在编排层，且必须早于该消息第一次出现在任何事件或帧里。** 四个时刻：
   - **user**：取走、写账的那一刻——`nextStamp()` 就是入账时刻，也是同一毫秒内两条消息不撞键的单调
     下限（[0092](0092-queued-input-is-content.md) 的取走点不变）；
   - **assistant**：响应开始的那一刻——窗口以 `role:timestamp` 作流式 item 的键，中途改它会把 delta、
     `message_end` 与 `entry_appended` 撕成两个键；
   - **toolResult**：结果生成的那一刻；
   - **状态行投影出的消息**（压缩摘要、懒加载指示）：它们没有消息体可依，取**那一行**自己的写入时刻。
4. **投影里只剩一处读行时间：消息行读消息体、状态行读行时间。** 消息行原样交出消息体（含它自己的
   `timestamp`），只挂行 `id`；压缩摘要与懒加载指示这些状态行没有消息体，取那一行的 `timestamp`。这条
   二分写进了端口 `appendMessage` / `projectView` 的 JSDoc 与 `SessionLedgerView` / `Session` 的类型
   注释——它是唯一保留的「读行时间」之处。
5. **缓存过期判定只读消息时间。** `isCacheProbablyExpired(messages, now)`：仍只看 assistant 消息、取最后
   一条的 `timestamp`，非有限值仍跳过（手改过的文件可能带脏值）。签名因此少一个参数、少一条对齐要求。
6. **不迁移、不重写、不升版本。** 投影不读消息行的行时间，所以旧文件里行时间与消息时间不一致也不影响
   任何读法：`load` 交回的消息时间读的是**消息体**那个值。旧会话照常打开，盘上格式与
   `CURRENT_SESSION_VERSION` 都不动。

**唯一可感知的行为变化：缓存过期的计时起点从「响应写完」提前到「响应开始」**，差一次调用的时长
（秒级）。语义上更准——缓存是那次调用建立的，而不是那次调用收尾时建立的。阈值是一小时，这个差
不影响任何实际决策。

## 被取代的是什么

- **0035 视图形状里「与 `messages` 对齐的 `stamps`」那一半。** `SessionLedgerView.stamps` 与
  `Session.stamps` 退场，视图与袋只剩消息自己的 `timestamp`。
- **0035 决定 4 的袋 v2 字段表**里那一格 `stamps`，以及**决定 2 的追加收据字面**：收据从
  `{ id, branched, at, created }` 收窄成 `{ id, branched, created }`——时间不在收据上，消息的时间就是
  消息自己的 `timestamp`，收据没有第二个时刻要交。
- **投影的逐条推入与所有搬运点**：`fillSession` / `adoptView` / `adoptAppend`、`inMemorySession` /
  `createSession` / `newSession`、不落盘的追加收据、`ContextManager` 不落盘压缩路径拼的
  `stamps: [at, …]`、`recordInstructionLoaded` 的 push。
- **`isCacheProbablyExpired` 的第二个参数**：不再收一条与 `messages` 对齐的时间数组。

## 没有被取代的

- **账本下沉存储（0035 决定 1 / 2）。** 行与树仍是 infra 的私有实现，视图仍是重放的产物。
- **施加半只有一个家（0035 决定 3）。** 投影、截短 / 清空、压缩切口仍全在 infra 的 `projectView` 与
  记录动词里，domain 没有第二份投影。
- **视图整体替换袋（0035 决定 4、0013）。** `fillSession` / `adoptView` 仍整体替换，只是少搬一条数组。
- **0092 的「戳在取走点才盖」。** user 消息的盖章时刻不变，变的是不再有第二个时刻与它并列；排队这一步
  仍然零磁盘读。
- **`lastStamp` / `nextStamp` 的口径。** `lastStamp` 仍是整份文件最大的**消息**时间戳，`nextStamp` 仍
  以它为单调下限。
- **窗口的 item 键（`role:timestamp`）与 `entry_appended.at`。** 键规则一个字不动，`at` 继续读消息
  时间戳；流式消息与重开后的存储副本现在同源，本来就是同一个键。
- **事件与帧的字段、`Message` 的字段集合、聊天请求的形状。**
- **侧栏的最近活动**（文件 mtime）、快照的身份 / 路径 / 设置三簇、行种类、版本号。
- **状态行仍自己盖行时间。** 压缩、懒加载指示、usage、截短、清空、leaf 这些行没有消息体可依，行的
  `timestamp` 仍由实现生成。

## 后果

- **盘上一行一个时间。** 写盘不再产生与消息分叉的时刻，未来的读者不必再猜「行时间还是消息时间」。
- **一处对齐约定消失。** 视图、袋、快照、历史页都只搬 `messages`；加一个视图字段不再需要同步第二条
  等长数组，漏改一处不会变成静默错位。
- **唯一可感知的行为变化是缓存计时起点**（见「决定」末段）：从响应写完提前到响应开始，差一次调用的
  时长；一小时阈值的判定结果不受影响。
- **同一条 assistant 回复的时间写入时与重开后完全一致**，脚注里的「用时」不会在重开前后跳一下；
  刷新或重连时流式 item 与存储副本仍是同一个键。
- **旧文件不存在「看情况」的兼容分支。** 行时间与消息时间不一致的旧文件，读法仍是消息的时间
  （`smoke-ledger-view` 有一例：行时间 2000、消息体 1000，`load` 交回 1000，且文件字节逐字不变）。
- **收据少一个字段、端口签名少一个参数**，没有别的读者受影响。

## 不可逆性与代价

- **删掉一个视图字段要同时改一串地方**：端口契约的注释、投影、袋、`fillSession` / `adoptView` /
  `adoptAppend`、不落盘的追加与压缩路径、缓存判定的签名，以及 smoke 的对齐断言——每一处都是这次删掉的
  东西。回退不是加回一个字段，而是把这些搬运重新写一遍。
- **新写的文件已经按新规则落盘**：行时间等于消息时间。回退成「行自己盖时刻」不会改写历史（没有迁移），
  但会让「该信哪个」这个问题重新出现，并且新老文件在行时间上分成两代。
- **失去一种可观测性**：想知道一条消息是什么时候真正写进文件的，盘上没有第二个时刻可读了；排队消息的
  入队时刻也从未落盘（0092 已如此）。要它回来，应该新造一个字段与新语义，而不是复活 `stamps`。
- **「行时间」没有彻底消失**：状态行仍需要它，所以这条例外必须靠端口注释与这条 ADR 维持；它的边界是
  「有没有消息体可依」，而不是行种类清单。
