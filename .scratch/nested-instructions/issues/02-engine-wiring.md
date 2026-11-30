# 02：引擎触发、快照过滤、客户端提示与端到端 smoke

Status: resolved
Blocked by: 01

名字以 01 号票的表格为准（已在集成分支上）。设计见 `../spec.md` 的「触发」「事件」「Testing Decisions」。

## 做什么

### 0. 先写测试

先写 `scripts/smoke-instructions-nested.ts`，让它红，再实现。真 `AgentFileStore`、临时目录当 cwd、
`createFakeTransport` 脚本化模型；装置照 `scripts/smoke-prompt-content.ts`（请求形状 + 快照断言）与
`scripts/smoke-tools.ts`（工具批执行与结果落账）。

### 1. `SessionManager.recordInstructionLoaded(session, { absPath, text })`

- `SessionManager.onDisk(session)` → `this.adoptView(session, this.agentRepository.recordInstructionLoaded(session.sessionFileAbsPath, record))`；
- 否则把合成消息推进袋：`{ role: "user", content: [{ type: "text", text }], timestamp: Date.now() }`（无 `id`）、
  `stamps` 同步推入、`loadedInstructions` 推入 `absPath`——不落盘、语义一致。`messages` 与 `stamps` 逐位对齐
  的纪律不能破。

### 2. 引擎 `agent.ts`

- `runLoop` 里 `turn_end` 派发之后、`if (suspended) break;` 之后、`drainTranscribed` 之前，调一次懒加载；
- 只认成功结果（`ToolResultMessage.isError === false`）的 `read` / `write` / `edit`；路径取原调用的
  `arguments.path`（在 assistant 消息 `content` 的 `toolCall` 块里按 `toolCallId` 配对），用
  `resolveToolPath(cwd, path)` 解析——与工具同一口径；
- `stopReason === "length"` 的 `failToolCalls` 那条路不触发；挂起/中止不触发（挂起已经 `break`）；
- 经 `this.instructionsManager.instructionsBelow(cwd, absPaths, session.loadedInstructions)` 拿条目（01 号票
  落地的第三个实参是 `readonly string[]`，不是 Set），逐条 `sessionManager.recordInstructionLoaded(session, entry)`，并
  `this.emitEvent(sessionId, { type: "instruction_loaded", path: entry.label })`；
- 写完把 `context.messages = session.messages` 重新指向袋里的数组（ADR-0081 的纪律：写行动词经 `adoptView`
  换掉了那只数组），并沿用 `prepareRequest` 的同一条断言；
- cwd 与会话 id 从账本/会话现读，与 `toolBatchOf` 同源；没有可加载的路径时一次端口调用都不发。

### 3. 快照与标题

- `sessionSnapshot`（约 agent.ts:3447）在截页之前按 `nestedInstructionOf` 滤掉懒加载消息——客户端快照的
  `messages` 里看不到它，标题派生也不受影响；
- `deriveTitle`（session-manager.ts 约 :1008）跳过 `nestedInstructionOf` 的消息。

### 4. 客户端一行提示

`packages/web/src/state.ts` 的 `applySessionEvent` 加 `case "instruction_loaded"`：
`appendNote(viewState.items, \`已加载 \\\`${agentSessionEvent.path}\\\`\`)`——复用现有 token，不进消息列表，
不影响快照。

### 5. `scripts/smoke-instructions-nested.ts` 的断言（逐条）

- 读子目录文件 → 下一条请求的 messages 里出现该目录的 reminder 块，且位置在对应 tool result 之后；
- 同一目录第二次读 → 账本行数不变、请求里不重复；
- 三层嵌套 → 一次带出多层，顺序由远及近；
- 读 `cwd` 自己那一层的文件 → 不新增；
- 读 `cwd` 之外的文件（绝对路径或 `..`）→ 不新增；
- 同一批里两个调用指向同一目录 → 只加载一次；
- `grep` / `glob` / `bash` → 不加载；
- 失败的工具调用（文件不存在）→ 不加载；
- 超大文件（> 40k 字符）→ 只有开头 + 指路那一句；
- 快照 `messages` 里看不到这条消息；`instruction_loaded` 事件发出且带相对路径；
- 压缩之后（脚本化一次压缩）→ 行离开视图，再碰同目录 → 新内容进来且只有一份；
- 分支回到不含该行的位置 → 那个目录重新算未加载；
- 非持久会话（不落盘）→ 行为一致。

### 6. 类型登记

新 smoke 需要时加进 `tsconfig.json` 的 `include`（照 `scripts/smoke-tools.ts` 的做法）。

## 不做

- 不动启动集、预算与压缩阶梯；不给 `bash` 加「算作读」；不加用户级位置；不改 `entry_appended` 的字面量。

## 验收

- `npm run check` 绿。
- `node scripts/smoke-instructions-nested.ts` 绿（上面每一条都有断言）。
- `node scripts/smoke-ledger-view.ts`、`smoke-tools`、`smoke-prompt-content`、`smoke-session`、`smoke-branch`、
  `smoke-replay`、`smoke-resume`、`smoke-frame`、`smoke-mux-client` 绿。
- 收尾合并集成分支 tip。

## Comments

### 2026-11-30 完成记录（实现票，分支 `ticket/02-engine-wiring`）

**做了什么**（只做「做什么」的六节；启动集、预算、压缩阶梯、`bash` 的读类命令与用户级位置一行未碰）：

- domain `session/session-manager.ts`：新增 `recordInstructionLoaded(session, { absPath, text })`。
  `onDisk` 走 `adoptView(session, agentRepository.recordInstructionLoaded(...))`；否则把
  `{ role: "user", content: [{ type: "text", text }], timestamp }`（无 `id`）推进 `messages`、
  `stamps` 同步推入、`lastStamp` 抬升、`loadedInstructions` 推入 `absPath`——不落盘，两数组逐位对齐。
  `deriveTitle` 跳过 `nestedInstructionOf` 的消息。
- domain `agent/agent.ts`：`runLoop` 在 `turn_end` 派发、`if (suspended) break;` 之后、
  `drainTranscribed` 之前调一次 `loadNestedInstructions(...)`；只认成功结果
  （`isError === false`）的 `read` / `write` / `edit`，路径取原调用 `arguments.path` 并
  `resolveToolPath(cwd, path)`；`cwd` 从账本现读（与 `toolBatchOf` 同源）；无可加载路径时一次端口
  调用都不发。逐条 `sessionManager.recordInstructionLoaded` 后发
  `instruction_loaded { path: label }`，写完 `context.messages = session.messages` 并保留与
  `prepareRequest` 逐字同形的「窗口必须是账本投影」断言。`sessionSnapshot` 在截页之前按
  `nestedInstructionOf` 滤掉懒加载消息。
- `packages/web/src/state.ts`：`applySessionEvent` 加 `case "instruction_loaded"`，`appendNote`
  一行 `已加载 \`<path>\``，不进消息列表、不动快照。
- `scripts/smoke-instructions-nested.ts`（新建，26 条 `check`）：真 `AgentFileStore`、临时目录当 cwd、
  `createFakeTransport` 脚本化模型；装置照 `smoke-prompt-content.ts`（真实运行 + 请求形状 + 快照）与
  `smoke-tools.ts`（工具批 + 压缩）。`tsconfig.json` 的 `include` 按 `smoke-tools.ts` 的做法登记。

**验收证据**（本 worktree，`node` v24.15.0；合并集成分支 tip 之后重跑）：

- `npm run check` → exit 0（tsc 五模块 + web、`tokens ok: 137 defined, 111 referenced`、`layering ok`）。
- `node scripts/smoke-instructions-nested.ts` → exit 0，`nested instructions ok`，26/26 ok。票面十三条
  逐条对应（每条先跑红再实现）：
  1. 「下一条请求里出现该目录链的两份 reminder」「位置紧跟触发它的 tool result（第一份在 result + 1）」
     「第一次请求里还没有懒加载块」；
  2. 「第二次读之后的一轮请求里仍然只有两份（没有重复）」「账本里仍然只有两行懒加载记录」；
  3. 「一次工具调用把三层都带进来，浅的在前、最后一份最具体」；
  4. 「读 cwd 自己的文件不触发懒加载（它属于启动集）」；
  5. 「绝对路径指向 cwd 之外时不加载」「用 .. 走出 cwd 后也不加载」；
  6. 「同一批两个调用指向同一目录，只落一行、请求里只有一份」，外加「write / edit 的成功结果也触发加载」；
  7. 「grep / glob / bash 都不触发懒加载」；
  8. 「工具失败（isError）不触发懒加载」；
  9. 「正文只送开头 40,000 字符，并附「剩下的用 read 取」那句」「落账的就是截断后的那一份」；
  10. 「快照 messages 里看不到这条懒加载消息」「instruction_loaded 事件发出且带相对路径（与启动集同一
      口径）」；
  11. 「脚本化的压缩确实发生（视图以摘要开头）」「压缩之后懒加载行离开视图、「已加载」为空」「再碰同
      目录：重读盘，新内容进来且只有一份」「旧行还留在文件里，活跃链上的是新的那两份」；
  12. 「分支之后活跃链上没有那条懒加载行，「已加载」为空」「再碰同目录时重新加载（旧分支上的行仍在文件
      里）」；
  13. 「非持久会话行为一致：一条无 id 的 user 消息进袋、stamps 逐位对齐、『已加载』跟着装」。
- 其余 smoke 全部 exit 0：`smoke-ledger-view`（`ledger view ok`）、`smoke-tools`（`all tool checks
  passed`）、`smoke-prompt-content`（`prompt content ok`）、`smoke-session`（`session ok`）、
  `smoke-branch`（`branch ok`）、`smoke-replay`（`replay ok`）、`smoke-resume`（`resume ok`）、
  `smoke-frame`（`frame ok`）、`smoke-mux-client`（`mux client ok`）。
- `git merge integration/nested-instructions --no-edit` → `Already up to date`（集成分支 tip 就是本分支
  的起点，没有冲突、没有 merge 提交）；合后重跑上面全部。`smoke-projection` 未跑：它在本分支基线就是
  红的，票面已注明与本次改动无关。

**偏差与留给 code review 的注意**：

1. **非持久会话的断言走服务动词，而不是一次真实运行。** 引擎的公开入口 `prompt(id)` 只能按 id 从盘上
   打开会话（`prompt` → `sessionManager.open`），没有把内存会话交给引擎的公开接缝；为一个断言补测试
   探针会扩大改动面。所以第 13 条直接驱动 `SessionManager.recordInstructionLoaded` 的不落盘分支，断言
   与引擎路径同一语义（合成消息无 `id`、`messages` / `stamps` 对齐、`loadedInstructions` 跟着装）。引擎
   侧对两种会话调的是同一个方法，差别只在该方法内部。
2. **压缩场景的夹具机制**：用一条 4k 窗口的模型行（`small`）让压缩真的越过触发线，`maybeCompact` 走
   脚本化摘要回答；压缩后再碰同目录那一跑切回 128k 行——切口保留的那条长 user 消息会让小窗口再次
   越线，把脚本化的工具回答当成摘要请求吃掉。这是夹具的时序，不是生产行为。
3. 引擎写完之后保留的「窗口必须是账本投影」断言与 `prepareRequest` 逐字同形；赋值就在上一行，所以它
   今天恒真——真正的对账点是下一次请求的 `prepareRequest`。按票面「沿用同一条断言」的字面保留。
4. `SessionManager.recordInstructionLoaded` 的不落盘分支顺带抬升 `lastStamp`（`adoptAppend` 的同一条
   纪律）；票面只点名 `messages` / `stamps` / `loadedInstructions`，这是为戳的单调性补的一行。
5. 合并时集成分支没有再前进（tip 仍是 `9bda362`），所以「合入 tip」没有产生合并提交；本地分支在
   `defe828` 之上再追加本票的完成记录提交。
