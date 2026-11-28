# 01 — 入口写起点、循环只收三槽（类型 + 入口 + 引擎）

Type: task
Status: done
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

## Result

### 改了什么

- `packages/domain/src/agent/types.ts`
  - `RunInput` 收成三槽：`sessionId` / `cwd` / `context: Omit<Context, "messages">`；删掉 `prompt` 槽。
  - 重写 `RunInput` 与 `RunStart` 上方文档：第三槽是请求窗口的**冻结半**（system + tools，整轮这一份）；
    `messages` 每轮由 `prepareRequest` 从账本重放，入口不再为它建副本，字段集合不得扩张；三个起点
    变体都由 `startRun` / `runFromStart` 消费，循环完全不认识起点（引用票 03 的
    `docs/adr/0080-runinput-frozen-half.md`）。
- `packages/domain/src/agent/agent.ts`
  - `startRun`：请求窗口只收两字段 `{ system, tools }`（类型 `Omit<Context, "messages">`），删掉
    `messages: [...session.messages]`；递给 `runFromStart` 的实参按票面为 7 样（`start`、展开后的起点
    消息、`input`、`session`、`sessionState`、`signal`、`emit`），未引入聚合对象。
  - `runFromStart`：恢复遍改扫账本视图 `session.messages`；挂起出口仍在所有写入之前；之后新增起点消息
    的写与回显——`appendMessageEntry(prompt)` → `message_start` → `message_end`（写失败原样走
    `publishFailure` + `throw new InputWriteError`）；删掉恢复遍之后的 `input.context.messages.push`。
  - `runLoop`：删掉 `prompt` 解构、`startPrompt`、`pendingMessageList` 的初值分支（改为 `[]`）、取走点
    里的对象身份比较与写盘 try/catch；窗口改为 `let context: Context = { ...input.context, messages: [] };`，
    取走点只剩回显两行 + `context.messages.push` + `newMessageList.push`。`newMessageList` 与那次 push
    的装饰性记账保留；`prepareRequest` 签名与身体未动。
  - 过期注释同步：类注释、`appendMessageEntry`、`startPromptedRun`、`runLoop`、`createAndPrompt` 的出生
    写入、`recordSelection` 的「文件在取走点之前不存在」、`startRun` 头部「随 RunInput 经 runFromStart
    交给循环」——统一改成「运行自己的那条在入口、循环之前写；排队消息仍在各自的取走点写」。
- 票 02 的 smoke 断言没有由本票提交：开工时 integration tip（`e63467e`）还没有票 02，先按票 02 的描述
  临时插入同一条断言看到红，然后改实现看到绿，最后 `git checkout -- scripts/smoke-session.ts` 撤回临时
  代码；收尾 merge 时票 02 已进 integration（`b839b78`），其真实断言在合并后的树上为绿。

### 红 → 绿（TDD）

红（integration tip `e63467e`，临时插入票 02 的断言）：

```text
  ok   the run announces agent_start before anything is written
  ok   the prompt is written before the loop starts, ahead of the echo it precedes
  FAIL the prompt entry lands before the first turn_start write=2 turn=1 ["agent_start","turn_start","entry_appended","message_start:user","message_end:user",…]
```

绿（实现之后；下面这段是 merge 票 02 之后的真实断言输出）：

```text
  ok   the run announces agent_start before anything is written
  ok   every persisted message entry was announced, in store order
  ok   the prompt is written before the loop starts, ahead of the echo it precedes
  ok   the prompt entry lands before the first turn_start
```

### 验证（`npm run check` 与逐条 smoke 的 exit 结论）

都在 worktree 根目录跑；merge 前后各跑一遍，结论相同。

- `npm run check`：**exit 0**（根 tsc + web tsc + token 审计 `137 defined, 111 referenced` + 分层守卫 `ok`）。
  纯类型收窄由此生效：还有读 `input.context.messages` 的地方会编译失败。
- `node scripts/smoke-session.ts`：**exit 0**（含票 02 的顺序断言绿；其余断言全绿）。
- `node scripts/smoke-approval-recovery.ts`：**exit 0**。
- `node scripts/smoke-approval-queue.ts`：**exit 0**。
- `node scripts/smoke-resume.ts`：**exit 0**。
- `node scripts/smoke-tools.ts`：**exit 0**。
- `node scripts/smoke-subscribe.ts`：**exit 0**。
- `node scripts/smoke-replay.ts`：**exit 0**。
- `node scripts/smoke-prompt-content.ts`：**exit 0**。
- 票前既有红（未修，已用 `git stash` 掉本票改动在 `e63467e` 上复跑确认同样存在，与本票无关）：
  - `smoke-projection`：exit 1，1 条（`a new root is named from the message it started with …`）。
  - `smoke-stream`：exit 1，3 条（`a cold read answers 405`、`an unknown session is a 404`（实得 405）、
    L263 的 `TypeError: Cannot read properties of undefined (reading 'messages')`）。

### Merge

`integration/runloop-input-shrink` 在本票开工期间从 `e63467e` 前进到 `b839b78`（票 02 已合入）；已
`git merge integration/runloop-input-shrink` 进本票分支，**无冲突**（merge commit `23efad2`），合并后
`npm run check` 与上面八条 smoke 全绿。未 merge 到 integration。

### 与 spec 的偏离 / 需要 reviewer 注意的点

1. **`agent_end.messages` 的内容少了一条**：起点消息以前经首轮 drain 被 `newMessageList.push`，因此出现在
   `runLoop` 发出的 `agent_end.messages` 里；现在循环不认识起点，`newMessageList` 从空数组起步，该数组不再
   包含运行自己的那条 user 消息。帧形状、成员类型与顺序语义都不变，窗口客户端不读这个成员（`state.ts`
   的 `agent_end` 只置 `streaming: false`），也没有 smoke 断言它。这是「循环不认识起点」的直接推论；若要
   保住这一条内容，只能把起点消息再递进循环（违反本票与 ADR-0080 的方向），故按票面删。
2. **票外顺手同步的过期注释**：`createAndPrompt` 的出生写入注释（原「由引擎在第一个取走点做」「文件在
   取走点之前不存在」）、`recordSelection` 的「文件在第一个取走点之前不存在」、`startRun` 头部「随
   `RunInput` 递给 `runLoop`」。它们与本票改的是同一批事实，留着就是错的；没有行为改动。
3. **`runLoop` 的窗口变量**按票面显式 `let context: Context = { ...input.context, messages: [] };`，保留
   了取走点与工具结果处的两次 `context.messages.push`（spec Out of Scope 第 1 条的装饰性记账），每轮都被
   `prepareRequest` 的返回值整体覆盖；`prepareRequest` 签名与身体一字未动。

