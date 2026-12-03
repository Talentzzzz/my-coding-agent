# 0113：袋只剩链，快照交行，「可继续」由窗口现算

日期：2026-12-02 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；smoke 见「验证」）

取代的：

- [0070](0070-resume-run-start-and-live-approvals.md) 决定 6 的**磁盘显示缓存**：`.json` 快照的
  `resumable`、`SessionRow.resumable`、`SessionSnapshot.resumable`、`status` 帧的 `resumable`、
  侧边栏行上的「可继续」，连同 `setResumable` 与运行结束那一次写入，全部删除。这个缓存最早来自
  [0015](0015-snapshot-suspended-marker.md)（它已由 0070 取代过一次），到这里整条「把派生事实抄进
  快照给列表一眼看」的路退场：`resumableOf(messages)` 是全应用唯一的判据，窗口自己算。
- [0106](0106-session-entries-back-into-domain.md) 的「`usage` 是袋上**唯一**非链字段」例外：
  `Session.usage` 删除，`SessionManager.viewOf` 每次从端口的 `readEntries` 现折。
- [0111](0111-birth-belongs-to-the-port.md) 字段表里的袋形状（`cwd` / `title?` / `model?` /
  `thinkingLevel?` / `mode?` / `resumable?`）：`Session` 收成 `{ sessionId, cwd, entries }`；
  `appendEntry` 不再收 `{ record }`，诞生写入改取 `beginSession` 的登记值。
- [0112](0112-leaf-is-the-chain-tail.md) 的 `SnapshotInput.includeBranchGraph` 与快照的
  `branchGraph`：图彻底移出快照，改由 `Agent.getBranchGraph(id)` 与
  `GET /api/sessions/{id}/branch-graph` 在**打开分支页时**单独索取。
- [0106](0106-session-entries-back-into-domain.md) 的 `SessionHistory.messageList`（历史页按**消息**
  分页）与快照的 `messages` 尾页：两处都改成按**行**分页、交 `entries`。

没有被取代的（读者不要顺手一起重开）：

- 两文件格式、版本号 6、诞生时 `.json` 最后写（提交标记）、prune、hold 三条、
  [0109](0109-creation-time-belongs-to-the-file.md) 的创建时刻归文件、
  [0110](0110-session-address-belongs-to-the-implementation.md) 的地址归实现。
- 行词汇、链 = 根 → 叶子、被放弃的分支留在盘上、`leafIdOf` 现算、树 / 历史 / fork 读
  `readEntries`（0106、0112）。
- 审批只属于活进程、「继续」是正式运行入口且不构成授权、`resumableOf` 的四种尾巴
  （0070 决定 1–5）。
- `entry` 帧形状不变（仍只带 `id` + 时间戳）：客户端不维护账本链，只是不再接收投影好的消息。

## 背景

0112 之后袋是 `{ sessionId, cwd, entries, usage }`，快照是「消息数组 + 分支图 + 可继续标记 + 用量」。
这四处里只有 `entries` 是账本自己的东西，其余都是**从别处抄来的展示缓存**：

- `usage` 是整份文件、文件序的事实，链上折不出来——但它每次状态帧都跟着快照走，袋上放一份就
  等于给一个派生物开了第二个家；
- `resumable` 是 `resumableOf(view.messages)` 的结果，0070 把它抄进 `.json`，理由只是「侧栏冷扫描
  不想重放」；
- 快照的 `messages` 是 `sessionViewOf(entries, usage)` 的结果，`branchGraph` 是
  `branchGraphOf(readEntries)` 的结果——两者都要整份文件，而服务端为它们各读了一遍，只为把它们
  折成客户端本来就折得出来的形状；
- `.json` 的其余值（title / model / thinkingLevel / mode）本身是持久事实，问题不在「存」，而在
  写：`writeSnapshot` 是**整份替换**，所以每一次改名都得先从袋上凑出一整份 record，袋上因此又
  多了一格会漂移的副本。

一句话：袋在扮演「会话文件的内存镜像」，而它本该只扮「这段对话」。这一篇把它按字面收窄。

## 决定

1. **袋只剩三格。** `Session = { sessionId, cwd, entries }`：身份、路径、根 → 叶子那条链。要
   快照当前值的人向端口的 `readSnapshot` 现读（`SessionManager.recordOf`），要用量的人让
   `viewOf` 现折。盘上 `.json` 的字段一个不少。
2. **写快照是补丁，不是整份。** 端口新增 `patchSnapshot(id, patch): SessionRecord`，实现是
   「闸内读旧 record → 合并 → 值变了才写回」；`SessionRecordPatch = { title?, model?,
   thinkingLevel?, mode? }`，`mode: null` 是唯一的清除写法（回到内置默认 = 指针缺席）。改名、换
   模型、换模式因此只陈述自己那一格，其余字段（含更年轻构建写下的未知键与创建时刻）留在盘上。
   `writeSnapshot` 从端口与 infra 一起删除。`appendEntry` 不再收 `{ record }`：它只在诞生那一拍
   需要一份完整快照，而那份值现在由 `beginSession` 的登记回答（birth 的登记值也是 `patchSnapshot`
   写的那一格）。
3. **`resumable` 从服务端删干净。** 见上「取代的」第一节。`resumableOf` 保留（客户端与 smoke 都
   还在用），并从包门面导出——它本来就是 `agent.ts` 的一个 `export function`，只是从前不必出门。
4. **`usage` 不进袋。** `SessionManager.viewOf` 每次 `usageOf(readEntries(id))` 现折。快照与
   `status` 帧照旧带 `usage`（客户端不自己累加）：口径仍是「整份文件、文件序」，只是折的时机从
   「写袋时」挪到「读取时」。
5. **快照以行交付。** `SessionSnapshot` 删 `messages` / `branchGraph` / `resumable`，加
   `entries: SessionEntry[]`。分页单位改成**行**：打开会话的 baseline 是链尾 `SESSION_BASELINE_TAIL_LIMIT`
   （50）行，`history.oldestEntryId` 就是页首那一行的 id；全量交付（REST 读取、fork / branch 应答）
   不截页、也没有 `history`。历史端点同样返回 `{ entries, hasMore }`，`before` 是行 id；更早的页
   由客户端用 `rawMessagesOf(entries)` 按原始历史折（不施加切口 / 截短 / 清空），只有 baseline 那一页
   是投影。
6. **分支图出快照。** `SnapshotInput` 删掉 `includeBranchGraph`；新增
   `Agent.getBranchGraph(id)`（`open(id)` + `SessionManager.getBranchGraph`）与
   `GET /api/sessions/{id}/branch-graph`（应答 `{ branchGraph }`，未知 id 404）。打开会话不再为
   图读一遍整份 JSONL，只有点开分支页的人付。
7. **客户端折一次、算一次、按需拉一次。** baseline 用 `sessionViewOf(entries, usage).messages`
   折一次成 `ViewState.messages`（滤掉 system 与懒加载指示），此后只按 `message_end` 追加；
   「继续」横幅在每次绘制时用 `resumableOf(messages)` 现算（并保持原有的 `!streaming` 与
   「没有审批卡片」两个条件）；侧栏不再有「可继续」；分支页打开时才 `loadBranchGraph()`，图到了
   交给 `branchView.render`。头部的「当前分支」不再依赖图：它用 `items` 里最后一条 user 消息的
   `forkEntryId` 与首句。

## 后果

换来的：

- **纸面上只有一个家。** 袋 = 链；快照值在文件；用量每次现折；「可继续」是纯函数。没有第二份
  会漂移的副本，也没有「袋上的值要不要跟着文件走」这类问题。
- **写入变小也变稳。** 一次改名只陈述 `{ title }`；换上模型只陈述 `{ model }`。`patchSnapshot`
  在闸内读-合并-写，所以并发改名不会互相抹掉对方那一格（旧实现是整份替换，最后写者赢）。
- **打开会话不再为分支图付一次全文件读。** 图从「每次打开都算」变成「点开分支页才算」。
- **线上形状更薄。** 快照带的是账本的行，客户端拿到的是一个可复算的事实而不是服务端折好的
  一份快照副本；这也让「快照过期」不再是一种失败模式——行是多出来的，不是替代的。

背上的：

- **每个状态帧一次整份 `.jsonl` 读。** `usage` 现折的代价直接落在 `viewOf` 上，而 `viewOf` 被
  `projectionOf`（每一帧状态）调用。
- **每次改名 / 换模型 / 换模式多一次 `readSnapshot`。** 小文件、但不再是零。
- **baseline 载荷约 1.2–1.4 倍，同样 N 行看到的对话更少。** 行是账本的形状，状态行（截短、清空、
  压缩检查点、叶子移动、无归属 usage、懒加载指示）不贡献消息、只占页名额。
- **尾页投影以页为界。** 比这一页更早的 `trim` / `clear` 状态行不在页里，所以尾页可能显示未施加
  的正文——这是长会话在显示层面的退化，不是数据层面的错误（更早的页按原始历史渲染，本来就不施加）。
- **~130 处 smoke 的 `snapshot.messages` 改成投影。** 断言形状变了：`messagesOf(snapshot)` 是新的
  公共测试缝（`scripts/agent-internals.ts`，与窗口同一条投影）；「可继续」的断言改成
  `resumableOf(messagesOf(...))`，而「等运行停驻」的断言不能再靠它——运行在飞时尾部是 user 消息，
  `resumableOf` 也为真，所以必须等 `phase`。

## 不可逆性与代价

- **回退要动一整条竖线**：`types.ts` 的 `Session` / `SessionSnapshot` / `SessionRecordPatch`、
  端口的 `patchSnapshot` / `appendEntry`、`agent.ts` 的五处 `resolveSettings` 调用点与
  `sessionSnapshot`、`trigger` 的一个新端点、`wire.ts` 的一个字段、`web` 的 reducer 与三个视图，
  加上全部 smoke。没有盘上迁移：旧文件多出的 `resumable` / `pendingApproval` 读时忽略、不再写。
- **「可继续」的判据从此只有一个，但它的语义收窄了。** 服务端不再回答「这个会话能不能继续」，
  它只交账本的行；`resumableOf` 的真假现在完全由消息尾部决定，运行在飞时为真（尾部是 user）。
  任何把「可继续」当成「没有运行在飞」来用的代码都会读错——窗口一直用 `!streaming` 兜着，新的
  读者必须自己补这一条。
- **行分页让「一页」的含义变了。** 翻页的游标、`hasMore`、`SESSION_BASELINE_TAIL_LIMIT` 都按行
  计；同样 50 行能看到的对话比 50 条消息少。想回到按消息分页，得先决定「一页说不出完整一回合」
  怎么办（今天更早的页本来就只交原始历史，不保证回合完整）。
- **`patchSnapshot` 是新的写入纪律。** 它不接受「整份 record」，所以以后要加一个快照字段，必须
  同时扩 `SessionRecordPatch`；绕过它去整份写，就等于重新引入「袋上凑一份 record」的老问题。

## 验证

`npm run check` 四步全 exit 0（两次 `tsc` + token 审计 + 分层守卫 `ok`）；`npm run build:web` 绿
（`vite build` 756 modules，`index-*.js` 128.48 kB / gzip 41.08 kB）。窗口现在从
`@my-agent/domain` 运行时导入 `sessionViewOf` / `resumableOf` / `rawMessagesOf` /
`nestedInstructionOf`，所以我把 bundle 搜了一遍：只有 `state.ts` 的串在，`agent.ts` 的实现没有
被树摇拉进来——`vite.config.ts` 的 `moduleSideEffects` 例外与 node 内建替身照旧成立。

退出 0 的 smoke：`smoke-tools` / `smoke-ledger-view` / `smoke-sessions` / `smoke-prompt-content` /
`smoke-models` / `smoke-model-manager` / `smoke-model-settings` / `smoke-default-model` /
`smoke-settings` / `smoke-tool-settings` / `smoke-skills` / `smoke-instructions-nested` /
`smoke-session-settings` / `smoke-session` / `smoke-replay` / `smoke-subscribe` / `smoke-mux` /
`smoke-mux-client` / `smoke-backpressure` / `smoke-frame` / `smoke-sidebar` / `smoke-modes` /
`smoke-session-view` / `smoke-branch` / `smoke-model-form` / `smoke-approval` /
`smoke-approval-endpoint` / `smoke-approval-queue` / `smoke-approval-recovery` / `smoke-resume`。

既有红与改动前同色（与本篇无关，逐条登记）：`smoke-projection` 的「a new root is named from the
message it started with」（ADR-0112 记过）、`smoke-boot` 的 `/api/sessions/current` 405、
`smoke-stream` 的三条（旧 `GET /api/sessions/{id}` 读端点已随 ADR-0009 退场，脚本仍在读它）、
`smoke-mux-live` 与 `smoke-liveness` 各一条（出生请求仍未带 `model` / `modelId`，ADR-0065 起被
400 拒绝）。

落地时改掉的断言形状：

- 全部 `snapshot.messages` / `snapshot.resumable` 断言改成 `messagesOf(snapshot)` /
  `resumableOf(messagesOf(snapshot))`；`smoke-ledger-view` 的 fork 复制断言删掉 `resumable` 一项，
  `smoke-sessions` 的「冷读与活读逐字段一致」比对字段从 `messages` / `branchGraph` 换成 `entries`。
- `smoke-ledger-view` 的历史分页断言改成行语义：游标之前最靠近的两行恰好是两条状态行（截短与清空），
  于是这一页不贡献消息、`hasMore` 为真——这正是行分页的代价，钉在测试里比写在文档里有用。
- 等待「运行停在闸门上」的断言从 `snapshot.resumable` 改成 `snapshot.phase === "awaiting_approval"`；
  `smoke-approval` 的重启那一段因此不再在请求在飞时就撞上 `first.close()`（它此前是被旧字段的
  「没有运行在飞」条件兜住的）。
- `smoke-replay` 与 `smoke-mux-client` 的手搓快照改成行（`entries`），投影由 reducer 自己做。
