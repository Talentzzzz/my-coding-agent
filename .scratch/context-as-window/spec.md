# 计划：运行中的窗口就是 `Context`，账本只记决策

Status: ready-for-agent

## 这一版要解决的问题

现在 `Context.messages` 是**派生物**：每次请求开头 `prepareRequest` 从账本重算一次
（`context.messages = sessionManager.viewOf(session).messages`），压缩之后再换一次。于是「模型这一轮
看到什么」由账本投影决定，运行中的窗口只是它的一份副本，且每请求重算一遍。

换成**运行中窗口就是事实**：

```
现在：  账本(行) --每请求 viewOf--> context.messages --发请求-->
        （改的时候只写行，窗口不知道）

之后：  账本(行) --运行开头 viewOf 一次--> context.messages
        每次改：先写行，再就地改 context.messages
        每请求：直接发 context.messages（不再 viewOf）
        重开 / resume / 快照：账本(行) --重放投影--> messages
```

- `startRun` 折一次窗口（`viewOf`，每次运行一次）；
- 之后**只在窗口上就地改**：追加消息就 push，截短/清空就改那几条消息，折叠就换掉前缀；
- 每一次改动**同时**写成账本里的一行（trim / clear / compaction / 消息行，本来就有），所以重开、
  resume、快照仍然能按行重建出同一份；
- `prepareRequest` 不再重算，直接发 `context.messages`。

关键约束：**施加只有一个实现**。「就地改」和「重放」必须调同一批函数，否则模型看到的与重开看到的
会分叉——上一版（ADR-0105）就是因为施加写了两份而被撤回。这一版把施加下沉到消息级，两边共用。

## 起点：工作区现在的状态（执行前先确认）

- 工作区**未提交**：上一刀「`Session` 只持叶子链」（`.scratch/session-chain-only/`）已落地。
- `Session` = 叶子链 `entries` + `leafId` + 整份文件的 `usage`；`SessionManager.viewOf(session)` =
  `sessionViewOf(entries, usage)`，O(链)。
- `Agent.prepareRequest` 里有两处窗口赋值：请求开头重取（[agent.ts](../../packages/domain/src/agent/agent.ts)，
  搜 `context.messages = this.sessionManager.viewOf(session).messages`）与压缩之后
  `context.messages = messages`。
- `ContextManager.prepare(contextRequest, record)` 收 `contextRequest.view: SessionLedgerView`，
  `record(entry) => SessionLedgerView`，返回 `ContextOutcome.messages`。
- 消息行走的落账口是 `Agent.appendMessageEntry`（`finalizeToolResult` → `SessionManager.appendMessage`）；
  状态行走的是 `SessionManager.adoptEntry`。**这两个函数是账本仅有的两个写点。**
- 工具结果的消息行不是由 `agent.ts` 推的：`ToolManager` 通过递进来的事件出口 `handleEvent` 发
  `message_end`，由 `handleEvent` 调 `appendMessageEntry`。工具服务手里只有
  `(sessionState, session, event)` 三元组，**没有** `Context`。
- 流的 partial/final 现在被直接 push/replace 进 `requestContext.messages`（`streamAssistantResponse`），
  那只数组就是 `context.messages`。
- 起点消息（`start.prompt`）在 `prepareContext` 折出窗口**之后**才 `appendMessageEntry` 落账。
- 上一次的 `ContextManager.prepare` 调用点：`agent.ts` 的 `compactFor`、`scripts/smoke-ledger-view.ts`。

## 决定（照做，别再讨论）

1. **施加下沉到消息级，只有一个实现。** `agent/session/ledger.ts`：
   - 新增导出 `applyTrimmedArgs(message: Message): Message`（把命中的 `toolCall.arguments` 里超长字符串
     截短，规则与常量原样搬）与 `applyClearedResult(message: Message): Message`（把 toolResult 正文换成
     `clearedToolResultText` 的通知）。
   - `sessionViewOf` 的投影改用它们：先按现有 `contextEntriesFrom` 取切口之后的条目、`entryMessages`
     转成消息，再按 `Message.id` 命中 `trimmedEntryIds` / `clearedEntryIds` 施加。删掉行级的
     `trimEntry` / `clearEntry`。
   - 自定义行（压缩摘要、懒加载指示）没有 `id`，因此天然不被这两步碰到。
   - 这一步**零行为变化**：`smoke-ledger-view` 的截短/清空断言必须原样通过。

2. **两个写点各自推进窗口，顺序永远是「先落账、后改窗口」。**
   - `Agent.appendMessageEntry(session, message, messages?: Message[])`：`finalizeToolResult`（可能返回
     **新对象**）→ `appendMessage`（落账、盖 `message.id`、推进袋）→ 成功后把**被盖戳的那个对象**
     push 进 `messages`。写盘抛错时窗口不动（现有 `InputWriteError` 语义不变）。
   - `SessionManager.adoptEntry(session, entry, messages?: Message[])`：落账成功后调
     `applyEntryToMessages(entry, messages)`（`ledger.ts` 导出）：`trim_tool_call_arg` → 命中消息调
     `applyTrimmedArgs`；`clear_tool_result` → `applyClearedResult`；`instruction` → push
     `entryMessages(entry)` 出的那条（无 `id`）；`compaction` 不在这里处理（见决定 4）；
     `leaf` / `usage` / 未知 kind → no-op。

3. **窗口的所有权与投递。** 窗口仍然只经 `Context` 流动，**不上 `SessionState`**（ADR-0075 / 0081
   不动）。为了让唯一的落账出口够得着它：
   - `Agent.handleEvent` 加**可选**第四参 `messages?: Message[]`，`message_end` 且非 user 时传给
     `appendMessageEntry`；
   - `runLoop` 手里有 `context`，在那里造一次出口闭包
     `const outlet = (sessionState, session, event) => this.handleEvent(sessionState, session, event, context.messages)`，
     沿 `handleToolCalls` → `executeToolCalls` 往下传，替代现在直接递的 `this.handleEvent`（两个入口：
     `failToolCalls` 与 `executeToolCalls`）。`ToolEventOutlet` 仍是三参类型，闭包天然满足；
   - 恢复遍（`recoverPendingToolCalls`）**继续递 `this.handleEvent`**：它排在窗口诞生之前，它写下的行
     由 `startRun` 那次投影带进窗口，不需要 push；
   - `drainTranscribed(queue, session, messages)` 收窗口，把压好的消息交给 `appendMessageEntry`；
   - 其余直接调 `handleEvent` 的地方（assistant 的 `message_end`、失败消息）把窗口传上。

4. **阶梯收窗口，折叠走一次重建。**
   - `ContextRequest`：`view: SessionLedgerView` → `messages: Message[]` + `leafId: string | null`；
     `trimEntryOf` / `clearEntryOf` / `compactionEntryOf` 改收 `leafId` 标量。
   - `ContextManager.prepare(contextRequest, record: (entry: SessionEntry) => void)`：
     - 截短：`record(row)` → 调 `applyTrimmedArgs` 就地改命中消息 → 继续计量；
     - 清空：同上，用 `applyClearedResult`；
     - 折叠：`record(row)` → 由**调用方**重建窗口（见下）→ 继续计量。
   - `ContextOutcome` 删 `messages`（只剩 fact）。
   - `Agent.compactFor` 加一个 `messages: Message[]` 实参，`record` 回调做：`adoptEntry(session, entry,
     messages)`，若 `entry.type === "compaction"` 再
     `messages.splice(0, messages.length, ...this.sessionManager.viewOf(session).messages)`——折叠是唯一
     换掉前缀的一步，它已经花了一次模型请求，多一次 O(链) 可以忽略；这样「切口」的定义仍然只有投影一份。
   - `Agent.compact`（`maybeCompact` 的测试入口）自己用
     `this.sessionManager.viewOf(session).messages` 造一只窗口传下去，返回值形状不变。

5. **`prepareRequest` 不再赋值。** 删掉开头那一次 `viewOf` 与压缩后的
   `context.messages = messages`；`context.messages` 从 `startRun` 折出之后就是唯一那只数组。
   `startRun` 的那一次投影**保留**：它是窗口的诞生点，而且排在恢复遍之后、起点消息之前——起点消息
   由决定 2 的 push 进入窗口。

6. **数组只许就地改，不许替换。** `context.messages` 的引用在运行期间恒定（`push` / `splice`）。
   现在 `streamAssistantResponse` 里对 `requestContext.messages` 的 partial push/replace
   （`requestContext = { messages: context.messages, tools }` 那一处之后）**删除**：窗口由
   `handleEvent` 的 `message_end` 推进；请求发出之后不再往请求负载里写东西。

7. **仍然走投影的（不为它们改）。** `nextStamp`、`sessionSnapshot` / `projectionOf`、运行开头的
   恢复遍、运行结束的 `resumableOf`、懒加载去重（`loadedInstructions`）继续 `viewOf`。它们是 O(链)
   的冷读，而且快照正好当断言用：**快照给出的消息必须与窗口一致**。

## 不做

- 不动盘上格式、版本、wire 帧、客户端、`SessionState` 的形状。
- 不做「窗口与账本双写」的第二种表示：账本只有两个写点，别的地方不许直接写行。
- 不给 `Context` 增加可序列化状态、不把窗口缓存成第二份数组。
- 不做跨进程并发写（格式章程本来就不承诺）。
- 不动 `Session` 的形状（上一刀刚定）。

## 步骤

### 01 施加下沉到消息级（零行为变化）

- `ledger.ts`：导出 `applyTrimmedArgs` / `applyClearedResult`，投影改用它、删掉行级 `trimEntry` /
  `clearEntry`。
- 验收：`node scripts/smoke-ledger-view.ts` 全绿（截短/清空/压缩/切口/指示每一段），`npm run check`。

### 02 状态行推进窗口

- `ledger.ts`：导出 `applyEntryToMessages(entry, messages)`（决定 2 的三类 + instruction 的 push）。
- `SessionManager.adoptEntry` 收可选 `messages` 并调用它；`recordInstructionLoaded` 也跟着收一个可选
  `messages` 并原样转交给 `adoptEntry`（它的调用点在 `Agent.loadNestedInstructions`，那里有 `context`）。
- 验收：`smoke-tools` / `smoke-instructions-nested` 全绿（此时还没有调用方传窗口，行为不变）。

### 03 消息行推进窗口 + 出口闭包

- `appendMessageEntry` 加 `messages?` 并 push 被盖戳的对象；`handleEvent` 加第四参；
  `ToolManager` 的出口改成闭包；`drainTranscribed` 收窗口；删掉 `streamAssistantResponse` 里的
  partial push/replace；`startRun` 的起点消息传窗口。
- 验收：`smoke-tools`（工具结果落账与快照）、`smoke-approval`（恢复遍合成的结果）、`smoke-resume`、
  `smoke-session` 全绿。

### 04 阶梯与填充改造

- `ContextRequest` / `ContextOutcome` 改形状；`ContextManager.prepare` 就地施加；`compactFor` 与
  `compact` 传窗口；`prepareRequest` 删两处赋值。
- `scripts/smoke-ledger-view.ts` 里直接驱动 `contextManager.prepare` 的那一段跟着改成传窗口数组。
- 验收：九条 smoke 全绿（这一条最容易被压缩路径波及）。

### 05 不变量断言（smoke）

- 断言：**端口收到的 `messages` == `fillSession(同一文件).viewOf().messages`**（逐字段）。
- 两个现成的抓取点，都在真实运行里：
  - `scripts/smoke-instructions-nested.ts` 的 `sentContexts`（每个请求一条，已经覆盖「懒加载指示行」
    与分支）；
  - `scripts/smoke-tools.ts` 的 `createFakeModelPort().requests[].messages`（canned 端口记完整数组，
    覆盖截短 / 清空 / 压缩）。
- 至少覆盖四条路径：普通追问之后、截短之后、清空之后、压缩之后的一次请求。
- 为什么从请求这里断言：窗口不在 live 半上，外部拿不到它；模型收到的那一份就是窗口。
- 验收：上述断言全绿。

### 06 文档与 ADR

- 新开 `docs/adr/0107-<slug>.md`（编号取当前最高号 + 1，标题形如「运行中的窗口就是 Context，账本只
  记决策」）：决定 1–6、后果、代价、验证；明确写「取代 [0106](adr/0106-session-entries-back-into-domain.md)
  的决定 7（每请求重取窗口）」，并写清与 [0105](adr/0105-record-verbs-return-receipts.md) 的区别
  ——**同一个失败模式被「施加只有一份实现」解决了**，所以这次不回退到两份施加。
- `docs/adr/0106-*.md` 顶部挂日期注记指向 0107。
- `docs/adr/README.md` 加一行。
- `CONTEXT.md` 的 **context** 词条、`docs/architecture.md` 的「会话树 / 请求填充」两处：把「窗口是
  账本此刻的投影、每请求重取」改成「运行中窗口是事实、就地改且每一改都落一行；冷读与快照仍按行重放」。
- `packages/domain/src/agent/types.ts` 的 `Context` / `ContextRequest` / `ContextOutcome` 注释同上。
- `.scratch/session-chain-only/spec.md` 里「循环的接口（`Context`）一行不改」一句加注记：已被本篇取代
  （只改这一句，不重写那一篇）。

### 07 收尾

- `npm run check` 四步 + 九条 smoke 各跑一次，结果写进 0107 的「验证」。
- `git diff --stat` 自查：不接受 `packages/web`、`desktop`、`trigger`、`app`、盘上格式或 wire 的改动。

## 验证清单（都不需要供应商密钥）

```bash
npm run check
node scripts/smoke-ledger-view.ts
node scripts/smoke-tools.ts
node scripts/smoke-session.ts
node scripts/smoke-sessions.ts
node scripts/smoke-branch.ts
node scripts/smoke-approval.ts
node scripts/smoke-resume.ts
node scripts/smoke-replay.ts
node scripts/smoke-instructions-nested.ts
```

## 风险与已知取舍

- **漏一处推进 = 模型静默丢内容。** 这是这一版唯一的真风险：没有异常、没有断言，只是下一轮的请求少了
  一条工具结果或一条指示。防线有三条：写点只有两个（步骤 02/03 之后任何新代码都必须经它们）；步骤 05
  的「请求 == 重放投影」断言；以及一个可选的开发期断言（在 `prepareRequest` 里比对窗口与投影，只在
  `NODE_ENV !== "production"` 时开，代价是每请求一次 O(链)——想省就只放在 smoke 里）。
- **折叠那一步多一次重算**（O(链)，每压缩一次）。这是刻意换来的：切口的定义只有投影一份，不会出现
  「就地改的切口」与「重放的切口」两套。
- **`nextStamp` / 快照 / 懒加载去重仍是 O(链)**：它们读的是整份文件的事实（最大时间、整份用量、
  已加载清单），窗口里没有这些。这一版不碰它们；要抠另开一刀。
- **请求负载在发出后不可变**：删掉 partial push 之后，`context.messages` 只在 `message_end` 之后长，
  流的中间态只活在 `sessionState.partial` 与事件里。`smoke-session` 的流式断言会先发现这一点。
- **快照与窗口可能分叉，而且快照看起来永远是对的**（它读投影）。所以分叉只能靠步骤 05 抓——这也是
  为什么那条断言必须覆盖截短/清空/压缩三条路径，而不只覆盖普通追问。
