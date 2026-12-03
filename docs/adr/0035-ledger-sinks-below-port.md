# 0035：账本下沉存储——domain 只见会话视图与记录动词

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 绿；smoke-tools / smoke-session /
smoke-sessions / smoke-branch / smoke-api / smoke-mux 全绿；盘上格式 v6、wire 协议、全部行为零变化）
部分取代：[0008](0008-session-two-file-format.md)（「条目族是共享内核词汇、端口在边界上传递类型化
entry」的那一半——两文件格式、id 即地址、提交标记、prune 语义原样成立）、
[0031](0031-context-folded-into-session.md)（「施加半（`view.ts` 的变换与
`sessionEntryToContextMessages` 投影）住 session 包」的那一半——决策半留守 domain 原样成立）、
[0013](0013-table-holds-live-half-only.md)（「袋是重放出的纯数据」原样成立，但袋里重放出的东西从
条目流换成了会话视图）
取代者：[0037](0037-context-split-from-session.md)（部分，2026-11-22——「不落盘会话的唯一内存
镜像住 `SessionManager`」的住址半：镜像随压缩记录动词搬进 `ContextManager`，施加仍然只有一个落盘
的家（infra 的投影）与一份内存镜像；行、树、投影私有与「记录动词返回视图」原样成立）

注记（2026-11-29）：本篇「请求从账本重放出来」这一半由 [0081](0081-context-is-the-run-window.md) 取代
——运行持有窗口（`Context`），它的消息数组就是账本投影的那只，落账即入窗；压缩仍然经记录动词落盘、
视图仍然只有 infra 一个施加的家。「袋就是视图、记录动词返回视图、施加半住 infra」全部不变。

注记（2026-11-30）：会话视图的**行地址形状**由 [0097](0097-message-carries-its-entry-id.md) 取代——
平行数组 `messageIds`（以及快照的 `messageEntryIds`、历史页的 `entryIdList`）退场，地址骑在每条消息的
`Message.id` 上；「袋就是视图、记录动词返回视图、施加半住 infra、视图整体替换袋」不变，盘上格式不动。

注记（2026-11-30）：会话视图的**用量形状**由 [0098](0098-usage-folds-into-a-summary.md) 取代——
`usageRecords` 明细数组退场，换成一份由 infra 在重放时按整份文件、文件序折好的 `UsageSummary`
（五个值），domain 只补 `contextTokens` / `contextWindow`；「usage 记账按整份文件、不按分支」的口径与
「记录动词返回视图、视图整体替换袋」不变，盘上格式与 `usage` 行不动。

注记（2026-12-01）：会话视图的**时间形状**由 [0103](0103-one-message-one-timestamp.md) 取代——与
`messages` 逐位对齐的 `stamps`（连同袋 v2 字段表里那一格与追加收据的 `at`）退场，每条消息只带自己的
`timestamp`，消息行写盘原样采用它（状态行仍取行时间）；决定 2 的收据收窄成 `{ id, branched, created }`。
这是继 [0097](0097-message-carries-its-entry-id.md)（`messageIds`）之后同一形状里再削一条平行数组；
「账本下沉、施加半一个家、视图整体替换袋」不变，盘上格式与版本不动。

注记（2026-12-02）：本篇的**决定 1 / 2 / 3 / 4 / 5 / 6 后半 / 7 后半**由
[0106](0106-session-entries-back-into-domain.md) 整体反转——行词汇、树与施加半回到 domain
（`agent/types.ts` 与 `session/ledger.ts` / `branch.ts` / `title.ts`），端口改说行的语言（`load` /
`readEntries` / `appendEntry` / `createSessionPair`），袋只剩叶子的那条链 `entries` + `leafId` +
整份文件的 `usage`（树与历史读端口的 `readEntries`），七个记录动词与
`moveLeaf` / `branchGraph` / `loadHistoryPage` / `forkLedger` 全删；「施加半只有一个家」这条口径不变，
家换了地址。两文件格式、v6、id 即地址、`.json` 提交标记、配对残缺直接删、读路径不写、hold 闸住 infra、
不落盘会话不走端口、以及本篇 2026-11-29 修订的「不做读缓存」全部原样。

注记（2026-12-02）：本篇决定 2 里「端口在边界上收**绝对路径**」那一半由
[0110](0110-session-address-belongs-to-the-implementation.md) 取代——端口方法改收 id、`storeDir` 与
`locate` 退出端口，地址成为实现的私有知识；「端口只说文件对机械、不认识行的语义」不变。

## 背景

端口化（ADR-0030）之后，`SessionRepository` 的 11 个方法在边界上传递的仍是**类型化 entry 对象**：
JSONL 的拆行与 `JSON.parse` 住在 infra，但六种 kind 的行类型（`SessionEntry` 族）声明在 domain 根
`types.ts`（共享内核），`Session` 袋持有 `jsonlEntries` 条目流，树的语义（分支遍历、压缩施加半、
投影成消息）全部留在 domain——infra 只是一台薄的 JSONL 编解码器。

这条缝是**浅**的：会话这一侧（domain 的 session 包与编排层）知道自己的数据**每一种存储形态**——
行有哪些 kind、每行带什么字段、行怎么串成树。当初这么定是 ADR-0008 的延续：账本是唯一事实，读它
的语义（压缩记录的施加、分支树、悬空 call）自然住在 domain。

改主意的原因是所有者的一条信息隐藏原则：**entry 只是数据的一种存储形式；session 不应该知道自己的
数据是怎么存的——它只该拿到自己想要的（配置 + Messages 数组），不关心是怎么拼出来的。** 这条原则
指的不是把类型搬个家（那只会违反分层方向：domain 不得依赖 infra），而是把缝变深：行与树成为
infra 的私有实现，端口改说会话的语言。

## 决定

1. **行类型下沉 infra**：`SessionEntry` 六种 kind（`message` / `compaction` / `clear_tool_result` /
   `trim_tool_call_arg` / `leaf` / `usage`）与 `SessionEntryMapById` 从 domain 根 `types.ts` 删除，
   成为 infra 的私有词汇（`packages/infra/src/session-rows.ts`）。forward-compat 规则（本构建不认识
   的 kind 原样活过一次读取）随行搬 infra——它本来就是格式知识。
2. **端口改说会话的语言**（方法名不变的有 `storeDir` / `locate` / `isDeleting` / `remove` /
   `scanPairs` / `readSnapshot`；其余重塑）：
   - **读**：`load(absPath, at?) → SessionLedgerView`——一次重放交给 domain 的全部事实：
     活跃链投影后的 `messages`（切口/截短/清空已应用）、对齐的 `messageIds` 与 `stamps`、
     `leafId`、整份文件的 `usageRecords`、标题回落 `firstUserText`、时间戳下限 `lastStamp`。
     `fill` 的 prune 与 `UnknownSessionError` 契约原样由它继承。
   - **写（记录动词）**：`appendMessage` / `recordCompaction` / `recordTrimmedArgs` /
     `recordClearedResults` / `recordUsage` / `moveLeaf` / `forkLedger`。行 id 由 infra 生成
     （`appendMessage` 收 domain 的候选 id，撞车时 infra 重发自己的，以收据为准）；
     **除 `appendMessage` 返回收据（`{ id, branched, at, created }`）外，记录动词一律返回重投影后的
     `SessionLedgerView`**，domain 用它整体替换袋的对齐数组。
   - **问**：`branchPoints(absJsonl) → BranchPoint[]` 与 `describe(absJsonl) → LedgerSummary`
     （侧栏冷扫的派生事实：mtime / messageCount / 首条 user 文本 / 全文 blob / 最近活动 /
     标题回落），取代 `scanLedger` 的逐行回调。
3. **施加半只有一个家（infra）**：`sessionEntryToContextMessages` 的投影、`view.ts` 的截短/清空
   变换、摘要标签包裹、压缩切口的施加——全部随行下沉，由 `load` 与记录动词的返回视图执行。
   domain 的袋靠「动词返回视图」保持同步，不存在两份投影逻辑互为镜像。**决策半留守 domain**：
   `ARG_TRIM_TOOLS` / `REFETCHABLE_TOOLS` / 保留五条 / 缓存过期判定 / 触发阈值与切口选择
   （`compaction.ts` 重写为对 `bag.messages + messageIds` 作答）——哪些东西该收缩仍是会话的政策。
4. **袋 v2**：`Session` 删 `jsonlEntries` / `sessionEntryMapById`，改持
   `messages` / `messageIds` / `stamps` / `leafId` / `usageRecords` / `firstUserText` / `lastStamp`；
   `settings`（配置半）原样。袋仍是每次操作重放一次的纯数据（ADR-0013 的语义不变，重放物换了形状）。
5. **树导航下沉，会话语义随缝**：`buildSessionPath` / `childrenIndex` / `subtreeDescription` /
   分支点算法（含 isCard、穿越状态条目、anchor、label）搬 infra——树是账本的形状，导航是它的机械；
   `BranchPoint` / `BranchOption` 形状仍是 domain 词汇（case/web 消费）。`moveLeaf` 的 descend
   解析（走到 tip）在 infra 内完成。
6. **两个判定随缝下沉**：诞生闸（首条 user/assistant 消息才建对、快照最后写）的角色检查随诞生写入
   住 infra 的 `appendMessage`（domain 递 `metaOf(session)`，袋上的 `fileCreated` 由收据的
   `created` 翻转）；usage 记账的「按整份文件、不按分支」由 `usageRecords` 事实承载，折算公式
   （`addUsage`）留守 domain。
7. **不落盘的会话**（`persist: false`）不走端口：domain 自己生成消息 id（对袋已知的 id 查重）、
   直接维护袋数组、分支检测恒 false（无文件的会话无法移动叶子，leaf 永远推进、永不分叉）。
   infra 为高频读（发布路径上的 `branchPoints` / `load`）持一张按文件键控、mtime 校验、追加增量
   更新的已解析行索引——内部簿记，不外传（先例：它自己的 hold 表）。
   **（2026-11-29 修订：这张读缓存撤掉，不做任何缓存——每次操作从盘上现读现析，`load` /
   `branchGraph` / 历史分页与记录动词各付一次 O(文件) 的重放。撤销的理由是那笔账不划算：缓存的
   mtime+size 校验、追加时的原地增量与删除时的清表本身又是一份要维护的簿记，而它省下的读并不
   高频到值得养它；顺带的好处是读到的永远是文件当下写下的，不存在「同大小同 mtime 的手改看不见」。）**

## 被取代的是什么

- **0008 的「条目族住共享内核、端口传 entry」**：行类型与行词汇整体下沉。**两文件格式、v6 版本、
  id 即地址、`.json` 提交标记、配对残缺直接删、读路径不得写**——全部原样成立，只是它们的实现与
  格式知识现在整体住 infra 一侧。
- **0031 的「施加半住 session 包」**：`view.ts` 与 `sessionEntryToContextMessages` 随行下沉 infra；
  **决策半留守**（决定 3），三级阶梯的语义与顺序（截短 → 清空 → 摘要、最便宜先行）零变化。
- **0013 的「袋是重放出的条目流」**：袋仍是重放出的纯数据，但重放物从条目流换成会话视图——
  「一次运行读一次盘、带着走」的语义一字不动。

## 没有被取代的

- **ADR-0005 的无状态会话与结束重启**：审批仍从视图派生（悬空 call 的配对语义不变），恢复运行
  原样。
- **ADR-0023 的 hold 闸**：infra 内部，端口方法各自原子的承诺不变。
- **ADR-0027 的「现算不存储」**：袋是每次操作现开的重放，视图是每次读取的产物，谁都不落盘。
- **wire 与客户端**：`entry_appended` 仍带 entryId/kind（kind 收窄为字面量 `"message"`——今天只有
  消息行发它）、快照的 `messages` / `messageEntryIds` / `branchPoints` / `leafId` 形状零变化；
  case / trigger / web / app 一行不改。

## 后果

- domain 的 session 包瘦身为「配置 + 消息视图 + 政策」：编排层读袋就是读配置与 messages，
  不再有任何一处模式匹配 entry kind。满足所有者的信息隐藏原则：**session 拿到它想要的，
  不关心是怎么存、怎么拼的。**
- infra 从 JSONL 编解码器长成账本的实现家：行、树、投影、诞生写入、fork 复制、冷扫派生，
  约一倍的体量换来 domain 的简化（2026-11-29 修订：**读缓存不在其中**，每次读都是一次重放）。
  这是深模块的正规形状：复杂的实现藏在一条窄的接口后面。
- 端口的写面从「递一只 entry」变成「下一道记录、收回一份视图」——每次记录动词付一次
  O(文件) 的重投影（压缩/截短/清空/移叶都是低频动作），热路径（追加消息）保持收据级的 O(1)。
- smokes 的 entry 级 fixture 改为动词与视图；`load == 袋` 的不变量有一条专门的 smoke 钉住。

## 不可逆性与代价

回退意味着把行类型请回共享内核、端口退回传 entry、把投影与树导航搬回 session 包——机械但面广。
真正的代价有两笔：**每次记录动作的重投影成本**（低频路径，量得出）；以及 infra 现在持有会话的
领域语义（树导航、施加半）——它不再是纯机械层。换来的是 domain 一侧再也没有「会话怎么存」的
知识，这正是本 ADR 要买的那个东西。
