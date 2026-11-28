# 01 — 入口写起点、循环只收三槽（类型 + 入口 + 引擎）

Type: task
Status: open
Blocked-by: （无——这是图的根之一，与 02 并行）

## 目标（一句话）

`RunInput` 收成三槽（`sessionId` / `cwd` / `context: Omit<Context, "messages">`）；运行自己的那条用户消息的
**写盘与回显**从 `runLoop` 搬进 `runFromStart`；`startRun` 不再抄一份账本视图。行为变化只有线上顺序：
那条消息的 `entry_appended` / `message_start` / `message_end` 出现在第一个 `turn_start` **之前**。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/runloop-input-shrink/spec.md` —— 读 **Problem Statement / Solution /
  Implementation Decisions 全部 / Testing Decisions / Out of Scope / Further Notes 的「完成定义」**。
- 现状代码：
  - `packages/domain/src/agent/types.ts` L1063–1124（`RunStart` 文档、`RunInput` 四槽、`prompt` 槽）。
  - `packages/domain/src/agent/agent.ts`
    - L1397–1427：`startPromptedRun` / `startPromptedRunOn` 上方「由引擎在第一个取走点写」的注释。
    - L1488–1627：`startRun`（L1546–1555 的 `context` 三样、L1560–1575 递给 `runFromStart` 的实参）。
    - L1643–1683：`runFromStart`（恢复遍、挂起出口、`input.context.messages.push`）。
    - L1701–1848：`runLoop`（L1702 解构 `prompt`、L1734 `pendingMessageList` 初值、L1749–1766 取走点里的
      对象身份比较与写盘 try/catch、L1763 `context.messages.push`）。
    - L2385–2421：`prepareRequest`（**签名与身体都不动**，只确认它只读 `input.context.system` / `.tools`）。
    - L411–414、L188–191：`appendMessageEntry` 与类注释里「运行自己的 prompt 在取走点写」的说法。
- 先例 ADR：`docs/adr/0079-start-fenced-off-from-the-loop.md`（起点搬出循环）、
  `0078-runinput-carries-no-live-half.md`、`0076-run-bag-is-a-parameter.md`、`0071-runinput-four-slots.md`、
  `0066-prompt-written-at-first-drain.md`。
- 本票将要引用、由**票 03** 写的新 ADR：`docs/adr/0080-runinput-frozen-half.md`（文件名已定，可以直接引用）。

## 改动（逐条）

### 1. `types.ts`：三槽

- 删 `RunInput.prompt`；`context` 从 `Context` 改成 `Omit<Context, "messages">`。
- 字段名与读法不变（`input.context.system` / `input.context.tools`）。
- 重写 `RunInput` 的文档注释：三槽；第三槽是**请求窗口的冻结半**（system + tools，整轮这一份）；
  `messages` 不在入参里，它每轮由 `prepareRequest` 从账本重放；起点消息的写在入口（`runFromStart`）。
- `RunStart` 上方的文档（L1070–1072「交给 `runLoop` 的只剩那条要不要写的消息（`RunInput.prompt`）」）改成
  事实：三个变体都由 `startRun` 与 `runFromStart` 消费，循环完全不认识起点。
- **字段集合不得扩张**：`messages` 不许长回来，也不许换个名字（`startMessages` 之类）长回来。

### 2. `startRun`：不抄副本、不递 prompt 槽

- `const context: Context = { messages: [...session.messages], system, tools }` →
  两字段对象 `{ system: createSystemMessage(basePrompt), tools: [...toolFace.declared] }`，
  类型 `Omit<Context, "messages">`；`[...session.messages]` 这一行删除（spec：「入口不再建那份副本」）。
- 递给 `runFromStart` 的实参是 **7 样**：`start`、展开后的起点消息
  （`start.prompt === undefined ? undefined : (skills.prompt ?? start.prompt)`，逻辑原样保留）、`input`、
  `session`、`sessionState`、`signal`、`emit`。不要用聚合对象打包（spec Further Notes「参数个数的取舍」）。

### 3. `runFromStart`：起点消息的写者

顺序固定，**挂起出口在所有写入之前**：

1. 恢复遍扫**账本视图**：`danglingToolCallsOf(session.messages)`（不再读 `input.context.messages`——
   那个副本已经不存在）；恢复结果照旧 `recoveredMessages.push(...)`。
2. 恢复遍挂起 → `sessionState.suspended = true`、`agent_end`、return（一个字都不写，与今天同一出口）。
3. 起点消息非 `undefined` 时：`this.appendMessageEntry(session, prompt)` →
   `await emit({ type: "message_start", message: prompt })` → `await emit({ type: "message_end", message: prompt })`。
   写失败的处理原样搬：`this.publishFailure(session.sessionId, messageOf(error))` 后
   `throw new InputWriteError(error)`（`startRun` 的 catch 已认得它，不改）。
4. `return await this.runLoop(input, session)`，返回值仍是 `[...recoveredMessages, ...produced]`。

**注意**：删掉 `input.context.messages.push(message)`（L1669）。恢复出的 toolResult 已经在
`dispatchEvent` 的 `message_end` 里经 `appendMessageEntry` 写进账本，`session.messages` 已经有它们；
再 push 一份会让同一结果在窗口里出现两次——「账本视图是唯一来源」正是本票要兑现的等价性依据。

### 4. `runLoop`：只跑循环

- 删：`prompt` 解构、`startPrompt` 局部、`pendingMessageList` 的初值分支（改 `let pendingMessageList: Message[] = []`）、
  取走点里的 `message === startPrompt` 与那段写盘 try/catch。
- 留：取走点只剩四行——`message_start`、`message_end`、`context.messages.push(message)`、
  `newMessageList.push(message)`。
- 因为 `input.context` 没有 `messages` 了，循环自己的窗口变量要显式带一个空数组起来，
  例如 `let context: Context = { ...input.context, messages: [] };`，每轮被 `prepareRequest` 的返回值
  **整体覆盖**。这份 push 是 spec 明确「不动」的装饰性记账（Out of Scope 第 1 条）：它不改变请求，
  也不许因为「反正没用」而顺手删。
- 文档注释：删掉「循环不知道这次运行是怎么起步的：被提示的运行递入启动它的那条消息——编排层已持有它，
  引擎自己的回显绝不能被记录两遍，所以引擎在第一个取走点把它写进账本、再回显（ADR-0066）」整段，
  换成一句事实（循环不认识任何起点消息；它只认识队列与请求；起点消息由入口写、由入口回显）。
  仍保留「返回运行产出的消息」与「恢复遍的产物由 `runFromStart` 拼在前面」的说法。

### 5. 过期注释同步

L1397–1408（`startPromptedRun` 文档里的「由引擎在第一个取走点写进会话记录」「消息本身在第一个取走点
落盘（ADR-0066），202 不承诺它已在盘上」）、L411–414（`appendMessageEntry` 的「运行自己的 prompt 与排队
消息在各自的取走点」）、L188–191（类注释的「运行入口各自把入口备好的一次运行入参递给 `runLoop`」）
一起改成新事实：**运行自己的那条在入口、循环之前写；排队消息仍在各自的取走点写**。202 的措辞与
`InputWriteError` 的语义不变。

## 判据（DoD）

- `npm run check` 绿（两次 tsc + token 审计 + 分层守卫）。这是一次纯类型收窄的唯一机械断言：
  任何还在读 `input.context.messages` 的地方都会编译失败。
- `node scripts/smoke-session.ts` 绿；若票 02 已合进来，它的新断言「起点在第一个 `turn_start` 之前」
  必须绿。
- 回归全绿（在 worktree 里逐条跑）：
  `smoke-approval-recovery`、`smoke-approval-queue`、`smoke-resume`、`smoke-tools`、`smoke-subscribe`、
  `smoke-replay`、`smoke-prompt-content`。
- **票前既有的红**（不要修、也不要当成本票的红：`smoke-projection` 一条、`smoke-stream` 三条）。
- 行为除顺序外零变化：grant / deny / 孤儿三种结局不变；恢复遍挂起时一个字都不写；「继续」不写任何
  用户消息；写失败仍是同一个 `InputWriteError`、仍不合成 assistant 消息（因此不会留下以 assistant 开头
  的会话）；写失败时不再留下一个没有 `turn_end` 的孤立 `turn_start`（它现在发生在任何 `turn_start` 之前）。

## 不许做

- 不新增/删除线上事件成员，不改帧形状，不碰 `ServerFrame`、窗口客户端、桌面外壳。
- 不把 `runFromStart` 做成公开动词；不把恢复遍搬进 `startRun`；不动 `prepareRequest` 的账本重放与压缩阶梯。
- 不动 steer / followUp 的落盘规则（ADR-0002）。
- 不删 `newMessageList`、不删「往窗口 messages 里 push」的记账（另起一票）。
- 不为了少一个实参而引入聚合对象。

## 提交与合并

- 分支：`ticket/01-entry-writes-start`；worktree 由 lead 建好（见任务说明里的绝对路径），
  **开工前先确认 `git log --oneline -1` 能看到 `integration/runloop-input-shrink` 的 tip**，不是就 reset 上去。
- 先调 `tdd` skill；先让 spec 的断言红（可用票 02 的写法或临时代码），再改实现。
- 完成前把 `integration/runloop-input-shrink` 的 tip **merge 进本票分支**，解冲突后重跑 check + 上面那组 smoke。
- 然后：把本票 `Status:` 改成 `done`，追加 `## Result`（改了什么、check 与每条 smoke 的结论、任何偏离 spec
  的地方及理由），一起提交。不要 merge 到 integration（由 merger 做）。
