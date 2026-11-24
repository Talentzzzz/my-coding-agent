# 0036：六份端口并成一个 `AgentRepository`——一只接口、一只组合实现、一个注入字段

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 绿——根工程 tsc 覆盖五个包与全部
smoke 脚本、web tsc、token 审计、check-layering；smoke 全套按 README「验证一次构建」清单执行；
零行为变化——路径布局、盘上格式、协议语义全部不变）

取代：[0034](0034-ports-consolidated.md)（部分，2026-11-22——「六份声明」并成「一份接口」；
「agent 根一份归一文件」「不设 ports 包」「子包不再自带仓储」不变）、
[0030](0030-five-module-layering.md)（部分，2026-11-22——端口面的形状半：三份同形的
home-json 声明并成一对 `read(file)` / `write(file, layer)`，home 唯一）

**注记（2026-11-24，[0052](0052-model-port-and-context-convergence.md)）**：端口归一按**外界**
分两份——盘一个 `AgentRepository`（本文）、模型一个 `ModelPort`（domain 根 `model-port.ts`，
兄弟端口，与本文的归一文件并排同级、同样不设 ports 包）。本文「唯一的端口接口」「一个接口说
全部存储」的措辞**指存储域**：`AgentRepository` 仍是唯一一个仓储任何东西的接口，模型端口不
仓储——它不叫 `ModelRepository`。注入面纪律不变：消费方按需多收一个端口字段（context 包的
`ContextManager` 构造两端口同收，与 SessionManager 的构造纪律同形）。正文按落地时的原文
保留，未改写。

**注记（2026-11-24，[0053](0053-model-port-the-only-road.md)）**：模型端口的实现半今住
infra——`packages/infra/src/model-port.ts` 的 `createModelPort()` 实现 domain 声明的
`ModelPort`（anthropic-messages 一条 wire），与本篇的 `AgentFileStore` 实现 `AgentRepository`
**同构**：端口声明在 domain、infra 实现、组合根构造注入，两侧的形状从此完全对称；llm 的
传输机械亦随网络归 infra（同 fs 的纪律），domain 只声明端口。

## 背景

ADR-0034 把六份端口声明归一进 agent 根的一份 `agent-repository.ts`，但接口仍是六个：会话文件
对的 `SessionRepository`（17 个成员）之外，还有三份同形的设置端口
（`SessionDefaultsRepository` / `ModelRepository` / `ToolDefaultsRepository`，都是对同一份
home JSON 文件族的 read/write）、只写的 `ToolResultsRepository` 与项目指示收集的
`AgentsMdRepository`。归一住址之后，剩下的六个名字开始硌手：

1. **注入面是六倍语。** 每个消费方（`CreateSessionAgentOptions`、`OpenAgentOptions`、
   `SessionManagerOptions`、`ToolManagerOptions`、`HubOptions`、组合根 `start()`）都要逐字
   复述六个字段、逐行转发——而它们指向的常常是同一只对象（infra 里 home-json 一个类满足三份
   同形声明）。六个名字没有六个语义：同形的三份说的本来就是同一件事。
2. **「home」这个概念被切成三份。** settings 与 models 曾各有一个 home（`StartOptions` 因此
   背着全仓无人使用的 `modelsHome` 残余），而会话文件对的 store 目录又独立翻译——三个路径旋钮
   服务一个事实：盘上有一个 agent home。

## 决定

`packages/domain/src/agent/agent-repository.ts` 里只剩**一个接口** `AgentRepository`：会话
文件对的 17 个成员原样，加一对 `read(file)` / `write(file, layer)`（吸收三份同形设置端口，
契约注释合并自原三段——`file` 是文件名、迁移编排归持有者、实现不懂 legacy）、`writeIfAbsent`
（只写归档）与 `collect`（项目指示收集）。`UnknownSessionError` 类留守同一份文件——文件最终
的形状就是**一个接口 + 一个类**。三个 payload 类型（`SessionLedgerView` /
`SessionAppendResult` / `LedgerSummary`）搬进根 `types.ts`，与跨子包词汇同住。

infra 新增组合类 `AgentFileStore`（`agent-file-store.ts`，构造 options
`{ home, storeDir }`）：四个既有实现类保留、去 `implements`，逐方法一行转发进这一只对象——
**逐存储域一个实现**的纪律不动（ADR-0034），动的只是它们不再各自声明满足哪份端口。home 唯一：
home JSON 文件族（`sessions.json` / `tools.json` / `models.json`）与会话文件对
（`<home>/sessions`）同住一个 home，`StartOptions.modelsHome` 退场。

所有注入面从六字段收成单字段 `agentRepository: AgentRepository`：domain 的三个 options、
case 的 `HubOptions`、app 的 `start()`、scripts 的每一处装配。

## 后果

换来——「domain 对存储的全部承诺」从六个名字收敛成一个名字，读端口面只去一处；每个消费方的
注入与转发少五行；home 只剩一个旋钮，`modelsHome` 残余清零；smoke 的装配从六行变一行。背上
——`AgentFileStore` 多一层组合（转发是逐方法一行，无语义）；`ToolManager` 等持有者如今握着
比它实际用到的更多的端口成员（消费边界靠文档而非类型收窄）；「同形三份声明」在结构化类型时代
提供的「一份实现自动满足三处」的显式性退到接口内部。

## 不可逆性与代价

可逆成本中等：把六个具名接口从 `AgentRepository` 的成员里重新拆出来、给四个实现类恢复
`implements`、把单字段注入面摊回六字段——机械但面广（五个包 + scripts）。真正的代价同
0034：读者一旦依赖「一个接口说全部存储」，再拆回去就是文档与代码失配。

## 被取代的是什么

1. **0034 的「六份声明」半**：六个具名接口 → 一个 `AgentRepository`。0034 的其余决定——
   住址在 agent 根一份归一文件、不设 ports 包、子包不再自带仓储——**保留**。
2. **0030 的端口面形状半**：三份同形 home-json 端口 → 一对 `read` / `write`。0030 的本体
   （domain 声明端口、infra 实现、组合根注入）不变。

## 没有被取代的

- **端口面 = 触盘动词**；六种 entry 行、树与投影仍是 infra 的私有实现（ADR-0035），domain
  一概不认识。
- **hold 契约三条**（原子性、错误语义、load 的 prune 副作用）随会话成员迁进
  `AgentRepository` 的接口文档，一字未动。
- **infra 逐存储域一个实现**（session-store / home-json / tool-results / agents-md）原样，
  `AgentFileStore` 只是把它们装进一只对象。
- **设置归属（ADR-0028）**：工具簇归 ToolManager、会话簇归 SessionManager、模型簇归
  ModelManager——动的只是它们读写的端口名字，簇与文件族的对应不变。
