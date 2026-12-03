# 0112：叶子就是链尾，分支图打开时才读

日期：2026-12-02 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；相关 smoke 见「验证」）

取代的：

- [0106](0106-session-entries-back-into-domain.md) 决定 4 的袋字段 `leafId`：它是链尾的冗余副本，
  退场；读者用 `leafIdOf(session)` 现算（`entries.at(-1)?.id ?? null`）。`assertChainTail` 随之删除
  ——「叶子 == 链尾」不再是每条写路径要守的不变量，而是结构事实。
- [0106](0106-session-entries-back-into-domain.md) 决定 6 的分支图缓存 `Session.graphCache`：
  「按叶子缓存一份、任何写入作废」退场。分支图只在**要交出一份打开态快照**时现读一遍 JSONL 现算。
- `SessionSnapshot.leafId` 与 `branch_changed.leafId` 两个线上字段：删除。位置在随后那份快照的
  消息链尾，事件与快照不再各说一遍；前端一处都不读它们（`packages/web` / `packages/desktop` 里
  搜不到 `leaf`）。

没有被取代的（读者不要顺手一起重开）：

- [0106](0106-session-entries-back-into-domain.md) 的行词汇、袋收窄成**叶子那条链**、被放弃的分支
  留在盘上、树 / 历史 / fork 都读端口的 `readEntries`、`usage` 是唯一非链字段。
- `SessionLedgerView.leafId`（视图产物，= 链尾）与盘上 `leaf` 行的 `leafId` 字段（一次移动去了哪里）
  ——两者都不是 `Session` 的字段，保留。
- [0111](0111-birth-belongs-to-the-port.md) 的出生归端口、[0110](0110-session-address-belongs-to-the-implementation.md)
  的地址归实现、[0109](0109-creation-time-belongs-to-the-file.md) 的创建时刻归文件。
- 一个会话只有一个叶子、所有窗口共享它；前端切分支仍是 `POST /api/sessions/{id}/branch`，移动的是
  会话状态而不是打开参数。

## 背景

[0106](0106-session-entries-back-into-domain.md) 把袋收窄成「叶子的那条链 + `usage`」，但把叶子留成了
袋上的第二格：`Session.leafId`。它由 `adoptEntry`、`replaceChain`、`newSession`、`createSession`、
`fillSession` 五处推进，另有 `assertChainTail` 在写入处回头核对「它等于链尾」。这组机械买到的只是
「读叶子不用看链尾」——而链尾就在手边（`entries.at(-1)`），所以那是一个可漂移的副本，外加一条用来
给副本兜底的断言。用户的原话是「`leafId` 不需要，删去」。

同一轮里用户还点了第二刀：`Session.graphCache` 也不必存在。「如果前端要看分支图，应该是点开的时候
后端再去 JSONL 里找，再返回给前端」。缓存存在的理由是快照会随每个事件发出；但状态帧（`status`）
本来只带 token / phase / 队列，**从不带分支图**，所以这张缓存唯一服务的是三类打开态快照：订阅的
baseline、REST 的 `GET /api/sessions/{id}`、分支命令的应答。为这三处维持一份「任何写入都作废」的
副本，换不到任何东西：这三处本来就愿意付一次文件读。

## 决定

1. **袋上不再有 `leafId`。** `Session` 删掉这一格；`session/ledger.ts` 新增并导出
   `leafIdOf(session) = entries.at(-1)?.id ?? null`；`assertChainTail` 删除。`appendMessage` /
   `appendUsage` / `recordInstructionLoaded` 的 `parentId`、`branch` / `resetLeaf` 的比较与返回值、
   `ContextRequest.leafId` 都改读 `leafIdOf`。写路径只推进链，位置是链的函数。
2. **袋上不再有 `graphCache`。** `Session` 删掉这一格；`SessionManager.getBranchGraph` 每次调用
   `readEntries` 再 `branchGraphOf(entries, leafIdOf(session))`，纯算、不缓存。`adoptEntry` 不再需要
   「让缓存作废」。
3. **只有打开态快照带分支图。** `SnapshotInput` 增加 `includeBranchGraph?: boolean`（默认 true）；
   `sessionSnapshot` 只在未被关掉时输出 `branchGraph`。`Agent.publishState`（状态帧）与
   `withLiveFields`（侧栏逐行叠活字段）传 `includeBranchGraph: false`——前者本来就不发图，后者不该
   为每一行读一遍 JSONL。打开会话、REST 读取与分支命令的应答保持带图。
4. **线上删两个 `leafId`。** `SessionSnapshot.leafId` 删除：位置就是链尾，快照里能指名它的地方是
   `messages` 的链尾——分支移动与 fork 的落点都是消息行，即使链尾停在一行状态行上，最后一条消息也
   仍在那条链上（长会话的 baseline 只截页尾，页尾同样如此）。`branch_changed` 事件只剩 `{ type }`：
   它说的是「树变了，随后有一份新 baseline」，落点由那份快照自己说。客户端零改动。

## 后果

- **打开会话 / REST 读取 / 分支应答各多一次 `readEntries`。** 之前这份成本由 `graphCache` 在进程内
  摊销；现在每次交出一份带图的快照都读整份 JSONL。同一会话连续打开 N 次就是 N 次全文件读——这是
  用户明确要的取舍（「点开的时候后端再去 JSONL 里找」）。
- **状态帧不再有机会顺带刷新图。** 它们本来就不带图，所以这不是行为变化；变化在于「图的唯一来源」
  变成了打开态快照，读者不会从状态帧的副作用里意外拿到一棵树。
- **袋与不变量一起变简单。** `Session` 上只剩快照的扁平值 + `entries` + `usage`；「叶子 = 链尾」由
  类型与读法定义，不再由每条写路径的断言维持。`leafIdOf` 是唯一的叶子读法。
- **测试与脚本改从链尾 / 图反推位置。** 快照没有 `leafId` 之后，断言移动落点的方式是「新快照的
  `messages.at(-1)?.id`」（或 `branchGraph.main` 的尾），对袋则用 `leafIdOf`。`smoke-ledger-view`
  里「袋的叶子 == 文件重放出的叶子」这条有意义的断言保留，比较对象换成 `leafIdOf(session)`；
  「`leafId` == 链尾」那条恒等式删除。
- **零盘上变化。** 两文件格式、版本号、`leaf` 行的字段、`recordedLeafOf` 的重放口径都不动。

## 不可逆性与代价

- **回退要同时改三处代码加线上协议**：`types.ts` 的 `Session` / `SessionSnapshot` / `AgentSessionEvent`、
  `session-manager.ts` 的五处推进与 `getBranchGraph`、`agent.ts` 的 `snapshot` 门控；再加上所有
  读快照 `leafId` 的脚本。没有盘上格式要迁移。
- **重复打开是每次全文件读。** 如果将来打开态快照变得频繁到这笔账不划算，正确的方向是在端口后面
  或 `SessionManager` 里做一层**带失效的读缓存**（服务的实现细节），而不是把缓存退回袋上——袋是
  会话在这一刻的值，不是性能设施。
- **没有 `leafId` 的读者必须重放链。** 任何只想问「位置在哪」而不持有链的调用方，现在要么持袋
  （`leafIdOf`），要么读快照（`messages` 链尾）。生产里没有这种调用方；这是删掉冗余的直接代价。

## 验证

`npm run check` 四步全 exit 0（两次 `tsc` + token 审计 `137 defined, 111 referenced` + 分层守卫
`ok`）。退出 0 的 smoke：`smoke-ledger-view` / `smoke-sessions` / `smoke-session` / `smoke-tools` /
`smoke-instructions-nested` / `smoke-session-settings` / `smoke-settings` / `smoke-approval` /
`smoke-approval-recovery` / `smoke-approval-queue` / `smoke-resume` / `smoke-replay` /
`smoke-prompt-content` / `smoke-branch` / `smoke-subscribe` / `smoke-mux` / `smoke-api`（临时 home +
真服务器，含树段的分支移动与冷读）。两条既有红与改动前同色：`smoke-projection` 的「a new root is
named from the message it started with」与 `smoke-boot` 的 `/api/sessions/current` 405（0106 / 0108
记过的那两条）。

落地时改掉的断言形状：

- `smoke-mux` / `smoke-subscribe` / `smoke-api` / `smoke-session` 的「移动落在哪个 leaf」改成读新快照
  的消息链尾；`branch_changed` 只断言「收到了一次移动」。
- `smoke-session` 的 `branchGraph` 读取加非空断言（`SessionSnapshot.branchGraph` 现在是可选字段）。
- `smoke-projection` 的 fork 点从 `snapshot().leafId` 改成 `snapshot().messages.at(-1)?.id ?? null`。
- `smoke-ledger-view` 的 `leafId` 断言改用 `leafIdOf`，删掉 `chainTail` 恒等式；分支图那一段从
  「缓存命中 / 写入作废」改成「每次算出来的就是盘上现算的那一份」。
