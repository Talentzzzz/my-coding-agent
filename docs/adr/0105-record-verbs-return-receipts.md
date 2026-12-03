# 0105：记录动词交回收据，施加在会话服务里就地完成

日期：2026-12-01 · 状态：**已撤回**（2026-12-02，被 [0106](0106-session-entries-back-into-domain.md) 取代）

> **已撤回（2026-12-02，被 [0106](0106-session-entries-back-into-domain.md) 取代）**：这条方向把施加
> 留在会话服务里、让端口只落一行，结果是一致性只能靠一条 smoke 断言钉住，而端口仍要为位置类问题
> 重读整份文件。0106 走另一条路——行回到 domain、袋回到行（再收窄成叶子链）——所以本篇整篇作废，
> 只留作失败方向的记录。

编号说明：`0104` 是落笔时的最高号，本篇取 `0105`，与相邻编号无取代关系。

部分取代 [0035](0035-ledger-sinks-below-port.md) 决定 2 的**写半**与 [0037](0037-context-split-from-session.md)
的**内存镜像**：

- **决定 2 的写半**（记录动词一律返回重投影后的视图，domain 用它整体替换袋）：反转——五个记录
  动词只落一行、交回 `{ id }`；视图的施加改由会话服务就地完成。
- **0037 的唯一内存镜像**（不落盘的会话由 `ContextManager` 自己施加）：退场——落盘与不落盘走同一
  段施加代码，区别只剩端口那一侧有没有文件可写。

没有被取代的：

- 0035 的**读半**（`load` 交回会话视图）、六种行、树与投影住 infra、`moveLeaf` / `branchGraph` /
  `loadHistoryPage` / `forkLedger` 照旧——位置与历史是行的属性，仍然只有 infra 答得出来。
- 0035 **决定 7 的前半**（不落盘的会话不走端口）与 2026-11-29 那次修订（不做任何读缓存）。
- [0037](0037-context-split-from-session.md) 的**决策半 / 施加半分离**：分离原样成立，施加半的住址
  从 infra 换到 domain 的会话服务。
- [0097](0097-message-carries-its-entry-id.md)（行地址骑在 `Message.id` 上）、
  [0098](0098-usage-folds-into-a-summary.md)（`UsageSummary`）、[0101](0101-nested-instructions-load-on-demand.md)
  （`instruction` 行）、[0103](0103-one-message-one-timestamp.md)（一条消息一个时间戳）——视图形状
  全部不变。
- [0008](0008-session-two-file-format.md) 的两文件格式、v6、id 即地址、`.json` 提交标记、配对残缺
  直接删、读路径不得写；[0023](0023-holds-into-session-manager-veto-delete.md) 的 hold 闸。
- wire 与客户端：零变化。

## 背景

0035 把「施加半」整个搬进 infra：`recordTrimmedArgs` / `recordClearedResults` / `recordCompaction`
读完文件、追加一行、再**把整份文件重放一遍**，把重投影后的视图交回 domain，domain 用
`adoptView` 整体替换袋上的六个字段。这样「施加只有一个家」——但代价是每记一次就付一次 O(文件) 的
重放，而且 domain 侧的模型是「袋是端口交回的视图的副本」：记录之后袋被换成一只新数组，窗口
（ADR-0081 说它就是袋的那一只）得由调用方重新指向。

真正的账在**状态行的施加只有三行**：截短一条 assistant 消息的参数、把一条 tool result 的正文换成
通知、把切口之前的一切折成一条摘要消息。这三件事都只读 `Message[]`，而 `Message` 上的行地址
（`Message.id`，ADR-0097）足以指名要改哪一条——施加根本不需要行。0037 那份「唯一内存镜像」已经
证明了这一点：它就是这么对不落盘的会话做的，而它与 infra 的投影必须逐字段一致，靠 smoke 钉着。

## 决定

1. **记录动词只落一行。** `recordCompaction` / `recordTrimmedArgs` / `recordClearedResults` /
   `recordUsage` / `recordInstructionLoaded` 的返回类型从 `SessionLedgerView` 收窄成 `{ id }`。
   infra 一侧删掉记录路径上的重投影（`recordStateJson` 不再 `readJsonIndex` 之后 `projectView`），
   一次记录从 O(文件) 回到 O(1) 追加。
2. **施加回到 domain，住 `session/apply.ts`。** 三个纯函数、只对 `Message[]` 作答、**就地改**：
   `applyTrimmedArgs` / `applyClearedResults` / `applyCompaction`。它们不认行、不触盘、不持状态。
3. **会话服务的三个记录动词：先落行、后改袋。**
   `recordTrimmedArgs` / `recordClearedResults` / `recordCompaction` 各由 `SessionManager` 拥有：
   有文件时先经端口写一行（拿到行 id），再把改动就地在 `session.messages` 上施加。顺序是刻意的
   ——写盘失败时袋什么都没动；写成功之后的施加是全函数，不会再失败。状态行的行 id 成为新的
   `leafId`（重放侧的口径），检查点行的行 id 成为 `checkpointRowId`。
4. **落盘与不落盘同一条路。** 没有端口可写时就跳过落行，施加照做——ADR-0037 那份内存镜像退场，
   `ContextManager` 里不再有 `trimMessageArgs` / `clearMessageResult` / `firstUserTextOf`。
5. **消息数组就是窗口那一只，就地改、不换。** `adoptView` 也从「重新赋值」改成 `splice` 换内容，
   所以袋的消息半与窗口的消息半始终是同一个数组对象；调用方不再需要重新指向。
6. **阶梯收一个记录回调。** `ContextRequest` 删 `absJsonl`、加 `record: LedgerRecorder`
   （`trim` / `clear` / `compact` 三个动作），由编排层用会话服务的三个方法拼出来；
   `ContextOutcome` 删 `view`，交回的 `messages` 就是请求带进来的那一只数组。
7. **时间点由调用方给。** `recordCompaction` 与 `recordInstructionLoaded` 的输入多收一个 `at`（ms）：
   摘要消息与指示消息的时间就是那一行的时间，两边同源才不会一开一重放就差一毫秒。
8. **两个派生量按重放的口径维护。** `lastStamp` 只按**消息行**抬升（检查点行与指示行是状态行，
   重放侧也不把它们算进去）；压缩之后 `loadedInstructions` 按留下来的指示条数重折（折掉的那一段
   里的指示跟着消失）。

## 后果

换来的：

- **一次记录不再重读整份文件。** 压缩 / 截短 / 清空都是低频动作，但每次曾经都付一次 O(文件)；
  现在只追加一行。
- **袋与窗口是同一只数组**，`context.messages = …` 这类重新指向没有存在的理由了。
- **内存镜像退场**：不落盘会话与落盘会话共用一段施加代码，少一份必须与投影对齐的实现。
- **`ContextManager` 变薄**：它只剩「决定改什么、量多大」，施加与记录都不在它身上。

背上的（逐条是代价，不是附带说明）：

- **施加有两个实现。** 写侧在 domain（就地改），读侧在 infra（重放时投影）。这是 0035 当年要避免
  的那件事，现在刻意接受：两边由 `smoke-ledger-view` 的「袋 == 重放」逐字段断言钉住（截短、清空、
  压缩、指示四种记录各对一次），一致性的担保从「只有一个家」换成「一条断言」。
- **旧引用会看到变更。** 就地改意味着任何在改动之前抓住 `session.messages` 的代码看到的是新内容
  ——想比前后必须自己拷贝（smoke 里已经这么改了一处）。
- **记录动词的失败语义是「写盘先、改袋后」**：写失败时袋不动，行也没写；不存在半截状态，但也不
  存在「袋先改、写盘失败」的回滚路径。
- **`adoptView` 只剩读路径**（`load` 与 `moveLeaf`）：位置变了，整条链跟着换，那不是消息级的施加。

## 不可逆性与代价

回滚意味着把三个施加函数搬回 infra、把记录动词的返回值改回视图、把 `record` 回调与 `at` 参数删掉、
再把 `ContextManager` 的内存镜像装回来。机械但面广；回滚之后「施加只有一个家」会恢复，但每记一次
就重放整份文件的账也一起回来。

**永久的部分**：记录动词的写面是「落一行、交点东西」，不是「交回一份视图」；消息的改动就地在
`Message[]` 上完成；阶梯不认识账本行的形状。

## 验证

- `npm run check` 四步全 exit 0（tsc 五模块 + web、token 审计 137 / 111、分层守卫 ok）。
- 九条 smoke 实跑全绿：`smoke-session`、`smoke-sessions`、`smoke-ledger-view`、`smoke-tools`、
  `smoke-approval`、`smoke-resume`、`smoke-replay`、`smoke-branch`、`smoke-instructions-nested`。
  其中 `smoke-ledger-view` 逐个记录种类断言「袋与重放逐字段一致」（截短 / 清空 / 压缩 / 懒加载
  指示），并新增一条「`prepare` 交回的就是袋那一只数组」。
- 行为零变化的证据：盘上格式、版本、wire 帧与客户端一行不改；`smoke-tools` 的
  `recordStateJson` 路径断言（检查点、截短、行时间跟消息体）全部原样通过。
