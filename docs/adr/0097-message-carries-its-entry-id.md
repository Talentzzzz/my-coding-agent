# 0097：行地址骑在消息上，不再维护平行的 id 数组

日期：2026-11-30 · 状态：已接受，已落地（同日；`npm run check` exit 0——根 tsc + web tsc + token 审计
`137 defined, 111 referenced` + 分层守卫 `ok`；`smoke-ledger-view` / `smoke-sessions` / `smoke-tools` /
`smoke-mux` / `smoke-api` / `smoke-subscribe` / `smoke-replay` / `smoke-mux-client` 全 exit 0）

取代：[0035](0035-ledger-sinks-below-port.md) 里「会话视图 = 投影后的 `messages` + 与它逐位对齐的
`messageIds` + `stamps`」这条形状；以及快照的 `messageEntryIds`、历史页的 `entryIdList`。0035 的其余
裁定（账本下沉 infra、施加半只有一个家、视图整体替换袋）不变。

## 背景

0035 把账本投影成「消息数组 + 平行数组」之后，行地址就被复制到了每个消费点上：

- `SessionLedgerView.messageIds` 与 `Session.messageIds` 各一份，靠「同长度、同顺序」的**约定**对齐；
- `SessionSnapshot.messageEntryIds` 又把它原样发给窗口，窗口按 `index` 配对；
- `SessionHistory.entryIdList` 是同一形状的第三份。

这条约定在每个消费者那里都要重新守：`trim` / `clear` / `compaction` 都收 `(messages, messageIds)` 两个
参数；`fillSession` 与 `adoptView` 各手搬一遍；客户端重放一页历史要先按下标取 id。加一个视图字段，要改
类型、投影、`fillSession`、`adoptView` 与两处文档；漏一处就是三条数组悄悄错位。而 id 本来就是**这一条
消息**的身份，不是数组的属性——`null` 只出现在一种情况（压缩行投影出的摘要消息），那正是「这条消息没有
自己的行」，用缺席表达比用 `null` 占一个平行位更直接。

## 决定

1. **`Message.id?: string`。** `user` / `assistant` / `toolResult` 由投影挂上自己那一行的 id；`system`
   从不落账，字段恒缺席（只为四种消息共用一个访问形状）。
2. **删掉三份平行数组。** `SessionLedgerView.messageIds`、`Session.messageIds`、`SessionSnapshot.messageEntryIds`、
   `SessionHistory.entryIdList` 一起退场。快照与历史页因此只发 `messages`，每条消息自带地址。
3. **`null` 位换成缺席。** 压缩行投影出的摘要消息没有 `id`；它背后那一行的地址仍由
   `checkpointRowId` 单独持有，历史分页的游标兜底不变。
4. **盘上格式不变。** id 是投影的产物：infra 在 `jsonToMessages` 挂上它，在 `appendMessage` 写盘前把它
   摘下（行自己的 `id` 才是权威）。`.jsonl` 的行形状一个字节都不动。
5. **记录动词与决策半收窄。** `trimmableMessageIds` / `clearableToolResultIds` / `prepareCompaction` /
   `compact` 都只收 `messages`；候选与切口从 `message.id` 读。

## 后果

- **一个事实只有一个家。** 视图、快照、历史页说的都是「消息自己带着行地址」，没有人再维护对齐；
  `fillSession` 与 `adoptView` 少搬一条数组。
- **窗口的 fork / 分支席位从 `message.id` 读**：重放不再需要按下标配对，历史页的游标也从页里第一条
  消息的 id 取。
- **线协议删了两个字段**（`SessionSnapshot.messageEntryIds`、`SessionHistory.entryIdList`）：同一构建的
  客户端与服务端一起换；旧客户端的快照会缺这两个字段，这是本次唯一的线上不兼容面。
- **摘要消息的「没有 id」变成显式的**：读代码的人不必再记「那一格是 null」，消息上就是没有。

## 不可逆性与代价

- **线上字段删了就回不去**：要恢复平行数组，得同时改服务端投影、快照、历史页与客户端重放，并重新给
  摘要消息补 `null` 位。
- **`Message` 的四种变体都多了一个可选字段**：写消息的调用方（引擎、工具结果、脚本夹具）不必填它，
  但读的人会看到 `id` 有时缺席——缺席的语义只有两种（还没落账、摘要消息），已写进 `UserMessage.id`
  的文档。
- **盘上没有迁移**：旧文件本来就没有消息正文里的 id，投影按行 id 现挂，所以旧会话照常打开；新写入也
  不会把 id 落进正文。
