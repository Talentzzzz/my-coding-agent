# 01：账本第七种行、视图字段、两个端口动词与懒加载策略

Status: ready-for-agent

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
