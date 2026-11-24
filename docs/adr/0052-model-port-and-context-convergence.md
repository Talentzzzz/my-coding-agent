# 0052：模型请求立兄弟端口 `ModelPort`——`Summarize` 接缝退场，context 包收敛为两个作用的公开面

日期：2026-11-24 · 状态：已接受，**已落地**（实现归票 01/02、smoke 归票 03、文档归本票，spec 见
`.scratch/model-port-context/`；`npm run check` 绿——R2 的合法住址清单收根 `model-port.ts`；
四个压缩事件、spill 路径与文案、三段摘要 prompt 文本、引擎重试面零变化）
部分取代：[0050](0050-context-request-window-and-budget.md)（**字面**——`ContextRequest` 重新收
模型值与 signal；0050 的「只收值」精神保留：收配置行与档位，不收 `Model` 对象、不收
`ChatTransport`）、[0036](0036-agent-repository-one-interface.md)（**措辞**——「唯一的端口」指
存储域；端口归一按外界分两份：盘一个 `AgentRepository`、模型一个 `ModelPort`，注记见该篇）
不取代：0036 的单接口 `AgentRepository`、「不设 ports 包」与「子包不自带仓储」（ADR-0034）、
[0037](0037-context-split-from-session.md) 的拆包与「阈值从窗口现算」、
[0049](0049-spill-decision-into-context-manager.md) 的两个时机一个主语、
[0051](0051-compaction-measures-whole-request.md) 的整请求计量。

**注记（2026-11-24，[0053](0053-model-port-the-only-road.md)）**：决定 1 的「一个方法
`complete(request): Promise<AssistantMessage>`——一次性补全、**不流式**」契约与
`cacheRetention: "none"` 固定在实现内，已被 ADR-0053 **显式取代**：端口统一为流式的
`request(model, context, options?): AssistantMessageEventStream`，`complete` 与
`modelPortOf(chatTransport)` 工厂随之消亡，「一次性」降为摘要消费方自己的用法
（`await stream.result()`）、`cacheRetention` 降为摘要调用方的实参；取代理由（pumpAttempts
的三件事全骑在流上）与「不流式」的结局记录在 0053 的决策记录里。0052 的其余内容——兄弟端口
身份、不挂 `AgentRepository`、「只收值」（不收 `Model` 对象、不收 `ChatTransport`）、无重试
循环、context 包公开面收敛、R2 合法住址清单收根 `model-port.ts`——**原样有效**；本文按落地
时的原文保留，未改写。

## 背景

两件事，同一次讨论里暴露。

**子包无法自然调用模型。** R2（子包互不 import）挡住了 llm，于是每一个需要模型调用的子包功能
都要编排层闭包一次模型、密钥与取消点递进来。现役的例子只有压缩摘要：`Agent.compactFor` 构造
`Summarize` 回调（会话的模型、密钥、端点、`cacheRetention: "none"`、catalog 检查），经
`ContextRequest.summarize` 递进 context 包（ADR-0037 决定 5）。这条缝能用，但它是手写的——
类型不保证形状、机器不检查路径，而「调一次模型」本应是像触盘一样的环境能力。接缝体操随需求
线性增长：下一个要调模型的子包功能（例如会话标题生成）就得再发明一条。

**context 包的公开面与它的真实职责不对应。** 它的真实职责只有两个——请求前把上下文收进窗口的
阶梯压缩；工具调用后把大结果落盘。但包面与此错位：11 个公开类型（三个 fact 类型与事件契约
重复、`SummarizeRequest` 纯包装、`CompactionPreparation` 与 `CompactionResult` 重叠、单字段
options 袋）、三个公开 record 动词（外层可绕过阶梯直接改账本视图）、子包 index 转出约二十个
符号。读包的人在定义的雾里猜接口。

## 决定

1. **兄弟端口 `ModelPort`**（domain 根 `model-port.ts`，与存储端口归一文件 `agent-repository.ts`
   并排、同级）：一个方法 `complete(request): Promise<AssistantMessage>`——一次性补全。语义契约
   写进接口文档：**不流式**（内部收干事件流、只回终局消息）、**无工具声明**、**无重试循环**
   （重试策略归引擎）、`cacheRetention: "none"` 固定在实现内、取消经 signal（abort 照旧折成
   `stopReason: "aborted"` 的终局消息）。请求只收值：模型配置行 + `thinkingLevel?` +
   `systemPrompt?` + `prompt` + `maxTokens` + `signal?`——`systemPrompt` 亦为可选，与
   `thinkingLevel?` 同理：编排层解析出的值本可缺席，缺席即请求无 system 段；不收 `Model` 对象、
   不收 `ChatTransport`，「只收值」是 ADR-0050 精神的延续。名字用 `ModelPort` 不是
   `ModelRepository`——它不仓储任何东西。窄端口：未来的第二个消费者出现再扩，不预置
   tools/stream。
   **实现与缺省**：`modelPortOf(chatTransport)` 工厂今天住 llm 包（实现半仍住 domain 的现状
   延续——R1 允许 infra→domain；llm 拆分落地后工厂随实现半搬 infra，端口面与消费者不动）；
   `CreateSessionAgentOptions.modelPort` 可选，缺席时缺省
   `modelPortOf(chatTransport ?? anthropicMessages)`——与 `chatTransport` 的既有缺省是同一性质的
   wart，随 llm 拆分票一起清算，本票不动。组合根透传（补记）：`HubOptions` 已随 ADR-0047 退场，
   透传实际落在 `StartOptions.modelPort`（`packages/app/src/types.ts`）。
2. **`Summarize` 接缝退场**：`Summarize` / `SummarizeRequest` 类型、`ContextRequest.summarize`
   字段、`compactFor` 的闭包（catalog 检查 + `unconfiguredStream` + `cacheRetention` 那几行）
   全部消亡。摘要的模型选择照旧走会话现行的 `resolvedSettings`——「用哪个模型」是编排层解析成
   **值**递入的设置事实，端口不解析设置（ADR-0013 纪律不变）；`ModelManager` 职责不动。
3. **`ContextRequest` 重新收模型值与 signal**：对 ADR-0050 字面的**显式反转**——0050 当年移出
   `Model` 与 `signal` 的理由是「回调闭包拿着」，接缝退场后值必须旅行。0050 的「只收值」精神
   保留（见决定 1）。`abort` 与失败的判别仍住编排层（`compactFor` 发事件那一行看 signal，
   ADR-0050 决定 4 不动）；摘要调用改走端口——`compact` 的签名从「收 summarize 回调」改为
   「收端口 + 模型值 + signal」，三段 prompt 文本、预算函数（80% × 16384 与模型上限取小）、
   失败判别（error / length / aborted / toolCall 妄图 / 空摘要）逐字节与逐分支不变。
   公开面随之收窄一处，补记在案：`Agent.maybeCompact` / `compact` 删除了 `chatTransport?`
   参数——模型访问归构造端口后的直接后果；调用方仅 smoke，已同步；REST 面未动。
4. **context 包公开面收敛为两个作用**。公开面恰好是两个作用对应的符号：
   - 子包 index 只出六个：`ContextManager`、`ContextManagerOptions`、`ContextRequest`、
     `ContextOutcome`、`SpillRequest`、`estimateTextTokens`（编排层量 overhead 用，ADR-0051
     维持）。
   - `recordTrimmedArgs` / `recordClearedResults` / `recordCompaction` 转私有方法——没有人能
     绕过阶梯直接改账本视图（ADR-0037 当年立它们的理由「记录动词的新家」已由包内私有兑现）。
   - `TrimmedFact` / `ClearedFact` / `CompactionFact` 内联进 `ContextOutcome`（字段名不变，
     事件消费方零改动）；`CompactionPreparation`、`SummarizeRequest` 消亡；`CompactionResult`
     降为 compaction 实现文件的包内类型。
   - 算法层函数（`compactionThresholdFor` / `shouldCompact` / `estimateTokens` /
     `prepareCompaction` / `compact` / `trimmableMessageIds` / `clearableToolResultIds` /
     `isCacheProbablyExpired` / `isClearedToolResult` / `REFETCHABLE_TOOLS` / `spillPathFor` /
     `archiveToolResult` 一族）不再是子包公开面，但**经 domain 根门面继续转出**——身份标注为
     「smoke 测试缝」（scripts 豁免守卫的既有先例，同 `removeGate`），smoke 的 import 零改形。
   - `prepare` 与 `spillIfOversized` 两个作用、三步阶梯的顺序与语义（ADR-0037 / 0049 / 0051）
     一概不动；trim / clear / compaction / spill 四个实现文件不合并（一概念一文件）。

**决策记录——为什么是兄弟端口而不是并入 `AgentRepository`**：两种形状的注入代价相同（都是
构造多收一个参数），「自然地调到」的收益来自端口化本身，不来自挂在哪个接口上；分歧在**接口
身份**。`AgentRepository` 的接口文档是承重墙——hold 契约三条、「端口面 = 触盘动词」（ADR-0035、
ADR-0036）——塞进 HTTP 会让每个读接口的人问「为什么文件仓储会发请求」；存储的假实现（smoke
与测试的 canned repository）也得跟着学会假装网络。模型不是第五个存储域：它与存储的访问形状
不同（一次性补全 vs 原子读写）、失效纪律不同（每次请求现造 vs 闸内原子）、消费方不同
（阶梯摘要 vs 记账动词）。所以端口归一按**外界**分两份——盘一个、模型一个——两份都是 agent
根的归一文件，都不设 ports 包，R2 的合法住址清单收这两处。

**一处角落行为变化（如实记录）**：`compactFor` 闭包里的 catalog 检查（行不在目录里时走
`unconfiguredStream` 的固定文案）随接缝一起消亡。指向已删/改名模型行的会话，其摘要请求如今
带着 `rowOrPlaceholder` 的占位行发向端口——传输层在装配期快速失败（占位端点说不出现场凭据），
折成一次摘要失败进 `compaction_failed`。不再有那句固定文案，但仍收在既有失败出口内：不抛、
不写 entry、会话原样留下——与「压缩失败被播报」的既有语义同一条路，只是失败的消息文本换了
来源。

## 后果

- **「子包调模型」是一条机器检查的正路**：check-layering 的 R2 合法住址清单收根
  `model-port.ts`，子包 import 它与 import 根 `types.ts` 同一性质；不会再出现第二种模型访问
  形态（下一个消费者出现之前，hooks / tool 等包不动——端口有了第二个真实消费者再扩）。
- **编排层瘦身**：`compactFor` 只剩两件编排层自己的事——把 `resolvedSettings` 解析出的模型值
  与 signal 递进去、把 fact 翻成事件（ADR-0016）。模型、密钥、端点、取消点的闭包体操从编排层
  消失。
- **公开面收敛**：子包 index 从约二十个符号收到六个；读包的人看见的两个动词就是两个作用。
  三个 fact 内联后 `ContextOutcome` 的字段名不变，事件消费方（web UI）与盘上格式零改动。
- **测试面**：smoke-tools / smoke-ledger-view 直接构造 `ContextManager` 的两处补一只假端口
  （canned 实现：记录调用、可编程 stopReason 与正文）；`createSessionAgent` / `openAgent` 的
  调用点零改形（缺省推导吃掉）；smoke-session 的假 transport 经缺省推导
  （`modelPortOf(假 transport)`）继续全覆盖压缩全链。摘要请求的断言面如实为两档：golden 场景
  （精修请求）把 canned 端口记录到的 prompt 全文抄成字面逐字节钉住——spec Testing Decisions
  「摘要请求文本逐字节一致」由此兑现；其余场景用出货常量自拼，钉的只是 `<conversation>` 包装
  格式与预算，prompt 本体不在其列。
- **llm 拆分的铺路**：端口面（根 `model-port.ts`）与实现住址（llm 包的工厂）解耦——实现搬
  infra 那天，端口声明、消费者、smoke 全部不动。

## 不可逆性与代价

改回来要动：根 `model-port.ts` 与 llm 包的工厂、`ContextManagerOptions` / `ContextRequest` /
`ContextOutcome` 三个形状、`compaction.ts` 的 `compact`、`manager.ts` 的构造与折叠一步、
`agent.ts` 的 `compactFor` 与装配、子包 index 与根门面的转出、smoke 的假端口、check-layering
的住址清单，以及六份文档（AGENTS.md / CONTEXT.md / GLOSSARY.md / architecture.md / 本 ADR 与
0050 / 0036 的注记）。

代价三条：

1. **模型值要跟着会话走**：`ContextRequest` 重新带上配置行与档位，编排层取错没有类型拦着——
   与 0050 当年接受的代价同一条，只是方向反转。换来的是没有闭包可以拿着旧模型偷偷用。
2. **占位行的失败文本变了**：见上面那处角落行为变化。诊断时看到的 `compaction_failed` 消息
   来自传输层的装配失败，不再是 `unconfiguredStream` 的固定文案。
3. **缺省推导多一层**：`modelPort ?? modelPortOf(chatTransport ?? anthropicMessages)`——两层
   `??` 叠在同一处装配。它与既有的 transport 缺省是同一个 wart，llm 拆分票一起清算为组合根
   必填；本票不单独修它。

## 被放弃的选项

- **把 `complete` 挂上 `AgentRepository`**：见决策记录。接口身份分歧不是注入代价问题——让
  承重墙的存储接口学会发请求，换来的只是少一个参数，赔上的是接口文档的可读性与假实现的复杂度。
- **保留 `Summarize` 接缝、给回调加第二个消费者**：接缝体操的边际成本随消费者线性增长，而每
  条缝都是手写的、机器不检查的；端口化一次之后，新消费者只是构造多收一个字段。
- **预置流式、工具声明、重试**：窄端口纪律——今天的唯一消费者（压缩摘要）三样都不要；等第二
  个真实消费者出现再扩，不为一 imagined 的需求付接口面积。
- **让端口解析设置**：「用哪个模型」是设置事实，解析归编排层（ADR-0013）；端口收值不收选择。
- **把三个 fact 保留为具名类型**：它们的字段与事件契约逐字重复，`ContextOutcome` 的内联字段
  名不变——具名类型只是给同一组字段起了三个没人单独 import 的名字。
