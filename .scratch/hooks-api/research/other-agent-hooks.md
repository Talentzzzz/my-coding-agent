# 其他 agent 的 hook 面与返回值协议

> 只读调研，2026-11-29 访问。本文只引官方文档页、官方仓库文档源码、官方 SDK/源码；二手来源单独标注。
> 目的：给 `before_tool` 这类**拦截型 hook 的返回值**找参照系。事实与建议严格分节（§4 是建议）。

---

## 0. 一句话结论

值得抄的不是某个字段名，而是两家共同做对的一件事：**把「决定」和「理由」焊在同一个原子字段里**——Claude Code 的进程内 mods 用 `{ deny: '理由' }`（[events 文档](https://code.claude.com/docs/en/plugins/mods/events)），
Amp 的进程内插件用 `{ action: 'reject-and-continue', message }`（[Plugin API](https://ampcode.com/docs/plugin-api)），
两者都不给「拒绝」和「理由」各自一个可被后续处理器单独改写的字段。
我们的 `{ block?: { reason } }` 已经是这个形状（`packages/domain/src/agent/types.ts:1587`），真正不清晰的是**命名**（`block` 既可读成"阻止"也可读成"块"）和**三层可选**（`block?` → `reason` 又被 `block !== undefined` 判一次）。第二值得抄的是业界普遍把**审批/问人拆成独立事件**（`PreToolUse` 管否决、`PermissionRequest` 管允许/问人），这与我们「审批是引擎的一步、不是 hook」的切法一致，说明 `before_tool` 里**不该**出现 `ask`。

---

## 1. 横向对照表

「拒绝写法」一列是逐字抄的字段名；「进程」一列区分**进程外协议**（脚本 stdin/stdout + 退出码）与**进程内 typed API**（SDK 回调 / 插件返回值）。

| Agent | 机制 | 工具前事件 | 拒绝写法（逐字） | 理由字段 | 能否改写 | 进程 |
| --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** | settings JSON + 5 种 handler（command/http/mcp_tool/prompt/agent） | `PreToolUse`；审批另立 `PermissionRequest` | 退出码 `2`，或 `hookSpecificOutput.permissionDecision: "deny"` | `permissionDecisionReason`；退出码 2 时用 `stderr` | 工具参数 `updatedInput`；结果 `updatedToolOutput`；上下文 `additionalContext` | 外 |
| **Claude Agent SDK** | `options.hooks` 回调 | `PreToolUse` | 同上的 JSON 形状（`permissionDecision: "deny"`） | `permissionDecisionReason` | `updatedInput` / `updatedToolOutput` | 内（但返回**线格式** JSON） |
| **Claude Code mods** | `on(event, handler)` 中间件 | `tool.call`；审批另立 `tool.check` | `return { deny: '理由' }` | 同一字段（`deny` 的值就是理由） | `next({ ...e, command })`；`{ result }` 直接作答 | 内 |
| **Gemini CLI** | settings `hooks`，只支持 `command` | `BeforeTool` | 退出码 `2`，或 `decision: "deny"` / `"block"` | `reason`（deny 时必填）；退出码 2 时用 `stderr` | `hookSpecificOutput.tool_input`（合并覆盖） | 外 |
| **Cursor** | `.cursor/hooks.json`，command / prompt 两种 | `preToolUse`、`beforeShellExecution`、`beforeMCPExecution`、`beforeReadFile` | `permission: "deny"`，或退出码 `2` | `user_message`（给人）/ `agent_message`（给模型） | `updated_input`；结果 `updated_mcp_tool_output` | 外 |
| **OpenCode** | 插件 `ctx.tool.hook(...)`（v2）/ `hooks` 对象（v1） | `execute.before` / v1 `tool.execute.before` | v2：无返回字段（改可变事件）；v1：**抛 `Error`** | 抛出异常的 message | 直接改 `event.input` / `output.args` | 内 |
| **GitHub Copilot CLI** | `.github/hooks/*.json`，command / http | `preToolUse`；审批另立 `permissionRequest` | `permissionDecision: "deny"`，或退出码 `2` | `permissionDecisionReason`（deny 时必填） | `modifiedArgs`；结果 `modifiedResult` | 外 |
| **OpenAI Codex CLI** | `hooks.json` / config `[[hooks.*]]`，command（Claude 兼容） | `PreToolUse`；审批另立 `PermissionRequest` | `hookSpecificOutput.permissionDecision: "deny"`，或退出码 `2`（stderr） | `permissionDecisionReason` | `hookSpecificOutput.updatedInput` | 外 |
| **Qwen Code** | settings `hooks`，command/http/function/prompt | `PreToolUse`；审批另立 `PermissionRequest` | `permissionDecision: "deny"`，或退出码 `2` | `permissionDecisionReason`（**必填**，allow 也要） | `updatedInput`（整体替换） | 外 |
| **Cline** | `.clinerules/hooks/<事件名>` 脚本；SDK 另有 `beforeTool` | `PreToolUse` | `{ "cancel": true, "errorMessage": "…" }` | `errorMessage` | 未见参数改写（`cancel` 之外无字段） | 外（脚本）/ 内（SDK） |
| **Kiro** | `.kiro/hooks/*.json`，command / agent 两种 action | `PreToolUse` | 退出码 `2`（非 0 即报错给 agent，2 额外阻断） | `stderr` | 无（只有 action 注入 prompt） | 外 |
| **Amp** | `.amp/plugins/*.ts`，`amp.on(...)` | `tool.call` | `{ action: 'reject-and-continue', message }` | `message` | 无（可自行 `ctx.tools.call` 重跑） | 内 |
| **Continue** | CLI 的 Claude 兼容 hooks | `PreToolUse` | 退出码 `2` 或 `hookSpecificOutput` | `stderr` / `permissionDecisionReason` | `hookSpecificOutput` | 外 |
| **Roo Code** | 未找到一手文档 | — | — | — | — | — |
| **Aider** | 无 hook 机制 | — | — | — | — | — |

---

## 2. 每家详述

### 2.1 Claude Code（进程外，最完整的参考）

**事件（三十余个）**，按触发节奏分三类（[Hooks reference](https://code.claude.com/docs/en/hooks)）：

- 每会话：`SessionStart`、`SessionEnd`、`Setup`
- 每轮：`UserPromptSubmit`、`UserPromptExpansion`、`Stop`、`StopFailure`
- 每次工具调用：`PreToolUse`、`PermissionRequest`、`PermissionDenied`、`PostToolUse`、`PostToolUseFailure`、`PostToolBatch`
- 其它：`SubagentStart/Stop`、`PreCompact/PostCompact`、`Notification`、`MessageDisplay`、`TaskCreated/TaskCompleted`、`TeammateIdle`、`InstructionsLoaded`、`ConfigChange`、`CwdChanged`、`DirectoryAdded`、`FileChanged`、`WorktreeCreate/Remove`、`PreModelSwitch/PostModelSwitch`、`Elicitation/ElicitationResult`、`PreSkillShellCommand`

**负载**：command hook 走 stdin 的 JSON，公共字段 `session_id`、`cwd`、`hook_event_name`（Agent SDK 页明说这三个所有 hook 都有，[SDK hooks](https://code.claude.com/docs/en/agent-sdk/hooks)）；工具事件另带 `tool_name`、`tool_input`、`tool_use_id`（文档示例：`{ "tool_name": "Bash", "tool_input": { "command": "rm -rf /tmp/build" }, ... }`）。HTTP hook 把同一份 JSON 作 POST body。

**返回值协议（两条路，二选一）**：

1. **退出码**：`0` 成功（stdout 可解析为 JSON）；`2` = 阻断，`stderr` 作为理由；其它 = 非阻断错误，动作照常。`2` 的效果**逐事件不同**：`PreToolUse` 阻断工具调用；`PostToolUse` 只把 stderr 给模型看（工具已跑）；`Stop` 阻止 Claude 停下；`PermissionRequest` 上 `2` **不被读作决定**（要用 JSON 的 `decision` 对象）；`SessionStart`/`SubagentStart` 只显示给用户。
2. **JSON**：退出 0，stdout 只打一个 JSON 对象。通用字段 `continue`（`false` 时停止处理，但**不阻断 `PreToolUse`**，必须另配 deny）、`stopReason`、`systemMessage`、`terminalSequence`。事件专用决定分两种写法：顶层 `decision: "block"` + `reason`（`UserPromptSubmit`、`PostToolUse`、`Stop`、`PreCompact` 等），或 `hookSpecificOutput` 内嵌（要求 `hookEventName`）。

**`PreToolUse` 的决定字段（当前版，逐字）**：

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow" | "deny" | "ask" | "defer",
    "permissionDecisionReason": "…",
    "updatedInput": { }
  }
}
```

- 四个取值来自 Agent SDK 页原文：`permissionDecision`（`"allow"`, `"deny"`, `"ask"`, or `"defer"`）、`permissionDecisionReason`、`updatedInput`。
- **沉默 ≠ 允许**：exit 0 且无输出 = 没意见，继续走正常权限流程（文档原话："The hook can deny the call, but staying silent doesn't approve it"）。
- `deny` 的理由经 `permissionDecisionReason` 给模型；`defer` 让本轮以 `stop_reason: "tool_deferred"` 结束，之后可续跑。

**改写**：`updatedInput` 替换**整个**输入（"updatedInput replaces the whole input"），必须带齐未改字段；与 `permissionDecision: "defer"` 同用会被丢弃；`PostToolUse` 用 `updatedToolOutput` 换结果（旧 `updatedMCPToolOutput` 只对 MCP），`additionalContext` 注入上下文。**改写与拒绝是同一个返回对象的不同字段**，不是两套协议。

**组合语义**：多个匹配 hook **并行**跑（SDK 页："the matching hooks run in parallel"），权限决定取**最严**：`deny` > `defer` > `ask` > `allow`。settings 各层的 hook 条目是**合并**而非覆盖（"Hook entries merge across settings levels rather than replacing each other"）。**不能看到彼此的决定**——文档明确要求每个 hook 独立判断，因为完成顺序不确定。

**坑**（官方写明的）：
- "Print nothing but the JSON object to stdout"；shell profile 的 echo 会让 JSON 失效。
- 退出码非 0 且非 2 一律算失败，**即使它打印了 `permissionDecision: "allow"`**。
- 默认失败**放行**（fail-open），策略 hook 必须显式 `"onFailure": "block"`。
- `PreToolUse` 超时**阻断**（不同于多数事件的放行）。
- `additionalContext` / `systemMessage` 等字符串上限 10,000 字符，超了落文件。
- `async` hook 不能阻断/改写/注入（"Async outputs can't block, modify, or inject context"）。

> 版本矛盾点：`PreToolUse` 的旧写法是顶层 `decision: "approve" | "block"` + `reason`；当前文档的 decision 表把顶层 `decision` 分配给 `UserPromptSubmit`/`PostToolUse`/`Stop` 等事件，`PreToolUse` 走 `hookSpecificOutput.permissionDecision`。**当前版 = `hookSpecificOutput.permissionDecision`**；旧顶层写法仍被兼容层接受（Codex 的解析器里还有 `deprecated_block_decision_blocks_processing` 测试，见 §2.6），但新代码不该再用。

### 2.2 Claude Agent SDK（进程内 typed API，但返回线格式）

这是最接近我们「进程内 typed 返回值」的参照，结论却有点反直觉：**SDK 回调的返回值就是线格式 JSON**——"SDK callback hooks use the same JSON output format as Claude Code shell command hooks"（[SDK hooks](https://code.claude.com/docs/en/agent-sdk/hooks)）。

```ts
const protectEnvFiles: HookCallback = async (input, toolUseID, { signal }) => {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Cannot modify .env files",
    },
  };
};
// 没有意见时返回 {}
```

- 回调签名 `(input, toolUseID, { signal })`；`input` 是 discriminated union（`PreToolUseHookInput` 等）。
- **返回 `{}` = 不表态**（原文："return `{}` to make no decision"），与我们的 `undefined` 同义，但空对象更容易被误当成「允许」——文档要专门写一句澄清。
- 异步模式是返回值里的字段：`{ async: true, asyncTimeout: 30000 }`，返回后 agent 立即前进，因此不能再影响决定。
- 失败策略挂在 matcher 上：`onFailure: "block"`；回调**抛异常默认不算拒绝**，而是 `hook_callback_failed` 警告 + 动作继续。回调返回 `undefined`（忘了 return）也算失败。
- 超时默认 600 秒（`UserPromptSubmit`/`PreModelSwitch` 30 秒，`MessageDisplay` 10 秒），超时取消回调并丢弃输出。

**对我们的启发**：即使是进程内 API，业界也倾向「返回一个描述决定的对象」，而不是「抛异常 / 返回 boolean」。

### 2.3 Claude Code mods（进程内函数 hooks，中间件模型）

[React to events with a mod](https://code.claude.com/docs/en/plugins/mods/events) 是 Claude Code 里唯一真正 typed 的进程内 hook 面，形状是 koa 式中间件：

```js
on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
  if (/git push .*--force/.test(e.command)) {
    return { deny: 'Force pushes are not allowed in this repository. Push to a new branch instead.' }
  }
  return next(e)            // 交给下一个 handler / 引擎
})
```

- **拒绝 = 单字段原子对象 `{ deny: 理由 }`**，理由就是这个字段的值，没有第二个字段可被单独改写。
- **改写 = 调 `next({ ...e, command: '…' })`**，即「把改过的事件传下去」，不是返回 patch。
- **不表态 = 调 `next(e)`**（继续链）——不是 `undefined`，因为中间件必须显式放行。
- **问人 = 在 handler 里 `await $.ui.ask(...)`**：审批是 hook 自己 await 的 UI 原语，**不是返回值里的一个 `ask` 枚举值**。
- 短路：不调 `next` 直接返回，就跳过后续 mod 和引擎自身行为。
- 组合是**洋葱链**：先注册的在外层，能看到别人的结果；`tool.check` 用 `{ decision: 'allow' | 'deny' | 'ask', reason }`。
- 失败：hook 抛错/超时 = 跳过该 hook、动作照常（fail-open）；要 fail-closed 得挂 `.catch` 返回 `{ deny }`。

### 2.4 Gemini CLI（进程外）

**事件 11 个**：`SessionStart`、`SessionEnd`、`BeforeAgent`、`AfterAgent`、`BeforeModel`、`AfterModel`、`BeforeToolSelection`、`BeforeTool`、`AfterTool`、`PreCompress`、`Notification`（[hooks index](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md)）。

**全局协议**（[reference](https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md)）：
- stdin 收 JSON，stdout 回 JSON，stderr 只做日志。
- `0`：stdout 按 JSON 解析（**所有逻辑首选**）；`2`：System Block，`stderr` 作为拒绝理由；其它：警告，继续用原参数。
- 公共输出字段：`systemMessage`、`suppressOutput`、`continue`、`stopReason`、`decision`（`"allow" | "deny"`，别名 `"block"`）、`reason`。

**`BeforeTool` 逐字**：
- 输入：`tool_name`、`tool_input`、`mcp_context`、`original_request_name`
- 输出：`decision: "deny"`（或 `"block"`）阻断；`reason` **deny 时必填**，"sent **to the agent** as a tool error"；`hookSpecificOutput.tool_input` "**merges with and overrides** the model's arguments"；`continue: false` 直接杀掉整个循环。
- 退出码 2：阻断，`stderr` 当 `reason`，**本轮继续**。

**`AfterTool`**：`decision: "deny"` 隐藏真实结果，`reason` **替换**结果；`hookSpecificOutput.additionalContext` 追加；`tailToolCallRequest` 立即再跑一个工具并以其结果替换。

**组合语义**：hook definition 有 `sequential` 字段——`true` 逐个跑，`false` 并行跑；文档没写默认值，也没写多 hook 决定的合并规则（**不臆测**）。`BeforeToolSelection` 明说多个白名单是**并集**，且 `"NONE"` 压过其它 hook。

**坑（最狠的一条）**："Silence is Mandatory"——stdout 混入任何纯文本，"parsing will fail. The CLI will default to **Allow** and treat the entire output as a `systemMessage`"。即**污染 = 静默放行**。`SessionStart`/`SessionEnd`/`Notification`/`PreCompress` 的 `continue`/`decision` 一律被忽略（advisory only）。

### 2.5 Cursor（进程外，字段名最"人类"）

Cursor 的 hook 是 spawn 出来的进程，双向 JSON over stdio（[Hooks](https://cursor.com/docs/hooks)）。分三类：**Agent hooks**、**Tab hooks**、**App lifecycle hooks**。

**事件**：
- 会话：`sessionStart` / `sessionEnd`
- 通用工具：`preToolUse` / `postToolUse` / `postToolUseFailure`（matcher 按工具类型：`Shell`、`Read`、`Write`、`Grep`、`Delete`、`Task`，MCP 工具用 `MCP:<tool_name>`）
- 子代理：`subagentStart` / `subagentStop`
- shell / MCP：`beforeShellExecution` / `afterShellExecution`、`beforeMCPExecution` / `afterMCPExecution`
- 文件：`beforeReadFile` / `afterFileEdit`、`beforeTabFileRead` / `afterTabFileEdit`
- 其它：`beforeSubmitPrompt`、`preCompact`、`stop`、`afterAgentResponse`、`afterAgentThought`、`workspaceOpen`

**返回值（逐字）**：

```json
// beforeShellExecution / beforeMCPExecution
{ "permission": "allow" | "deny" | "ask", "user_message": "…", "agent_message": "…" }

// preToolUse
{ "permission": "allow" | "deny", "user_message": "…", "agent_message": "…", "updated_input": { } }

// beforeReadFile
{ "permission": "allow" | "deny", "user_message": "…" }

// beforeSubmitPrompt
{ "continue": true | false, "user_message": "…" }

// stop / subagentStop
{ "followup_message": "…" }

// postToolUse
{ "updated_mcp_tool_output": { }, "additional_context": "…" }

// sessionStart
{ "env": { }, "additional_context": "…" }
```

- **拒绝理由按读者分叉**：`user_message` 给人、`agent_message` 给模型。这是我们没有对应物的一点（我们的拒绝理由只有模型看得到）。
- `preToolUse` 的 `"ask"` "is accepted by the schema but not enforced for `preToolUse` today"；`subagentStart` 的 `"ask"` 直接按 `"deny"`。
- **退出码**：`0` 用 JSON；`2` 阻断（"equivalent to returning `permission: "deny"`"）；其它非零默认 fail-open；`failClosed: true` 逐 hook 改成 fail-closed。**permission 类 hook 遇到非法 JSON 或 schema 不符直接阻断**（即使 `failClosed` 为 `false`）。
- 其余 per-hook 选项：`matcher`（正则）、`timeout`（秒）、`loop_limit`（`stop`/`subagentStop` 默认 5，`null` 不限）。
- 组合语义：同一事件的多个条目**都跑**（文档示例里 `beforeShellExecution` 就配了 audit + block 两个脚本），但**没写多 hook 的合并/优先级规则**（不臆测）。
- 坑：HTTP MCP 工具上 `preToolUse` **忽略** `updated_input`，`postToolUse` 只收到 `{"redacted": true}` 且不能用 `updated_mcp_tool_output` 替换；`sessionStart` 的 `continue`/`user_message` "current callers do not enforce them"；`preCompact` 只能返回 `user_message`，不能阻止压缩；Windows 下命令经 PowerShell，JSON 走 stdin。

### 2.6 OpenAI Codex CLI（进程外，Claude 兼容）

Codex 之前确实没有 hook；现在有，且是**按 Claude 形状做的**。feature flag 原文：`/// Enable Claude-style lifecycle hooks loaded from hooks.json files.`（`codex-rs/features/src/lib.rs`，`Feature::CodexHooks`）。管理面还支持 `allow_managed_hooks_only`（[docs/config.md](https://github.com/openai/codex/blob/main/docs/config.md)）。

**事件 14 个**（`codex-rs/hooks/src/lib.rs` 的 `HOOK_EVENT_NAMES`）：
`PreModelRequest`、`PostModelRequest`、`PreToolUse`、`PermissionRequest`、`PostToolUse`、`PreCompact`、`PostCompact`、`SessionStart`、`SessionEnd`、`UserPromptSubmit`、`SubagentStart`、`SubagentStop`、`Stop`、`Interrupt`。

**`PreToolUse` 的解析**（`codex-rs/hooks/src/events/pre_tool_use.rs`，`parse_completed`）：
- exit 0 + `hookSpecificOutput.permissionDecision: "deny"` → 阻断，理由取 `permissionDecisionReason`，落成 `HookRunStatus::Blocked` + Feedback。
- exit 0 + `"allow"` + `updatedInput` → 改写（`updatedInput` 按**完成顺序**取最后一个，不是配置顺序）。
- exit 0 + `"allow"` **无** `updatedInput` → 判为 `Failed`（"unsupported permissionDecision:allow"），**放行**——allow 本身没意义。
- `"ask"` → `Failed`（"unsupported permissionDecision:ask"），**放行**。
- 旧版 `{"decision":"block","reason":"…"}` → 仍被接受并阻断（测试名 `deprecated_block_decision_blocks_processing`）。
- exit `2` → 必须往 stderr 写非空理由才阻断；stderr 为空则 `Failed`（"exited with code 2 but did not write a blocking reason"）。
- 纯文本 stdout 被忽略；**长得像 JSON 但解析失败** → `Failed`，不会静默变成无操作。
- async handler（`"async": true`）`can_apply_control_effects()` 为 false：不能阻断、不能改写。

**对我们的启发**：Codex 把「不支持的决定值」当**失败并放行**，而不是当拒绝——因为把 `ask` 误读成 `deny` 会静默改变策略。这个「未知即不生效、并记录失败」的选择值得抄。

### 2.7 OpenCode（进程内插件，v2 与 v1 两套）

**v2（当前）**：hook 挂在域对象上，`await ctx.tool.hook("execute.before", (event) => { … })`（[Server 文档](https://opencode.ai/docs/build/plugins/server)）：

```ts
await ctx.tool.hook("execute.before", (event) => {
  if (event.tool === "read") console.log(event.input)
})
await ctx.permission.hook("evaluate", async (event) => {
  event.effect = "deny"      // "allow" | "ask" | "deny"
  event.message = "reason"
})
```

- **工具前 hook 没有返回值**：事件是**可变草稿**，改写 = 直接改 `event.input`；**拒绝没有 typed 字段**（文档只演示观察与替换输入）。
- **权限有 typed 三态**：`PermissionEvaluation.effect: "allow" | "ask" | "deny"` + `message`；规则是"显式 deny 是终局，不调 hook"、"hook 只对 allow 和 ask 跑"、`message` 会成为拒绝理由。
- 组合：**按插件顺序跑，后者能看到前者改过的值**（"OpenCode runs them in plugin order, so later hooks see changes made by earlier hooks"）。
- 其它 seam：`session.hook("prompt" | "context" | "compaction" | "retry" | "http.request" …)`、`shell.hook("create.before")`（可改 command/cwd/timeout/env）。

**v1（旧，仍支持）**：plugin 函数返回 hooks 对象（[v1 文档](https://opencode.ai/v1/docs/plugins)）：

```ts
"tool.execute.before": async (input, output) => {
  if (input.tool === "read" && output.args.filePath.includes(".env")) {
    throw new Error("Do not read .env files")   // 文档示例：抛异常即拒绝
  }
}
```

即 **v1 用「抛异常」表达拒绝**，理由就是 `Error.message`；`tool.execute.after` 改 `output.title/output.output/metadata`；`experimental.session.compacting` 改 `output.context` / `output.prompt`。

v1 的类型定义（`@opencode-ai/plugin@1.19.6`，`dist/index.d.ts`）里另有审批 hook，形状是**可变输出对象**：

```ts
"permission.ask"?: (input: Permission, output: { status: "ask" | "deny" | "allow" }) => Promise<void>;
```

注意两件事：三态里**没有理由字段**（想给模型一个理由只能另找通道），且它是 `output.status` 原地改——与 `tool.execute.before` 的 `{ args }` 一起，构成"改事件即表态"的流派：**没有返回值，只有对可变参数的副作用**。

**两种表达并存本身就是坑**：v2 没有 typed 拒绝字段，只能靠「改事件 / 抛错 / 在 permission hook 里改 effect」三条路。

### 2.8 GitHub Copilot CLI（进程外）

**事件 14 个**（[hooks reference 源文件](https://github.com/github/docs/blob/main/content/copilot/reference/hooks-reference.md)）：
`agentStop`、`errorOccurred`、`notification`、`permissionRequest`、`postToolUse`、`postToolUseFailure`、`preCompact`、`preToolUse`、`sessionEnd`、`sessionStart`、`subagentStart`、`subagentStop`、`userPromptSubmitted`、`userPromptTransformed`。

**`preToolUse` 输出（逐字）**：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `permissionDecision` | `"allow"`、`"deny"`、`"ask"` | 空输出 = 默认行为；cloud agent / autopilot 下 `"ask"` 按 `"deny"` 处理 |
| `permissionDecisionReason` | string | **deny 时必填**，理由是"shown to the agent" |
| `modifiedArgs` | object | 替换工具参数 |

**审批单独一个事件**：`permissionRequest` 返回 `behavior: "allow" | "deny"`、`message`（"Reason fed back to the LLM when denying"）、`interrupt`；返回 `{}` 落回正常权限流程。`postToolUse` 返回 `modifiedResult: { resultType: "success", textResultForLlm }` + `additionalContext`（多个 hook 的 context 用 `"\n\n"` 拼接、封顶 10 KB）。

**组合语义**：所有来源的 hook 都会跑；**`preToolUse` 任一 hook 返回 deny 即阻断**；`permissionRequest` 的输出"merged with later hook outputs overriding earlier ones"（后者覆盖前者）。

**坑**：
- `preToolUse` **command hook 是 fail-closed**：崩溃、exit 2、任何非零退出都拒绝工具调用，**哪怕 stdout 写了 `permissionDecision: "allow"`**；但**超时永远 fail-open**（含 policy hook）。HTTP hook 则 fail-open。
- stdout 协议很讲究：逐行扫描 `{"type":"progress", …}` 当进度并**从输出里剔除**，剩下的拼起来做一次 `JSON.parse`；两条最终 JSON 会拼成非法 JSON 而被忽略。
- `postToolUse` 的 `modifiedResult` 如果 `resultType: "failure"`，会转去触发 `postToolUseFailure`。
- `agentStop` 连续 block 8 次后被强制结束（防跑飞）。

### 2.9 Qwen Code（进程外，Claude 形状 + 更严的必填）

四种执行器：`command`、`http`、`function`（仅 session 级，不公开）、`prompt`（LLM 判定）（[hooks 文档](https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md)）。

**`PreToolUse` 输出**：
- `hookSpecificOutput.permissionDecision`：`"allow" | "deny" | "ask"`（**REQUIRED**）
- `hookSpecificOutput.permissionDecisionReason`：说明（**REQUIRED**，连 `allow` 也要求）
- `hookSpecificOutput.updatedInput`：**整体替换**输入，"not merged with the original: a field you leave out is removed"
- `hookSpecificOutput.additionalContext`：追加到这次工具结果（无论 decide 是什么都投递）

`"ask"` 语义写得最细：**暂停并让用户确认，取代常规审批**，"no permission rule, approval mode (including YOLO) or PermissionRequest hook approves the call instead"；无法提示的场合（headless、后台子代理）**回落为 deny**。

**组合语义**：默认**并行**（"By default, hooks execute in parallel"）；`sequential: true` 时逐个跑且"Sequential hooks can modify input for subsequent hooks in the chain"；并行时所有 hook 看到**同一份**输入，`updatedInput` 取**配置顺序最后一个**，任何一个 hook 交出非法 `updatedInput` 就**中止调用**。

**坑**：旧字段 `hookSpecificOutput.tool_input` 只影响**下一个 sequential hook 的输入**，永远不影响真正执行；同时给 `updatedInput` 时后者胜。`updatedInput` 来自 async hook 会被忽略。

### 2.10 Cline（进程外脚本 + SDK 进程内两套）

- **文档现状**：`docs.cline.bot/customization/hooks` 正文只剩一句 "See details under SDK Plugins page"。
- **脚本式 hooks**：放在 `.clinerules/hooks/`（工作区）或 `~/Documents/Cline/Hooks/`（全局），"must be named exactly after their event with no file extension"，stdin 收 JSON，stdout 返回 `{ "cancel": true, "errorMessage": "…" }`（[.clineignore 文档里的完整示例](https://docs.cline.bot/customization/clineignore)）。这是在调研里见到的**第二种原子拒绝形状**：`cancel` 布尔 + 独立 `errorMessage`——布尔与理由分家，正是我们想避免的。
- **SDK 插件**：`hooks` 对象里有 `beforeRun`、`afterRun`、`beforeModel`、`afterModel`、`beforeTool`、`afterTool`、`onEvent`；文档定位是"Observe or audit tool calls"（[Plugins Overview](https://docs.cline.bot/sdk/plugins)），阻断要走 hook 或 approval policy。

### 2.11 Kiro（进程外）

`.kiro/hooks/*.json`，每条 hook = `trigger` + 可选 `matcher` + `action`（`command` 或 `agent` prompt）（[Hooks](https://kiro.dev/docs/hooks/)）。返回值**只用退出码**（[Hook actions](https://kiro.dev/docs/hooks/actions)）：

- exit `0`：stdout 进上下文（`SessionStart`、`UserPromptSubmit`）或忽略（其它）
- exit `2`：对 `PreToolUse`、`PreTaskExec` **阻断**
- 其它非零：hook 失败；`UserPromptSubmit` 仍会把 prompt 发出去，其它 trigger 警告后继续
- `timeout_ms` 默认 30s；`cache_ttl_seconds` 可缓存成功结果

即：**没有 JSON 决定字段**，理由只能走 stderr。

### 2.12 Amp（进程内 TypeScript 插件）

`amp.on('tool.call', async (event, ctx) => …)`（[Plugin API](https://ampcode.com/docs/plugin-api)）：

```ts
return { action: 'allow' }
// 或
return { action: 'reject-and-continue', message: `Kitchen sink rejected ${event.tool}.` }
```

- **判别联合 `action` + `message`**，拒绝与理由同在一个对象；`reject-and-continue` 这个名字直接说明"拒绝这次调用但对话继续"。
- **问人不在返回值里**：`const ok = await ctx.ui.confirm({ title: 'Allow …?', … })`，hook 自己 await UI，再按结果返回 allow / reject。
- `tool.result` 事件观察结果；`session.start` 等生命周期事件同机制。
- 组合语义：官方页未写多插件合并规则（**不臆测**）。

> 该页只逐字给了 `allow` 与 `reject-and-continue`，是否还有 `reject-and-stop` 等取值未在抓到的正文中出现，未证实。

### 2.13 Continue（进程外，Claude 兼容）

CLI 有一套 Claude Code 兼容 hooks（AGENTS.md 里记作 `src/hooks/`，即 `extensions/cli/src/hooks/`；[官方 AGENTS.md](https://github.com/continuedev/continue/blob/main/extensions/cli/AGENTS.md)）：
- 配置从 `~/.claude/settings.json`、`~/.continue/settings.json`、项目级、项目本地级**按优先级合并**
- **退出码语义**：`0` 继续，`2` 阻断（stderr 变反馈），其它非零 = 非阻断错误
- 可选 JSON 输出带 `hookSpecificOutput`
- 已实现 `command`、`http`；`prompt`/`agent` "not yet implemented"

仓库 issue 里列了 17 个事件名（[#11115](https://github.com/continuedev/continue/issues/11115)），与 Claude Code 对齐。

### 2.14 没有 hook 的 / 未能证实的

- **Aider**：没有生命周期 hook。官方 options reference 里可扩展面只有 `--lint-cmd` / `--test-cmd` / `--auto-lint` / `--notifications-command` / `--commit` 这类一次性命令（[Options reference](https://aider.chat/docs/config/options.html)），没有"工具调用前"这种接缝。
- **Roo Code**：**未发现一手 hook 文档**。`docs.roocode.com/features/hooks` 302 到 `roocodeinc.github.io`，该路径 404（2026-11-29 实测）。第三方安装器声称 Roo 读 `~/.roo/hooks.json` 并有 `preToolUse`/`postToolUse`/`stop` 等事件（[二手，未证实](https://github.com/samvallad33/vestige/blob/main/hooks/runtimes/roo-code/README.md)）。另有第三方 skill 地图直接写 "No dedicated upstream hooks surface"（[二手](https://github.com/dyoshikawa/rulesync/blob/main/.rulesync/skills/rulesync-feature-research/references/roo.md)）。

---

## 3. 我们的现状（对照用的事实）

- 形状：`packages/domain/src/agent/types.ts:1577`（`HookMap`），`before_tool` 是 `{ block?: { reason: string } } | undefined`（`:1587`）。
- 机制：`packages/domain/src/agent/hooks/registry.ts:38` 按注册顺序跑，`:44` 逐字段合并进 `decided` 并回灌 `current`，`:55` 的 `defined()` 丢弃 `undefined` 字段；无处理器或全不表态时 `apply` 返回 `undefined`。
- 引擎：`packages/domain/src/agent/agent.ts:2438` 调 `before_tool`，`:2444` 判 `decided?.block !== undefined`，`:2447` 造一条错误结果（`createErrorToolResult(decided.block.reason || "Tool execution was blocked")`）——即**拒绝的产物就是一条普通的工具错误结果**，模型看得见，且不会再问人（审批是 `approveToolCalls`，`:2471`）。
- **一个隐性第二通道**：`:2454` 的 `catch` 把处理器抛出的异常也变成 `createErrorToolResult(messageOf(error))`——也就是说**抛异常今天已经等于拒绝**，理由取 `error.message`。这与 OpenCode v1 的做法撞上了，但不是我们声明的协议。

---

## 4. 对 `before_tool` 返回值的启示（**建议**，非事实）

### 4.1 候选形状

```ts
// A. 现状：block 里套 reason，两层可选
{ block?: { reason: string } }

// B. 原子单字段：deny 的值就是理由
{ deny: { reason: string } }        // 或 { deny: string }

// C. 判别联合：决定 + 理由两个平级字段
{ decision: "deny"; reason: string }

// D. 权限三态
{ permission: "allow" | "deny" | "ask"; reason?: string }

// E. 抛异常
throw new ToolBlockedError(reason)

// F. 动作枚举（Amp 形状）
{ action: "reject-and-continue"; message: string }
```

### 4.2 逐一对照我们的语义

| 形状 | 逐字段合并 | 后注册者能精修 | `undefined` 不表态 | 「审批不是 hook」 | `after_tool` 同构 |
| --- | --- | --- | --- | --- | --- |
| A `{ block?: { reason } }` | ✅ 一个字段 | ✅ 后者整体替换 `block`（含 reason） | ✅ | ✅ 无 ask | ✅ `{ content }` |
| B `{ deny: { reason } }` | ✅ 一个字段 | ✅ 同上，且语义直白 | ✅ | ✅ 无 ask | ✅ |
| C `{ decision, reason }` | ⚠️ 两个字段各自合并 | ⚠️ 能出现"A 的决定 + B 的理由"；B 只想补理由也得写 `decision` 才不显得没表态 | ✅（但更易被误读） | ✅ 可只留 deny 枚举 | ⚠️ 与 `{ content }` 不同构 |
| D `{ permission: … }` | ⚠️ 一个字段 | ✅ | ✅ | ❌ 引入了 `ask`，与引擎审批**两套问人** | ⚠️ |
| E `throw` | ❌ 绕过合并：先抛者终止整条链 | ❌ 后面的处理器根本不跑 | ❌ 无法用返回值表达"不表态" | ✅ | ❌ 不适用于 `after_tool` |
| F `{ action, message }` | ⚠️ 两字段 | ⚠️ 同 C | ✅ | ⚠️ 名字里带 continue/stop，会把"是否继续"塞进 hook | ⚠️ |

关键点只有三条：

1. **A/B 是唯一让"决定 + 理由"不可能被拆开的形状**。C 的两个平级字段在逐字段合并下会串味：handler1 返回 `{ decision: "deny", reason: "因为 A" }`，handler2 只想补一句上下文而返回 `{ reason: "因为 A，且 B" }`——最终是 deny + 新理由，看似正常；但 handler2 若返回 `{ decision: undefined, reason: "…" }` 或只想拒绝却漏写 reason，就会出现"有决定没理由 / 有理由没决定"的半状态。A/B 不会有这种状态。
2. **`ask` 不该进来**。业界把审批拆成独立事件正是为了不混：Claude Code 有 `PreToolUse` + `PermissionRequest`，Copilot 有 `preToolUse` + `permissionRequest`，Codex 有 `PreToolUse` + `PermissionRequest`，Qwen 有 `PreToolUse` + `PermissionRequest`，OpenCode 把三态放在 `permission.hook("evaluate")` 而不是工具 hook。**唯一把 `ask` 放进工具前 hook 的是 Cursor**（`permission: allow|deny|ask`），而它的 `preToolUse` 里 `ask` "is accepted by the schema but not enforced today"——即连 Cursor 自己都没在通用工具 hook 上落地 `ask`。这直接支持我们「`before_tool` 只能拒绝」的切法。
3. **三态不是问题，缺理由才是**。OpenCode v1 的 `permission.ask` 就是 `"ask" | "deny" | "allow"` 三态、**没有理由字段**；结果是想告诉模型"为什么"只能借别的通道。反过来，Claude Code / Copilot / Qwen 都把 `permissionDecisionReason` 做成与决定同级的必填项。结论：**无论几个状态，理由必须与决定绑在一起**。

### 4.3 三个具体建议（按收益排序）

**建议 1（主推）：把 `block` 改名 `deny`，并去掉两层可选。**

```ts
/** 拒绝一次工具调用；理由原样成为模型看到的错误结果。 */
type BeforeToolDecision = { deny: { reason: string } };

before_tool: (event: { … }) => MaybePromise<BeforeToolDecision | undefined>;
```

- 收益：`deny` 读起来就是"拒绝"，与业界（Claude mods 的 `{ deny }`、Cursor/Copilot 的 `permissionDecision: "deny"`）同名；`reason` 从可选变必填，`agent.ts:2447` 那句 `|| "Tool execution was blocked"` 的兜底就只在处理器返回畸形数据时兜底，而不是常态。
- 代价：动了公开类型与所有处理器（本仓库目前只有宿主注册，改动面小）；`deny` 与 `after_tool` 的 `content` 仍是两个不同名词，但都符合"字段名 = 主角"。
- 与合并语义：一个字段、原子对象，后者整体覆盖前者——**这正是我们文档里写的"精修而不是推翻"**（`types.ts:1569`）。

**建议 2（若想要更强的可读性）：保留枚举但只留两个值。**

```ts
{ decision: "deny"; reason: string }
```

比 B 差的地方是两字段可能被拆；比 B 好的地方是将来若要加 `"defer"`（Claude Code 的做法：本轮结束、之后续跑）时有位置。若采纳，必须**成对校验**：只给 `decision` 没给 `reason` 视为畸形（像 Copilot 的 "Required when decision is deny"），且合并时把两者当一个整体处理。这会让 `registry.ts` 的 `defined()` 之外再多一条"字段耦合"规则，不划算。

**建议 3（配套决定）：明确禁止用抛异常拒绝。**
今天 `agent.ts:2454` 的 `catch` 让抛异常事实上等于拒绝（OpenCode v1 的协议），但它绕过注册表：**先抛者终止整条链**（后面的处理器不跑）、无法表达"不表态"、`after_tool` 没有对应物。要么在文档里写死"处理器抛异常 = bug，不是拒绝"，要么把 catch 改成"记一条 `hook_error` 日志 + 视为未表态"。二者都比让它默默生效好。

**不建议**采纳 `{ permission: "allow" | "deny" | "ask" }`：`allow` 在我们的架构里没有意义（"沉默 ≠ 允许"，允许仍要过审批），`ask` 会造出第二套问人。Cursor 自己的 `preToolUse` 就没落地 `ask`，是最好的反证。

---

## 5. 来源清单（均于 2026-11-29 访问）

**Claude Code / Agent SDK**
- Hooks reference：https://code.claude.com/docs/en/hooks （原始 markdown：https://code.claude.com/docs/en/hooks.md ）
- Agent SDK hooks：https://code.claude.com/docs/en/agent-sdk/hooks
- mods（进程内函数 hooks）：https://code.claude.com/docs/en/plugins/mods/events

**Gemini CLI**
- https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/index.md
- https://github.com/google-gemini/gemini-cli/blob/main/docs/hooks/reference.md

**Cursor**
- https://cursor.com/docs/hooks

**OpenCode**
- v2（当前）Server / Hooks：https://opencode.ai/docs/build/plugins/server
- v1（旧）：https://opencode.ai/v1/docs/plugins
- v1 类型定义：https://unpkg.com/@opencode-ai/plugin@1.19.6/dist/index.d.ts

**GitHub Copilot CLI**
- 文档源文件：https://github.com/github/docs/blob/main/content/copilot/reference/hooks-reference.md
- 渲染页：https://docs.github.com/en/copilot/reference/hooks-reference

**OpenAI Codex CLI**
- https://github.com/openai/codex/blob/main/codex-rs/hooks/src/lib.rs
- https://github.com/openai/codex/blob/main/codex-rs/hooks/src/events/pre_tool_use.rs
- https://github.com/openai/codex/blob/main/codex-rs/hooks/src/types.rs
- https://github.com/openai/codex/blob/main/codex-rs/features/src/lib.rs
- https://github.com/openai/codex/blob/main/docs/config.md

**Qwen Code**
- https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md

**Cline**
- https://docs.cline.bot/customization/hooks （正文指向 SDK）
- https://docs.cline.bot/sdk/plugins
- https://docs.cline.bot/customization/clineignore （`cancel`/`errorMessage` 示例）
- https://cline.bot/blog/cline-v3-36-hooks （官方发布说明）

**Kiro**
- https://kiro.dev/docs/hooks/
- https://kiro.dev/docs/hooks/actions

**Amp**
- https://ampcode.com/docs/plugin-api
- https://ampcode.com/docs/customize/plugins

**Continue**
- https://github.com/continuedev/continue/blob/main/extensions/cli/AGENTS.md
- https://github.com/continuedev/continue/issues/11115

**Roo Code（未证实）**
- 二手：https://github.com/samvallad33/vestige/blob/main/hooks/runtimes/roo-code/README.md
- 二手：https://github.com/dyoshikawa/rulesync/blob/main/.rulesync/skills/rulesync-feature-research/references/roo.md
- 一手入口已失效：https://docs.roocode.com/features/hooks → 302 → https://roocodeinc.github.io （404，2026-11-29）

**Aider**
- https://aider.chat/docs/config/options.html （只有 lint/test/commit/notifications 命令，无 hook）
