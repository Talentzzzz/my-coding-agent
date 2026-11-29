# 0049：写边界的归档判定收进 `ContextManager`——`spillIfOversized`，`spill.ts` 退回纯机械

日期：2026-11-23 · 状态：已接受，**已落地**（`npm run check` 绿——四模块 R1、八子包 R2、tokens 与两处
tsc；`smoke-tools` 全绿，含 spill 四条断言）
部分取代：[0037](0037-context-split-from-session.md) 里「归档与阶梯同住一个**子包**、判定仍是包级
函数」那一半——归属不变，主语补上。
不取代：0037 的搬包（session → context）、[0036](0036-agent-repository-one-interface.md) 的
`writeIfAbsent` 端口、[0041](0041-hooks-subpackage.md) 的写边界兜底。

**2026-11-29 注**：`archiveToolResult` 已随 hook 面整体删除（[0088](0088-hook-surface-retired.md)）；
`spillIfOversized`、`spillPathFor` 与写边界原样。

## 背景

[0037](0037-context-split-from-session.md) 把超大结果归档搬进 `context/`，理由是它与阶梯回答同
一个问题：「这一条占多少上下文」。子包归对了，**对象**没归：阶梯住在服务 `ContextManager` 上，写侧
判定却是一个包级函数 `spillOversizedToolResult(workDir, sessionId, toolName, toolCallId, content,
repository)`。于是「上下文策略」的公开面一半在对象上、一半在模块上：

- 编排层的写边界一手抓六参自由函数、一手把端口作为第六个参数递进去；请求前的路径却是
  `this.contextManager.prepare(request)`。同一个责任，两种调用形状。
- **端口有两个持有处**：`Agent` 持有它（`agentRepository` 字段），自由函数又从参数表接一个。这本来
  是「子包没有对象可挂」的权宜，但对象明明就在编排层身上。
- **无法问「这次运行里谁负责上下文」**：`prepare` 是它，归档不是它。ADR-0006 的无属性服务纪律是
  「每簇一个持有者」，上下文策略这簇有两个入口、其中一个没有主语。
- smoke 只能驱动自由函数，测不到写边界真正传的那组值——阈值、路径、折视图都对，调用形状却从未被
  执行过。

## 决定

1. **`ContextManager` 收第二个时机**：`spillIfOversized(request: SpillRequest) →
   ToolResultContent | undefined`。构造注入的端口直接写，调用方不再递端口。
   - `undefined` 仍有两个含义，与今天逐字相同：**不过大**（调用方原样落账，写边界仍做字节兜底）与
     **过大但写不出来**（调用方回落 `boundToolContent` 的硬截断，宁截断也不指一条不存在的文件）。
   - 归档已存在时不重写（端口的 `writeIfAbsent`），所以重放与重试不会重复写盘。
2. **`SpillRequest` 住 `context/types.ts`**：`workDirAbsPath` / `sessionId` / `toolName` /
   `toolCallId` / `content`。与 `ContextRequest` 同一条纪律——方法收「这次调用自己的参数」，
   不收 `Session`、`Message` 那样的袋（R2：context 包不认识它们）。
3. **`spill.ts` 退回纯机械**：门槛常量、`spillPathFor`、`spillText`、`spillView`、`oversizedText`
   ——零状态、零端口、不碰 `node:fs`。`spillOversizedToolResult` 删除：它做的事整个搬进了方法
   （判定、写、折视图），模块里不再有第二个「决定要不要归档」的地方。
4. **`archiveToolResult` 保留，作为 hook 侧的显式入口**：它不问门槛——hook 已经决定要约束这一条
   结果，所以它无条件归档。它与 `spillIfOversized` 共用 `spill.ts` 的机械，两份文档互相点名。
   不把它挂上 manager 的原因见「被放弃的选项」。
5. **公开面收窄**：`@my-agent/domain` 仍然转出 `archiveToolResult` 与 `spillPathFor`（hook 入口与
   smoke 的路径断言），不再转出 `spillOversizedToolResult`、`SPILL_RESULT_CHARS`、
   `SPILL_KEEP_CHARS`——门槛是 manager 的政策，不是包外可以引用的常量。`SpillRequest` 随
   `ContextRequest` 一族转出。（2026-11-24 起，`archiveToolResult` 与 `spillPathFor` 也不再是
   子包 index 的公开面，经根门面以「smoke 测试缝」的身份继续可达——
   [0052](0052-model-port-and-context-convergence.md) 的公开面收敛；hook 入口的身份不变。）

## 后果

- **行为零变化**：80,000 字符门槛、头尾各 2,000、`.my-agent/tool-results/<session>/<call>-<tool>.txt`
  的路径、写失败回落硬截断，全部原样。`smoke-tools` 的四条 spill 断言（小结果不动、全文归档、
  视图指路、二次落账不重写）一条未改。
- **一个主语管两个时机**：`prepare`（请求前收视图）与 `spillIfOversized`（结果诞生时收单条）现在
  能被同一句话描述，编排层的两处调用点也都是 `this.contextManager.…`。
- **写边界不再认识端口**：`Agent.finalizeToolResult` 只剩一次判定加一次兜底，
  `this.agentRepository` 在那里不再出现。
- **代价**：`SPILL_*` 不再从包外出包——想读阈值得进 `context/` 子包（今天没有第二个消费者）；
  `archiveToolResult` 与 manager 的方法在「写」这一步各有一份三行组合（路径 → 写 → 视图），
  因为 hook 拿不到 manager，这是刻意保留的第二个入口。
- **测试**：`smoke-tools` 的 `exerciseSpilling` 改由 `contextManager.spillIfOversized` 驱动——与写
  边界调用的是同一个方法，形状第一次被真正执行。

## 不可逆性与代价

改回来要动：`context/manager.ts` 的一个方法、`context/types.ts` 一个形状、`context/spill.ts` 一个
函数、`context/index.ts` 与 `domain/src/index.ts` 的转出、`agent.ts` 的写边界一处、`smoke-tools`
一处，以及五份文档（AGENTS.md / CONTEXT.md / architecture.md / 本 ADR / 0037 的注记）。

代价一条：**hook 侧多一个入口**。`archiveToolResult` 不经过 manager，因为 hook 的契约只认识事件，
拿不到编排层私有的服务实例；把 manager 递给 hook 会让 hook 契约认识 context 包的词汇，代价比一个
三行重复更大。

## 被放弃的选项

- **让 `prepare` 兼管写侧（加一个布尔/分支参数）**：两个时机的参数、返回值、失败语义全不同；合并
  只会造出一个「看参数决定自己是哪个方法」的方法。
- **把 `archiveToolResult` 也挂上 manager**：`hooks.on("after_tool", ...)` 的处理器只有一个事件，
  没有 manager；要么给 hook 注入服务（hook 契约扩张），要么在组合根先造一只 manager 再递给编排层
  （manager 的构造就从 `Agent` 挪出去了，与 ADR-0042 起的形态不一致）。
- **保留自由函数、在 manager 上加一层转发**：两个名字做一件事，正是本次要消除的形状；上一轮
  `instructions` 也是同一个判断（ADR-0048）。
- **把 spill 挪去 `tool/` 或 infra**：`tool/` 的工厂是零参、拿不到端口（R3 让它自己碰 `fs` 也会
  破坏「domain 只经端口触盘」）；infra 不该决定「多大算大、留多少头尾」这种 prompt 政策。
- **继续从包外转出 `SPILL_RESULT_CHARS` / `SPILL_KEEP_CHARS`**：它们的唯一消费者已经是 manager；
  留在公开面上就是两个没人用的常量，读者还会以为可以按会话改。
