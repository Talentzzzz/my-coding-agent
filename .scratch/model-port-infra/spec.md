# spec：模型请求能力归 infra —— ChatTransport 退场，ModelPort 成为唯一正路

来源：2026-11-24 用户拍板（model-port 票落地后的后续）：「给模型发请求的能力在 infra 里，跟如今的
repository 一样，谁想发就注入」「ChatTransport 也可以去掉，最后直接就是
`modelPort.request(model, context)` 完事」「当然也可以加别的参数」。
分诊：`ready-for-agent`。

性质约束（贯穿全程）：**产品行为零变化**——wire、REST 面、会话事件（含流式逐字渲染）、entry 形状、
spill 路径与文案、三段摘要 prompt 文本、重试面（retry_scheduled 三事件 + backoff 策略）全部不变。
验收 = `npm run check` + smoke 全绿（smoke 改形面见票 02）。ADR 冲突按 layered-modules 冲突规则
处理：**显式引用编号**，不静默覆盖。

---

## Problem Statement

1. **模型访问有两条形态**。引擎走 `ChatTransport.stream(model, context, options)`（流式），压缩摘要
   走 `ModelPort.complete(request)`（一次性、收干）。两条路、两个接口、两套选项族——读包的人要问
   "为什么调模型有两个门"。
2. **给模型发请求的代码住错了地方**。传输机械（HTTP、SSE、请求组装）住 domain 的 `llm/` 包；domain
   对本仓零依赖（R1），"网络"却只有在 infra 才名正言顺——与"fs 是 infra 的"（R3、ADR-0036）同一
   条纪律。且 `createSessionAgent` 里的 `chatTransport ?? anthropicMessages` 与
   `modelPortOf(chatTransport ?? anthropicMessages)` 是 domain 级缺省（ADR-0052 明文挂账的 wart）：
   组合根没有唯一的接线点可查。
3. **缺省推导让"谁想发就注入"落不了地**。storage 侧的纪律是端口全必填、组合根构造后单字段注入
   （`AgentFileStore` → `AgentRepository`）；模型侧今天做不到——缺省推导吃掉了注入点。

## Solution

一次手术，三步：

1. **端口统一**：`ModelPort` 吸收 `ChatTransport` 的职责——`request(model, context, options?):
   AssistantMessageEventStream`。流式返回是硬约束：引擎的重试泵骑在流上、UI 的逐字渲染消费事件流
   （`pumpAttempts` 把事件逐个转发进 outer 流），砍流式就是砍产品。`complete` 的"一次性补全"契约
   随之消亡——收干事件流降为**消费方自己的用法**（ContextManager 摘要时 `await stream.result()`）。
   `ChatTransport` 接口、`modelPortOf(chatTransport)` 工厂退场。
2. **机械半搬 infra**：`llm/` 的 HTTP 机械（`api/` 全部、`utils/` 的网络半、`Model` 的 stream 能力）
   搬 `packages/infra/src/llm/`；infra 出 ModelPort 实现（anthropic-messages 一条 wire），与
   `AgentFileStore` 实现 `AgentRepository` 同构。
3. **注入清算**：`CreateSessionAgentOptions.modelPort` 必填、`chatTransport` 选项退场；domain 不再
   有任何模型缺省；app 组合根构造 infra 实现注入（StartOptions 缺省 `createModelPort()` 是组合根
   自己的选择，与 domain 级缺省不同性质）。谁想发就注入——引擎与 ContextManager 拿的是同一个端口。

## User Stories

1. 作为引擎，我要从构造收到的 ModelPort 上 `request(model, context, options)` 发请求，所以引擎对
   "请求怎么走网络"零知识。
2. 作为 ContextManager，我要用同一个端口发摘要请求（自己收干），所以不再有第二种模型访问形态。
3. 作为 app 组合根，我要像构造 AgentFileStore 一样构造模型端口并注入，所以接线只有一个地方可查。
4. 作为未来要调模型的子包作者，我要一条现成的端口可收——构造多收一个字段，没有别的仪式。
5. 作为 llm 机械的维护者，我要它住 infra（网络归 infra，同 fs），所以分层纪律名实相符。
6. 作为 smoke 作者，我要假端口替换假 transport，所以测试缝只有一种形状。
7. 作为 UI 用户，我要逐字流式渲染照旧，所以这次手术对我不可见。
8. 作为 ADR 读者，我要 0052 的"一次性补全、不流式"契约被显式取代并记录理由，所以不会有人按旧
   ADR 把流式再砍一遍。

## Implementation Decisions

1. **端口契约**：`ModelPort` 单方法 `request(model, context, options?): AssistantMessageEventStream`。
   - `model` 是**纯记录**：`Model` 退化为词汇（config 决定的字段 + thinkingLevel + 衍生默认值），
     不再持传输引用、不再有 stream 方法；`createModel` / `fieldsFrom` 是纯函数，随词汇半进内核。
   - `context` 即今天的 `Context`（messages + system + tools）。
   - `options` 收窄为 domain 实际传递的字段（signal、cacheRetention、maxTokens、toolChoice、
     samplingParams 等今天引擎与摘要真正会设的），不再把 pi-ai 的全量 ProviderRequestOptions
     家族顶在端口签名上；全量选项族随机械半搬 infra，infra 实现内部自行补全其余字段的缺省。
   - 事件协议（start/partial/toolcall_*/done/error）与流契约逐字节不变——"传输的 stream() 在缺
     认证时可同步抛出；一旦流被返回，失败编码进流"这条契约原样随机械搬走。
2. **声明住址**：端口声明仍在 domain 根 `agent/model-port.ts`（票 model-port-context 已立），契约
   文档整体改写。词汇半归根共享内核：`Context`、事件协议类型、`AssistantMessageEventStream` 类型
   **与工厂**、`Model` 记录 + `createModel` + 行 helpers（rowFor / rowOrPlaceholder /
   normalizeThinkingLevel / DEFAULT_MODEL_NAME / ModelChoice）、`RetrySettings`、端口选项族。
   具体住址（根 types.ts 或参照 wire.ts 先例另立根文件）由实施者按内核惯例定，check-layering 的
   R2 合法住址清单同步。
3. **ModelManager 留 domain**：类本体是纯设置持有者（AgentRepository + ModelConfig 词汇，本就不碰
   HTTP），ADR-0028 职责不动；随迁的只有它文件里的词汇 helpers。
4. **infra 实现**：`packages/infra/src/llm/`（api/ + 网络半 utils）+ `packages/infra/src/model-port.ts`
   导出 `createModelPort(): ModelPort`（anthropic-messages 一条 wire；typebox 依赖进 infra
   package.json）。infra → domain 的 import 是 R1 允许方向。domain 的 `llm/` 目录消亡。
5. **编排层**：`pumpAttempts` 改调 `this.modelPort.request(...)`；per-run chatTransport 包装对象
   （agent.ts:1162）退场——重试泵、catalog 检查（`unconfiguredStream`）、abort 折叠、ContextOverflow
   拦截全是编排逻辑，留在原地。`CreateSessionAgentOptions`：`modelPort` 必填、`chatTransport` 消亡；
   `AgentConfig` 同步；`openAgent` 的选项族里模型面只剩 `modelPort`。
6. **ContextManager**：构造仍收 `ModelPort`（不变）；摘要调用改 `port.request(model, summaryContext,
   { signal, cacheRetention: "none", ... })` + `await stream.result()` 收干。三段 prompt 文本、
   预算、失败判别逐字节不变。`cacheRetention: "none"` 从端口固定契约降为摘要调用方的实参。
7. **组合根**：`StartOptions`（app/types.ts）——`chatTransport` 消亡、`modelPort?` 缺省
   `createModelPort()`（app 可 import infra；这是组合根的选择，不是 domain 缺省）；start.ts /
   desktop / serve 接线同步。`check-layering`：R1 不变；R2 合法住址清单随词汇搬家更新；domain 根
   index 不再转出任何机械符号（`anthropicMessages` / `modelPortOf` / `createModel` 之类从
   `@my-agent/domain` 的出口消亡，消费者改指 `@my-agent/infra` 或内核词汇）。
8. **smoke 改形面**：`scripts/fake-transport.ts` → 假 `ModelPort`（request 返回 canned 事件流，
   记录 model/context/options 请求面）；全部 `chatTransport:` 实参改 `modelPort:`；
   `createSessionAgent` / `openAgent` 调用点补必填端口（真烟用 fake、端到端烟用 infra 实现）；
   smoke-models 的 `anthropicMessages` import 改 infra。除 import 与实参名外断言零改形。
9. **文档**：新增 ADR-0053（ChatTransport 退场 + 端口统一 + 实现半搬 infra + 必填清算 + 对
   ADR-0052 契约的显式取代——"不流式"让位于"唯一正路"，流式是产品事实）；ADR-0052 / 0036 / 0042
   加注记（端口实现半今住 infra，与 AgentFileStore 同构）；AGENTS.md 的 llm / port / engine 术语
   句、architecture.md 的传输与装配节、GLOSSARY.md 与 CONTEXT.md 词条（ChatTransport 词条退场，
   _Avoid_: 双端口形态、domain 级模型缺省）。

## Testing Decisions

- 验收 = `npm run check` + 全量 smoke。行为断言零改形：四压缩事件、entry、spill 文案、重试三事件、
  流式事件序列（smoke-stream）不变。
- 缝：假 `ModelPort`（fake-transport 的直系后代——记录请求面、canned 事件序列、可编程失败）；
  smoke-ledger-view / smoke-tools 的 canned 假端口改喂 `request()` 形状；smoke-session 经组合根
  缺省推导（假端口注入）继续全覆盖压缩全链。
- 回归面：smoke-stream（流式逐字）、smoke-session（压缩全链）、smoke-tools / smoke-ledger-view、
  smoke-models / smoke-model-manager、smoke-boot / smoke-api 全绿判零行为变化。

## Out of Scope

- 第二个 API 实现、provider 注册表、OAuth——裁剪纪律不变（ADR-0007）。
- `ModelManager` 的设置职责与 models.json 迁移逻辑。
- hooks / tool / skill 等其他子包接模型——端口有了第二个真实消费者再扩。
- wire.ts / REST 面的任何改动。

## Further Notes

- **决策记录（为什么流式进端口）**：`pumpAttempts` 的三件事——事件逐个转发（UI 逐字渲染）、
  `inner.result()` 取终局消息、重试泵包裹 produce——全骑在流上。端口若返回
  `Promise<AssistantMessage>`，三者无一存活。一次性语义是摘要消费方的用法，不是端口的契约。
- **增量路径**：票 01（domain 内统一端口）不依赖票 02（机械搬家）；两票可分别验收。票 01 结束时
  `modelPortOf` 仍在 domain（内部直连 api 机械），票 02 把机械与工厂一起搬走。
- **ADR 清单**：新增 ADR-0053；ADR-0052（契约取代注记）、ADR-0036（端口归一注记补"模型端口的
  实现半今住 infra，与 AgentFileStore 同构"）、ADR-0042（"与存储域同形"措辞随 llm 目录搬家校订）、
  ADR-0007（vendored 措辞：裁剪副本的住址从 domain 改 infra）加注记。
