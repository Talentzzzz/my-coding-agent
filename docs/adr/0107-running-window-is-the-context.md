# 0107：运行中的窗口就是 Context，账本只记决策

日期：2026-12-02 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；九条 smoke 实跑全绿，逐条见
「验证」）

编号说明：`0106` 是落笔时的最高号，本篇取 `0107`。

取代 [0106](0106-session-entries-back-into-domain.md) 的：

- **决定 7**（编排层每个读取点现取视图；`prepareRequest` 每次请求开头
  `context.messages = viewOf(session).messages`，压缩之后再指向阶梯交回的那一份，并删掉两处「窗口与
  账本必须是同一只数组」的运行期断言）——反转：窗口在**每次运行开头折一次**（就是那次出生投影），
  之后只在窗口上就地改，`prepareRequest` 不再重取投影。

与 [0105](0105-record-verbs-return-receipts.md) 的关系（这一条要读清楚，它不是同一条路回头）：

- 0105 的目标和本篇一样——「施加只有一份实现」——但它把施加放在**记录动词**里（写侧在 domain、读侧
  仍在 infra 的投影里）。于是同一个改动有两份实现，一致性只能靠一条 smoke 断言钉住，而那条断言在
  没有异常、没有冲突的时候什么都不会说。0106 把投影整体搬回 domain 之后，那份「写侧」也随之消失
  ——读侧投影成了唯一的实现。
- 本篇**不是**把 0105 捡回来：施加下沉到**消息级**纯函数（`applyTrimmedArgs` / `applyClearedResult`），
  重放投影（`sessionViewOf`）与运行中窗口（`applyEntryToMessages`）**调的是同一批函数**。两份实现
  这件事从根上没有了，所以这次不需要、也不允许再回退成「写侧一份、读侧一份」。

没有被取代的（读者不要顺手一起重开）：

- [0008](0008-session-two-file-format.md) 的两文件格式、v6、id 即地址、`.json` 提交标记、配对残缺
  直接删、读路径不得写；[0023](0023-holds-into-session-manager-veto-delete.md) 的 hold 闸。
- [0106](0106-session-entries-back-into-domain.md) 的决定 1–6、8、9：行词汇住 domain、施加半一个家、
  袋 = 叶子链 + `leafId` + `usage`、端口只说 JSONL 与文件对机械、`ContextManager` 只决定记哪一行、
  两份收据的分工、落盘与不落盘同一条路。
- [0081](0081-context-is-the-run-window.md) 的「`Context` 就是运行窗口」、[0082](0082-runinput-retired-two-arguments.md) /
  [0084](0084-run-ledger-is-a-parameter.md) 的入参形状、[0085](0085-agent-end-carries-nothing.md) 的
  「`agent_end` 不带消息」。
- [0075](0075-session-state-has-no-id.md) / [0081](0081-context-is-the-run-window.md) 的「窗口不上
  `SessionState`」：窗口仍只经 `Context` 流动，`SessionState` 的形状一行不改。
- [0101](0101-nested-instructions-load-on-demand.md) 的 `instruction` 行与推导出的「已加载」、
  [0103](0103-one-message-one-timestamp.md) 的一条消息一个时间戳、[0097](0097-message-carries-its-entry-id.md)
  的行地址骑在 `Message.id` 上——视图形状全部原样。
- **wire、`SessionSnapshot` 与客户端**：零变化。`case` / `trigger` / `web` / `app` 一行不改。

## 背景

[0106](0106-session-entries-back-into-domain.md) 把投影搬回 domain 之后，`Context.messages` 是**派生物**：
`Agent.prepareRequest` 每次请求开头从账本重算一次（`context.messages = viewOf(session).messages`），压缩
之后再换一次。于是「模型这一轮看到什么」由账本投影决定，运行中的窗口只是它的一份副本，且每请求重算
一遍 O(链)。

每请求重算本身不贵（链长有限），真正的问题是它把**唯一性**放错了地方：窗口是副本，所以任何一处
「忘了重取」都只能靠又一次重取掩盖；而反过来，任何一次就地改都必须在下一请求被同一份投影覆盖，否则
就分叉。上一刀（0105）已经用一次撤回证明过这件事的代价——写入侧与读出侧各有一份施加，一致性靠一条
断言。

这一版换个方向：**运行中的窗口就是事实**，账本只记「模型这一轮看到什么」的那些决策（截短、清空、
折叠、追加、指示），重开 / resume / 快照仍按行重放。关键约束是「施加只有一个实现」：就地改与重放投影
必须调同一批函数，且这批函数下沉到**消息级**——一条消息怎么截短、怎么清空，只有一个答案。

## 决定

1. **施加下沉到消息级，只有一个实现。** `agent/session/ledger.ts` 新增两个导出：
   `applyTrimmedArgs(message)`（把命中的 `toolCall.arguments` 里超长字符串截短）与
   `applyClearedResult(message)`（把 toolResult 正文换成 `clearedToolResultText` 的通知）。
   `sessionViewOf` 的投影改用它们：先按 `contextEntriesFrom` 取切口之后的条目、`entryMessages` 转成
   消息，再按 `Message.id` 命中 `trimmedEntryIds` / `clearedEntryIds` 施加；行级的 `trimEntry` /
   `clearEntry` 删除。状态行（压缩摘要、懒加载指示）没有 `id`，天然不被这两步碰到。

2. **两个写点各自推进窗口，顺序永远是「先落账、后改窗口」。**
   - `Agent.appendMessageEntry(session, message, messages?)`：`finalizeToolResult`（可能返回新对象）→
     `appendMessage`（落账、盖 `message.id`、推进袋）→ 成功后把**被盖戳的那个对象** `push` 进窗口。
     写盘抛错时窗口不动（`InputWriteError` 语义不变）。
   - `SessionManager.adoptEntry(session, entry, messages?)`：落账成功后调
     `applyEntryToMessages(entry, messages)`（`ledger.ts` 导出）：`trim_tool_call_arg` → 命中消息调
     `applyTrimmedArgs`；`clear_tool_result` → `applyClearedResult`；`instruction` → 追加
     `entryMessages(entry)` 出的那条（无 `id`）；`compaction` 不在这里处理（见决定 4）；
     `leaf` / `usage` / 未知 kind → no-op。

3. **窗口的所有权与投递。** 窗口仍然只经 `Context` 流动，**不上 `SessionState`**。为了让唯一的落账
   出口够得着它：
   - `Agent.handleEvent` 加**可选**第四参 `messages?: Message[]`，`message_end` 且非 user 时传给
     `appendMessageEntry`；
   - `runLoop` 手里有 `context`，在那里造一次出口闭包 `outlet`，沿 `handleToolCalls` →
     `executeToolCalls` 往下传，替代现在直接递的 `this.handleEvent`（两个入口：`failToolCalls` 与
     `executeToolCalls`）。`ToolEventOutlet` 仍是三参类型（编排层现在也点名它，所以它从
     `tool/manager.ts` 的私有别名搬进 `types.ts` 的共享类型家），闭包天然满足；
   - 恢复遍（`recoverPendingToolCalls`）**继续递 `this.handleEvent`**：它排在窗口诞生之前，它写下的行
     由 `startRun` 那次投影带进窗口；
   - `drainTranscribed(queue, session, messages)` 收窗口，把压好的消息交给 `appendMessageEntry`；
   - 其余直接调 `handleEvent` 的地方（assistant 的 `message_end`、失败消息）把窗口传上。

4. **阶梯收窗口，折叠走一次重建。**
   - `ContextRequest`：`view: SessionLedgerView` → `messages: Message[]` + `leafId: string | null`；
     `trimEntryOf` / `clearEntryOf` / `compactionEntryOf` 改收 `leafId` 标量。
   - `ContextManager.prepare(contextRequest, record: (entry: SessionEntry) => void)`：
     截短 / 清空 `record(row)` 后就地施加并继续计量；折叠 `record(row)` 之后由**调用方**重建窗口。
   - `ContextOutcome` 删 `messages`（只剩 fact）。
   - `Agent.compactFor` 加一个 `messages: Message[]` 实参，`record` 回调做
     `adoptEntry(session, entry, messages)`，若 `entry.type === "compaction"` 再
     `messages.splice(0, messages.length, ...this.sessionManager.viewOf(session).messages)`——折叠是唯一
     换掉前缀的一步，它已经花了一次模型请求，多一次 O(链) 可以忽略；这样「切口」的定义仍然只有投影
     一份。
   - `Agent.compact`（`maybeCompact` 的测试入口）自己用 `viewOf` 造一只窗口传下去，返回值形状不变。

5. **`prepareRequest` 不再赋值。** 删掉开头那一次 `viewOf` 与压缩后的 `context.messages = messages`；
   `context.messages` 从 `startRun` 折出之后就是唯一那只数组。`startRun` 的那一次投影**保留**：它是
   窗口的诞生点，而且排在恢复遍之后、起点消息之前——起点消息由决定 2 的 `push` 进入窗口。

6. **数组只许就地改，不许替换。** `context.messages` 的引用在运行期间恒定（`push` / `splice`）。
   `streamAssistantResponse` 里对请求负载的 partial `push` / 下标替换**删除**：窗口由 `handleEvent` 的
   `message_end` 推进；请求发出之后不再往请求负载里写东西。

## 后果

换来的：

- **「模型这一轮看到什么」有了唯一的事实。** 一次运行只折一次窗口，之后每次落账都就地改它；不再有
  「这只数组应该是账本的投影」这种只能靠重取维持的约定。
- **施加真的只有一份。** 就地改与重放投影共用 `applyTrimmedArgs` / `applyClearedResult` /
  `entryMessages`，所以「同一个改动长什么样」只有一个答案——0105 那条失败方向被从根上关掉。
- **填充链变薄。** `prepareRequest` 不再读账本，只量开销、跑阶梯、拼请求。
- **流与窗口解耦。** 请求负载自发出之后不可变；流的中间态只活在 `sessionState.partial` 与事件里。

背上的（逐条是代价，不是附带说明）：

- **漏一处推进 = 模型静默丢内容。** 这是这一版唯一的真风险：没有异常、没有断言，只是下一轮的请求少了
  一条工具结果或一条指示。防线有三条：写点只有两个（决定 2 之后任何新代码都必须经它们）；步骤 05 的
  「端口收到的窗口 == 同一文件的重放投影」断言；以及「快照与窗口可能分叉，而快照看起来永远是对的」
  这条已知盲区（快照读投影，所以它不会报错）。
- **折叠那一步多一次重算**（O(链)，每压缩一次）。这是刻意换来的：切口的定义只有投影一份，不会出现
  「就地改的切口」与「重放的切口」两套。
- **窗口与请求负载是两只数组。** `streamAssistantResponse` 要同时收请求负载与窗口（两个实参）；早先
  「同一只数组」的巧合不能再用。
- **`nextStamp` / 快照 / 懒加载去重仍是 O(链)。** 它们读的是整份文件的事实（最大时间、整份用量、已加
  载清单），窗口里没有这些。这一版不碰它们。
- **事件出口多一个可选参数。** `handleEvent` 的第四参是给窗口的；工具服务那一侧的 `ToolEventOutlet`
  仍是三参，靠闭包补齐——两个形状不一致，读代码的人要记住「谁带窗口、谁不带」。

## 不可逆性与代价

回滚意味着把 `applyTrimmedArgs` / `applyClearedResult` 收回行级、把 `applyEntryToMessages` 删掉、
把 `adoptEntry` / `appendMessageEntry` 的窗口参数删掉、把 `ContextRequest` 换回视图、把
`prepareRequest` 的两处取值装回去、把 partial 的 push / 替换恢复。机械但面广，而且回滚之后「窗口是
副本、每请求重取」这条只能靠约定的口径会一并回来。

**永久的部分**：运行中的窗口是这次运行的事实；施加下沉到消息级、投影与就地改共用它；账本仍然是重开、
resume 与快照的唯一来源。

## 尚未决定

- **快照与窗口的分叉没有运行期防线。** 今天只靠 smoke 的「请求 == 重放投影」断言（步骤 05）与「写点
  只有两个」的纪律。一个可选做法是在 `prepareRequest` 里比对窗口与投影（只在
  `NODE_ENV !== "production"` 时开，代价是每请求一次 O(链)），本次没做。
- **`nextStamp` / 快照 / 懒加载去重仍是 O(链)。** 要抠另开一刀。

## 验证

- `npm run check` 四步全 exit 0（两次 `tsc` + token 审计 `137 defined, 111 referenced` + 分层守卫
  `ok`）。
- 九条 smoke 实跑全绿、exit 0：`smoke-ledger-view`（110 ok）、`smoke-tools`（290 ok）、
  `smoke-session`（295 ok）、`smoke-sessions`（151 ok）、`smoke-branch`（54 ok）、
  `smoke-approval`（128 ok）、`smoke-resume`（31 ok）、`smoke-replay`（26 ok）、
  `smoke-instructions-nested`（61 ok），0 FAIL。都不需要供应商密钥。
- **新增的不变量断言**（ADR-0107 的步骤 05）：
  - `smoke-tools` 新增 `exerciseRunWindow`：四条真实路径各跑一次运行，每个引擎请求发出时断言「请求携带
    的窗口段 == 同一会话文件此刻的重放投影，逐字段」，并断言这条路径真的走了对应的阶梯那一步（普通
    追问 / 截短 / 清空 / 压缩）——否则断言会退化成「普通追问」。
  - `smoke-instructions-nested` 的 `capture` 在每个请求上做同一条断言（33 次，覆盖懒加载指示行与分支）。
  - 反向验证：故意删掉 `applyEntryToMessages` 的 instruction 分支，`smoke-instructions-nested` 立刻
    26 条 FAIL（「窗口 == 重放投影」与「下一条请求里出现该目录链的两份 reminder」一起红）——断言不是
    空转。
- **行为零变化的证据**：盘上格式、版本、wire 帧与客户端一行不改；`smoke-session` 的流式断言、`smoke-approval`
  的恢复遍合成结果、`smoke-resume`、`smoke-replay` 的既有断言原样通过。
- `scripts/smoke-ledger-view.ts` 里直接驱动 `contextManager.prepare` 的那一段跟着改成传窗口数组，断言改
  成「窗口（就地施加之后）就是收养后重算的投影」。
