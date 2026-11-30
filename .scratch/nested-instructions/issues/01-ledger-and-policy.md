# 01：账本第七种行、视图字段、两个端口动词与懒加载策略

Status: resolved

设计见 `../spec.md`（「边界」「加载什么」「账本：第七种行」「「已加载」是推导量」「端口与服务的形状」「预算」）。
本票只做**存储脊 + domain 策略**；引擎触发、快照过滤、客户端提示与端到端 smoke 归 02 号票。

## 既定名字（02 号票按同一批名字消费，不要改）

| 住哪 | 名字 |
| --- | --- |
| domain `agent/types.ts` | `NESTED_INSTRUCTIONS_TITLE = "# Loaded project instructions"` |
| | `nestedInstructionOf(message: Message): boolean` |
| | `NestedInstruction { absPath: string; text: string; label: string }` |
| | `SessionLedgerView.loadedInstructions: string[]`、`Session.loadedInstructions: string[]` |
| | `AgentSessionEvent` 新成员 `{ type: "instruction_loaded"; path: string }` |
| domain `agent/agent-repository.ts`（端口） | `collectBelow(cwd, absDirectory): Promise<ProjectInstructionFile[]>`、`recordInstructionLoaded(absJsonl, { absPath, text }): SessionLedgerView` |
| domain `instructions/manager.ts` | `instructionsBelow(cwd, absPaths, loaded): Promise<NestedInstruction[]>` |
| infra `types.ts` | `InstructionJson { type: "instruction"; absPath: string; text: string }` |

## 做什么

### 1. domain `agent/types.ts`

- 在 `compactionSummaryOf`（约 :609）旁边加共享内核：`NESTED_INSTRUCTIONS_TITLE` 与 `nestedInstructionOf(message)`：
  - 谓词：`role === "user"`、`id === undefined`、正文（`content` 的首个 text block）以 `<system-reminder>` 开头、
    且含 `\n${NESTED_INSTRUCTIONS_TITLE}\n`。与压缩摘要消息必须互斥（标题不同）。
  - 注释说清读侧/写侧：写侧在 `instructions/manager.ts`，两处共用这一个常量——与 `compactionSummaryOf`
    同址同形（读者靠标签识别投影，不靠 role）。
- `NestedInstruction`（导出）：`absPath` 绝对路径（去重键）、`text` 已带外框的正文（落账原样）、`label`
  显示用相对路径（相对 cwd、正斜杠，与启动集 `labelOf` 同一口径）。
- `SessionLedgerView`（约 :706）加 `loadedInstructions: string[]`（必需）：活跃链上、压缩切口之后、链序排列
  的 `absPath`。
- `Session`（约 :1854）加 `loadedInstructions: string[]`，注释同口径。
- `AgentSessionEvent`（约 :913）加成员 `{ type: "instruction_loaded"; path: string }`，`path` 是显示用相对路径。

### 2. domain `agent/agent-repository.ts`（端口）

两个动词，注释按本文件既有密度写（语义、边界、为什么归端口）：

- `collectBelow(cwd: string, absDirectory: string): Promise<ProjectInstructionFile[]>`：`cwd` 之下、`absDirectory`
  自己及以上每一层（走到 `cwd` 为止、**不含** `cwd`）命中的 `PROJECT_INSTRUCTION_FILES`；顺序由浅到深（由远及近）；
  `absDirectory` 等于 `cwd`、在 `cwd` 之外、或不是目录时回答空表；单文件大小上限与 `collect` 同源。
- `recordInstructionLoaded(absJsonl, record: { absPath: string; text: string }): SessionLedgerView`：写一行懒加载
  记录（第七种），返回重投影后的视图。

### 3. domain `instructions/manager.ts`

`instructionsBelow(cwd, absPaths, loaded)`：只做策略、不碰盘。

- 对每个被碰文件的目录调 `collectBelow`；合并后按 `absPath` 去重（同一次调用内也去重）；
- 过滤掉 `loaded` 里的；
- 按目录深度升序排（浅的前，最后一份最具体）；
- 每份套外框，与 `section()` 同形但一次只装一份：`REMINDER_OPEN`、`As you answer the user's questions, you can
  use the following context:`、`NESTED_INSTRUCTIONS_TITLE`、`The user's project ships these instructions. Follow
  them.`、空行、`### <label>` 加正文、`REMINDER_CLOSE`；
- 单份超 `MAX_NESTED_INSTRUCTION_CHARS = 40_000` 字符：只送开头 40k，接一句英文指路（含该文件绝对路径，
  让模型用 `read` 取余下正文）——无声截断不行；
- 交回 `NestedInstruction[]`，顺序即落账顺序；空表即什么都不做。

不新写第二份标签或折段函数：`labelOf` 复用。

### 4. domain `session/`、`index.ts`

- `SessionManager.adoptView` 收 `loadedInstructions`（`session.loadedInstructions = sessionLedgerView.loadedInstructions`）。
- 所有构造 `Session` 字面量的地方补 `loadedInstructions: []`（`fillSession` 等，编译器会点名）。
- `packages/domain/src/index.ts` 按现有导出节导出新名字。

### 5. infra

- `types.ts`：`InstructionJson` 加进 `SessionJson` union（注释按「第七种」写）。
- `agent-repository.ts`：
  - 谓词 `isInstructionJson`；
  - `jsonToMessages`：instruction 行投影成一条 `role: "user"`、单个 text block（`text` 原样）的消息，**不带
    `id`**（与压缩摘要同一先例：它是状态的投影），`timestamp` 取行的时间；
  - `projectView`：`loadedInstructions` 取 `projectedJsons(chain)` 里 instruction 行的 `absPath`（链序）；
    `firstUserText` 的循环跳过 `nestedInstructionOf` 的消息；
  - `collectBelow`：用 `resolvePath` 与 `relative` 判「严格在 cwd 之下、且是 absDirectory 自己或它的祖先」，
    Windows 大小写按文件里 `absPathKey` 的口径处理；逐目录按 `PROJECT_INSTRUCTION_FILES` 找，跳过读不出、
    超上限（`MAX_PROJECT_INSTRUCTION_BYTES`）、空白的文件；
  - `recordInstructionLoaded`：复用 `recordStateJson` 写 `InstructionJson`（leaf 推进到该行，与既有状态行同形）。
- `scripts/smoke-ledger-view.ts`：加次接缝断言（见验收）。

## 不做

- 不碰 `agent.ts`、`SessionManager.recordInstructionLoaded`、`packages/web`——02 号票做。
- 不改 `collect(cwd)` 的语义、`PROJECT_INSTRUCTION_FILES` 清单、32k 预算、压缩/截短/清空判定。

## 验收

- `npm run check` 绿。
- `node scripts/smoke-ledger-view.ts` 绿，含新增：
  1. `recordInstructionLoaded` 之后 `view.messages` 里那条消息 `role === "user"`、`id === undefined`、正文逐字等于
     传入的 `text`，位置紧跟触发它的 tool result 之后；
  2. 视图 `loadedInstructions` 含该 `absPath`；重新 `load()` 之后同样含（推导量，不是持久字段）；
  3. `adoptView` 之后袋的 `loadedInstructions` 与 `messages` 一致；
  4. 压缩把该行切掉之后：视图里没有那条消息、`loadedInstructions` 为空；
  5. `nestedInstructionOf` 对压缩摘要消息回答 false。
- `node scripts/smoke-tools.ts`、`node scripts/smoke-session.ts`、`node scripts/smoke-prompt-content.ts` 绿。
- 收尾把集成分支 tip 合进自己的分支，让 02 号票从绿色起点开工。

## Comments

### 2026-11-30 完成记录（实现票，分支 `ticket/01-ledger-and-policy`）

**做了什么**（只做「做什么」的五节，`agent.ts` / `SessionManager.recordInstructionLoaded` / `packages/web`
一行未碰）：

- domain `agent/types.ts`：`NESTED_INSTRUCTIONS_TITLE` 与 `nestedInstructionOf`（`role === "user"`、无
  `id`、正文以 `<system-reminder>` 开头、含 `\n${TITLE}\n`；与压缩摘要按标题互斥），住
  `compactionSummaryOf` 旁边；`NestedInstruction { absPath, text, label }`；
  `SessionLedgerView.loadedInstructions: string[]`（必需）与 `Session.loadedInstructions`；
  `AgentSessionEvent` 新成员 `{ type: "instruction_loaded"; path: string }`。
- domain `agent/agent-repository.ts`：端口加 `collectBelow(cwd, absDirectory)` 与
  `recordInstructionLoaded(absJsonl, { absPath, text })`，注释按本文件密度写清边界、顺序与为什么归端口。
- domain `instructions/manager.ts`：`instructionsBelow(cwd, absPaths, loaded)` 只做策略（合并且按
  `absPath` 去重、滤掉已加载、按目录深度升序、逐份套外框并复用 `labelOf`）、
  `MAX_NESTED_INSTRUCTION_CHARS = 40_000` 单份截断 + 一句指向绝对路径的英文指路；私有 `nestedSection`
  与 `section` 同外框、同两句说明，只换标题。`instructions/index.ts` 与包 `index.ts` 导出新名字。
- domain `session/session-manager.ts`：`adoptView` 收 `loadedInstructions`，`fillSession` /
  `inMemorySession` / `createSession` 三处袋字面量补 `loadedInstructions: []`，`newSession` 重置它。
- infra `types.ts`：第七种行 `InstructionJson` 进 `SessionJson` 联合，文件头与骨架注释的「六种」改
  「七种」。
- infra `agent-repository.ts`：`isInstructionJson`；`jsonToMessages` 把 instruction 行投影成
  `role: "user"`、单个 text block、**无 `id`** 的消息（`timestamp` 取行的时间）；
  `projectView` 的 `loadedInstructions` 取 `projectedJsons(chain)` 里 instruction 行的 `absPath`
  （链序、切口之后），`firstUserText` 循环跳过 `nestedInstructionOf`；
  `collectBelow` 用 `relative` 判「严格在 `cwd` 之下」+ `absPathKey` 比较走到 `cwd` 止（不含），
  逐目录按 `PROJECT_INSTRUCTION_FILES` 取、同 `collect` 的上限与空白/读不出跳过；
  `recordInstructionLoaded` 复用 `recordStateJson`（leaf 推进到该行）。
- `scripts/smoke-ledger-view.ts`：加「懒加载行的投影与『已加载』推导」一节（8 条断言，含票面 1–5），
  `checkViewAligned` 顺带对齐 `loadedInstructions`。

**验收证据**（都在本 worktree 里跑，`node` v24.15.0）：

- `npm run check` → exit 0（tsc 五模块 + web、`tokens ok: 137 defined, 111 referenced`、
  `layering ok`）。
- `node scripts/smoke-ledger-view.ts` → exit 0，`ledger view ok`；票面五条逐条对应：
  1. 「记录之后视图里多了一条紧跟 tool result 的 user 消息」「投影形状：role user、没有行 id、正文原样」
     两条（位置断言用 `findIndex === resultIndex + 1`，正文用整串相等）；
  2. 「视图的 loadedInstructions 含该文件」「重新 load 之后 loadedInstructions 仍然含它（推导量，不是
     持久字段）」两条；
  3. 「adoptView 之后袋的 loadedInstructions 与 messages 一致」+ `checkViewAligned` 的
     `loadedInstructions` 逐字段对齐；
  4. 「压缩切掉懒加载行之后，视图里没有那条消息了」「切口之后 loadedInstructions 为空」两条；
  5. 「nestedInstructionOf 对压缩摘要消息回答 false」（同时另有「懒加载谓词认得这条消息」正向一条）。
- `node scripts/smoke-tools.ts` → exit 0（`all tool checks passed`）；`node scripts/smoke-session.ts` →
  exit 0（`session ok`）；`node scripts/smoke-prompt-content.ts` → exit 0（`prompt content ok`）。
- 集成分支 tip（`a4aea25`，含 03 号票的 ADR 0101 与文档）已 `git merge --no-edit` 进本分支，重跑
  `npm run check` 与 `node scripts/smoke-ledger-view.ts` 均绿。

**偏差与留给 02 号票的注意**：

1. **ADR 号是 0101，不是 spec 里的「拟 0100」。** 集成分支上 03 号票先落地，定号 0101；本分支合并后把
   代码注释里的 `ADR-0100` 全改为 `ADR-0101`（单独一个提交）。02 写新注释时用 0101。
2. `collectBelow` 多一条防御：`absDirectory` 不是目录时回答空表（票面「或不是目录时回答空表」的落地）——
   多一次 `stat`，对正常路径（文件所在目录）无行为影响。
3. 去重键在 domain 侧按 `process.platform === "win32"` 折叠大小写（与 infra 的 `absPathKey` 同口径），
   票面只说「按 `absPath` 去重」；这样 Windows 上 `C:\Foo` 与 `c:\foo` 不会被当成两份。
4. `MAX_NESTED_INSTRUCTION_CHARS` 与截断指路句**没有从包门面导出**（名字表里没有它们）；02 的
   `smoke-instructions-nested` 若要在夹具里断言「只有开头 + 指路那一句」，按 40,000 与
   `[... truncated: use the read tool to read the rest of <absPath>]` 的字面断言，或把常量加进导出面
   （那会改本票的名字表，建议不加）。
5. 02 消费口：`InstructionsManager.instructionsBelow(cwd, absPaths, new Set(session.loadedInstructions))`
   返回 `NestedInstruction[]`（顺序即落账顺序）；`SessionManager.recordInstructionLoaded` 归 02 写；
   `sessionStore.recordInstructionLoaded(absJsonl, { absPath, text })` 已可用。
6. 「同一批去重」在本票只保证「同一批里同一目录/同一文件只进一次」（`instructionsBelow` 的 `seen`）；
   跨批的「已加载」判定仍由 02 把 `session.loadedInstructions` 递进来。

