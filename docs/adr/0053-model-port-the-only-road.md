# 0053：模型请求收成唯一正路 `ModelPort`——`ChatTransport` 退场，流式进端口契约，实现半搬 infra

日期：2026-11-24 · 状态：已接受，**已落地**（实现归票 01——domain 内端口统一、票 02——机械半搬
infra 与组合根清算，smoke 随各实现票验收，文档归本票；spec 见 `.scratch/model-port-infra/`；
`npm run check` 绿，smoke 输出与票前逐字节一致——wire、REST 面、会话事件（含流式逐字渲染）、
entry 形状、spill 路径与文案、三段摘要 prompt 文本、重试面（`retry_scheduled` 三事件 + backoff
策略）零变化，产品行为零变化）

取代：[0052](0052-model-port-and-context-convergence.md)（**部分**——决定 1 的「一个方法
`complete(request): Promise<AssistantMessage>` 一次性补全」契约：**不流式**、
`cacheRetention: "none"` 固定在实现内，被本篇的流式 `request` 契约显式取代；0052 的兄弟端口
身份、不挂 `AgentRepository`、「只收值」、context 包公开面收敛、R2 合法住址清单收根
`model-port.ts` 全部原样有效）、[0010](0010-llm-folded-into-core.md)（**住址**——模型访问的
传输机械「住 domain 的 `agent/llm/`」随机械半搬 infra 改住 `packages/infra/src/llm/`；0010
的「一个 `Context`、一个 `Tool`」与词汇归属不变）、[0036](0036-agent-repository-one-interface.md)
（**措辞**——「infra 组合类 `AgentFileStore`」的对照面如今两侧对称：存储一个实现类、模型一个
实现工厂，注记见该篇）、[0007](0007-loop-merged-into-agent.md)（**措辞**——pi-ai 裁剪副本的
住址从 domain 改 infra，裁剪纪律不变，注记见该篇）
不取代：0052 的端口归一按外界分两份（盘一个 `AgentRepository`、模型一个 `ModelPort`）、
「不设 ports 包」（ADR-0034）、模型端口不解析设置（ADR-0013）、「不收 `Model` 对象、只收值」
（ADR-0050 精神）、[0028](0028-settings-ownership-per-manager.md) 的 `ModelManager` 职责、
0051 的整请求计量、0049 的两个时机一个主语。

> **2026-11-24 补记（[0054](0054-llm-subpackage-model-cluster.md)）**：本篇决定 4 的「domain 的
> `llm/` 目录消亡，子包清单回到七个」与「`agent/model-manager.ts` 留在 agent 根」被部分调整——
> llm 子包以「模型簇管理」的身份回归（`ModelManager` 持有者 + `rows.ts` 行与目录管理词汇），
> wire 半与 `RetrySettings` / `ModelChoice` 留守根 `model-wire.ts`；**机械半搬 infra 与端口统一
> 原样有效**。子包清单回到八个。

## 背景

ADR-0052 落地后，模型访问仍有**两条形态**：引擎走 `ChatTransport.stream(model, context,
options)`（流式），压缩摘要走 `ModelPort.complete(request)`（一次性、收干）。两条路、两个接口、
两套选项族——读包的人要问「为什么调模型有两个门」。同时，给模型发请求的**代码**住错了地方：
传输机械（HTTP、SSE、请求组装）住 domain 的 `llm/` 包，而 domain 对本仓零依赖（R1），「网络」
只有搬到 infra 才名正言顺——与「fs 是 infra 的」（R3、[ADR-0036](0036-agent-repository-one-interface.md)）
同一条纪律。还有第三个症状：`createSessionAgent` 里的 `chatTransport ?? anthropicMessages` 与
`modelPortOf(chatTransport ?? anthropicMessages)` 是 domain 级缺省——0052 明文挂账的 wart，
组合根没有唯一的接线点可查，缺省推导吃掉了「谁想发就注入」的注入点。

## 决定

1. **端口统一**：`ModelPort` 吸收 `ChatTransport` 的全部职责——单方法
   `request(model: Model, context: Context, options?: ModelPortRequestOptions):
   AssistantMessageEventStream`（domain 根 `model-port.ts`，住址不动）。`ChatTransport` 接口、
   `modelPortOf(chatTransport)` 工厂、`SimpleStreamOptions` 的 domain 出口全部退场。事件协议
   （start / partial / toolcall_* / done / error）与流契约逐字节不变——「缺认证时可同步抛出；
   一旦流被返回，失败编码进流」原样随机械搬走。`options` 收窄为 `ModelPortRequestOptions`
   （`apiKey?` / `signal?` / `maxTokens?` / `cacheRetention?`——今天引擎与摘要真正会设的字段），
   全量选项族随机械半搬 infra、由实现自行补全其余字段的缺省。
2. **一次性语义降为消费方的用法**：端口不再内置「收干」——「一次性补全」是摘要消费方的用法
   （ContextManager 摘要时 `await stream.result()`），不是端口的契约。`cacheRetention: "none"`
   从 0052 的「固定在实现内」降为**摘要调用方的实参**。取消经 signal（abort 照旧折成
   `stopReason: "aborted"` 的终局消息）、无重试循环（重试策略归引擎）两条 0052 语义原样保留。

   > **2026-11-30 注记（[0100](0100-compaction-reuses-the-request-prefix.md)）**：这一条的
   > 「`cacheRetention: "none"` 是摘要调用方的实参」只改了**值**——摘要请求今天不再传这个字段
   > （省略即实现的缺省 `"short"`，与引擎请求一致），为的是让复用前缀的压缩请求也去读缓存。
   > 「谁决定」没有变，选项族与本篇其余决定原样有效。
3. **词汇半归根共享内核**：`Model` 退化为**纯记录**（config 决定的字段 + thinkingLevel + 衍生
   默认值，不持传输引用、没有 stream 方法），与 `createModel`、行 helpers（`rowFor` /
   `rowOrPlaceholder` / `normalizeThinkingLevel` / `DEFAULT_MODEL_NAME` / `ModelChoice`）、
   `Context`、事件协议类型、`AssistantMessageEventStream` 类型**与工厂**、`RetrySettings`、
   `AnthropicMessagesCompat`、`createSystemMessage`、端口选项族一起住根 `model-wire.ts`——
   check-layering 的 R2 合法住址清单收它（子包 import 它与 import 根 `types.ts` 同一性质）。
4. **实现半搬 infra**：`packages/infra/src/llm/`（`api/` 全部 4 文件 + `utils/` 网络半 11 文件 +
   机械 `types.ts`；逐文件 `@ts-nocheck` 拆牌——14 个过根工程严格检查，5 个 vendor 语义未过的
   保留并注明）+ `packages/infra/src/model-port.ts` 的 `createModelPort(): ModelPort`
   （anthropic-messages 一条 wire；与 `AgentFileStore` 实现 `AgentRepository` 同构——端口声明在
   domain、infra 实现、组合根注入）。typebox / `@anthropic-ai/sdk` / `partial-json` 三行第三方
   依赖随机械进 infra 的 package.json，domain 对第三方归零。按 import 链裁决**留在 domain** 的：
   `agent/retry.ts`（`retryAssistantCall` 一族——消费者是编排层，R1 禁 domain→infra）、overflow
   与 validation 的判别机械、`agent/model-manager.ts`（ADR-0028 的设置持有者，本就不碰 HTTP）。
   domain 的 `llm/` 目录消亡，子包清单回到七个；domain 根 index 不再转出任何机械符号
   （`anthropicMessages` / `createModelPort` / `SimpleStreamOptions` 之类从 `@my-agent/domain`
   的出口消亡），`@my-agent/infra` 新出口恰好三个：`createModelPort` / `anthropicMessages` /
   `SimpleStreamOptions`。
5. **注入清算**：`CreateSessionAgentOptions.modelPort` **必填**、`chatTransport` 选项消亡、
   `?? anthropicMessages` 缺省推导消亡——0052 挂账的「两层 `??`」wart 随此清算，domain 不再有
   任何模型缺省。app 组合根 `start.ts` 的缺省 `createModelPort()` 是**组合根自己的选择**
   （import 自 `@my-agent/infra`，与 domain 级缺省不同性质）；谁想发就注入——引擎与
   ContextManager 拿的是同一个端口。smoke 缝只剩一种形状：假 `ModelPort`（`fake-transport.ts`
   的直系后代）。

**决策记录——为什么流式进端口**：引擎的重试泵 `pumpAttempts` 有三件事，全骑在流上——
事件逐个转发进 outer 流（UI 的逐字渲染消费的就是它）、`inner.result()` 取终局消息（重试分类
与溢出拦截要读 `stopReason`）、重试泵包裹 `produce`（每次尝试就是一次 `request`，被重试的
尝试的 delta 原地覆写同一个 assistant 槽位）。端口若返回 `Promise<AssistantMessage>`，三者
无一存活：逐字渲染退化为整段等待，终局与分类失去编码进流的失败语义，重试泵没有可包裹的
尝试。0052 当年立「不流式」的理由是「今天的唯一消费者（压缩摘要）不要流」——那个理由描述的
是**当时消费者**的用法，不是模型访问的本质：摘要「一次性」的语义来自它 `await result()` 收干
事件流这一动作，而引擎的语义来自它泵事件这一动作，两个动作都由**消费方**做，端口只需要提供
同一个流。把一次性写进端口，等于把一个消费方的用法钉成了所有人的契约；0053 把它退回去。

## 后果

- **「调模型」只有一个门**：`modelPort.request(model, context, options)`——引擎、摘要与未来
  的第二个消费者（hooks / tool 等包要调模型时）走同一条机器检查的正路（R2 收根 `model-port.ts`），
  构造多收一个字段，没有别的仪式。
- **分层名实相符**：网络机械住 infra（同 fs 的纪律），domain 对第三方归零、对 HTTP 一无所知的
  陈述重新为真；「模型端口的实现半住 domain」这一 0052 时代的过渡形态消亡。
- **注入点唯一可查**：组合根构造 `AgentFileStore` 与 `createModelPort()` 各一只、注入——接线
  一处可查，缺省推导不再替调用者做决定。
- **测试缝收敛**：smoke 的假 transport 与假端口合一（假 `ModelPort`：request 返回 canned 事件
  流、记录 model/context/options 请求面）；除 import 与实参名外，行为断言零改形。
- **读者对 0052 的疑问有了着落**：0052 写明「不流式、一次性补全」，本篇显式取代它并记录理由——
  不会有人按旧 ADR 把流式再砍一遍。

## 不可逆性与代价

改回来要动：根 `model-port.ts` 的契约与 `model-wire.ts` 的词汇半、infra 的 `model-port.ts` +
`llm/` 目录与三条 package.json 依赖、domain 根 index 与 infra index 的出口面、`agent.ts` 的
`pumpAttempts` 与装配、context 包 `compaction.ts` 的摘要调用、组合根与 smoke 的注入点、
check-layering 的 R2 清单，以及六份文档（AGENTS.md / CONTEXT.md / GLOSSARY.md /
architecture.md / 本 ADR 与 0052 / 0036 / 0042 / 0007 的注记）。

代价三条：

1. **端口契约变宽了**：0052 的窄端口（一次性、无流）是当时真实消费者要的形状；统一后端口
   多承担了事件流的面积。换来的是没有第二个接口——面积换唯一性，这是本篇的核心取舍。
2. **词汇半多了第二个根文件**：`model-wire.ts` 与根 `types.ts` 分居两处，R2 清单从三处涨到
   四处；代价被限定在「跨子包消费的模型词汇」一族，没有外溢。
3. **vendor 松散的尾巴还在**：机械半 14 个文件过了严格检查，5 个 vendor 语义未过的保留
   `@ts-nocheck` 并注明——彻底拆牌留给维护者，不在本票强行清零。

## 被放弃的选项

- **保留双形态（`complete` 给摘要、`stream` 给引擎）**：两个门意味着两套选项族、两种假件、
  两处接线；而两个门的背后是同一个 API 机械——把同一个机械对到两个接口上，读包的人与 smoke
  作者都要为这条缝付两次理解成本。
- **端口返回 `Promise<AssistantMessage>`（0052 的原契约）**：见决策记录——pumpAttempts 的三件
  事无一存活。
- **domain 级缺省保留（`modelPort ?? modelPortOf(...)`）**：缺省推导吃掉注入点，「谁想发就
  注入」落不了地；0052 自己也把它挂账为 wart。组合根的缺省 `createModelPort()` 保留了「一行
  建齐」的便利，又把决定留在唯一有资格做决定的那一层。
- **机械半留在 domain（只统一端口、不搬家）**：端口统一与住址纠正是两个独立的病，只治第一个
  会让「domain 零依赖、却住着 HTTP 机械」的失配继续存在；两步拆成两票做（票 01 / 票 02），
  但都是这次手术的一部分。
