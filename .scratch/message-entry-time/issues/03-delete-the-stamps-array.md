# 03 删掉 `stamps` 这条平行数组

Type: task
Status: resolved
Blocked by: 02

## Question

一条消息只带一个时间戳：把 `stamps` 从会话袋、端口视图、追加收据上删掉，把投影、装袋、清空、重放、
不落盘压缩路径里所有搬运删掉。这是本次改动唯一必须原子的一刀（删一个类型字段会同时让它的所有读者
编译失败）。

范围（spec「删掉的形状」+「投影」+「不落盘会话」+「旧文件」）：

- `packages/domain/src/agent/types.ts`：
  - 删 `Session.stamps`（2113–2114）、`SessionLedgerView.stamps`（816–817）、`SessionAppendResult.at`（2030–2031）；
  - 改三处 JSDoc：`SessionLedgerView` 的「与它对齐的 `stamps`」、`Session` 那段「`stamps` 与它逐位对齐」、
    `SessionAppendResult` 的收据描述（收据是 `{ id, branched, created }`）。
- `packages/domain/src/agent/session/session-manager.ts`：
  - `inMemorySession`（210）、`createSession` 的袋字面量（395）、`fillSession`（254）、`newSession`（276）；
  - `adoptAppend`（305–324）：删 `stamps.push(...)`，`lastStamp` 抬升原样保留；
  - `adoptView`（566–577）：删那一条搬运，其余字段整体替换不变；
  - `recordInstructionLoaded` 的不落盘路径（603–613）：合成消息自带 `timestamp`，不再 push `stamps`，
    仍抬 `lastStamp`、仍推 `loadedInstructions`；
  - 不落盘的追加收据字面量（465）：删 `at`。
- `packages/infra/src/agent-repository.ts` 的 `projectView`（662–720）：删 `stamps` 数组与
  `stamps.push(Date.parse(json.timestamp))`，返回值删该字段；把「消息行读消息体、状态行读行时间」这唯一
  保留的读行时间之处写进注释（spec「投影」最后一条）。`appendMessage` 的收据删 `at`（两处 return）。
- `packages/domain/src/agent/context/manager.ts` 的 `recordCompaction` 不落盘路径（256–269）：删
  `stamps: [at, ...]`；摘要消息自己的 `timestamp: at` 保留。
- `scripts/smoke-ledger-view.ts`：
  - `checkViewAligned` 删 `stamps` 一条，其余逐字段不变（spec Testing Decisions 接缝 1）；
  - 懒加载那段对 `nestedView.stamps` 的比较删掉；
  - 补齐接缝 1 的断言清单：`open(id)` 重放出的消息时间**逐条**等于追加时给的值（含只有毫秒级的相邻值）；
    fork 逐条继承这些时间；压缩摘要消息、懒加载指示消息的时间等于它们各自行的时间；
  - 新增旧文件一例：手写一行「行时间 ≠ 消息体时间」，`load` 交回的消息时间读的是**消息体**那个值
    （不迁移、不重写、不看行时间，spec「旧文件」与故事 19）。
- `scripts/smoke-instructions-nested.ts`（486–504）：`stamps` 与 `messages` 等深的断言改成「合成消息自带
  `timestamp`、且在袋里与已加载列表对齐」（spec 接缝 3）。

## 不做

- 不动事件与帧（`entry_appended.at` 继续读消息时间戳）、不动窗口 item 键、不动 `lastStamp` / `nextStamp`
  的口径、不加迁移、不升版本号。

## TDD

先手写一个「行时间 ≠ 消息时间」的夹具与断言看它红，再删实现。用 `tdd` skill。

## 验收

- `& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1`（在 worktree 根目录跑）
- `node scripts/smoke-ledger-view.ts`、`node scripts/smoke-instructions-nested.ts`、`node scripts/smoke-tools.ts`
  exit 0；顺带 `node scripts/smoke-session.ts`、`node scripts/smoke-replay.ts`、`node scripts/smoke-sessions.ts`
  确认没有别处的读者（都不需要供应商密钥）

## Answer

动过的文件（票面点名的）：

- `packages/domain/src/agent/types.ts`：删 `Session.stamps`、`SessionLedgerView.stamps`、`SessionAppendResult.at`
  三个字段；`SessionLedgerView` 的 JSDoc 改成「每条消息带着自己的 `timestamp`，视图上没有与 `messages`
  对齐的第二条时间数组」（`messages` 字段注释同步），`Session` 那段删掉「`stamps` 与它逐位对齐」改成
  「一条消息一个时间」，`SessionAppendResult` 的 JSDoc 改成收据是 `{ id, branched, created }` 且时间不在
  收据上。
- `packages/domain/src/agent/session/session-manager.ts`：`inMemorySession` 与 `createSession` 的袋字面量、
  `fillSession`、`newSession` 删字段；`adoptAppend` 删 `stamps.push(...)`（`lastStamp` 抬升原样保留）；
  `adoptView` 删那一条搬运；不落盘追加收据删 `at`；`recordInstructionLoaded` 不落盘路径删 push，保留
  `lastStamp` 与 `loadedInstructions`；对应三处 JSDoc 一起改。
- `packages/infra/src/agent-repository.ts`：`projectView` 删 `stamps` 数组、逐条的
  `stamps.push(Date.parse(row.timestamp))` 与返回值字段；JSDoc 写下唯一保留的二分（**消息行原样交出消息体、
  时间就是消息自己的 `timestamp`；压缩摘要 / 懒加载指示这些状态行没有消息体可依，取那一行自己的
  `timestamp`**）；`appendMessage` 的两处收据与不可达边缘那一处收据删 `at`。
- `packages/domain/src/agent/context/manager.ts`：`recordCompaction` 不落盘路径删
  `stamps: [at, ...sessionLedgerView.messages.slice(...)]`，摘要消息自己的 `timestamp: at` 保留。
- `scripts/smoke-ledger-view.ts`、`scripts/smoke-instructions-nested.ts`：断言，见下。

出票面、为「`git grep -n "stamps" packages scripts` 归零 / 顺带 smoke 全绿」做的三处最小改动：

- `scripts/smoke-mux.ts`：一条诊断标签 `stamps=` 改 `modifyTimes=`——它列的是文件 mtime，与消息时间无关。
- `scripts/smoke-session-view.ts`：三条英文注释里的 `stamps` 改成 `item's own timestamp`（脚注用时读观察值，
  不读持久时间）。
- `scripts/smoke-session.ts`（2741 行）：那个 `as Message` 夹具漏盖 `timestamp`，补 `timestamp: Date.now()`。
  它在 integration tip `0eba493` 上就已经抛 `RangeError: Invalid time value`（票 01 的写侧
  `new Date(message.timestamp).toISOString()` 暴露了夹具的漏字段），本票验证要求顺带跑 `smoke-session`，
  所以补夹具；写侧不做兼容分支。

新加 / 改写的断言（spec Testing Decisions 接缝 1，`smoke-ledger-view`）：

- `checkViewAligned` 删掉 `stamps` 一条，其余逐字段不变；
- `open(id) 重放逐条拿回追加时给的消息时间（含只差一毫秒的相邻值）`——夹具 1..5 逐条比对；
- `重放视图只有消息半的那几个字段`——视图键集（替代删掉的那条，红阶段它含 `stamps`）；
- `追加收据是 { id, branched, created }`；
- `fork 逐条继承原会话的消息时间`（`[1]`）、`整份日志的 fork 也逐条继承消息时间`（`[1, 2]`）；
- `压缩摘要消息的时间就是它那一行的时间`、`懒加载指示消息的时间就是它那一行的时间`（按行类型读盘上那一行）；
- 懒加载那段对 `nestedView.stamps` 的比较删掉；
- 新增旧文件一例。
- 接缝 3（`smoke-instructions-nested`）：「stamps 与 messages 等深」改成
  `非持久会话行为一致：一条无 id 的 user 消息进袋、自带 timestamp、『已加载』跟着装`
  （有限数时间戳 + `loadedInstructions[0] === absPath`）。

旧文件那一例的读法：先正常诞生一个会话，再手写它的一行——行 JSON 的 `timestamp` 改成 2000，消息体保留
1000；`load` 交回的消息时间读的是**消息体**那个 1000（且 `≠ Date.parse(行时间)`），随后再读一次文件字节
逐字不变。不迁移、不重写、不改版本：投影根本不读消息行的行时间（spec「旧文件」/ 故事 19）。

命令 exit code（worktree 根目录）：

- `& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1` → 0
- `node scripts/smoke-ledger-view.ts` → 0
- `node scripts/smoke-instructions-nested.ts` → 0
- `node scripts/smoke-tools.ts` → 0
- `node scripts/smoke-session.ts` → 0
- `node scripts/smoke-replay.ts` → 0
- `node scripts/smoke-sessions.ts` → 0

commit `ebe3951`（`ebe3951ef877e7a89dea48c6ecf056babfe6b9a6`）；`git merge integration/message-entry-time`
为 Already up to date（integration 仍 `0eba493`），无冲突；`git grep -n "stamps" packages scripts` 无匹配
（exit 1）。未动事件与帧、窗口 item 键、`lastStamp` / `nextStamp`、版本号与迁移，也没写 ADR / 架构文档。
