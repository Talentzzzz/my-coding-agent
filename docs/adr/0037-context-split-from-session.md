# 0037：上下文策略拆出 session 包——新 `context` 子包与 `ContextManager` 记录动词

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 四棒绿——五模块 R1、五子包 R2、tokens
与 tsc；smoke-tools / smoke-ledger-view / smoke-session / smoke-mux / smoke-branch / smoke-replay /
smoke-session-view 全绿；零行为变化，唯一改变的观测面是包边界与 `ContextManager` 的公开面）
取代：[0031](0031-context-folded-into-session.md)（部分，2026-11-22——决定 1 的「六个实现文件并入
session」里的三个压缩文件整条搬回 context；决定 2「`ContextManager` 类解散」重新立起来，但类的
内容换了——当年的五个薄转发方法，现在是阶梯与记录动词）、
[0035](0035-ledger-sinks-below-port.md)（部分，2026-11-22——「施加半只有一个家（infra），不落盘会话
的唯一内存镜像住 SessionManager」里的**住址半**：镜像随记录动词搬进 `ContextManager`，施加仍然只有
infra 一个落盘的家 + 一个内存镜像）
部分被取代：[0049](0049-spill-decision-into-context-manager.md)（2026-11-23——超大结果归档的**判定**
从包级函数 `spillOversizedToolResult` 收进 `ContextManager.spillIfOversized`，`spill.ts` 只剩门槛、
路径与折视图；搬进 context 子包、与阶梯同属「这一条占多少上下文」的判断全部成立）、
[0050](0050-context-request-window-and-budget.md)（2026-11-23——`ContextRequest` 不再收 `Model` 与
`signal`，只收窗口、预算与摘要回调；模型仍由调用方构造，只是不整个递进来）、
[0052](0052-model-port-and-context-convergence.md)（2026-11-24——公开面收敛为两个作用：三个
record 动词转私有、三个 fact 内联进 `ContextOutcome`、`Summarize` / `SummarizeRequest` /
`CompactionPreparation` 消亡、子包 index 收到六个符号；摘要改走模型端口。本文的搬包、两个
作用与「阈值从窗口现算」不动）

注记（2026-12-02）：本文的**决策半 / 施加半分离**原样成立，但施加半的住址与「不落盘会话的唯一
内存镜像」由 [0106](0106-session-entries-back-into-domain.md) 改掉——行与投影回到 domain 的
`session/ledger.ts`，`ContextManager.prepare` 多收一个落账回调、三步只构造行，那份内存镜像退场
（落盘与不落盘会话现在共用同一只袋、同一条投影）。「三个 record 动词转私有」随之字面退场：它们
不再存在，写口只剩 `SessionManager.adoptEntry`；`ContextRequest.absJsonl` 与 `ContextOutcome.view`
删除。

## 背景

ADR-0031 把 `context` 子包并进 `session`，理由是两条：决策半（哪些该压）与施加半（压完长什么样）
隔着账本里的记录说话，却分居两包、为一条记录格式养出两个包与一个注入缝；而 `context/` 当时还住着
system prompt 拼装与 AGENTS.md 收集，包名与内容错位。

ADR-0035 之后这两条理由都变了：

1. **施加半已经下沉 infra**。六种 entry 行、树与投影是 infra 的私有实现，domain 只见「会话视图 +
   记录动词」；`session/view.ts` 退场，压缩施加的第二个家没有了。`session` 包里剩下的三个压缩
   文件是**纯决策**——触发计算、候选选择、token 估算、摘要 prompt——它们不认识会话文件对，也不
   写任何东西。
2. **`session` 包的主语已经收窄**。ADR-0035 把账本的行与树交给 infra 之后，这个包回答的是「会话
   说过什么、它现在是什么」：打开、追加、快照、树导航、fork、标题派生。压缩策略回答的是另一个
   问题：「这一次请求装什么」。两个问题共处一包，读者要在一只 1,289 行的会话服务旁边找「模型
   窗口怎么算」，而包的边界说不清谁该拥有它。

用户的判断是：`session` 包就是产出 `.json` / `.jsonl` 里那些 Messages 的东西；上下文策略应当
与它平级，编排时先从 session 拿到 `messages`，再在 `prepareRequest` 里交给 context 处理——而
context 处理的结果（截短、清空、摘要）要落成 entry，走 `AgentRepository`（infra 实现）。

## 决定

1. **新子包 `agent/context/`，与 `llm` / `prompt` / `session` / `tool` 平级**：`compaction.ts`、
   `trim.ts`、`clear.ts`、`spill.ts` 搬入，连同压缩算法的四件公开类型
   （`CompactionResult` / `CompactionPreparation` / `SummarizeRequest` / `Summarize`，住
   `context/types.ts`——这四件的公开面身份由
   [0052](0052-model-port-and-context-convergence.md) 收敛：前两者降包内、后两者消亡）。R2 的
   扫描面从四子包升为五子包。
2. **检查点标签提到根 `types.ts` 共享内核**：`COMPACTION_SUMMARY_PREFIX` / `SUFFIX` 与
   `compactionSummaryOf` 被 infra 的投影（写侧）、context 的切口选择、session 的标题派生、case
   的协议网关与 web 的状态折叠五方消费；R2 不许子包互 import，所以它只能住根——与
   `clearedToolResultText` / `ARG_TRIM_*` 同一条「无自然属主的政策词汇」纪律。
3. **`ContextManager` 立为无属性服务（ADR-0006 的形态）**，构造只收 `AgentRepository`：
   - `prepare(request)` 跑三段阶梯（触发 → 截短 → 清空 → 折叠），每步记录之后用端口交回的视图
     继续判断，交回 `{ messages, view?, trimmed?, cleared?, compaction?, failure? }`。
   - `recordTrimmedArgs` / `recordClearedResults` / `recordCompaction` 是**记录动词**：落盘会话直
     接调端口的 `recordTrimmedArgs` / `recordClearedResults` / `recordCompaction`（写 entry、infra
     重投影；这三个动词自 [0052](0052-model-port-and-context-convergence.md) 起转为类私有——
     没有人能绕过阶梯直接改账本视图）；`absJsonl` 缺席的不落盘会话就地施加——这是全仓唯一的内存
     镜像，从 `SessionManager` 整体搬来。
   - 服务不碰事件契约：三个 `fact` 与 `failure` 的字段与事件同形，由编排层翻译（ADR-0016 的编排
     半仍然成立）。
4. **`SessionManager` 收缩回会话账本**：删掉 `appendCompaction` / `appendClearToolResults` /
   `appendTrimToolCallArgs` 与三份内存施加函数；新增两个公开读法——`adoptView(session, view)`
   （编排层把 context 交回的视图收进袋，ADR-0035 的「整体替换」写回点仍住 session 包）与
   `ledgerPathOf(session)`（`onDisk` 的公开读法：persist / fileCreated / 路径三件事实的组合只拼
   一次，context 用它决定写 entry 还是就地施加）。
5. **编排层 `Agent.compactFor` 只剩两件事**：构造 `Summarize` 回调（会话自己的模型、密钥、端点、
   `cacheRetention: "none"`；这个闭包自 [0052](0052-model-port-and-context-convergence.md) 起
   消亡——摘要改走构造收进的模型端口，编排层只解析设置值递入），以及把 `prepare` 交回的 fact
   翻成 `tool_call_args_trimmed` / `tool_results_cleared` / `compaction` / `compaction_failed`。
   视图先 `adoptView` 再发事件，监听者读回的数字不变。
6. **`spill.ts` 也搬进 `context`**：它跑在**工具执行完之后、`after_tool` 定稿之后、写进账本之前**
   （`finalizeToolResult`，一次），不在 `prepareRequest` 的阶梯上，但它与阶梯回答同一个问题——
   **这一条结果该占多少上下文**。区别只在时机与输入（单条结果 vs 整个视图），不构成两个包的理由；
   留在 `session` 会把「上下文装什么」拆成两处，而 `session` 包的主语是「账本说过什么」。搬入之后
   `session/` 只剩 `session.ts`（袋）、`session-manager.ts`（服务）、`types.ts`（自用形状）。

## 后果

- `session` 包只剩 `.json` / `.jsonl` 的语言：`session.ts`（袋）、`session-manager.ts`（服务）、
  `types.ts`（自用形状）——三个文件，没有第二个主语。
- `context` 包认识端口与视图，不认识 `Session` 类型——`prepare` 收 `SessionLedgerView` 形状，
  返回同一形状；跨包不 import 的纪律没有破。它同时拥有两个时机：写边界（`spill`）与请求前
  （阶梯），但两者都只回答「这一条/这一次占多少上下文」。
- `AgentConfig` 多一个必填字段 `contextManager`，工厂构造一个实例（与 `SessionManager` 同一只
  端口）；`Agent` 的构造仍然是「各 Manager 与服务」的装配，不引入聚合袋。
- 盘上格式、wire、事件名与事件顺序、标题回落规则、`persist: false` 会话的压缩行为都不变。
  **唯一的时间差**：三个 fact 在 `prepare` 返回后按原序发出（`trimmed` → `cleared` →
  `compaction` / `failure`），而过去 `trimmed` / `cleared` 在摘要请求之前就发出；摘要那次调用
  可能耗时数秒，所以这两个事件的到达时间略晚。事件内容与顺序不变，最终状态不变。
- smoke 的 drove-the-record-verbs 三处（`smoke-tools` ×3、`smoke-ledger-view` ×3）改为
  `sessionManager.adoptView(session, contextManager.recordXxx(...))`——记录动词的新家就是新包
  （这三个动词的公开身份后来由 [0052](0052-model-port-and-context-convergence.md) 收回：
  record 转私有、smoke 改经根门面的「smoke 测试缝」与假端口驱动）。

## 不可逆性与代价

改回来要动的不止一处：包目录、R2 扫描面、`AgentConfig`、工厂、三条 smoke、五处文档与这条 ADR。
读者会问「为什么压缩不跟会话住在一起」——答案是它们回答不同的问题，而 ADR-0031 的合并理由（施加
半同住、包名错位）在 ADR-0035 之后已经不成立。

代价是三处：

1. **视图写回多一跳**：context 返回视图、agent 调 `session.adoptView`。这是刻意的——让 context
   不持有 `Session` 的字段写权，也让「袋怎么收视图」只有一个家。
2. **不落盘会话的内存镜像换了家**：从 `session-manager.ts` 搬到 `context/manager.ts`。它仍然是
   唯一的一份，但读者要记得「施加在 infra 落盘、在 context 内存」这条二分。
3. **记录动词的公开面挪了包**：任何直接驱动 `appendCompaction` 的脚本/测试要改到
   `ContextManager.recordCompaction`。本仓三条 smoke 已改，`.tour/demo.ts` 不在 `npm run check`
   的扫描面内，未改。

## 被取代的是什么

- **ADR-0031 决定 1**（六个实现文件并入 `session/`）：其中 `compaction.ts`、
  `trim.ts`、`clear.ts`、`spill.ts` 与压缩类型搬回 `context/`；两份
  仓储文件早已随 ADR-0034/0036 归一，不在包内。
- **ADR-0031 决定 2**（`ContextManager` 类解散、编排层直调模块级函数）：类重新立起来，但内容
  不同——它现在拥有阶梯的**顺序**与记录动词，不再是五个薄转发。编排层仍直调服务，没有回调面。
- **ADR-0035 的住址半**（不落盘会话的内存镜像住 `SessionManager`）：镜像随记录动词搬进
  `ContextManager`。施加半仍然只有一个落盘的家（infra 的投影）。

## 没有被取代的

- **ADR-0035 的缝的形状**：六种 entry 行、树与投影是 infra 的私有实现；domain 只见会话视图与
  记录动词；记录动词返回重投影后的视图、袋整体替换。`adoptView` 只是把「整体替换」写成一个
  公开名称。
- **ADR-0036 的单接口**：`AgentRepository` 仍是 domain 唯一的端口、infra 的 `AgentFileStore`
  组合满足它；context 包 import 的是根归一文件，不自带仓储（ADR-0034）。
- **ADR-0016 的编排半**：触发时机（每次 `prepareRequest`）、摘要回调、事件契约仍归 `Agent` 的
  私有方法；context 服务不持有 `agentState`、不发事件。
- **ADR-0031 的端口化与 prompt 子包**：`buildRequestPrompt` 仍住 `prompt/`，AGENTS.md 收集仍走
  `AgentRepository.collect`。
