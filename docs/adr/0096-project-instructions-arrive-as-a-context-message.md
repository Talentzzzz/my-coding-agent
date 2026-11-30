# 0096：项目指示走 `<system-reminder>` 的 user 消息——它不再是 system prompt 的第四段

日期：2026-11-30 · 状态：已接受，**已落地**（`npm run check` 绿——五模块 tsc、tokens 与
check-layering；`smoke-prompt-content` 新增七条断言全绿，工具 / 会话 / 技能 / 账本视图 / 重放 /
恢复 / 订阅 / 审批系列 smoke 全绿；`smoke-projection` 一条与 `smoke-stream` 三条为票前既有失败；
另用一只假 `fetch` 抓过一次装配后的请求体：`system` 里没有项目指示，`messages[0]` 是
「`<system-reminder>` 块 + 用户的第一句话」）
部分取代：[0038](0038-prompt-split-systemprompt-instructions.md) 决定 1 的「四段拼装」里的项目说明
一段与决定 3「收集完的文本交给 `systemprompt` 拼」，[0048](0048-instructions-manager.md) 决定 1 里
`instructionsForRun` 的产物形态（「折成 prompt 的第四段」），[0039](0039-request-prompt-inlined.md)
第 33 行记的 `buildSystemPrompt({ …, projectInstructions })` 形状。
不取代：两篇的拆包、端口、收取时机与预算；0036 的 `collect` 半；0051 的「压缩量的是整个请求」；
0081 的「窗口就是账本投影」；0082 的「不回到包装记录」。

## 背景

项目指示一直是 system prompt 的最后一段——身份、环境、工具、技能清单之后（文档里从四段时代起一直
叫它「第四段」，技能加进来之后它其实是第五段；下面沿用旧叫法）：

```
## Project instructions
The user's project ships these instructions. Follow them.

### AGENTS.md
…
```

这一段的文本由 `InstructionsManager.instructionsForRun` 折好、在进入运行循环之前收一次（ADR-0048），
交给 `buildSystemPrompt` 拼进那份整轮冻结的 system prompt（ADR-0038、ADR-0039）。三条理由各自都对
不上这一段的性质：

1. **身份（主因）**。它既不是系统政策（不随项目变的那套「怎么工作」的规矩），也不是用户刚说的一句
   话——它是应用替这个目录带上的上下文。挂在两端中的任何一端，都会让模型在一个错误的位置去找它的
   分量；而它又不该被当成「用户说的话」，所以也不能简单并进第一条用户消息的正文。`<system-reminder>`
   正是这条 wire 上「应用注入的上下文」的既有写法：它是消息（跟着对话走、不占系统前缀），但带一个
   模型认识的标签，说明它不是用户的请求。
2. **缓存（结构性理由，今天只是部分兑现）**。system prompt 是整条请求里最稳定的那一段，也是
   provider 的 prompt cache 先命中的前缀。项目指示是**随工作目录而变的数据**——把它拼在系统前缀上，
   等于让「这个仓库的规矩」决定整条前缀的形状；挪进消息之后，system 那一份就只剩政策。**诚实的限度**：
   本仓的 system prompt 今天还带着 `## Environment` 里的 cwd 与日期，所以它实际上已经是「每个会话
   一份」，把项目指示挪走并不会让前缀跨项目逐字相同。这条收益要等 cwd 与日期也搬出去才兑现；本 ADR
   只把项目数据搬走，不顺手改环境段（那是另一件事）。
3. **形状**。`systemprompt` 是纯函数、只收一段已折好的文本（ADR-0038 拆包时定下的分工）；而这段
   文本的收集时机、预算与标签规则全在 `instructions` 子包。两包之间的那一次拼接，本质上是「把数据
   拼进政策」。

业界已经踩过同一条沟。Claude Code 的 CLAUDE.md 不放在 system prompt 里：它在请求装配时经
`prependUserContext()` 包成 `<system-reminder>` 块，作为第一条 `isMeta` 用户消息插在消息数组最前面
（会话开始时 memoize 计算一次）；系统提示词里另有一句说明这个标签是什么——「Tool results and user
messages may include `<system-reminder>` tags. They contain useful information and reminders added by
the system, unrelated to the specific tool results or user messages in which they appear.」。Claude
Code 自己的取舍写在它的缓存设计里：system 那一段是跨用户全局共享的前缀，随项目变化的文本一律往
消息里挪。Anthropic 的 Messages API 也明说「Consecutive user or assistant turns in your request will
be combined into a single turn」，所以「先一条上下文、再一条用户消息」在 wire 上是合法且读起来连贯
的一轮——本仓的 `convertMessages` 干脆自己就把相邻 user 折成一条，不靠 provider 合并。

参考：<https://github.com/Windy3f3f3f3f/how-claude-code-works/blob/main/docs/03-context-engineering.md>
（§3.7 的注入位置、`prependUserContext` 与缓存理由）、
<https://github.com/AgiFlow/claude-code-prompt-analysis>（抓包得到的 `messages[0]` 形状）。

## 决定

1. **`instructions` 子包的产物变成一条消息的正文。** `instructionsForRun(cwd)` 的签名与时机一字不改
   （进入循环之前一次、32k 预算、最近的放最后、标签是相对工作目录的路径），返回的仍然是
   `string | undefined`，但那段文本现在自带外框：

   ```
   <system-reminder>
   As you answer the user's questions, you can use the following context:
   # Project instructions
   The user's project ships these instructions. Follow them.

   ### AGENTS.md
   …
   </system-reminder>
   ```

   外框住在这一层而不是编排层：`### 标签` 与它回答的是同一个问题——「这一份文件在请求里长什么样」。
   一份都没有时仍然是 `undefined`，请求里不会多出任何东西。
2. **system prompt 去掉第四段，换一句标签说明。** `SystemPromptInput` 删掉 `projectInstructions`；
   `buildSystemPrompt` 的五段变成身份、上下文标签、环境、工具、技能（技能一段仍是 ADR-0042 的清单）。
   新加的那一段只说一件事：消息里可能带 `<system-reminder>` 块，那是应用加的上下文，不是用户说的话，
   当事实读、不当请求答。
3. **编排层在请求装配时把它前置成一条 user 消息。** `prepareContext` 多返回一个
   `instructions: string | undefined`（与窗口同一时刻冻结），循环与 `prepareRequest` 各多收这一个
   实参；`prepareRequest` 组装请求时按 `[system, 上下文消息, …窗口]` 排——因此请求比窗口多一条消息。
   那一条只活在请求里：**不进账本、不发事件、不进快照**，消息的 `timestamp` 取 0（它没有发生时刻）。
4. **它计入固定开销。** `requestOverheadTokens` 多收一段文本：项目指示不在账本里，`estimateTokens`
   看不见它，不在这里量进去，压缩会以为请求比实际小一整块（ADR-0051 的「量的是整个请求」）。
5. **没有项目指示时，请求逐字如旧。** 不写空消息、不留占位。

## 后果

- **请求比窗口多一条消息，wire 上是同一个 user turn 多一个 block**：`prepareRequest` 组出
  `[system, 上下文消息, …窗口]`；infra 的 `convertMessages` 本来就把相邻的 user 消息折成一条
  （`mergeAdjacentUserMessages`，`tool-result` 之后跟 steering 文本走的是同一条路），所以模型收到的
  `messages[0]` 是「reminder 块 + 用户的第一句话」。cache 断点仍落在最后一块（用户的话）上，那一块
  之前——含项目指示——都进缓存前缀。
- **system prompt 不再装项目数据**：那一份现在是纯政策（身份、标签说明、环境、工具、技能）。它今天
  仍带 cwd 与日期，所以还称不上跨项目逐字相同的前缀——但至少一块最多 32k 字符、且每个目录都不同的
  文本离开了它。项目指示本身仍在请求里，只是从「系统前缀」挪到「对话开头」。
- **压缩删不掉它**：它不在账本里，阶梯动不到它；每一个请求都重新前置，于是它在整条运行里始终在。
- **上下文占用照旧被记账**：那 32k 字符现在走 `requestOverheadTokens`，压缩的触发线与 provider 的
  账本仍然同源。
- **账本、事件、快照、客户端零变化**：用户看不到这条消息，会话文件里没有它。
- **多一个 text block 的代价**：`<system-reminder>` 外框与两句话每次请求都发一遍（几十个 token），
  换的是上面两条。

## 不可逆性与代价

改回来要动：`instructions/manager.ts` 的 `section`、`systemprompt/system-prompt.ts` 的一加一减、
`types.ts` 的 `SystemPromptInput`、`agent.ts` 的 `prepareContext` / `runLoop` / `prepareRequest` /
`requestOverheadTokens` 四处签名与组装，以及六份文档（本 ADR、0038 与 0048 的注记、architecture.md、
CONTEXT.md、AGENTS.md）与 `smoke-prompt-content` 的那七条断言。

代价三条：

1. **循环的实参从三样变成四样。** 那一段文本是**磁盘来的冻结值**，既不在账本里、也不在窗口里，
   派生不出来，所以只能是参数。ADR-0082 淘汰的是「把可以现取的东西装进一只包装记录」，不是「循环
   收它的运行事实」；这里不加记录、不加回调，只多一个 `string | undefined`。
2. **模型仍可能误读身份。** `<system-reminder>` 与系统提示词那句说明是全部防线；比 system prompt
   那一段弱一点——但换来的是身份与形状两件事同时对。要更强时应该改那两句文本，不是把它搬回 system。
3. **一条消息的固定成本**：外框与两句话每次请求都发，且必然计入上下文。

## 被取代的是什么

- **0038 决定 1 的「四段拼装」里的项目说明一段**：system prompt 现在是身份、上下文标签、环境、工具、
  技能五段，项目说明不在其中。
- **0038 决定 3（收集完的文本交给 `systemprompt` 拼）与决定 5 的标签位置之外的拼接**：`PROJECT_
  INSTRUCTION_FILES`、预算、`labelOf` 的相对路径规则全部不动，动的只是那一段最终装进哪里。
- **0048 决定 1 的产物形态**：`instructionsForRun` 仍然一次拿全「收取 + 折段」，但这一块是请求开头
  那条 user 消息的正文，不是 prompt 的第四段。
- **0039 记的 `buildSystemPrompt({ …, projectInstructions })` 形状**：那个字段没有了。

## 没有被取代的

- **0038 的拆包**：`systemprompt` / `instructions` 两个平级子包、互不 import（R2）不变；变的只是
  instructions 的产物形态与它们各自的消费者。
- **0048 的时机**：进入运行循环之前一次收取，磁盘上的编辑在下一次运行生效。
- **0036 的端口**：收集仍经 `AgentRepository.collect`，domain 零触盘。
- **0051 的口径**：压缩量的仍是整份请求——项目指示现在从 system 那半挪到了开销参数里，量到的是同一笔。
- **0081 / 0082**：窗口仍是账本投影，请求仍是按请求装配出来的那一只；项目指示那条消息是请求比窗口
  多出来的部分，不是窗口的一部分。
- **系统的其余段落**：身份、环境、工具、技能（含 ADR-0042 的清单形状）一字不改；唯一的新增是那句
  解释 `<system-reminder>` 的上下文标签段——它是这次搬家的另一半，没有它模型会把项目指示读成用户的
  一句话。
