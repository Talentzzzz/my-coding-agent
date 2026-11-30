# 02：引擎触发、快照过滤、客户端提示与端到端 smoke

Status: ready-for-agent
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
