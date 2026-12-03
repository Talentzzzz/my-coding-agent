# 0106：会话账本的行与施加半回到 domain，袋收窄成叶子链

日期：2026-12-02 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；本次实跑九条 smoke 全绿，
逐条见「验证」）

编号说明：`0104` 是落笔时的最高号。这一刀先取了 `0105`（记录动词交回收据、施加留在会话服务里），
那条方向失败并已撤回（见下方「撤回 0105」）；本篇取 `0106`，是同一批决定的落地版本，并取代
[0105](0105-record-verbs-return-receipts.md)。

> **2026-12-02 注记**：决定 7（编排层每个读取点现取视图；`prepareRequest` 每次请求开头重取窗口）已由
> [0107](0107-running-window-is-the-context.md) 取代——运行中的窗口就是事实，只在运行开头折一次，之后
> 就地改；重放投影与就地改共用同一批消息级施加函数。本篇其余决定不变。
>
> **2026-12-02 注记**：决定 4 的**端口形状**（`storeDir` 属性、`locate`、以及各方法的绝对路径入参）
> 与袋的路径字段由 [0110](0110-session-address-belongs-to-the-implementation.md) 取代——11 个会话方法
> 改收 id、新增 `hasSession(id)`、`storeDir` / `locate` 退出端口；行词汇、树、投影、诞生闸与 hold
> 契约全部不变。
>
> **2026-12-02 注记**：决定 4 的袋字段 `leafId`（链尾的冗余副本）与决定 6 的分支图缓存 `graphCache`
> 由 [0112](0112-leaf-is-the-chain-tail.md) 取代——叶子用 `leafIdOf(session)` 现算、分支图在打开态
> 快照上现读现算，`assertChainTail` 退场。行词汇、袋收窄成叶子链、被放弃的分支留在盘上、树 / 历史 /
> fork 读 `readEntries`、`usage` 是唯一非链字段全部不变。

取代 [0035](0035-ledger-sinks-below-port.md) 的：

- **决定 1**（行类型下沉 infra、成为 infra 的私有词汇）——整条反转：行词汇回到 domain 的
  `agent/types.ts`，并成为包门面的一部分。
- **决定 2**（端口改说会话的语言；记录动词返回重投影后的视图）——反转：端口改说**行的语言**，
  只搬 JSONL 与文件对机械，不回答任何投影问题。
- **决定 3**（施加半只有一个家，家在 infra）——住址反转：「只有一个家」这条口径原样成立，家换成
  domain 的 `session/ledger.ts`。
- **决定 4**（袋 v2：`messages` / `messageIds` / `stamps` / `leafId` / `usageRecords` /
  `firstUserText` / `lastStamp`）——袋再收一次，只剩**叶子的那条链** `entries` + `leafId` + 整份文件
  的 `usage`（`messageIds` / `stamps` / `usageRecords` 已先由 [0097](0097-message-carries-its-entry-id.md) /
  [0098](0098-usage-folds-into-a-summary.md) / [0103](0103-one-message-one-timestamp.md) 削掉，
  `messages` / `firstUserText` / `lastStamp` / `loadedInstructions` / `checkpointRowId` 由本篇削掉，
  全量行也在本篇离开袋——见决定 3）。
- **决定 5**（树导航下沉 infra）——反转：`branchGraphOf` / `sessionHistoryPageOf` / `subtreeTipOf`
  住 domain 的 `session/branch.ts`。
- **决定 6 的后半**（usage 记账的折算事实由 infra 承载）——折算回到 domain（`usageOf`）。
  决定 6 的前半（诞生的角色检查住 infra 的追加）原样保留。
- **决定 7 的后半**（不落盘的会话由 domain 自己维护同形数组）——退场：落盘与不落盘走同一只袋、
  同一条 `adoptEntry`，区别只在端口那一侧有没有文件可写。

撤回 [0105](0105-record-verbs-return-receipts.md)（记录动词交回收据、施加在会话服务里就地完成）：
那条方向把「施加」留在 domain、让端口只落一行，代价是施加有两个实现（写侧就地改、读侧投影），
一致性只能靠一条 smoke 断言钉住，而端口仍然要重读整份文件才能回答位置类问题。本篇换一条路走到底
——行回到 domain、袋回到行，再收窄成叶子的链——所以 0105 整篇作废，不是被逐条修订。

没有被取代的（读者不要顺手一起重开）：

- [0008](0008-session-two-file-format.md) 的**两文件格式**、v6 版本、**id 即地址**、`.json` 的
  **提交标记**与「快照最后写」、配对残缺直接删、**读路径不得写**——全部原样。
- [0023](0023-holds-into-session-manager-veto-delete.md) 的 **hold 闸**：仍住 infra 的
  `agent-repository.ts`，端口方法各自对文件对原子，domain 只见 `UnknownSessionError`。
- [0035](0035-ledger-sinks-below-port.md) **决定 7 的前半**（不落盘的会话不走端口）与同篇
  2026-11-29 那次修订（不做任何读缓存，每次操作从盘上现读现析）。
- **wire 与客户端**：`entry_appended` 仍带 entryId / kind（kind 仍是 `"message"` 一个字面量）、
  `SessionSnapshot`（`messages` / `branchPoints` / `leafId` / `usage`）、历史分页端点与
  `fork` / `branch` 的 REST 形状零变化；case / trigger / web / app 一行不改。
- [0037](0037-context-split-from-session.md) 的**决策半 / 施加半分离**：分离原样成立，只是施加半
  的住址从 infra 换到 domain 的 session 包。
- [0097](0097-message-carries-its-entry-id.md)（行地址骑在 `Message.id` 上）、
  [0098](0098-usage-folds-into-a-summary.md)（`UsageSummary` 五个值）、
  [0101](0101-nested-instructions-load-on-demand.md)（`instruction` 行与推导出的「已加载」）、
  [0103](0103-one-message-one-timestamp.md)（一条消息一个时间戳、状态行读行时间）——
  视图形状全部原样，只是构造者换了住址。

## 背景

[0035](0035-ledger-sinks-below-port.md) 把行词汇、树与投影整体下沉 infra，理由是
「entry 只是数据的一种存储形式；session 不应该知道自己的数据是怎么存的」。那个决定换来了 domain
一侧的简单，代价是**袋的形状只能跟着视图走**：既然 domain 只收到一份投影后的 `messages`，那些
不是消息、却属于会话的事实就只好在袋上各挂一只平行字段——

- **用量**：`usage` 汇总（整份文件、按文件序，不能从分支折）；
- **标题回落**：`firstUserText`（活跃链第一条真实 user 消息）；
- **时间戳下限**：`lastStamp`（`nextStamp` 的下限，防同一毫秒撞戳）；
- **已加载指示**：`loadedInstructions`（活跃链上、切口之后的推导量）；
- **检查点地址**：`checkpointRowId`（摘要消息没有行 id，翻页游标要一条真实行 id）。

每加一种「不是消息的会话事实」，袋上就多一只字段、端口就多一条记录动词、infra 就多一段投影。
到这一刀之前，端口上有七个记录动词（`appendMessage` / `recordCompaction` / `recordTrimmedArgs` /
`recordClearedResults` / `recordUsage` / `recordInstructionLoaded` / `moveLeaf`），每个都得重投影
一次整份文件、返回一份完整视图；domain 在每次记录之后整体替换袋上的六个字段。这些字段之间没有
任何编译期的约束把它们和 `messages` 绑在一起——一致性靠「记录动词返回视图、调用方整体替换」这条
约定，以及一处运行期的断言（`context.messages === session.messages`）。

真正让这层缝显得多余的是**谁能回答那些问题**。`usage` 怎么折、`firstUserText` 找哪一条、
`loadedInstructions` 从哪批行折出来、`nextStamp` 的下界是多少——全是**会话语义**，没有一条在
infra 一侧有独立的理由；它们之所以住 infra，只因为它们是「读行的产物」，而行住 infra。一旦承认
这一点，缝的深度就该反过来衡量：行与投影是 domain 的词汇，端口只该回答「这些行是什么」。

## 决定

1. **行词汇回 domain。** `packages/domain/src/agent/types.ts` 的「会话账本与视图」一节声明八种
   `SessionEntry`：`MessageEntry` / `CompactionEntry` / `ClearToolResultEntry` /
   `TrimToolCallArgEntry` / `LeafEntry` / `UsageEntry` / `InstructionEntry`，加
   `SessionEntryBase`（本构建不认识的更年轻 kind 按骨架原样穿过）。同处住 `SessionEntryReceipt`
   （`{ id, branched, created }`）与 `SessionLedgerView`。骨架的 `type: string` 让 union 对 `.type`
   收窄失败，所以**谓词与类型同家**：`isMessageEntry` 一族住 `session/ledger.ts`，infra 的诞生闸也从
   domain 取 `isMessageEntry`。

2. **施加半一个家，家在 domain 的 session 包。** 三个新文件，全是纯函数（只对 entries 作答，
   不触盘、不持状态、不缓存）：
   - `ledger.ts`：`indexSessionEntries`（`byId` / 孩子数 / 记录的叶子）、`recordedLeafOf`、
     `chainOf`、`usageOf`（整份文件、文件序折出用量）、`sessionViewOf`（链 + 用量 → 视图）、
     七个谓词、`entryUsageOf`；
   - `branch.ts`：`childrenIndexOf`、`subtreeTipOf` / `subtreeTipIn`（子树 tip）、`branchGraphOf`
     （分支图）、`sessionHistoryPageOf`（原始链分页）、`previewOfMessage`；
   - `title.ts`：`deriveTitle` / `shortenTitle` / `textOf`（投影与活袋共用同一份标题规则）。

   「只有一个家」这条口径原样成立——只是这个家现在有 domain 的地址。

3. **袋回到叶子链。** `Session` = `entries`（根 → 叶子那条链，含链上的状态行；**不是**全量
   `.jsonl`）+ `leafId`（= 链尾，推导量）+ `usage`（整份文件、文件序的用量汇总）。删掉
   `messages` / `firstUserText` / `lastStamp` / `loadedInstructions` / `checkpointRowId`。

   袋是「这段对话」，不是「这个文件」：被放弃的分支仍然在盘上，谁要问树、问历史就问端口的
   `readEntries`。`fillSession` 读全量行 → `recordedLeafOf(全量)` 定位叶子 → `chainOf` 取链 →
   袋只收链 + `leafId` + `usageOf(全量)`；全量行只在这一次重放里活一瞬，不落袋。

   **`usage` 上袋，且是唯一一只非链字段。** 它是**文件**的事实（被放弃分支上烧掉的 token 也是钱），
   链上折不出来，而每个快照都要它。允许它例外，是因为它的来源与链正交；要加第二只，必须先证明它
   与 `usage` 同族（见「不得重开」）。

   `leafId` 保留成字段（读者多：快照、`appendMessage` 的 `parentId`、恢复遍），但它是推导量
   ——`leafId === (entries.at(-1)?.id ?? null)`，由 `adoptEntry` 与 `replaceChain` 两处推进点守着，
   并在 `session-manager.ts` 里有一条运行期断言（smoke 也断言同一条）。

4. **端口只说 JSONL 与文件对机械。** 会话半从 18 个方法收到 11 个（加 `storeDir` 这个属性共 12 个成员）：`storeDir` / `locate` / `isDeleting` / `remove` / `readSnapshot` / `writeSnapshot` /
   `getSessionPairList` / `mtimeOf` /
   `load(absPath) → { record, entries }` / `readEntries(absPath)`（哑读，树与历史的源半）/
   `appendEntry(absJsonl, entry, { record, birth }) → { id, branched, created }`（唯一诞生者）/
   `createSessionPair(absJsonl, entries, record)`（fork 的写目标半）。删掉 `recordXxx`、
   `moveLeaf`、`branchGraph`、`loadHistoryPage`、`forkLedger`、`load(at)`。

   诞生闸留在 infra（配对缺席且这一行是 user / assistant 的**消息行**才建对；别的种类收据回
   `created: false`、文件不动），因为「建两个文件、快照最后写」是存储的原子性事实。

   **`branched` 归端口收据。** 判据是「父行在**文件里**已有孩子（含 leaf 行）」，而袋只持链——
   链上算不出这件事（叶子在文件里的孩子都不在链上），而它本来就要在闸内重读文件才有意义。于是
   收据从 `{ id, created }` 变成 `{ id, branched, created }`；状态行也按父行孩子数回答，没有文件
   可读的那几拍（诞生的一拍、未诞生且这一行不是消息行）答 `false`。

5. **会话服务收下行的动词，树与历史读盘。** `SessionManager` 有 `viewOf`（`sessionViewOf(链, usage)`
   的现算读法）、`adoptEntry`（落盘 + 袋推进的唯一写口）、`getHistoryPage`；`branch` / `resetLeaf` /
   `getBranchGraph` / `getBranchTip` 先 `readEntries` 再算 domain 的纯函数（袋只持链，树不在里面），
   `branch` / `resetLeaf` 在位置真的移动时写一条 `leaf` 行、随后把袋的链换成目标那条
   （`replaceChain`——leaf 行自己不在链上，链是「这次对话」，位置已经移开了）；`forkFrom` =
   `readSnapshot + readEntries + chainOf + createSessionPair`（本来就是读盘的，形状不动）。
   `appendMessage` 自己造 `MessageEntry`（写盘前摘掉 `Message.id`，收据回填 id 并写回 `message.id`）、
   `branched` 取端口收据。

   **分支图按叶子缓存一份。** 快照是每个事件都出的，每帧读一次盘不可接受：袋上放一只
   `graphCache?: { leafId: string | null; graph: BranchGraph }`，`getBranchGraph` 命中即 O(1)，
   任何一次写入（`adoptEntry` / `branch` / `resetLeaf`）都把它作废，未命中时读一次盘重建。

6. **上下文阶梯只决定「记哪一行」。** `ContextManager.prepare(contextRequest, record)` 多收一个
   回调 `(entry: SessionEntry) => SessionLedgerView`：截短、清空、折叠三步各构造一条行
   （`trimEntryOf` / `clearEntryOf` / `compactionEntryOf`）交出去，拿回**重新投影后的**视图继续
   计量。`ContextRequest.absJsonl` 与 `ContextOutcome.view` 删除；本类对端口只剩
   `writeIfAbsent`（超大结果归档）。删掉 `recordTrimmedArgs` / `recordClearedResults` /
   `recordCompaction` 三个类私有记录动词，以及它们为不落盘会话准备的那份「内存镜像」
   （`trimMessageArgs` / `clearMessageResult` / `firstUserTextOf`）。于是 context 包不再区分
   落盘与不落盘会话。

7. **编排层每个读取点现取视图。** `prepareRequest` 每次请求开头把窗口的消息重取一次
   （`context.messages = viewOf(session).messages`），压缩之后再指向阶梯交回的那一份；两处
   「窗口与账本必须是同一只数组」的运行期断言随之删除。`compactFor` 递落账回调（`adoptEntry` 之后
   返回 `viewOf`）；`sessionUsage(view, contextWindow)` 改收视图；快照与恢复遍的每一处
   `session.messages` 都换成 `viewOf(session).messages`。`usage` 随袋走：`adoptEntry` 把每一行携带
   的用量折进 `session.usage`，所以活袋的视图与重放的视图在这一格上同一份。

8. **两份收据，分工固定。** `SessionEntryReceipt { id, branched, created }` 是**端口**收据：端口只看
   文件，回答「这一行落成哪个 id」「父行在文件里是否已有孩子」「这次写入有没有让文件对诞生」。
   `SessionAppendResult { id, branched, created }` 是 **`appendMessage`** 的收据：前两者从端口收据
   原样搬过来，不落盘的会话没有文件可读、`branched` 恒为 `false`（它本来也没有帧要发）。两份并存
   是刻意的分工（一个说文件、一个说这次追加），不是漏合并。

9. **落盘与不落盘同一条路。** `adoptEntry` 只在 `SessionManager.onDisk` 成立时触端口；`persist:
   false` 的会话袋照常推进。没有第二条投影、没有第二份消息数组。树操作对它们回落成读袋
   （`entries` 就是它全部的行）——不落盘的会话移叶时，被放弃的那一段只剩袋、而袋只持链，于是它
   从袋里消失；这不是回归，是这个形状的诚实后果（它没有盘可回读）。

## 不得重开

- **袋不持全量行。** 被放弃的分支不在袋里：树、历史分页、fork 的源半与 `branched` 都读端口的
  `readEntries`。不要把 `load` 交回的全量结果塞回袋——那会把每次快照的投影成本重新摊到整份文件上。
- **袋上不长第二只非链字段。** `usage` 是唯一例外。要加一只，先按它的样子论证三件事：它是文件
  事实而不是链事实、链上折不出来、每个快照都要它。只满足「算得出来」不算。
- **`leafId` 是推导量。** 不要把它当成与链并列的第二份位置：推进它的只有 `adoptEntry`（非 leaf 行）
  与 `replaceChain`（移叶之后换链）；leaf 行写下的那一拍是唯一的瞬时中间态。
- **分支图不许每帧读盘。** `graphCache` 就是这条的形状；新加任何会改行或改叶子的写口，都要顺手
  把它清掉。

## 后果

换来的：

- **袋的形状收敛成一个事实**：`entries`（链）+ `leafId` + `usage`。加一种新的行种类不再需要「再挂
  一只平行字段、再给端口加一条记录动词」——词表在 `types.ts`，写入走 `adoptEntry`，读取由投影决定。
- **端口的缝变深**：从「七个记录动词各返回一次完整重投影」变成「读一次行、写一行」。infra 不再
  持有任何会话语义；行、树与投影都是纯函数，可以在没有文件系统的地方驱动。
- **快照与每次投影不再扫全量行**：视图只走链，`indexSessionEntries` / `chainOf` 从热路径消失
  （纯函数仍保留，树操作要用）。
- **不落盘会话不再是特例**：曾经它是唯一的内存镜像（ADR-0037 记的那份），现在它和落盘会话共用
  同一只袋、同一条投影。
- **事件与快照的读法变直**：`sessionSnapshot` 读一次 `viewOf(session)` 用到底，不再关心袋上哪只
  字段是这份视图的那一格。
- **`branched` 的判据变准了。** 观测量从「袋里已有的孩子」变成「文件里已有的孩子」：袋陈旧时前者
  会漏报，后者不会。

背上的（逐条是代价，不是附带说明）：

- **每次 `open` 仍然是 O(文件)**：要找到叶子才知道取哪条链。省下的是**读之后**的每次投影与内存。
- **移叶 / 历史 / fork / 分支图各付一次全文件读。** 都是冷路径；分支图靠 `graphCache` 摊销，
  其余几处每命令一次。
- **`lastStamp` 的口径从「全文件」变成「链上」**：它只是 `nextStamp` 的下限，而所有时间戳都 ≤ 现在，
  链上的最大值已经够用。没有行为变化，但这一句要一直写在 `ledger.ts` 里，免得下一个人以为是 bug。
- **`generateId` 只对链上的 id 去重**：撞到链外 id 由端口在闸内改发（收据为准），行为不变。
- **跨进程并发写入失去 infra 的重读兜底。** 旧实现的 `appendMessage` 会在闸内重读文件，用**文件里
  记录的叶子**覆盖调用方给的 `parentId`；现在 `parentId` 由 domain 给（袋的 `leafId`），infra
  重读只为复核 **id** 与回答 `branched`。两个进程同时往同一会话追加时，第二份的父链接取它自己袋里
  的叶子，而不是文件里的最后一行。同一进程内的写入顺序不变（闸仍在），所以这只在跨进程并发写时
  可见——这个仓库的格式章程本来就不承诺那种情形（0035 决定 7 的前提也是同一句），但现在它从
  「未定义」退成了「以袋为准」。
- **`SessionEntryBase.type: string` 让 union 不可收窄。** 想按 kind 分支的地方必须用谓词，而谓词
  是七个小函数。这是为了让更年轻的构建写下的行原样穿过的代价：字面量 union 与开放骨架不可兼得。
- **两份收据只差语境。** 端口收据与追加收据同名同形，读者要知道「哪一份回答什么」（见决定 8）。
- **不落盘的会话移叶会丢掉被放弃的那一段**（见决定 9）。今天只有 smoke 构造这种会话，没有生产路径。

## 不可逆性与代价

回滚意味着把行词汇、树与投影整体搬回 infra，把七个记录动词与 `load` 的视图面装回去，把袋上的
五个平行字段挂回 `Session`，再把 `ContextManager` 的内存镜像与两处「同一只数组」断言恢复。机械但
面广，而且回滚之后那些字段之间的一致性仍然只能靠约定。

**永久的部分**：行是 domain 的词汇、「一个会话的视图是它的行的纯函数」、以及「落账只有一个写口
（`adoptEntry`）」。往会话里加一种事实，形状已经定了。

## 尚未决定

- **`forkFrom` 的未知 `entryId`。** 今天沿 `chainOf` 的既有回落：落到最后一条行，于是 fork 出
  「以文件末行结尾」的前缀，而不是报错。这是从 infra 时代继承下来的行为（`smoke-ledger-view`
  钉着它），与 `getBranchTip` / `branch` / `getHistoryPage` 的 `Entry <id> not found` 不是同一套
  口径。统一两种口径需要一次刻意的行为变更，不属于本次「行为零变化」的重构范围；本次只把这条
  事实写进代码注释与 ADR，不修。
- **tip 是否该算状态行。** `subtreeTipIn` 把 `leaf` 记录也算作 tip（`branch(id, true)` 可能写在一条
  `leaf` 记录上，多一跳、投影不变），而 `branchGraphOf` 用 `message` 标志过滤掉非消息孩子。两者
  各自自洽，但「tip = 工作线的尽头」这句话要按行读。已在 `branch.ts` 加注释，是否要收紧到「消息行」
  ——未定。

## 验证

- `npm run check` 四步**全 exit 0**：两次 `tsc`（五模块 + web）、token 审计
  （`137 defined, 111 referenced`）、分层守卫（`ok`——整族行类型随包门面进 R2 合法住址清单之外，
  守卫无违例）。
- 本次实跑九条 smoke，全部 exit 0：`smoke-ledger-view`（袋的链与文件里叶子的链逐行一致、`usage`
  与 `usageOf(全部行)` 相等、链尾不变量、袋里不持有非链行、分支图缓存与换链、移叶 / `resetLeaf` /
  fork / 历史分页的每一条既有断言）、`smoke-tools`（282 ok / 0 FAIL）、`smoke-session`、
  `smoke-sessions`（151 ok / 0 FAIL）、`smoke-instructions-nested`（含不落盘会话那条）、
  `smoke-branch`、`smoke-approval`、`smoke-resume`、`smoke-replay`。都不需要供应商密钥。
- **不变量换了说法，覆盖没变**：`smoke-ledger-view` 的 `checkBagIsReplay` 从「`viewOf(袋)` 与
  `viewOf(重放袋)` 逐字段比较」改成「袋的链 == 裸读文件算出的叶子链」+「`leafId` == 文件序重放出的
  叶子」+「`usage` == `usageOf(全部行)`」+「`leafId` == 链尾」——链与用量相等则视图（纯函数）逐字段
  相等，所以这条断言更强，而不是更弱。新增的三条见它的「袋只持链」一节。三个脚本里没有删任何断言。
- **行为零变化的证据**：盘上格式、版本、wire 帧与客户端一行不改；`smoke-sessions` / `smoke-branch` /
  `smoke-resume` 的既有断言原样通过（恢复遍、悬空调用与移叶最容易被袋的形状改动波及）。
- 既有红与改动前同色：`smoke-projection` 1 条（`a new root is named from the message it started
  with`——标题只在 `appendMessage` 首次派生时写，之后没有东西清它，与袋的形状无关）；
  `smoke-api` / `smoke-boot` / `smoke-stream` / `smoke-liveness` 需要 `npm run dev` 起的服务或另有
  既有问题，不在本刀验证面内。
