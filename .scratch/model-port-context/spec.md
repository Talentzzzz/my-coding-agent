# spec：模型端口（ModelPort）与 context 包收敛

来源：2026-11-24 的架构讨论（context 包乱象 → llm 归属 → 端口形状三连决策）。
分诊：`ready-for-agent`。

性质约束（贯穿全程）：**零行为变化**——REST 面、四个压缩事件（`tool_call_args_trimmed` /
`tool_results_cleared` / `compaction` / `compaction_failed`）的字段形状、六种 entry 行、
spill 路径与文案、三段摘要 prompt 文本、引擎重试面全部不变；验收 = `npm run check` +
smoke 全绿。与既有 ADR 的冲突按 layered-modules 的冲突规则处理：**显式引用编号**，不静默
覆盖（见 Further Notes 的 ADR 清单）。术语沿用 `AGENTS.md ## 术语`。

---

## Problem Statement

两个问题，同一次讨论里暴露：

1. **context 包太乱**。它的真实职责只有两个——请求前把上下文收进窗口的阶梯压缩；工具调用
   后把大结果落盘。但今天的包面与之不对应：11 个公开类型（三个 fact 类型与事件契约重复、
   `SummarizeRequest` 纯包装、`CompactionPreparation` 与 `CompactionResult` 重叠、单字段
   options 袋）、三个公开 record 动词（外层可绕过阶梯直接改账本视图）、子包 index 转出约
   二十个符号。读包的人在定义的雾里猜接口。
2. **子包无法自然调用模型**。R2（子包互不 import）挡住了 llm，于是每一个需要模型调用的
   子包功能都要编排层闭包一次模型、密钥与取消点递进来——context 的压缩摘要就是唯一的现役
   例子（`Summarize` 接缝）。接缝体操随需求线性增长，而"调一次模型"本应是像触盘一样的
   环境能力。

## Solution

两件事，一次手术：

1. **立兄弟端口 `ModelPort`**（讨论定案：方案 B，不挂在 `AgentRepository` 上）。domain 根
   声明、与存储端口并排；方法面一个 `complete(request): Promise<AssistantMessage>`——
   一次性补全，不流式、无工具声明、无重试循环。子包构造时按需收它，从此"调模型"是一条
   机器检查过的正路。`Summarize` 接缝随之退场。
2. **context 包收敛为两个作用**。公开面恰好是两个作用对应的符号：`prepare`（阶梯）与
   `spillIfOversized`（落盘）；record 动词转私有；冗余类型消亡或内联；算法层函数降为包内
   实现，经 domain 根门面以"smoke 测试缝"的身份继续可达。

## User Stories

1. 作为 context 包的维护者，我要 `ContextManager` 构造时直接拿到模型端口，所以压缩摘要不再依赖调用方闭包模型、密钥与取消点。
2. 作为编排层（`Agent`），我要从 `compactFor` 里删掉 `summarize` 闭包，所以 `prepareRequest` 的编排只负责解析设置值并递入。
3. 作为未来要调模型的子包作者（例如会话标题生成），我要一条现成的端口可收，所以不必再发明新的回调接缝。
4. 作为任何子包的设计者，我要"子包调模型"只有一条正路（根端口），所以不会再出现第二种模型访问形态。
5. 作为 smoke 作者，我要能注入假端口、或让假 transport 经缺省推导自动接进摘要链，所以摘要行为无需真实 API 即可验证。
6. 作为仓库维护者，我要 context 包的公开面恰好对应它的两个作用，所以读包的人不用在二十个导出里猜哪些是接口。
7. 作为仓库维护者，我要三个 record 动词转为私有，所以没有人能绕过阶梯直接改账本视图。
8. 作为事件消费者（web UI），我要四个压缩事件的字段形状不变，所以 UI 零改动。
9. 作为账本投影（infra 的施加半），我要 entry 形状与重投影逻辑不动，所以盘上格式零变化。
10. 作为 ADR 读者，我要 0050 的反转被显式记录，所以不会有人按旧 ADR 把 signal 再删一遍。
11. 作为架构守卫（check-layering），我要 R2 的合法住址清单包含新的根端口文件，所以子包收端口是机器检查的合法路径。
12. 作为 app 组合根，我要模型访问与存储端口一样有明确的装配点，所以接线只有一个地方可查。
13. 作为 llm 拆分票（未来）的执行者，我要端口面与实现住址解耦，所以实现搬 infra 时端口不动、消费者不重指。
14. 作为 `ContextManager` 的调用方，我要 `ContextOutcome` 形状保持，所以编排层只改取值来源、不改结构。
15. 作为 review 者，我要"挂在哪个接口上"的取舍有记录（兄弟端口 vs 并入 repository），所以这个决定不会被再辩论一遍。

## Implementation Decisions

1. **端口形状**：`ModelPort` 一个方法 `complete(request): Promise<AssistantMessage>`。请求
   只收值：模型配置行 + thinkingLevel + systemPrompt + prompt + maxTokens + `signal?`。
   语义契约（写进接口文档）：一次性补全——不流式（内部收干事件流、只回终局消息）、无工具
   声明、无重试循环、`cacheRetention: "none"` 固定在实现内；取消经 signal，abort 照旧折成
   `stopReason: "aborted"` 的消息。窄端口：未来的第二个消费者出现再扩，不预置 tools/stream。
2. **声明住址**：domain 根新增一个端口归一文件（与既有的存储端口归一文件并排、同级）——
   不设 ports 包（ADR-0034/0036 的纪律不变）；check-layering 的 R2 合法住址清单加它一项。
   名字用 `ModelPort` 不是 `ModelRepository`——它不仓储任何东西。
3. **实现与缺省**：`modelPortOf(chatTransport)` 工厂今天住 llm 包（实现半仍住 domain 的
   现状延续——R1 允许 infra→domain，llm 拆分落地后工厂随实现半搬 infra，端口面与消费者
   不动）。`CreateSessionAgentOptions.modelPort` 可选，缺席时缺省
   `modelPortOf(chatTransport ?? anthropicMessages)`——这与 chatTransport 的既有缺省是同一
   性质的 wart，随 llm 拆分票一起清算为组合根必填；本票不单独修它。`HubOptions` 透传。
4. **Summarize 接缝退场**：`Summarize` / `SummarizeRequest` 类型、`ContextRequest.summarize`
   字段、`compactFor` 的闭包（catalog 检查 + `unconfiguredStream` + `cacheRetention` 那几行）
   全部消亡。摘要的模型选择照旧走会话现行的 `resolvedSettings`——"用哪个模型"是编排层解析
   成**值**递入的设置事实，端口不解析设置（ADR-0013 纪律不变）；`ModelManager` 职责不动。
5. **`ContextRequest` 重新收模型值与 signal**：对 ADR-0050 字面的显式反转——0050 当年移出
   `Model` 与 `signal` 的理由是"回调闭包拿着"；接缝退场后值必须旅行。0050 的"只收值"精神
   保留：收配置行与 thinkingLevel，不收 `Model` 对象、不收 `ChatTransport`。
6. **摘要调用改走端口**：`compact` 的签名从"收 summarize 回调"改为"收端口 + 模型值 +
   signal"；三段 prompt 文本、预算函数（80% × 16384 与模型上限取小）、失败判别
   （error / length / aborted / toolCall 妄图 / 空摘要）逐字节与逐分支不变。
7. **context 包公开面收敛**：
   - 子包 index 只出：`ContextManager`、`ContextManagerOptions`、`ContextRequest`、
     `ContextOutcome`、`SpillRequest`、`estimateTextTokens`（编排层量 overhead 用，
     ADR-0051 维持）。
   - `recordTrimmedArgs` / `recordClearedResults` / `recordCompaction` 转私有方法。
   - `TrimmedFact` / `ClearedFact` / `CompactionFact` 内联进 `ContextOutcome`（字段名不变，
     事件消费方零改动）；`CompactionPreparation`、`SummarizeRequest` 消亡；
     `CompactionResult` 降为 compaction 实现文件的包内类型；`ContextManagerOptions` 保留
     （两端口字段，与 SessionManager 的构造纪律同形）。
   - 算法层函数（`compactionThresholdFor` / `shouldCompact` / `estimateTokens` /
     `prepareCompaction` / `compact` / `trimmableMessageIds` / `clearableToolResultIds` /
     `isCacheProbablyExpired` / `isClearedToolResult` / `REFETCHABLE_TOOLS` / `spillPathFor` /
     `archiveToolResult` 一族）不再是子包公开面，但**经 domain 根门面继续转出**——身份标注
     为"smoke 测试缝"（scripts 豁免守卫的既有先例，同 `removeGate`）；smoke 的 import 零
     改形。
   - `prepare` 与 `spillIfOversized` 两个作用、三步阶梯的顺序与语义（ADR-0037/0049/0051）
     一概不动；trim / clear / compaction / spill 四个实现文件不合并（一概念一文件）。
8. **smoke 改形面（机械清单）**：直接构造 `ContextManager` 的两处（smoke-tools、
   smoke-ledger-view）补一个假端口（canned 实现：记录调用、可编程 stopReason 与正文）；
   `createSessionAgent` / `openAgent` 的约 20 个调用点**零改形**（缺省推导吃掉）；
   smoke-session 的假 transport 经缺省推导继续全覆盖压缩全链。
9. **文档**：新增 ADR-0052（模型端口 + 接缝退场 + 0050 反转 + context 收敛的公开面纪律）；
   AGENTS.md 的 context / port / engine 术语句、architecture.md 的压缩与装配节、
   GLOSSARY.md 与 CONTEXT.md 词条（ModelPort；_Avoid_: 模型回调、summarize seam）。

## Testing Decisions

- 仓库没有单测框架；验收走 `npm run check`（tsc + check-layering）+ smoke（layered-modules
  的先例）。好测试只断言外部行为：发出的四个事件、写下的 entry、假 transport/假端口收到
  的请求字节、abort 与失败的出口——不断言内部调用结构。
- **缝（本票唯一的新缝是假端口；其余全是既有缝）**：
  1. 最高缝（既有，零改形）：smoke-session 的假 transport 全链——摘要经缺省推导
     （`modelPortOf(假 transport)`）走假 transport，压缩全链的既有断言继续生效。
  2. 新缝（最低限度）：smoke-tools / smoke-ledger-view 直接构造 `ContextManager` 时注入
     假 `ModelPort`——canned 实现，几行：记录请求面（systemPrompt / prompt / maxTokens）、
     可编程 stopReason（stop / length / error / aborted）与正文（空、toolCall 妄图）。
     断言：摘要请求的文本与预算和今天逐字节一致；aborted → `compaction_failed` 不发
     （signal.aborted 判定留编排层，语义不变）；length / error → `compaction_failed`；
     空摘要 → 不写 entry、视图原样。
  3. 守卫缝：check-layering R2 扩址后全绿；故意在子包里 import llm 仍被拒。
- 假件的先例：假 transport（smoke-stream / smoke-session 在用）、`removeGate`。
- 回归面：smoke-tools（spill/trim 主链 + 算法断言）、smoke-session（压缩全链）、
  smoke-ledger-view、smoke-projection、smoke-sessions 全绿即可判零行为变化。

## Out of Scope

- **llm 两半拆分**（词汇半进根共享内核、实现半搬 infra）与 `ChatTransport` 的端口化、
  `?? anthropicMessages` 缺省值的清算——上一轮讨论已立项成单独话题，另立 spec；本票的
  端口面为它铺路但不执行它。
- ADR-0051 的 overhead 计量归属（调用方量好递入维持不变）；"`Context` 作为入参"的字面
  方案不在此票。
- hooks、tool 等其他子包接模型——端口有了第二个真实消费者再扩。
- `ModelPort` 的流式、工具、重试能力。
- trim / clear / compaction / spill 四文件的合并；`ModelManager` 的职责与设置解析。

## Further Notes

- **ADR 清单（冲突规则要求显式引用）**：
  - 新增 ADR-0052：模型请求端口化（兄弟端口 `ModelPort`）、`Summarize` 接缝退场、
    context 包收敛为两个作用的公开面纪律。
  - ADR-0050 加取代者注记：`ContextRequest` 重新收模型值与 signal——字面反转，"只收值"
    精神保留。
  - ADR-0036 加注记：端口归一按外界分两份（盘一个、模型一个）；"唯一端口"的措辞指存储域。
  - ADR-0037 / 0042 / 0043 / 0049 / 0051 的引用句随 context 收敛同步校订。
- **决策记录（为什么是兄弟端口而不是挂在 repository 上）**：两种形状的注入代价相同（都是
  构造多收一个参数），"自然地调到"的收益来自端口化本身；分歧在接口身份——`AgentRepository`
  的接口文档是承重墙（hold 契约三条、"端口面 = 触盘动词"），塞进 HTTP 会让每个读接口的人
  问"为什么文件仓储会发请求"，存储的假实现也得学会假装网络。模型不是第五个存储域。
- **增量路径**：本票不依赖 llm 拆分。今天实现工厂住在 transport 旁即全部成立；llm 拆分
  落地那天，工厂随实现半搬 infra，端口声明、消费者、smoke 全部不动。
