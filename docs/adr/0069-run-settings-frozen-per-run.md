# 0069：运行级冻结——准备/生命周期/收尾进 `startRun`，设置每个运行读一次

日期：2026-11-27 · 状态：已接受，已落地

注记（2026-12-02）：决定 5 的「`recordSelection` 只在 `session.fileCreated` 时调用」由
[0111](0111-birth-belongs-to-the-port.md) 取代——它挪到本次运行第一次写入之后、无条件调用；
「每运行一次、入口读一次」的结论与冻结语义不变。

取代：[0013](0013-table-holds-live-half-only.md) 的运行期半「每次读取现算 / 下一次请求生效」——
改为「每个运行读一次 / 下一次运行生效」。会话级设置（`mode` 指针、`approval` 增量、模型选择）本来
就不进在飞运行，那一半只是把文档改成事实。0016 的决定 1（引擎是 `Agent` 的私有方法）与决定 6
（服务仍走 `this`）不变；0019 / 0028 的设置所有权不变。

## 背景

`runLoop` 一路长成了三件事的合体：生命周期（清零、`live.activeRun` 登记、abort）、每运行一次的
准备（模型、工具面、技能清单、项目指示、prompt），以及引擎本身（恢复遍、双循环、每请求的填充、
流与工具）。收尾（`finishRun`、丢队列、发布状态、出表）也挂在它的 `finally` 里，与 `runLoop`
的入口 `startRun` 分成两截。

每请求重算的那半边同样在膨胀。`prepareRequest` 在每个请求上跑一次 `resolveSettings`（读
`models.json`、`tools.json`、`sessions.json` 三份文件）、`createModel`、`activeToolsOf`、
`recordSelection`、`buildSystemPrompt`，并把 prompt stringify 一遍量出 `overheadTokens`。对一个
一次运行里模型与工具集**并不会变**的东西，这是每轮一次的磁盘读与拼装。

但真正的覆盖面被高估了：一次运行的会话袋是开跑时重放的快照，所以会话级设置（模式指针、审批增量、
模型选择）从来就不进在飞运行——运行中改它们，下次运行才生效，这一点在本次之前就是事实。每请求
重读的只有三个全局文件：`models.json`（密钥/端点/默认行）、`tools.json`（模式内容/默认集）、
`sessions.json`（会话默认）。把「现算」写成「下一次请求生效」的那句话（ADR-0013 的运行期半），
名不副实。

## 决定

1. **`startRun` 是唯一入口，包住一次运行的全部。** 清零、在飞检查、abort 登记（同步块，到
   `live.activeRun` 赋值之间没有 `await`，202 契约）、每运行一次的准备、调用 `runLoop`、错误处理
  与 `finally` 收尾，全部在这里。三个入口（`createAndPrompt` / `startPromptedRunOn` /
   `respondApprovals`）不变。
2. **设置每个运行读一次、整轮冻结。** 入口一次 `resolveSettings`，派生 `Model`
   （`createModel`）、工具面（`activeToolsOf`）、初始工具链、初始 `Context`。`agent_start` 之后、
   进入循环之前再收一次磁盘文本（`skillsForRun` / `instructionsForRun`），拼出整轮固定的
   `basePrompt`，并量一次 `overheadTokens`。运行期间再改这三个全局文件，**下一次运行生效**。
3. **`prepareRequest` 只做随消息变化的部分。** 账本重放（`compactFor`）、`context` hook 改写、
   system 消息组装，以及用冻结的工具面组装请求。它不再读设置、不再构造模型、不再记录选择、不再
   拼 prompt，直接返回 `Context`（`AgentRequestUpdate` 退场）。（2026-11-29 注记：`overheadTokens`
   的量测回到这里——每次请求按冻结的 prompt 与声明量一次，见
   [0071](0071-runinput-four-slots.md) 文首注记。它是冻结值的纯算术：不读盘、不重拼 prompt、不构造
   模型，本条其余不变；被搬走的仍是那几件读盘与拼装。）
4. **`runLoop` 只收已备好的 `RunInput`。** 恢复遍、双循环、取走点、流、工具、`agent_end` 原样
   保留；模型是常量、工具链整轮固定，不再有每请求的换入与 `live.model` 重写。
5. **`recordSelection` 的调用点从「首个请求」上移到「运行开始」**，且只在 `session.fileCreated`
   时执行：出生会话的选择由 `createSession` 写进快照，此刻还无法按 id 重放（文件在第一个取走点
   之前不存在）。归一化的实际效果不变——盘上基线早退仍在（`recordedOnDisk`），占位行仍不写
   wire id（`isPlaceholderRow` 取代了 `rowFor` 的「查不到行」判据）。

### 不冻结什么

- 消息/账本、压缩阶梯（`compactFor`，消息每请求增长，必须每请求跑）、`context` hook 改写、
  system 消息组装。
- 重试策略（`pumpAttempts` 里的 `retrySettings()` 每次现读，ADR-0028 的模型簇）与工具自己的配置
  （`ToolManager` 每次调用按工具名现读 `tools.json` 里那一块，ADR-0011、ADR-0028 的 11-29 修正）
  ——它们不是 `Settings` 的一部分。
- 审批闸门 `authorize()` 仍每次从盘开袋（见「后果」的既有不一致）。

## 参考

- **pi-mono**：`Agent.runPromptMessages()` → `runWithLifecycle(async (signal) => runAgentLoop(
  messages, createContextSnapshot(), createLoopConfig(options), …))`；`createLoopConfig()` 冻结
  model、thinkingLevel、hooks、`streamFn`，生命周期在 `runWithLifecycle`。
  `packages/agent/src/agent.ts:444-509`、`packages/agent/src/agent-loop.ts:47-160`。
- **openai/codex**：`TurnContext`（`codex-rs/core/src/session/turn_context.rs:377`）在 turn 创建时
  收齐 config 与冻结的 settings，注释明写 “Captured once so later steps do not re-read config
  layers”；`tasks/regular.rs:53` 的 `run()` 只收 `Arc<TurnContext>` + 取消令牌。它的
  `next_step_settings` 支持每步换，本篇**不取**那一层。
- **openai/openai-agents-python**：`Runner._run_impl`（`src/agents/run.py:635`）先解析 `RunConfig`、
  hook、session、max_turns，再进 turn 循环。
- 对照阅读：这四家都不把每请求的请求信封搬到入口——消息重组、压缩、prompt 改写留在循环里。本仓库
  的设置来自磁盘，每请求重读的成本更高，冻结是更贴近 codex / `RunConfig` 的选择。

## 后果

- **换来**：`runLoop` 回到「一轮一轮跑」，生命周期、准备与收尾在一处；每次请求少一次三文件现读、
  一次模型构造、一次 prompt 拼装与 stringify；`RunInput` 是一份能一眼读全的运行事实；运行期行为
  的可见面收成一句话：全局设置改动在**下一次运行**生效。
- **唯一真实损失**：运行中修改 `models.json`（密钥/端点/默认行）、`tools.json`（模式内容/默认集）、
  `sessions.json`（会话默认）不再影响在飞的运行。重试中修密钥也要等下一次运行。
- **`recordSelection` 的归一化时机**从「首个请求」改为「运行开始」；出生会话的 wire id / thinking
  level 归一化推迟到下一次运行（`selectModelRow` 按 name 解析，reload 不受影响）。
- **既有的不一致被显式记下（本篇不修）**：审批闸门 `authorize()` 仍每次 `open(id)` 从盘读，而
  工具面与 prompt 已冻结——运行中改模式可能出现「prompt 没列受闸工具、闸门却会问」。另开票。

## 不可逆性与代价

- 无盘上格式变化，无 wire 变化，无新端点。
- 冻结点一旦上移，`prepareRequest` 就不能再是「唯一读设置的地方」——下一个人想加一个运行期可变的
  设置项时，必须明确它属于「运行开始读一次」还是「每请求现算」，并写进 `RunInput`。
