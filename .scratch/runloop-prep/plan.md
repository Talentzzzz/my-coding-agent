# runLoop 瘦身：运行级准备/生命周期/收尾进 startRun，设置整轮冻结

日期：2026-11-27 · 状态：待执行 · 执行窗口：另一个 agent 会话
行为决策：**全冻结**（2026-11-27 用户拍板）。设置每个运行读一次，运行中改全局文件下一次运行生效。
前置：工作区已有未提交改动（含早前把 `resolvedSettings` 删掉、`startRun` 前导块外移的改动）。
**不要 revert 现有改动**，只按本计划继续。

---

## 0. 目标

两件事，必须一起做：

**A. 结构**：`runLoop` 只保留「一轮一轮跑」；`startRun` 作为唯一入口，完成生命周期（清零/登记/abort）、
每运行一次的准备、错误处理与收尾，把引擎需要的值一次性递进去。

**B. 行为**：设置**每个运行冻结一次**（不再是每请求现算）。参考 pi-mono 的 `createLoopConfig`
（model/thinking 整轮固定）与 openai-agents 的 `RunConfig`；codex 的 `TurnContext` 也是同一形状
（它的 `next_step_settings` 是更细的每步换，本计划不取）。

### 冻结什么

| 冻结项 | 来源 | 生效时机 |
|---|---|---|
| `Settings`（工具集、审批、模式、模型行） | `resolveSettings(session, …)` 一次 | 运行开始 |
| `Model`（行 + thinkingLevel） | `createModel(settings.model…)` | 运行开始 |
| 工具面 `{ names, declared }` | `activeToolsOf(settings)` | 运行开始 |
| 初始 `ToolChain` | 由 `declared` + `answers` 构造 | 运行开始 |
| 基础 system prompt | `buildSystemPrompt(...)`（技能/指示已折好） | 运行开始（`agent_start` 之后） |
| 请求的固定开销 `overheadTokens` | `requestOverheadTokens(basePrompt, declared)` | 运行开始（不再每请求 stringify） |

### 不冻结什么（必须继续按请求现算）

- 消息/账本、压缩阶梯（`compactFor`）、`context` hook 改写、system 消息组装。
- 重试策略（`pumpAttempts` 里的 `retrySettings()`）、工具自己的配置（`ToolManager` 每次调用现读
  `settingsKey` 那一块，AGENTS「工具」词条）——它们不是 `Settings` 的一部分。
- 审批闸门 `authorize()` 仍每次从盘开袋（见 §6「既有不一致」）。

### 行为的真实差异（写进 ADR）

- **唯一真实损失**：运行中改 `models.json`（密钥/端点/默认行）、`tools.json`（模式内容/默认集）、
  `sessions.json`（会话默认）不再影响在飞的运行，**下一次运行生效**。重试中修密钥也要等下一次。
- 会话级设置（`mode` 指针、`approval` 增量、模型选择）**本来就不进在飞运行**：run 袋是开跑时从盘重放
  的快照，`SessionManager.open()` 每次都 `fillSession`。本次只是把文档改成事实。
- `recordSelection` 的归一化（wire id / thinking level）从「首个请求」改为「运行开始」，出生会话的选择
  由 `createSession` 写入，归一化推迟到下一次运行。

### 非目标

- 不拆文件/类、不把引擎变自由函数（ADR-0016 决定 1/6）。
- 不改 queue/steer/follow-up/suspend 语义。
- 不动审批闸门的 live 读取（§6 记录，另开票）。
- 不把恢复遍搬出循环（它是引擎第一阶段，执行工具、可 suspend）。

---

## 1. 参考实现（2026-11-27 调研，经代理 7890）

### 运行级冻结

- **pi-mono**：`Agent.runPromptMessages()` → `runWithLifecycle(async (signal) => runAgentLoop(
  messages, createContextSnapshot(), createLoopConfig(options), emit, signal, streamFn))`。
  `createContextSnapshot()` 拷 messages/tools，`createLoopConfig()` 冻结 model、thinkingLevel、
  hooks、`prepareRequest`/`getSteeringMessages`、`streamFn`；生命周期（activeRun/abort）在
  `runWithLifecycle`。`agent-loop.ts` 的 `runAgentLoop` 是文件级函数，无 `this`。
  路径：`packages/agent/src/agent.ts:444-509`、`packages/agent/src/agent-loop.ts:47-160`。
- **openai/codex**：`TurnContext`（`codex-rs/core/src/session/turn_context.rs:377`）在 turn 创建时
  收齐 config、冻结的 `initial_settings: Arc<ResolvedStepSettings>`、cwd、provider、审批策略；
  注释明写 “Captured once so later steps do not re-read config layers”。`tasks/regular.rs:53` 的
  `run()` 只收 `Arc<TurnContext>` + 取消令牌。（它的 `next_step_settings` 支持每步换；本计划不取那一层。）
- **openai/openai-agents-python**：`Runner._run_impl`（`src/agents/run.py:635`）先解析 `RunConfig`、
  `RunContextWrapper`、hooks、session、max_turns，再进 turn 循环。

### 每请求的准备（决定 `prepareRequest` 留什么）

四家都不把每请求的请求信封搬到入口。对照表见附录 A。结论：**消息重组、压缩、prompt 改写、请求组装
留在循环里**；设置/模型/工具面/基础 prompt 冻结。

---

## 2. 现状与删除清单（`packages/domain/src/agent/agent.ts`）

`startRun`（约 1481 行）= 清零/登记 + `resolveSettings` + `runLoop(...)`。
`runLoop`（约 1537 行）混着 9 类东西：

| # | 块 | 去向 |
|---|---|---|
| 1 | 种子模型 `createModel(settings…)` + `live.model` | 入口（已冻结） |
| 2 | `agentEventSink` 闭包 | 入口，随 `RunInput.emit` 传入 |
| 3 | `declared = activeToolsOf(settings)` | 入口 |
| 4 | 初始 `toolChain` / 初始 `context` | 入口 |
| 5 | `agent_start` 事件 | 入口（仍在磁盘准备之前） |
| 6 | `skillsForRun` / `instructionsForRun` | 入口 |
| 7 | 恢复遍 + 双循环 + `prepareRequest` + 流 + 工具 + drain + `agent_end` | **引擎（保留）** |
| 8 | `catch`（InputWriteError 穿透 / handleRunFailure / publishFailure） | 入口 |
| 9 | `finally`（finishRun / dropQueued / live.model 清空 / setPendingApproval / publishState / 出表） | 入口 |

随冻结**额外删除**：

- `prepareRequest` 里的 `resolveSettings`、`createModel`、`activeToolsOf`、`recordSelection`、`cwd`
  读取、`requestOverheadTokens`（改为入口算一次）。
- 循环里的 `model` 换入（`requestUpdate.model`）、每请求 `toolChain = { ...toolChain, declared }`、
  每请求 `live.model = model`、`if (requestUpdate)` 整块。
- `AgentRequestUpdate` 类型（types.ts:728）——`prepareRequest` 改为直接返回 `Context`。
- `RunInput` 里的 `declared` 重复字段（用 `toolChain.declared`）。

---

## 3. 目标结构

### 3.1 `startRun`（唯一入口；三个调用点不变）

```ts
private async startRun(agentState: AgentState, session: Session, start: RunStart): Promise<Message[]> {
    const live = agentState.live;

    // —— 1. 清零 + 登记（同步；到 live.activeRun 赋值之间不得有 await）——
    live.partial = undefined;
    live.model = undefined;
    live.suspended = false;
    live.retrying = false;
    live.retryAttempt = 0;
    if (live.activeRun !== undefined) throw new Error("A run is already in flight. …");
    const abortController = new AbortController();
    let settle = () => {};
    const promise = new Promise<void>((done) => { settle = done; });
    live.activeRun = { promise, resolve: settle, abortController };
    const signal = abortController.signal;

    // —— 2. 同步准备：设置只在这里读一次 ——
    const settings = resolveSettings(session, this.toolManager.toolDefaults(),
        { rows: this.modelManager.getModelConfigList() }, this.sessionManager.sessionDefaults(),
        this.toolManager.getToolNameList());
    const cwd = session.settings.cwd;
    const model = createModel(settings.model.config, settings.model.thinkingLevel);
    live.model = model;
    const toolFace = this.activeToolsOf(settings);
    const answers = start.answers ?? {};
    const toolChain: ToolChain = { /* 照搬现有构造 */ };
    const context: Context = { messages: [...session.messages], tools: [...toolFace.declared] };
    const emit: AgentEventSink = (event) => this.dispatchEvent(agentState, session, event);

    try {
        await emit({ type: "agent_start" });          // 顺序不变：磁盘准备之前

        // —— 3. 每运行一次的磁盘准备 ——
        const skills = await this.skillManager.skillsForRun(cwd, start.prompt);
        const instructionsSection = await this.instructionsManager.instructionsForRun(cwd);
        const basePrompt = buildSystemPrompt({
            cwd,
            getToolNameList: toolFace.names,
            approvalTools: approvalToolsOf(settings.approval),
            projectInstructions: instructionsSection,
            skills: skills.section,
        });
        const overheadTokens = requestOverheadTokens(basePrompt, toolFace.declared);
        // 选择记录：只在已有账本的会话上归一化 wire id/level；出生会话的选择由 createSession 写入。
        if (session.fileCreated) {
            this.recordSelection(session, settings.model.config, settings.model.thinkingLevel);
        }

        // —— 4. 交给引擎 ——
        return await this.runLoop({
            agentState, session, signal, cwd, answers, settings, model, toolChain, context,
            startPrompt: skills.prompt, basePrompt, overheadTokens, emit,
        });
    } catch (error) {
        // 照搬现有 catch；handleRunFailure(..., live.model ?? model, ...)
        return [];
    } finally {
        // 照搬现有 finally（全部收尾）
    }
}
```

### 3.2 `runLoop`（只剩引擎）

```ts
private async runLoop(input: RunInput): Promise<Message[]> {
    const { agentState, answers, context: initialContext, cwd, emit, model, session, signal,
            startPrompt, toolChain } = input;
    const live = agentState.live;
    let context = initialContext;
    const newMessageList: Message[] = [];

    // 恢复遍（原样，用 answers / toolChain / cwd / signal / emit）
    // suspendedAtEntry → live.suspended = true; await emit({type:"agent_end",…}); return

    let pendingMessageList: Message[] = startPrompt === undefined ? [] : [startPrompt];

    while (true) {
        // 外层 follow-up / 内层 tool+steer 循环整体照搬，只有三处变化：
        //   1) prepareRequest 直接返回 Context：context = await this.prepareRequest(input, signal);
        //   2) 删掉 model / toolChain 的每请求换入（model 是常量、toolChain 冻结）
        //   3) 删掉 live.model = model（已在 startRun 设置，运行中不变）
    }

    await emit({ type: "agent_end", messages: newMessageList });
    return newMessageList;
}
```

`try` 不再包住引擎——错误直接抛给 `startRun`。

### 3.3 `prepareRequest`（缩到「消息 + 压缩 + 钩子 + 组装」）

```ts
private async prepareRequest(input: RunInput, signal: AbortSignal | undefined): Promise<Context> {
    // 1) 压缩：模型与固定开销都来自运行输入
    const messages = await this.compactFor(
        input.agentState, input.session, Date.now(), signal,
        input.settings.model, input.overheadTokens,
    );
    // 2) 注入 + context hook（原样）
    const injected = { sessionId: input.session.sessionId, messages, systemPrompt: input.basePrompt };
    const rewritten = await this.rewriteContext(injected);
    // 3) system 替换 + 工具结果配对（原样）
    const system = createSystemMessage(rewritten?.systemPrompt ?? injected.systemPrompt);
    const conversation = pairLateToolResults(
        (rewritten?.messages ?? injected.messages).filter((message) => message.role !== "system"),
    );
    // 4) 请求 envelope：tools 就是冻结的那份
    return {
        messages: system === undefined ? conversation : [system, ...conversation],
        tools: [...input.toolChain.declared],
    };
}
```

- 不再 `resolveSettings` / `createModel` / `activeToolsOf` / `recordSelection` / 读 `cwd`。
- 不再接收 `context` 入参（原 `context` 只被 `...context` 用来保留字段；`Context` 只有
  messages/tools 两半，直接返回新的即可——执行时用类型确认）。
- `recordSelection` 收窄签名：`(session, modelConfig, thinkingLevel)`，不再收 `catalog`
  （`rowFor` 那次查找消失，运行开始时省一次目录读）。

### 3.4 `RunInput` 目标形状（types.ts，约 1084 行）

| 字段 | 类型 | 来源 | 冻结 |
|---|---|---|---|
| `agentState` | `AgentState` | 入口参数 | — |
| `session` | `Session` | 入口参数 | 袋，运行内只写消息/账本 |
| `signal` | `AbortSignal` | 入口的 abort controller | — |
| `cwd` | `string` | `session.settings.cwd` | 是 |
| `answers` | `Record<string, ToolCallAnswer>` | `start.answers ?? {}` | 是 |
| `settings` | `Settings` | `resolveSettings` 一次 | 是 |
| `model` | `Model` | `createModel(settings.model…)` | 是 |
| `toolChain` | `ToolChain` | 入口构造（`declared` 冻结） | 是 |
| `context` | `Context` | `{ messages: [...session.messages], tools: [...declared] }` | 初始值 |
| `startPrompt` | `Message \| undefined` | `skills.prompt` | 是 |
| `basePrompt` | `string` | `buildSystemPrompt(…)` | 是 |
| `overheadTokens` | `number` | `requestOverheadTokens(basePrompt, declared)` | 是 |
| `emit` | `AgentEventSink` | `(event) => this.dispatchEvent(agentState, session, event)` | — |

- `AgentEventSink` 从 `agent.ts:2880` 搬到 `types.ts` 并导出（`AgentEvent`/`Context`/`Model` 已在
  types.ts 的 import 名单里）。
- `declared` 不再单独存在：用 `toolChain.declared`。
- `start` 不再进 `RunInput`：拆成 `answers` 与已展开的 `startPrompt`。

### 3.5 不变量（执行时必须守住）

1. **202 契约**：`startRun` 从进入到 `live.activeRun = …` 之间没有 `await`；三个入口
   （`createAndPrompt` / `startPromptedRunOn` / `respondApprovals`）不在中间插 await。
2. **事件顺序**：`agent_start` 在 `skillsForRun` / `instructionsForRun` 之前发出（与现在相同）。
3. **失败模型**：`handleRunFailure` 用 `live.model ?? model`，在 `finally` 清空 `live.model` 之前。
4. **压缩仍在循环里**：消息每请求增长，`compactFor` 必须每请求跑；只冻结它的输入（模型、开销）。
5. **`context` hook 仍在循环里**：它按请求改写 systemPrompt/messages。
6. **服务仍走 `this`**：不新增回调面替代 `prepareRequest` / `requestAssistantStream` /
   `drainTranscribed` / `toolManager` / hooks。
7. **重试设置不冻结**：`pumpAttempts` 里 `retrySettings()` 每次现读（ADR-0028 的模型簇）。

---

## 4. 执行步骤

### Step 1 — 类型（`packages/domain/src/agent/types.ts`）

1. 搬 `AgentEventSink` 到 types.ts 并导出（agent.ts 改 import）。
2. 重写 `RunInput` 为 §3.4 字段表；注释写明「入口备好、整轮冻结、循环只消费」。
3. 删除 `AgentRequestUpdate`（types.ts:728）；`prepareRequest` 改返回 `Context`。
4. `ActiveTools` 保留（入口内部用），不再进 `RunInput`。

### Step 2 — `startRun`（agent.ts 约 1481 行）

1. 清零/在飞检查/abort 登记保持原样（同步块）。
2. 读一次 `settings`，派生 `model` / `toolFace` / `toolChain` / `context` / `emit`。
3. `agent_start` → `skillsForRun` → `instructionsForRun` → `buildSystemPrompt` → `overheadTokens`
   → `recordSelection`（仅 `session.fileCreated`）。
4. 调 `runLoop` 传 §3.4 全部字段。
5. 把现有 `catch`/`finally` 从 `runLoop` 整块移进来；失败模型用 `live.model ?? model`。

### Step 3 — `runLoop`（约 1537 行）

1. 删除 §2 表里 1–6、8–9 的块。
2. `model` 不再 `let`；`toolChain` 不再每请求重建；`live.model` 只在入口设置。
3. `context = await this.prepareRequest(input, signal)`（替换 `requestUpdate` 合并块）。
4. 恢复遍、双循环、drain、`agent_end`、各 return 原样保留。

### Step 4 — `prepareRequest`（约 1898 行）

按 §3.3 重写：删 `resolveSettings`/`createModel`/`activeToolsOf`/`recordSelection`/`cwd`；
`compactFor` 用 `input.settings.model` + `input.overheadTokens`；返回 `Context`。
同步更新它的文档注释（不再提「从目录读，下一次请求生效」）。

### Step 5 — `recordSelection`（约 1854 行）

签名收成 `(session, modelConfig: ModelConfig, thinkingLevel?: ThinkingLevel)`；删 `catalog` 参数与
`rowFor` 调用；保留 `recordedOnDisk` 早退基线。调用点只剩 `startRun` 一处。
检查 `recordedOnDisk` 是否还有其他消费者（当前只有 `recordSelection`；保留方法，不删）。

### Step 6 — 文档与 ADR

1. 新增 `docs/adr/0069-run-settings-frozen-per-run.md`（中文，格式随邻座）：
   - 背景：`runLoop` 累积了准备/生命周期/收尾；每请求 `resolveSettings` 的实际覆盖面（run 袋是快照，
     会话级设置本就不进在飞运行；活读的只有三个全局文件）。
   - 决定：设置/模型/工具面/基础 prompt/固定开销在 `startRun` 冻结一次；`prepareRequest` 只做消息/
     压缩/钩子/组装；`runLoop` 只收已备好的 `RunInput`；服务仍 `this`。
   - 参考：pi-mono `createLoopConfig`/`runWithLifecycle`、codex `TurnContext`、openai-agents
     `RunConfig`（含路径）。
   - 取代：**ADR-0013 里「每次读取现算 / 下一次请求生效」的运行期半**改为「每个运行一次 / 下一次运行
     生效」；ADR-0019/0028 的所有权不变；ADR-0016 决定 1/6 不变。
   - 后果：运行中修改全局设置延后一次运行；`recordSelection` 归一化时机变化；审批闸门仍 live
     （§6）。
2. `docs/adr/README.md` 加索引。
3. 更新措辞（grep 自查「下一次请求」）：
   - `AGENTS.md:238`（model 词条「改密钥/挪端点下一次请求就生效」→「下一次运行」）；
   - `AGENTS.md` settings 词条（「每次读取现算」→ 运行一次；保留命令面每次现读）；
   - `packages/domain/src/agent/agent.ts:3937` 注释（settings.ts 合并说明）；
   - `docs/architecture.md:247`（「重建发生在下一次请求」→ 工具面整轮冻结；消息/prompt 仍每请求）；
   - `CONTEXT.md` 的 `RunInput` 词条；
   - `docs/architecture.md` 的运行入口那句（六件值 → §3.4 的字段清单）。

### Step 7 — 验证

```bash
npx tsc -p tsconfig.json
node --experimental-strip-types scripts/check-layering.ts
node --experimental-strip-types scripts/check-tokens.ts packages/web/src/tokens.css packages/web/src/style.css
node --experimental-strip-types scripts/smoke-tools.ts
node --experimental-strip-types scripts/smoke-sessions.ts
node --experimental-strip-types scripts/smoke-settings.ts
node --experimental-strip-types scripts/smoke-approval-recovery.ts
node --experimental-strip-types scripts/smoke-approval-queue.ts
node --experimental-strip-types scripts/smoke-stream.ts
node --experimental-strip-types scripts/smoke-projection.ts
node --experimental-strip-types scripts/smoke-ledger-view.ts
node --experimental-strip-types scripts/smoke-modes.ts
```

- 本机 Node 22.14，`npm run check` 会在最后一个守卫脚本报 `ERR_UNKNOWN_FILE_EXTENSION`（需 ≥22.19）；
  用上面的 `--experimental-strip-types` 替代。
- 行为验收（手工或临时脚本）：
  1. 运行流式期间 PATCH `mode` → 当前运行的工具面/prompt 不变，下一次运行生效。
  2. 运行期间改 `models.json` 的 key/端点 → 当前运行继续用旧行，下一次运行用新行。
  3. 运行期间改 `tools.json` 的模式内容 → 下一次运行生效。
  4. 恢复运行（审批答案）仍能续跑，`smoke-approval-recovery` 全过。

---

## 5. 验收标准

- 上面所有命令通过；§4 Step 7 的四条行为验收全部符合预期。
- `grep -n "resolveSettings\|activeToolsOf\|recordSelection\|buildSystemPrompt\|requestOverheadTokens" packages/domain/src/agent/agent.ts`
  → 只出现在 `startRun`、命令面（`projectionOf`/`approvalsOf`/`applyConfig`/`writeModelSelection`）与
  函数定义处；`prepareRequest` 与 `runLoop` 里不再出现。
- `grep -n "this.runLoop("` → 只有 `startRun` 一处。
- `runLoop` 体内不再出现：`createModel`、`activeToolsOf`、`skillsForRun`、`instructionsForRun`、
  `new AbortController`、`live.partial/model/suspended/retrying/retryAttempt = …`、`live.activeRun = …`、
  `handleRunFailure`、`finishRun`、`publishState`、`agentStateMap.delete`、`toolChain = { ...`。
- `AgentRequestUpdate` 不再被引用。

---

## 6. 风险与对策

| 风险 | 对策 |
|---|---|
| 在 `startRun` 准备里插 await，破坏 202 同步契约 | 只有 `agent_start` 之后才允许 await；登记块保持纯同步 |
| `agent_start` 位置变化导致 UI 时序变化 | 在登记之后、磁盘准备之前发；与现状同一顺序 |
| `handleRunFailure` 拿不到正确的模型 | `live.model ?? model`；catch 在 finally 清空之前 |
| `recordSelection` 出生边界：`startRun` 时 `sessionId` 可能为空、文件未创建 | 只在 `session.fileCreated` 时调用；出生选择由 `createSession` 写入。若 smoke 显示 reload 行为回退，退回「首个请求执行一次」的 per-run 标志 |
| 出生会话的 wire id / thinking level 归一化推迟到下一次运行 | 记入 ADR；`selectModelRow` 按 name 解析，不影响 reload |
| `compactFor` 的模型/开销输入变了 | `settings.model` 与原 `resolved.model` 同形；`overheadTokens` 用同一函数算，smoke 对比压缩触发 |
| 审批闸门仍 live、prompt 已冻结 → 运行中改模式可能出现「prompt 没列受闸工具但闸门会问」 | 既有不一致（`authorize` 每次都 `open(id)`）；本次不修，记入 ADR 后果，另开票 |
| 运行中改全局设置不生效被当成 bug | ADR + AGENTS/architecture 措辞同步；行为验收明确列四条 |
| 误伤工作区其他未提交改动 | 只改 §Step 1–6 列出的文件 + 新 ADR；提交前 `git diff --stat` 核对 |

---

## 7. 完成后报告

- tsc 与各 smoke 结果；§4 的四条行为验收结果。
- `runLoop` 行数（现在约 270 → 预期约 150）与 `prepareRequest` 行数（现在约 100 → 预期约 40）。
- 旧符号的残留 grep 结果（§5）。

---

## 附录 A：各家每请求/每回合的准备（调研原文要点）

| 实现 | 每请求/每回合重算什么 | 位置 |
|---|---|---|
| pi-mono（coding-agent） | 从账本重建 projection → 链 `prepareRequest` → 虚拟模型路由 → 按路由模型查压缩阈值、跑 inline 压缩、重建 projection → 返回 `{context, model, thinkingLevel}` | `packages/coding-agent/src/core/agent-session.ts:853`、`agent-loop.ts:228` |
| openai/codex | 每 **turn**：capture model info → hooks/记录 input → pre-sampling 压缩 → skills/plugins → `ModelClientSession` → `run_sampling_request`；turn 内二次压缩 | `codex-rs/core/src/session/turn.rs:254-330`、`:419/:814/:937/:996`、`:2101` |
| openai-agents-python | 每 **turn**：input 归一 → start hooks → `get_all_tools` → `get_system_prompt`/`get_prompt` → handoffs/冲突消解 → output schema → 组装 input → 请求 → 工具/handoff/guardrails | `src/agents/run_internal/run_loop.py:2821` |
| gemini-cli | `processTurn` 每回合重建 chat/工具/请求 | `packages/core/src/core/client.ts:655`、`:954` |

本计划的取舍：把「每请求」里**运行期不变的部分**（设置/模型/工具面/基础 prompt/开销）上提到
`startRun`；**随消息变化的部分**（压缩、context hook、system 组装）留在循环。pi-mono 之所以能每请求
都重做全部，是因为它的 `prepareRequest` 是可选钩子、内部读的是内存状态；我们的设置来自磁盘，
每请求重读的成本和复杂度都更高，冻结是更贴近 codex/`RunConfig` 的选择。
