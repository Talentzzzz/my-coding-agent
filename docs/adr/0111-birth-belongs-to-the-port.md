# 0111：出生归端口——袋上不再有 `persist` / `fileCreated` / `settings`

日期：2026-12-02 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；相关 smoke 见「验证」）

> **2026-12-02 注记**：本篇「没有被取代的」里「袋 = 叶子链 + `leafId` + `usage`」的 `leafId` 那一格
> 已由 [0112](0112-leaf-is-the-chain-tail.md) 取代——叶子用 `leafIdOf(session)` 现算，分支图也不在
> 袋上；`newSession` 不再清叶子与分支图缓存（跟着链一起换）。出生归端口、字段平铺、`beginSession`
> 登记与复活守卫全部不变。

取代的：

- [0110](0110-session-address-belongs-to-the-implementation.md) 决定 2 的 `Session` 字段表：
  `persist` / `fileCreated` / `settings` 三格退场，袋上只剩快照的扁平值、链与用量。
- [0066](0066-prompt-written-at-first-drain.md) 决定 3 / 4 里以 `session.persist && !session.fileCreated`
  与 `session.fileCreated` 为判据的两处（失败出口与 `publishState`）：判据改成袋上的链有没有行。
- [0069](0069-run-settings-frozen-per-run.md) 决定 5 的「`recordSelection` 只在 `session.fileCreated`
  时调用」：它挪到本次运行第一次写入之后，无条件调用。
- [0100](0100-compaction-reuses-the-request-prefix.md) 之后 [0108](0108-two-field-context-and-persisted-system-message.md)
  的「老会话的 system prompt 只补进内存」判据：从「袋是否已诞生」改成「链上有没有行」——两头共同的
  可观察行为不变，例外是 `resetLeaf` 之后的新根现在也落一条 system 行（见「后果」）。

没有被取代的（读者不要顺手一起重开）：

- [0008](0008-session-two-file-format.md) 的两文件格式、`CURRENT_SESSION_VERSION = 6`、提交标记
  「诞生时最后写、删除时最先删」，以及**「没有对话就没有文件」**——它只是从袋上的状态机搬进了端口。
- [0023](0023-holds-into-session-manager-veto-delete.md) 的 hold 三条契约与**复活守卫**：删除完成后
  到达的陈旧写入仍然以 `UnknownSessionError` 拒绝，绝不把文件对造回来。
- [0106](0106-session-entries-back-into-domain.md) 的「袋 = 叶子链 + `leafId` + `usage`」与
  [0070](0070-resume-run-start-and-live-approvals.md) 的 `resumable` 展示缓存。
- [0108](0108-two-field-context-and-persisted-system-message.md) 的 system prompt 形状与「第一行 /
  窗口首条」的读法，[0109](0109-creation-time-belongs-to-the-file.md) 的「创建时刻是文件的事实」。

## 背景

`Session` 曾经是三层知识混在一起的地方：

1. **文件事实。** `persist` 说「这只袋要不要落盘」，`fileCreated` 说「盘上有没有它的文件」。它们让
   同一个袋能代表两种会话：真的会话，与 `inMemorySession()` 造出来的测试袋（永不落盘、没有文件、
   没有 id 可按）。生产里没有人用后者，`persist: false` 只出现在 smoke；而 `fileCreated` 的翻转驱动
   了四件事——`recordMeta` 要不要写快照、`appendMessage` 交不交端口、`branch` / `resetLeaf` 写不写
   leaf 行、`rowsOf` 读盘还是读袋。每一个「有没有文件」的分支都是 domain 在替存储做决定。
2. **盘↔内存的重组。** `settings` 把盘上四个扁平字段（`title` / `model` / `thinkingLevel` / `mode`）
   加一个推导量 `resumable` 收进一个嵌套对象，`sessionSettingOf` 与 `stateOf` 一进一出地翻译它。
   没有任何决定读这个嵌套形状——读者读的是 `session.settings.model` 这种路径，而盘上本来就是扁的。
3. **出生的状态机。** 客户端在第一条消息之前不需要会话，所以文件延迟创建是正确的产品行为；问题是
   「延迟到哪一拍」被记在了袋上（`fileCreated`），再由袋把它翻译成每次追加上的 `birth: boolean`。
   这是存储的机制，不是会话的值。

把三样一起收走的动机是一致的：**袋是纯数据，文件与出生是端口的实现。** 袋上每个字段都该是会话在
这一刻的值（快照的扁平字段 + 链 + 用量），每个写入都该直接交端口，由端口回答「落到哪、怎么落」。

## 决定

1. **`persist` 退场，`inMemorySession` 删除。** 会话只有一种：会落盘的。`Session` 不再声明要不要
   持久化——它总是交端口。`inMemorySession` 是唯一一个造出 `persist: false` 袋的工厂，它服务的
   smoke 那一条（`smoke-instructions-nested` 第 12 节「非持久会话行为一致」）随之删除：那条路没有
   生产读者，也没有第二个实现要保。
2. **`fileCreated` 退场，端口新增 `beginSession(id, record)`。** `SessionManager.createSession` 铸完
   袋就调它**登记**这个新 id：只记在实现的一张易失表里（`pendingBirths`），不触盘。文件仍然随第一条
   user / assistant / system 消息创建——出生闸、提交标记的顺序、半途夭折的清扫原样——只是判据从
   「调用方说自己没诞生过」变成「这个 id 登过记」。`appendEntry` 的 `request` 只剩 `{ record }`；
   收据 `SessionEntryReceipt` / `SessionAppendResult` 去掉 `created`（文件是不是这一拍诞生的，不是
   袋要知道的事）。
3. **未诞生的写入由登记回答。** `writeSnapshot(id, record)` 在配对缺席时：登记过就把这次写入存成
   登记值（不创建文件），没登记过就以 `UnknownSessionError` 拒绝（复活守卫）。`readSnapshot(id)` 在
   配对缺席时回答登记值——那正是诞生写入将会落下的内容。`appendEntry` 在配对缺席时：登记过且这一行
   是消息行就建对，登记过但不是消息行就把 `record` 存成登记值、文件不动，没登记过就拒绝。
4. **`settings` 退场，字段平铺。** `Session` 直接持有 `cwd` / `title?` / `model?` / `mode?` /
   `resumable`（与 `SessionRecord` 一一对应，`model` 仍是「行名 + wire id + level」那一个对象）；
   `sessionSettingOf` 改成逐字段搬运的 `sessionSelectionOf`，`stateOf` 直接读袋上的字段。
5. **编排层跟着收窄。** `startRun` 的 `recordSelection` 挪到第一次写入之后（出生会话的 `.json`
   此刻才存在），不再看 `fileCreated`；system prompt 落不落账的判据是**链上有没有行**
   （`session.entries.length === 0`，与 [0108](0108-two-field-context-and-persisted-system-message.md)
   的「老会话只补内存」同一意图）；运行结束的 `publishState` 无条件调用（没有行的会话在侧栏没有行可
   更新，增量对未知 id 是操作）；失败出口的判据同样换成链上有没有行。

6. **`newSession` 只清内容、保留 `cwd`，且不再是包面的公开动词。** 它清空 id、标题、模型、模式、
   `resumable`、链、叶子、用量与分支图缓存；`createSession` 在它之后补上出生要带的选择，再
   `beginSession`。顺手修正了此前 `createSession` 先种选择、`newSession` 再清空它们的顺序。它退出版
   面（`@my-agent/domain` 不再导出）是因为「重置一只袋」现在必须和端口的登记一起发生——只有
   `createSession` 能保证这两步都做。

## 后果

- **袋上再没有文件事实。** `grep` 不到 `session.persist` / `session.fileCreated`；没有 `onDisk(session)`
  这一层门，每个写入都有一条到端口的直线。`rowsOf` 永远读 `readEntries`——还没诞生的会话读到空行集，
  与它的空袋一致。
- **出生仍是延迟的，行为不变。** 客户端在第一条消息之前仍然什么也看不到；第一条消息仍然同时创建
  两个文件、先流后快照；出生之前做出的选择仍然随出生写出（现在存在端口的登记值里）。`smoke-sessions`
  的「未诞生的袋带着选择却没有文件可保护」「选择活过出生」两条原样通过。
- **复活守卫原样成立。** 删除完成后的陈旧袋既没有登记、盘上也没有配对，`appendEntry` 与
  `writeSnapshot` 都以 `UnknownSessionError` 拒绝——`smoke-sessions` 的两条晚到写入断言不变。
- **`resetLeaf` 之后的新根会落一条 system 行。** 之前这种会话重新分叉时 system prompt 只补进内存
  （`fileCreated` 为 true 走 `unshift` 分支）；现在它的链是空的，于是按「第一次运行」落账。投影本来
  就把第一条 system 行提到窗口最前，请求逐字节相同，差别只是盘上多一行、且新根从此有 system。
  这是 [0108](0108-two-field-context-and-persisted-system-message.md) 记过的代价被顺手补上，不是
  新机制。
- **代价一：一次「继续」在闸门上再次停驻时不再归一化选择。** `recordSelection` 挪到第一次写入之后，
  而纯 resume 又在恢复遍停驻的运行一个字都没写、也没发请求——它没有用到选择，快照留到下一次真正
  发出请求的运行再对齐；`recordSelection` 的「同一选择只读一次、零次写」不受影响。
- **代价二：登记表是易失的。** 进程重启后 `pendingBirths` 为空——没关系，重启后不存在「还没诞生」的
  会话：要么在盘上经 `load` 重放，要么随进程消失。代价是**未诞生就放弃的 id 会留在表里**（出生请求在
  第一次写入之前失败的那条路）：一条快照大小的记录，进程生命周期内累积；生产里出生前的校验都在
  `createSession` 之前做完，所以这条路的失败很少见。
- **代价三：跨 store 的袋更明显地不通用。** 登记在**创建它的那只实现**里；把袋交给另一只 store 的
  `SessionManager` 去写，和 0110 记过的一样是调用方的责任（生产只有一个 store）。
- **零线上变化。** 帧、快照、行、REST 形状、盘上格式与版本号都没动；`SessionRecord` 仍是盘上的扁平
  形状，`Session` 现在是它的内存镜像。

## 不可逆性与代价

- **回退要同时改五处**：端口（`beginSession`、`appendEntry` 的 request、收据的 `created`）、
  `Session` 的字段表、`SessionManager`（`onDisk` 与五个触盘动词）、`agent.ts` 的三处判据、
  `infra` 的登记表与出生闸；文档与 ADR 的字段表跟着改。盘上格式没动，所以回退**不需要迁移数据**。
- **失去 `inMemorySession`**：想在没有任何文件的情况下驱动一次会话（比如只为测投影）要另造一只
  store 或直接调纯函数。这是刻意的：袋不再有「不落盘」这个变体，纯数据的测试应该测纯函数。
- **未来若要让「不落盘」回来**：它应该是端口的一种实现（例如内存 store），而不是袋上的一格布尔值。
  这正是本篇的取舍：**持久化的选择归实现，不归数据类型。**

## 验证

`npm run check` 四步全 exit 0（两次 `tsc` + token 审计 + 分层守卫 `ok`）。退出 0 的 smoke：
`smoke-ledger-view` / `smoke-sessions` / `smoke-session` / `smoke-tools` / `smoke-instructions-nested` /
`smoke-session-settings` / `smoke-approval` / `smoke-approval-recovery` / `smoke-approval-queue` /
`smoke-resume` / `smoke-replay` / `smoke-prompt-content` / `smoke-settings` / `smoke-branch` /
`smoke-subscribe` / `smoke-mux` / `smoke-api`（临时 home + 真服务器，含出生、prompt、删除的时序用例）/
`smoke-boot`（`npm run smoke:boot`，临时 home）。两条既有红与改动前同色：`smoke-projection` 的
「a new root is named from the message it started with」（0106 / 0110 记过的那一条）与 `smoke-boot` 的
`/api/sessions/current` 405（0108 记过的那一条）。

落地时改掉的断言形状：

- `smoke-ledger-view` 的「首条消息让文件对诞生（收据 created）」改成读盘上的日志是否存在——收据不再
  报告诞生。
- `smoke-instructions-nested` 第 12 节（非持久会话）整节删除，`inMemorySession` 的 import 一并退场。
- `smoke-approval` / `smoke-approval-recovery` 里两处 `session.settings.cwd` 改成 `session.cwd`。
