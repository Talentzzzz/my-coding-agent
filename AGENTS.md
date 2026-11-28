# my-coding-agent

一个带桌面 UI 的编码 agent。`packages/infra/src/llm/` 里有一份 `@earendil-works/pi-ai` 0.99.2 的裁剪副本，
砍到只剩一个传输层：API-key 认证、流式、wire，以及唯一一个 API 实现 Anthropic Messages——上游对照已
放弃（[ADR-0007](docs/adr/0007-loop-merged-into-agent.md)），由本仓库自己维护，先并进 core、随五模块
分层住进 domain（[ADR-0010](docs/adr/0010-llm-folded-into-core.md)、[ADR-0030](docs/adr/0030-five-module-layering.md)），再随网络归 infra 的纪律搬进 infra，经 `createModelPort()` 成为模型端口 `ModelPort` 的实现（[ADR-0053](docs/adr/0053-model-port-the-only-road.md)）。其余都是我们自己的：模型、工具、会话管理器、
运行引擎、HTTP API、窗口 UI、Electron 外壳。插件不在范围内。

`docs/architecture.md` 是设计参考——请求流程、wire、以及每个选择背后的理由；动手改哪个子系统之前，
先读它对应的那一节。`README.md` 覆盖安装、设置和桌面外壳。**下面的术语只是索引**，每条一句话；
定义、理由和取舍在那两份文档里。

## 布局

```
packages/app       组合根：把 agent home 翻译成 infra 实现注入 domain、装配编排层与 trigger；start(options) 是唯一程序化入口（没有 CLI），scripts/serve.ts 是浏览器 dev 薄脚本
packages/trigger   传输面：node:http、REST 命令 + 一条常驻 WebSocket mux、静态文件；订阅表、交付顺序（baseline-first）与行折算就在 `Agent` 身上（ADR-0047、ADR-0062），连接本身就是 `WebSocketConnection`（订阅的 owner）、`MuxController` 只有四个动词、`MuxServer` 以连接集合判活（ADR-0063）；直接对着 domain 说话——域词汇与 wire 信封都从 `@my-agent/domain` 到手（ADR-0046）
packages/domain    无头 agent：agent.ts（编排：会话表、命令、审批、投影与事件契约，以及一次运行的引擎 + 压缩编排半 + 重试 + 闸门；文件尾依次是设置组合、快照构造、装配三个出口——原 settings.ts / snapshot.ts / session-factory.ts 各自并入，ADR-0040 / notes.md 第九节 / ADR-0039）与同级的 live 半与发布契约（agent-state.ts / queues.ts）、agent-repository.ts（唯一的存储端口 AgentRepository + UnknownSessionError 的归一文件，ADR-0036）、model-port.ts（模型端口 ModelPort 的归一文件——流式 request 契约，ADR-0052 立、ADR-0053 统一为唯一正路）、model-wire.ts（模型词汇内核：Context、事件协议与 AssistantMessageEventStream 类型与工厂、Model 纯记录 + createModel、消息词汇构造器 createSystemMessage / getInitialSystemMessage / toToolDeclaration / getSystemMessageText、AnthropicMessagesCompat、RetrySettings、ModelChoice、档位表、端口窄选项族，ADR-0053；retry.ts / overflow.ts / validation.ts 同住 agent 根——消费者是编排层，R1 禁 domain→infra）、八子包 model/（模型簇：model-manager.ts——`ModelManager` 持有者，ADR-0028；rows.ts——行与目录管理词汇：coerceModelConfig / rowFor / rowOrPlaceholder / modelFor / 占位行 / NEW_MODEL_DEFAULTS / DEFAULT_MODEL_NAME，ADR-0054——管理模型列表、模型配置，**不管理发请求**：请求走注入的 `ModelPort`，机械与实现住 infra 的 `llm/`）、context/（上下文策略：压缩的决策半 + `ContextManager` 的两个作用——请求前的 `prepare`
与写边界的 `spillIfOversized`，record 动词转私有、摘要走构造收进的 `ModelPort`，ADR-0037、
ADR-0052）、hooks/（三个接缝的注册表——注册序即运行序、`apply` 逐字段合并；形状半住根 types.ts，ADR-0041）、instructions/（项目指示：一只 `InstructionsManager`——构造只收端口，一个对外方法 `instructionsForRun(abs)`（进循环前一次收完、折成 prompt 第四段，32k 预算；段落随每个请求带上）；约定清单 `PROJECT_INSTRUCTION_FILES` 随它出包、没有静态动词；形状住根 types.ts（ProjectInstructionFile），ADR-0038、ADR-0048）、session/（会话服务：SessionManager + Session 值类型（配置 + 消息视图，ADR-0035）；会话行/分支词汇 SessionState / SessionRow / BranchGraph 一族住根 types.ts）、systemprompt/（system prompt 五段拼装——身份 / 环境 / 工具 / 技能清单 / 项目指示，ADR-0038、ADR-0042）、skill/（技能：一只 `SkillManager`——构造只收端口，两个对外方法：`getSkillNameList(abs)`（前端输入 `/` 弹列表的名字清单）与 `skillsForRun(abs, prompt)`（进循环前一次做完：收集、清单段、prompt 点名展开）；没有静态动词（解析/校验住 infra 的 `skill-file.ts`）；形状住根 types.ts（Skill），ADR-0042）、tool/（六个内置工具），三个 prompt 子包的组合点是 `prepareRequest` 里的一次顺序调用（无中间文件，ADR-0039）；types.ts 是 agent 包的**限界上下文**（ADR-0055）——共享内核与政策常量、引擎与 hook 契约、编排层与设置组合，以及八个子包原先各自的 types.ts（context 的服务输入产物、hooks 契约、session 行族与袋、Skill、SystemPromptInput、diff 报告与工具自用类型——2026-11-24 全部并入、那七份文件删除）；子包不再有自己的 types.ts，向上一律 import 根 `types.ts`（R2 的合法住址因此只剩那份文件与三个根归一文件）。对存储与模型只认自己声明的端口，没有 HTTP 传输层
packages/infra     存储实现与网络机械：实现 domain 声明的全部端口（会话文件对——行、树与投影随 ADR-0035 也住这里、home JSON 文件族、tool-results 归档、项目指示收集、技能的收集与按名加载），组合类 AgentFileStore 把五个存储域装进一只对象满足唯一的 AgentRepository（ADR-0036、ADR-0042），hold 闸住在这里；模型端口实现 createModelPort()（anthropic-messages 一条 wire，与 AgentFileStore 同构）与 llm/ 机械（pi-ai 裁剪副本的网络半：api/、utils/、机械 types.ts——@ts-nocheck 试拆后 5 个 vendor 文件保留，ADR-0053）
packages/desktop  Electron 外壳：进程内启动服务器，让一个窗口指向它
packages/web      Vite + TypeScript 窗口客户端。渲染常驻通道上的逻辑流
```

## 术语

代码把这些词当作术语来用。

- **service（无属性服务）** —— 无属性服务的形态（ADR-0006）：`Agent` 编排、会话账本（`SessionManager`）、
  各设置簇的持有者（`ToolManager`、`ModelManager`——每簇一个持有者、
  一份自己的文件，[ADR-0028](docs/adr/0028-settings-ownership-per-manager.md)）。构造只收服务依赖，公开方法收 `(id, 请求自己的参数)`，每样数据在**用到它的那一行**向属主现取、
  拿到的只是局部变量；不传、不养任何聚合袋。类壳保留（可构造注入），方法体就写在类里、没有一层同名的
  文件级函数可转发，拆掉的只是 per-session 实例字段；
  Manager 内部按 id / 目录键控的缓存随时可从磁盘重建、且藏在自己内部不被传递——这正是它与聚合袋的
  分界。**常驻表有两个例外**：`ToolManager` 持一张常驻实例表
  （[ADR-0011](docs/adr/0011-tool-manager-instance-table.md)）；`SessionManager` 持一张按会话文件对
  键控的持有簿记表（易失：重启即空、不落盘、不需重建，
  [ADR-0023](docs/adr/0023-holds-into-session-manager-veto-delete.md)）。两者之外，各设置持有者
  与 `Agent` 编排仍是原来的形态：每样数据在用到它的那一行现取、
  不养聚合袋，这条不变。理由与边界只在那两条 ADR，这里不复述。**消费边界是另一条**：各持有者的
  构造由 `createSessionAgent()` 吸收（原料是注入的存储端口，见**端口**）、在本进程的唯一消费者是
  `Agent` 编排，trigger 只认编排层的公开
  面——这条归 [ADR-0012](docs/adr/0012-agent-facade.md)，由 `npm run check` 的 `check-layering`
  （R1b 成员禁令）守卫。
- **port（端口）** —— domain 对存储只认**自己声明**的接口（[ADR-0030](docs/adr/0030-five-module-layering.md)）：
  唯一的端口接口 `AgentRepository` 住 domain 的 `agent/agent-repository.ts` 一份（会话文件对的 17 个
  成员 + 一对 `read` / `write` 的 home JSON 文件族 + `writeIfAbsent` 的只写归档 + `collect` 的项目
  指示收集 + `directoryStatus` 的出生落点校验——程序从不替用户创建目录，缺席一律拒绝
  （ADR-0065、[ADR-0068](docs/adr/0068-birth-never-creates-directories.md)）+ `UnknownSessionError` /
  `InvalidDirectoryError`；曾按消费方各住子包一份 `xxx-repository.ts`，
  [ADR-0034](docs/adr/0034-ports-consolidated.md) 起归一、[ADR-0036](docs/adr/0036-agent-repository-one-interface.md)
  起六个具名接口并成一个——子包不再自带仓储，仍**没有 ports 包**）。
  模型那一侧另有**兄弟端口** `ModelPort`（domain 根 `model-port.ts`，
  [ADR-0052](docs/adr/0052-model-port-and-context-convergence.md) 立、
  [ADR-0053](docs/adr/0053-model-port-the-only-road.md) 统一为唯一正路）：单方法
  `request(model, context, options?)`，**流式返回** `AssistantMessageEventStream`——0052 的
  「一次性补全、不流式」契约被 0053 显式取代（决策记录在那边：引擎的重试泵骑在流上、UI 的
  逐字渲染消费事件流，「一次性」是摘要消费方 `await stream.result()` 的用法、不是端口契约）。
  无重试循环（重试策略归引擎）、取消经 signal（abort 折成 `stopReason: "aborted"` 的终局
  消息）两条语义不变；请求只收值——`Model` **纯记录**（词汇半住根 `model-wire.ts`，不持传输
  引用、没有 stream 方法）+ `Context` + 窄选项族 `ModelPortRequestOptions`
  （`apiKey?` / `signal?` / `maxTokens?` / `cacheRetention?`）；「缺认证时可同步抛出、流一旦
  返回失败编码进流」随机械原样搬走。端口归一按**外界**分两份——盘一个、模型一个，「唯一」的
  措辞指存储域；两份归一文件都不设 ports 包，check-layering 的 R2 合法住址清单收这两处加根
  model-wire.ts（子包 import 它与 import 根 types.ts 同一性质）。实现住 infra 的
  `createModelPort()`（anthropic-messages 一条 wire，与 AgentFileStore 同构，ADR-0053）；
  注入必填——`CreateSessionAgentOptions.modelPort` 没有缺省推导（`?? anthropicMessages`
  一族 domain 级缺省是 0052 挂账的 wart，随 0053 消亡），app/start.ts 缺省
  `createModelPort()` 是组合根自己的选择（import 自 `@my-agent/infra`，与 domain 级缺省不同
  性质）；谁想发就注入——引擎与摘要拿的是同一个端口。
  infra 的组合类 `AgentFileStore` 把五个逐存储域实现
  （`session-store.ts` / `home-json.ts` / `tool-results.ts` / `project-instructions.ts` /
  `skill-store.ts`，ADR-0042 加第五域）装进一只对象，组合根
  构造后单字段注入——domain 造不出 infra，端口全必填，home 唯一（home JSON 文件族与会话文件对
  同住一个 agent home）。
  端口面 = 触盘动词；会话半说的是**会话的语言**（ADR-0035）：读一面 `load` 收会话视图
  （配置之外的 messages + 对齐的 id/戳 + leaf + usage 事实），写一面是记录动词
  （`appendMessage` / `recordXxx` / `moveLeaf` / `forkLedger`，除追加快据外一律返回重投影后的视图）
  ——六种 entry 行、树与投影是 infra 的私有实现，domain 一概不认识。hold 契约三条（原子性、错误
  语义、load 的 prune 副作用）写进 `AgentRepository` 的接口文档。
- **engine（引擎）** —— `Agent.runLoop`：一次运行的引擎（恢复遍 + 双循环 + 每请求的填充），
  与 `prepareRequest`、压缩阶梯、重试泵、两个闸门一起是 `Agent` 的私有方法（ADR-0016：loop 就是编排，
  没有回调面、没有白名单、没有守卫）。入口、生命周期、收尾与 prompt 折叠住 `startRun`
  （[ADR-0069](docs/adr/0069-run-settings-frozen-per-run.md)）。它读的每一处接缝要么是 `RunInput`
  四个槽位递进来的值，要么是 `this`——各
  Manager 与设置持有者、hooks、模型端口都在编排层自己身上。入口就地串起 `systemprompt` 与
  `instructions` 两个子包拼出整轮固定的 prompt（三次调用的顺序，没有中间文件，
  [ADR-0038](docs/adr/0038-prompt-split-systemprompt-instructions.md)、
  [ADR-0039](docs/adr/0039-request-prompt-inlined.md)；项目指示与技能清单都在进入循环之前经各自的
  Manager 现收一次，段落随每个请求原样带上，ADR-0048）。发给模型的请求走构造收进的模型端口：
  `modelPort.request(model, context, options)` 返回事件流，重试泵 `pumpAttempts` 对每次尝试调它
  一次——事件逐个转发进引擎读取的那条流（UI 逐字渲染消费的就是它）、终局消息经 `result()` 取出
  交给重试分类（ADR-0053 的流式契约；per-run 的 transport 包装对象已随端口统一消亡）。
  压缩摘要的模型调用走 `ContextManager` 构造收进的同一个端口 `ModelPort`（ADR-0052）：
  编排层把运行冻结的那只 `Model` 递进去（`ContextRequest` 直接收模型，ADR-0071），当年的
  `Summarize` 回调接缝已退场；摘要
  自己 `await stream.result()` 收干（ADR-0053——「一次性」是摘要的用法）。
  `RunInput` 是四个槽位（[ADR-0071](docs/adr/0071-runinput-four-slots.md)）：`agentState`（live 半，
  模型走 `live.model` 槽位）/ `session`（运行袋）/ `context`（请求窗口，只有 messages + system +
  tools 三样）/ `start`（`RunStart` 三变体整体）——清零、登记、收尾与 prompt 折叠在入口
  `startRun` 完成，其余派生（模型、`cwd`、`emit`、`overheadTokens`）由循环开头从 `this`
  与两只半上现取一次、整轮冻结（ADR-0069 的冻结语义不变，住址移到循环开头）；随消息变化的
  东西（账本视图、压缩、`context` hook、system 组装）仍按请求现做。那只袋是
  ADR-0013 的「一次运行读一次盘」，开跑时 `getSessionBySessionId(id)` 一次装进、运行全程写它。工具调用由
  引擎的私有方法直接调 `ToolManager.execute`（工具链接缝退场，
  [ADR-0072](docs/adr/0072-tool-chain-retired.md)；生产唯一 `Tool.execute` 调用点仍是表自己，
  [ADR-0011](docs/adr/0011-tool-manager-instance-table.md)），解析只对着本运行声明过的数组按名查
  ——「模型被告知什么与它可以运行什么」从同一个对象作答；发给模型的是带 `tools` 的 `Context`
  ——同一个 `Tool` 的两半都经它手，而模型请求只读另一半（ADR-0010）。「循环」只是那些轮次的日常说法。
- **context（上下文策略）** —— 回答「这一条/这一次占多少上下文」的两个时机：请求之前把会话视图收进
  模型窗口的阶梯（触发计算、截短、清空、折叠），以及每条工具结果落账之前那一次「要不要归档」的判定。
  住 `agent/context/` 子包（2026-11-22 自 session 拆出，
  [ADR-0037](docs/adr/0037-context-split-from-session.md)；2026-11-21 曾并入 session，
  [ADR-0031](docs/adr/0031-context-folded-into-session.md)）。决策半是**模块级函数**
  （`compaction.ts` / `trim.ts` / `clear.ts`）：收显式参数
  （messages / ids / contextWindow / maxTokens / overheadTokens / 模型配置行与档位 / signal /
  模型端口）——不要 `Model` 对象之外的选择（「只收值」是
  [ADR-0050](docs/adr/0050-context-request-window-and-budget.md) 的精神，其字面由
  [ADR-0052](docs/adr/0052-model-port-and-context-convergence.md) 反转：`Summarize` 接缝退场后
  模型值与取消点随请求旅行，折叠一步的摘要请求走构造收进的 `ModelPort`、调用方
  `await stream.result()` 收干——`cacheRetention: "none"` 自 0053 起是这里的实参；密钥与端点
  骑在递入的配置行上）、不要
  settings（阈值从窗口现算；「用哪个模型」是编排层解析成值递入的设置事实，ADR-0013）、不要
  SessionManager。触发线量的是整份请求：消息之外那
  两处（system prompt 与工具声明）由编排层量好、作为 `overheadTokens` 递进来，包自己不去拼它们
  （[ADR-0051](docs/adr/0051-compaction-measures-whole-request.md)）。服务 `ContextManager`
  持有两个作用：请求前的 `prepare` 与写边界的 `spillIfOversized`（过大的结果归档、作答头尾视图，
  ADR-0049）；三个 record 动词（`recordTrimmedArgs` / `recordClearedResults` /
  `recordCompaction`）仍在它身上、自 ADR-0052 起**转私有**——没有人能绕过阶梯直接改账本视图；
  子包 index 只出六个符号（两个作用 + 请求/产物/构造形状 + `estimateTextTokens`），算法层函数
  不再是子包公开面、经 domain 根门面以「smoke 测试缝」的身份继续可达（ADR-0052 的公开面收敛）。
  构造收两端口：`AgentRepository`（ADR-0036）+ `ModelPort`（ADR-0052，与 SessionManager 的构造
  纪律同形）：落盘会话经端口写 entry、infra 的重投影把施加带回；`absJsonl` 缺席的不落盘会话
  就地施加——全仓唯一的内存镜像（住址自
  [ADR-0035](docs/adr/0035-ledger-sinks-below-port.md) 的 SessionManager 搬来）。编排半只剩
  模型值的解析递入与事件出口（`tool_call_args_trimmed` / `tool_results_cleared` /
  `compaction` / `compaction_failed`，ADR-0016；`compactFor` 的摘要回调闭包随 ADR-0052 消亡）。**施加半随账本下沉 infra**（ADR-0035），
  检查点标签 `compactionSummaryOf` 住根 `types.ts`（agent 包的限界上下文，ADR-0055；infra /
  context / session / wire 五方消费）；超大结果归档 `spill.ts` 也住这个包——它跑在工具执行完、`after_tool` 定稿之后、
  落账之前（`finalizeToolResult`，一次），不在阶梯上，但回答的是同一个「这一条占多少上下文」，
  所以与阶梯同住（ADR-0037）；**判定**自 2026-11-23 起是 `ContextManager.spillIfOversized`，文件里
  只剩门槛、路径与折视图这些纯机械（ADR-0049）。session 包只剩会话账本本身。
  system prompt 拼装与项目指示不在这里——它们各自住 domain 的两个平级子包 `systemprompt/` 与
  `instructions/`（[ADR-0038](docs/adr/0038-prompt-split-systemprompt-instructions.md)；项目指示经
  注入的 `AgentRepository` 的 `collect` 半收、由该包的 `InstructionsManager` 在进入循环之前折段，
  ADR-0036、[ADR-0048](docs/adr/0048-instructions-manager.md)）；技能清单的第三个平级子包是 `skill/`
  （ADR-0042，经 `collectSkills` 唯一动词，同样在进入循环之前一次做完）。
- **project instructions（项目指示）** —— 工作目录里那些「整份文件就是给 agent 的指示」的约定文件：
  AGENTS.md / CLAUDE.md / GEMINI.md / .cursorrules / .github/copilot-instructions.md。认哪些名字的清单住
  domain 的 `instructions/`（`manager.ts` 的 `PROJECT_INSTRUCTION_FILES`，加一家一行），逐目录 stat 与
  向上遍历住 infra 的 `ProjectInstructionsStore`，折算成段落（32k 字符预算、最近的放最后）住同一个
  子包的 `InstructionsManager`（构造只收端口、一个对外方法 `instructionsForRun(abs)`——进入运行循环
  之前一次收完，段落随每个请求带上、一次运行之内固定；没有静态动词——与 `SkillManager` 同形，
  [ADR-0048](docs/adr/0048-instructions-manager.md)），
  [ADR-0038](docs/adr/0038-prompt-split-systemprompt-instructions.md)。产品自己的规则系统
  （`.cursor/rules/*.mdc`、`.github/instructions/*.instructions.md`）不在这一层——它们带作用域。
- **skill（技能）** —— 一个目录一份 `SKILL.md`（frontmatter 的 `name` / `description` 加正文），两个
  作用域：**全局**住 `<agent home>/skills`、对每个会话生效，**项目级**住工作目录及其祖先的
  `.my-agent/skills`（同名时近者赢）。认哪些位置与文件名、清单的折叠、点名的提取与展开住 domain 的
  `skill/` 包——一只 `SkillManager`（构造只收端口，两个对外方法：
  `getSkillNameList(abs)` 给前端弹列表、`skillsForRun(abs, prompt)` 在进循环前一次做完收集与清单段与点名
  展开；没有静态动词，要用它就得先有对象；磁盘约定是它带出的常量，加一条
  约定改一行），`SKILL.md` 的解析与名字校验住 infra 的
  `skill-file.ts`（消费者只有存储实现），逐目录遍历与读取住 infra 的
  `SkillStore`（端口的
  `collectSkills` 唯一动词，[ADR-0042](docs/adr/0042-skills-subpackage.md)）。**正文默认不进
  prompt**：清单是索引、行末带文件路径，模型在任务对得上时用现成的 `read` 按路径读正文——
  progressive disclosure 的两半，不加专用工具。唯一的例外是**点名**：用户 prompt 开头的 `/名字`
  （与技能同名）在**进入运行循环之前**由 `SkillManager.skillsForRun` 一次做完——收集（命中的技能带
  `content`）、折清单段（填 systemMessage）、把 prompt 里那一段替换成技能的全部（展开后的 prompt
  进账本与上下文）；循环里的准备请求不碰技能，只带上准备好的清单段。不认别家的 `.claude/skills`。
- **fanout（扇出）** —— 发布与投影的方法族，ADR-0017 起是 `Agent` 编排的**私有方法**（曾为
  `session/fanout.ts` 的文件级函数，`SessionServices` 参数袋随共享的消失一并删除）：
  `emitEvent`、`publishState`、`appendMessageEntry`、`dropQueued`、`emitQueueUpdate`、`nextStamp`、
  `projectionOf`（投影，公开面 `snapshotOf` / `snapshot` 与发布共同的唯一构造者）、`approvalsOf`
  （闸门、快照、prompt 三者共同的审批表读取点），参数是 `(agentState, session)`——袋仍是**调用方自己
  开的**，方法不持有、不缓存（ADR-0013）；服务从 `this` 上直取。写边界 `finalizeToolResult`
  也住在这族里。
- **tool（工具）** —— `Tool`（根 `agent/types.ts`）：声明（`name` / `description` / `parameters` /
  `constrainedSampling`）与执行（`label` / `prepareArguments` / `outputSchema` / `execute` / `replay` /
  `executionMode`）在**一个**类型里，模型请求只读前一半、引擎只用后一半（ADR-0010）。`Tool` 与目录、
  设置都无关：`execute` 的第三个实参是本轮的 `cwd`（会话事实，由本轮栈上携带），第四个是本
  工具自己的配置——工具声明 `settingsKey` 说它吃 `ToolDefaults` 的哪一块，`ToolManager` 每次调用
  现读设置、切好递进去，所以六个内置都由零参工厂造出、一个实例服务所有会话，且设置改动下一次
  调用就生效（技能不走工具：清单带路径，模型用 `read` 取正文，ADR-0042）。`ToolManager`（`tool/manager.ts`，
  [ADR-0011](docs/adr/0011-tool-manager-instance-table.md)）是**进程**的那只服务：一张 `Map<name, Tool>`
  装全部实例（首次访问一次填满六个，懒），公开面四法 `names` / `get` / `execute` / `register`——
  `execute` 是生产代码唯一调 `Tool.execute` 的地方，`register()` 是测试接缝（只加新名字，同名连内置也
  抛错）。「这一轮能调哪些、哪些要问」仍是**一次选择**，纯数据 `ToolState` 从账本派生、每次读取现算：
  **Map 持全部实例、活跃名单不进 Map**，判活的是引擎手里那个 `ReadonlySet<string>`。没有插件注册表。
- **session（会话）** —— 两个文件（ADR-0008）：`.json` 快照（身份 + title/model/thinkingLevel/mode
  的当前值，变更即整体原子重写；另有一个 `resumable` 标记——账本尾部有没有没跑完的事（「继续」的显示缓存），仅 true
  落盘、缺省即 false，权威是 `resumableOf`、控制流不读，旧 `pendingApproval` 仅兼容读，
  [ADR-0070](docs/adr/0070-resume-run-start-and-live-approvals.md) 取代
  [ADR-0015](docs/adr/0015-snapshot-suspended-marker.md) 的冷启动审批点半）
  配同 stem 的只追加 JSONL 日志（六种 kind 的**行**是 infra 的私有词汇，ADR-0035；账本、唯一事实），
  由无状态的 `SessionManager` 拥有——打开时经端口 `load` 合并两份、重放出**会话视图**（配置 +
  messages + 对齐的 id/戳）为纯数据状态，host 在手时它是
  这两个文件唯一的写者（ADR-0005）；**会话随第一条消息出生**（[ADR-0021](docs/adr/0021-lazy-session-identity.md)，
  `.json` 是 commit marker），没有第一条消息的会话不存在、不进侧边栏；标题是快照的 `title` 字段，没写过就从分支首条 user 消息派生；配对残缺
  或版本不对的会话直接删、不迁移。**这两个文件就是会话本身**：进程里没有一份副本，每次操作
  现开一只袋、用完就丢（`Agent.getSessionBySessionId(id)`，ADR-0013）。
- **phase（阶段）** —— `SessionPhase`：会话此刻在哪一步的**闭合联合**（`idle` / `running` /
  `retrying` / `awaiting_approval`），由活半的三件当前事实经 `phaseOf` 一次算出，随
  `SessionSnapshot` / `SessionRow` 与 `status` 帧交付；`retrying` 蕴含运行在飞，
  `awaiting_approval` 蕴含运行已在闸门处结束，`isBusyPhase(phase)` 是「有没有运行在飞」的唯一
  谓词。冷读只给 `idle`（审批只属于活进程，冷启动的悬空调用是 `idle` + `resumable`，ADR-0070），
  热行由活半覆盖。它不是账本事实，也不由客户端推导（ADR-0060）。
- **settings（设置）** —— 设置分两级：**会话级**（改动它只有「选一个模式」这一条路）与**应用级**
  （模型清单、默认模型、bash 超时，以及全局默认的工具集与审批）。应用级的归属按关注点拆成
  三个持有者，每簇一个、且只有一个，各有一份自己的文件（[ADR-0028](docs/adr/0028-settings-ownership-per-manager.md)，
  取代 ADR-0019 的所有权半）：工具簇（`tools` / `modes` / `approval` / `bash`）归 **ToolManager**
  （`tools.json`），会话簇（`steeringMode` / `followUpMode`）归 **SessionManager**（`sessions.json`），
  模型簇（`models.json` 的行 + `defaultModel` + `defaultModelSeeded` + **`retry`**）归 **ModelManager**——
  retry 是模型调用的重试策略，随模型簇住 `models.json`（ADR-0028 修正：`EngineSettings` 与
  `engine.json` 已退场，编排层只从自己的 `ModelManager` 私有转发，仍不进公开门面）。
  UI 簇（外观、隐藏目录、目录改名）不归服务端：它是窗口自己的视图决定，随
  [ADR-0029](docs/adr/0029-ui-settings-move-to-client.md) 迁往客户端自己的存储
  （`packages/web/src/ui-settings.ts` 的双路适配器——桌面外壳经 preload 桥写 Electron userData，
  浏览器回落 `localStorage`），服务端不再按设置的隐藏目录过滤列表——它只按客户端指名的 `cwd`
  收窄（[ADR-0064](docs/adr/0064-cwd-scoped-lists.md)）。旧的 `settings.json` 只作迁移源：
  各持有者首次读取时一次性捡走自己的簇，之后旧文件被忽略（不删除不写入）；
  `SettingManager` 已退场，没有统一设置门面。持有者全部无状态、每次现读，构造收注入的端口
  （单字段 `agentRepository`——infra 的 `AgentFileStore` 一只组合实现满足全部存储域，
  [ADR-0036](docs/adr/0036-agent-repository-one-interface.md)），
  不共享读写抽象；
  **`Session.settings`** 是会话 `.json` 快照的设置半（`Session` 上的 `settings` 字段，形状内联在
  `Session` 里），只持有
  **选择**：模式指针 `mode`、模型 `{ name, modelId, thinkingLevel }`——不持有
  工具集、不持有完整模型行；**`Settings`**（domain 的 `agent/types.ts`，ADR-0033）是会话侧与两个持有者
  组合出的一份值（`resolveSettings(session, toolDefaults, modelView, known)`，输入是
  ToolManager 与 ModelManager 各一次现读的窄来源）——活跃工具集、有效审批、模式座位与从目录
  现查的完整模型行，闸门、prompt、请求构建与快照从这同一份作答。命令面每次读取现算；**运行面每个
  运行读一次、整轮冻结**（[ADR-0069](docs/adr/0069-run-settings-frozen-per-run.md)），产物只活在
  调用栈上、从不进任何袋。`Agent` 门面只剩路由与组装：`getGlobalSettings()` 从三个持有者现读、
  组装出 `GlobalSettings` 形状的读模型（不是所有权壳），`applySettings(patch)` 按字段名逐簇分发、
  每簇独立原子落盘。
- **model（模型）** —— `models.json` 里的一行**就是**一个 `ModelConfig`：一个端点、一个密钥、以及模型
  自己的事实（`id` 是接口认识的名字，`name` 既是身份也是标签）。`model-wire.ts` 的 `Model` 是一份**纯
  记录**（ADR-0053：config 决定的字段 + `thinkingLevel` + 衍生默认值，不持传输引用、没有 stream 方法；
  `apiKey` 都骑在记录上；构造时才补上的 `api`、`input` 是本构建的**常量**而不是配置项，所以
  磁盘上的行里没有它们）；发请求的不是它而是端口——`modelPort.request(model, context, options)`
  （ADR-0053）。domain 的
  `coerceModelConfig` 是"什么才允许被存下来"的唯一守门人；`createModel(config, level?)` 是
  "一行 → 一个模型"（纯函数，词汇内核住根 `model-wire.ts`），`modelFor(choice, catalog)` 是
  "一个**选择** → 一个模型"——按 `name` 现查
  目录（`rowOrPlaceholder`），查不到就用占位行的事实、保留用户选的名字。所以会话只存**选择**（`ModelChoice` 的 `name` 与
  `thinkingLevel` 两个字段），行的事实从不复制进任何袋子：每个运行开始时重新读文件，改密钥/挪端点
  下一次运行就生效（[ADR-0069](docs/adr/0069-run-settings-frozen-per-run.md)），没有需要失效的副本。
- **thinking level（思考等级）** —— `off`、`low`、`high`、`max`：一次请求被要求的强度，骑在
  `Model.thinkingLevel` 上，从不发 token 预算，所以 level **就是**强度；`off` 是**显式关掉思考**，
  不是省略一个字段。四档对每个模型都一样，所以档位是**客户端**的事：输入框随消息带来它，行上没有
  默认档，服务端只负责把收到的档位放上模型。
- **model selection（模型选择）** —— 输入框的 `{ model, thinkingLevel }`，随消息发送（`ModelSelection`），
  不是一次配置变更；宿主只转发 body 里的这两个字段，组装成 `ModelSelection` 发生在
  `createAndPrompt` / `prompt`（`selectionFrom`，ADR-0065）——`applyModelSelection` 在收到的当下就把它
  写到快照的 `model` / `thinkingLevel` 字段（含行当前的 wire id——磁盘格式两半都在才落一行）。出生
  请求（`POST /api/sessions`，ADR-0021）可随 body 带同一对——`createAndPrompt` 在第一条消息落盘之前
  经同一套袋级规则（`writeModelSelection`）把它写上快照。
  「这个会话在哪个模型上」是**派生**的：`resolveSettings` 的模型半按
  「文件记录的选择 → 设置里的默认行」现算并给出完整行，不再有谁把它种在袋上
  （ADR-0013、[ADR-0019](docs/adr/0019-settings-two-layers.md)）。
- **transport（传输层）** —— 传输面住 trigger，会话应用层已随 case 退场（[ADR-0046](docs/adr/0046-case-layer-retired.md)；原五模块见 [ADR-0030](docs/adr/0030-five-module-layering.md)）：
  命令面是 REST：一条常驻 WebSocket mux（`/mux`）承载事件与连接级载荷，
  命令一个字不改地留在 REST。`createRoutes()` 是整张 API 表，`Router` 是唯一解释 URL 的地方，命令
  在被施加时作答——mux 的上行帧**不走 URL**，所以"加一个端点"这条形状管不到 `open` / `cancel`。
  默认端口 8080。abort 是 REST 命令不帧化、不引入 ack/requestId，mux 上行 `cancel` 只用于取消订阅
  （[ADR-0001](docs/adr/0001-transport-websocket-mux.md)、`.scratch/mux-landing/`）。**订阅以 owner（那条
  连接）键控，交付顺序是订阅契约的一半**：`open` 走 `Agent.subscribe(owner, sessionId, sub)`——注册、
  活冷分岔、baseline 交付与「baseline 先于其后的任何 event / state / failure」都在编排层一体完成；同一
  `(owner, sessionId)` 的第二次 `subscribe` 只重发 baseline，`branch_changed` 的重发也在编排层内部
  （[ADR-0062](docs/adr/0062-subscriptions-own-delivery-order.md)），`snapshotFor` 已退场。`MuxController`
  （`controllers/mux.ts`，[ADR-0061](docs/adr/0061-ws-controller-restored.md)：ws 面与 REST 同形——controller
  每进程一份、方法收连接与帧里的参数）只剩 `begin` / `open` / `cancel` / `unsubscribeAll` 四个动词与失败时
  「先 `refusal` 后 `end`」的措辞；帧长什么样仍归 `frames.ts` 的纯函数。wire 信封
  住 domain 的 `wire.ts`（ADR-0046；曾住 case 的 `protocol.ts`，ADR-0033），域词汇直接来自
  `@my-agent/domain`——触发面不再经网关，也不再对 domain 盲。
  编排层自己记两张按 owner 键控的表：一张按会话（`Map<sessionId, Map<SubscriptionOwner, …>>`，窗口与
  侧栏同住一张）与一张全局（`Map<SubscriptionOwner, …>`，一个 `cwd` 的列表——每条订阅只收它，
  首部、行与整表重发都从这里扇出）；被扣住的缓冲是域事件 / 快照 / 行，不是线上帧。agent 的动词不经任何门面：`MuxController`
  直接拼 `Agent`（ADR-0046）。**一条常驻连接是一个 `Writable`，所以写侧必须有界**（归 `WebSocketConnection`）：
  `write()` 返回 `false` 之后停写，帧进有界队列（4 MiB / 10 秒），超限用 `1013` 关掉整条连接。
  模型那一侧没有同名物了：曾经同名的 `ChatTransport` 随端口统一消亡（ADR-0053），模型请求走
  `ModelPort`（见**端口**）——模型访问的流式半与它合流，不再有第二个接口。
- **mux（连接与服务器）** —— 常驻连接两个对象，外加连接本身（它就是一个 `WebSocketConnection`）
  （[ADR-0063](docs/adr/0063-connection-is-socket.md) 让 `MuxConnection` 退场、连接直接当 owner；
  [ADR-0061](docs/adr/0061-ws-controller-restored.md) 恢复 0058 的 controller + 连接值，
  [ADR-0059](docs/adr/0059-two-object-connection.md) 当日曾把两者并回一个类；
  [ADR-0062](docs/adr/0062-subscriptions-own-delivery-order.md) 把订阅交付顺序收进编排层；
  [ADR-0026](docs/adr/0026-projection-folded-into-hub.md)、[ADR-0027](docs/adr/0027-rows-computed-not-stored.md)）：
  `MuxController`（`controllers/mux.ts`，每进程一份）是 ws 面的 controller，构造只收 `agent`，动词
  `begin(connection)`（心跳 → overview → 全局订阅）、`open(connection, sessionId)` /
  `cancel(connection, sessionId)`（帧参数由 `MuxServer.handle` 解析后递入，与 `Router` 解释 URL 同一分工）、
  `unsubscribeAll(connection)`（直接转发编排层的同名动词，会话侧与全局侧一起收走），外加失败时「先 `refusal` 后 `end`」的措辞；每次调用把
  连接当一级参数收下，自己不留连接级字段。连接本身就是 `WebSocketConnection`（`http/websocket.ts`，
  每连接一份）——不再包一层只有 `socket` 的记录（ADR-0063），订阅的地址就是它（owner），
  「已经看到哪儿」住编排层的私有订阅记录。`MuxServer` 只留连接集合、两个定时器与关停，构造收
  `(controller, options)`：`handle(connection, text)` 就是 ws 侧的 `Router`——解析一帧、把参数交给
  controller，存活判断用连接集合本身；`forget` 的顺序仍是「出集合 → `controller.unsubscribeAll` → 关 socket」。
  **它认识 `sessionId`，但不认识会话的持久化与引擎**——后者归 domain 的编排层。
- **frames** —— 会话语义到帧的**纯函数**：帧构造与失败措辞（`baselineFailureText`）。只有函数，
  没有类型、没有状态、没有生命周期；"这条连接已经看到哪儿"不归它、也不归连接对象，而归编排层
  的私有订阅记录（ADR-0062）——被扣住的是域事件 / 快照 / 行，帧只是它们被交出去时的措辞。
- **connection（连接）** —— `WebSocketConnection`（`http/websocket.ts`）：协议机械（握手、帧编解码、
  分片、掩码、UTF-8、Close 握手、Pong）与写侧策略（有界队列 4 MiB / 10 秒、停滞与 `1013`、
  协议层 ping 2 秒一次容忍两次未应答、应用心跳 5 秒、关停）合成一个类。不认识会话、baseline、
  审批、目录；`send` 是 controller 往连接上写帧的唯一出口，`SocketLike` 的五个成员是它对 socket 的
  唯一接口。帧序不变量的第一半住在这里：一条连接上的所有帧只经同一个队列写出（ADR-0024）。
- **hold（持有）** —— 会话文件对的**文件级**闸，住 infra 的 `session-store.ts`
  （[ADR-0023](docs/adr/0023-holds-into-session-manager-veto-delete.md)；2026-11-21 随端口化自
  SessionManager 下沉）："此刻谁在改变这个会话
  文件对"的签到表，键是 `.jsonl` 绝对路径的规范文件键
  （resolvePath + win32 大小写折叠），锁的单位与它保护的文件对（同 stem 的 `.json` + `.jsonl`）
  重合，id 只是进闸前的一次地址解析。名字原名 `claim`（2026-11-10 全仓改名），语义一字未动；
  计数 2026-11-16 从编排层上移 hub、2026-11-17 迁入 SessionManager、2026-11-21 随端口化迁 infra。
  触碰文件对的端口方法各自原子——**domain 不感知闸的存在，只见拒绝与错误种类**：撞上一次进行中的
  删除即以 `UnknownSessionError` 拒绝，读作
  「没有这个会话」；`remove` 是唯一跨 await 的持有者、闸罩它全程。**trigger 与编排层不感知**：
  `Agent` 门面零 hold / release 动词，读与订阅不拿 hold
  （ADR-0001）。计数语义原样：纯计数、宽容释放、归零删条目。
- **approval（审批）** —— 结束重启（ADR-0005 §5）：`before_tool` 对要问的调用返回 suspend，结束本轮
  运行且不写结果，tool call 在账本里悬空（有 tool_use 无 tool_result，派生态）；答案经
  `POST /api/sessions/{id}/approvals` 一整批到达后启动恢复运行，由引擎的恢复机器按
  toolCallId 配对续跑——grant 重跑该调用、deny 合成结果，无答案的孤儿合成错误结果收尾。
  一次响应可以留下多个悬空调用，所以端点要求**答案覆盖此刻全部待审批**，窗口也把整批作为一张
  卡片画出来：少答一个，它就会被恢复遍当作孤儿关闭。**名单随 `status` 帧全量到达，空数组也带**
  ——审批是状态而不是差量事件，窗口整份替换、只对账卡片（ADR-0060）。
  哪些工具会问是**按会话**的，来自模式解析出的审批基线叠上快照的 `approval` 增量。
  **审批只属于活进程**（ADR-0070）：`pendingApprovals` 与 `awaiting_approval` 只由本进程里真正
  停在闸门上、且已安顿的运行产生；重启后账本里的悬空调用不再画成审批卡片，点亮的是 `resumable`
  （侧边栏「可继续」），点「继续」让调用重新过闸门（见 **resume**）。
- **resume（继续）** —— 第三种运行入口（ADR-0070）：`POST /api/sessions/{id}/resume` → 202，
  `Agent.resume` 以 `{ resume: true }` 起步，**不写 user 消息**，直接用账本重放出的上下文跑。
  判据是 `resumableOf(messages)`——尾部有悬空工具调用、最后一条是 user/toolResult、或最后一条
  assistant 以 `aborted`/`error` 收尾；自然收尾与空账本不可继续。尾部若有悬空调用，恢复遍让它们
  走**正常闸门**重新执行，所以「继续」不是一次授权（需要审批时再次挂起）。`abort` 因此只停不弃：
  不再合成 deny 结果，悬空调用留在账本里等「继续」或下一条普通 prompt 的恢复遍处理。
- **tool set（工具集合）** —— 会话的工具配置是**一个指针**：快照的 `mode` 字段指名 settings
  `modes` 表里的一个预设，激活集与审批基线每次读取时活态解析；快照的 `approval` 是会话自己的
  **增量**（grant 的「不再问」、审批补丁），叠在基线之上。它是状态，绝不是对话（ADR-0018）。
- **mode（模式）** —— 全局设置里一个命名的预设：工具集合 + 每工具审批映射，整份存进 settings 的
  `modes` 字段。内置「默认」模式不存储——它就是全局默认（`tools` 缺省全量 + `approval`）的活视图，
  在设置 → 模式里可以像普通模式一样点开、保存；选「默认」就是让会话的指针缺席。会话选模式 =
  审批 `PATCH` 一条命令（`{ mode: 名字 | null }`），写的是快照的 `mode` 字段；模式改了内容，指向
  它的会话**跟着变**，指针悬空（改名/删除）读作默认但保留——模式再出生时重新挂上。输入框的座位
  就是快照的 `mode` 字段（ADR-0018 取代 ADR-0004 决定 3 的按值匹配）。
- **fork（派生子会话）** —— `forkFrom()` 写出**一对**新文件，链和 id 原样复制，
  title/model/level/模式指针/审批增量五个当前值与 `resumable` 标记随拷（ADR-0070）；fork
  出来的会话与普通会话没有任何区别——没有出身字段，不记它从哪来。
- **branch（分支）** —— 同一个会话里的另一条路径，而 fork 是另一对文件；`branch(entryId)` 移动 leaf，
  `getBranchGraph()` 报告分支图——**整份日志**的，不是活跃链的，所以树不随 leaf 的位置变形（挪 leaf
  只换哪条路平铺成主 list）。图只由 user 消息组成：`main` 是活跃链平铺成的横线，`branches` 是离开
  它的每条路，每条自带 `attachTo` 挂载点、按前缀路切分（到本路第一个再分叉的节点为止），节点在全图
  恰好出现一次；assistant 与状态行折叠进边里。
- **compaction（压缩）** —— 会话收缩而不是被替换，最便宜的步骤先走：**trim_tool_call_arg**（截短
  工具调用参数）、**clear_tool_result**（清空可重取工具的结果），再到模型写的摘要；每一步是一条
  记录（行词汇归 infra，ADR-0035），日志永远保留全文。决策半（触发、候选、估算、切口）住 session
  包，施加半随账本住 infra——记录动词返回重投影视图
  （[ADR-0031](docs/adr/0031-context-folded-into-session.md) 自 context 包并入决策半、
  [ADR-0035](docs/adr/0035-ledger-sinks-below-port.md) 下沉施加半）；决策常量
  （`ARG_TRIM_TOOLS` / `REFETCHABLE_TOOLS`）是根 `types.ts` 的政策词汇。
- **hook（接缝）** —— 三个进程级接缝：`context`、`before_tool`（审批闸门）、`after_tool`（改写即定稿：
  账本存的就是返回的那个版本；要截断先用 `archiveToolResult()` 归档全文，没约束的超大结果由写边界
  兜底归档到 `.my-agent/tool-results/`）。注册表住 `agent/hooks/` 子包（`createHooks`，2026-11-22
  独立成包，[ADR-0041](docs/adr/0041-hooks-subpackage.md)；形状半 `HookMap` 族住根 `types.ts`）；写边界
  的字节上限 `boundToolContent` 与之分开、折进 `agent.ts` 的「写边界」一节（不值得一个文件）。一个
  `Hooks` 服务本进程跑的所有
  会话，所以每个事件都带 `sessionId`，处理器拿它现取目录与被闸的工具映射；默认值由
  `createSessionAgent()` 构造时装。
- **retry（重试）** —— 一次瞬时的供应商失败在引擎**之下**重试：`pumpAttempts` 对每次尝试调一次
  `modelPort.request(...)`、把事件逐个转发进引擎读取的那条流，`retryAssistantCall`（domain 根
  `agent/retry.ts`——消费者是编排层，R1 禁 domain→infra，ADR-0053 机械搬家时留在 domain）拥有
  分类、退避与 abort 规范化；per-run 的 transport 包装对象已随端口统一消亡，失败的尝试从不被记录。
- **queue（队列）** —— 一次运行正在流式时被接受的消息：`steer` 在下一个取走点注入，`followUp` 等这一
  轮结束。
- **assembly（装配）** —— 住在 `agent.ts` 里（独立的 `assembly.ts` 已并入，2026-11-20）：
  共享的解析规则 `assemble(sessionManager, tools, modelManager, options)` 收**必填**
  的三只 manager（显式实参，ADR-0017；设置持有者的现读在其内各来一次，
  [ADR-0028](docs/adr/0028-settings-ownership-per-manager.md)）+ 窄的
  `AssembleAgentStateOptions`（原名 `OpenSessionOptions`；只有会话袋子，
  工作目录是袋子自己的 `settings.cwd`，没有覆盖参数）；激活半（seed 半）内联在
  `Agent.assembleAgentStateBySession` 里，按会话先、设置后的链
  （`open`（经端口 load 重放出会话视图袋）→ 设置现读 → `createLive`）装配出一份
  `AgentState`——装配产物**就是**状态（ADR-0013），只装配、不激活。**装配的产物是 live 半，不是
  会话记录**（ADR-0013）：袋只是入参，出生的袋被丢掉——重放随时能再造它；唯一调用者是 `Agent.assembleAgentStateBySession`
  （原名 `open`，`adopt` 已删，装配并进门里，服务由此只能是编排层自己的，不再是包的公开面），而
  这扇门本身已收成类私有：公开面上剩 `createAndPrompt`（造，[ADR-0021](docs/adr/0021-lazy-session-identity.md)）、
  `snapshotOf` / `readSessionSnapshot`（读，走同一个 `assemble`，没有编排层可取）与删除动词（出表），何时装配、递哪只袋子进表不再是外界的动词。
  `createSessionAgent()` 是另一半：
  收**必填的存储端口**（单字段 `agentRepository`——domain 造不出 infra，见**端口**）与
  **必填的模型端口**（`modelPort`，ADR-0053——缺省推导已清算，组合根缺省 `createModelPort()`
  是它自己的选择）外加 test-only 的
  `toolManager` / `sink` 两缝，并**自己造各
  Manager 与设置持有者**——原料从端口来，它们不再是调用者的决定（[ADR-0012](docs/adr/0012-agent-facade.md)）——组成一个
  **编排层**，进程只需要一份（组合根一行 `createSessionAgent` 建它，ADR-0046/0047；打开的模型默认不进公开面——
  它是设置里的事实，装配每次从磁盘现读），测试与
  只跑一个会话的调用者用 `openAgent()` 自组一份。**agent home 是 app 的知识**：
  `AGENT_HOME` / `APP_NAME` 的解析与「home 路径 → infra 实现」的翻译住组合根，domain 不知道
  「真实的 home」。`Agent` 按 id 键控
  持有各会话的 **live 半**——公开方法收 id，会话现开一只袋（`getSessionBySessionId(id)`），live 半从表里现取：
  `agentState.live` 是两条队列、在飞运行、partial、重试位与挂起位；状态对象不出 domain，trigger
  侧读的是窄读一族（`titleOf` / `fileAbsPathOf` / `isRunning` 一类，纯数据）。它只决定会话
  **命名**哪一行（`modelFor()` 每次请求按选择现查目录，不缓存行的事实）。
- **AgentState（会话状态）** —— 一个会话的 **live 半**是一件东西（ADR-0013）：
  `{ sessionId, live }`。没有 `session`：会话是两个文件，每次操作
  重放一次（一次运行读一次、带着走；一条命令读一次、用完就丢）。订阅者也不在袋上，也没有一只注入的
  sink（`SessionSink` 已随 ADR-0047 退场）：fanout 在 emit 点直调，先折行、再查那张按会话、按 owner
  键控的订阅表，把事件与状态交给实现了对应可选方法的 `SessionSubscription`（订阅契约见 `transport` 与
  `mux` 两条）。
  `live` 里只有两条队列、在飞运行、
  partial、重试位与挂起位——运行期瞬态，盘上没有的东西（ADR-0021 删掉了曾住在这里的
  未落盘袋与打开行）。由 `Agent` 按 id 键控持有，
  装配经 `Agent.assembleAgentStateBySession` 进表、由运行自己的结束路径与
  `deleteSessionBySessionId` 出表（原名 `evict` / `remove`，2026-11-15 改名），进程重启即清空；
  类型不出 domain，trigger 侧只见纯数据窄读（ADR-0012）。
- **cwd（当前工作目录）** —— 一个会话的相对路径基准与命令起点，**按会话**，从会话自己快照的
  设置半取（`session.settings.cwd`，绝对）。它**不是围栏**：绝对路径原样接受，`..` 也能走出去，工具
  可以碰这台机器上的任何文件——目录只决定一个裸路径是什么意思。它也是**列表的过滤词**：客户端在
  `GET /api/directories?cwd=`、`GET /api/sessions?cwd=` 与 `/mux?cwd=` 上说它正在看哪个项目，
  服务端只答那个目录；缺席时落回服务器自己的目录（`start(options.cwd)`）。
- **directory（目录）** —— 侧边栏的分组：同一 `cwd` 的会话归在一组。它只是列表的组织方式，
  没有边界含义；组名可改、可「删除」（只从列表移除，磁盘不动），都是存在设置里的视图决定。
- **event（事件）** —— 一个 `AgentSessionEvent`：`AgentEvent` 与会话自己的成员（`queue_update`、
  `compaction`、`config_changed`、`retry_*` 等）扁平地合在一起。

## 约定

- Node >= 22.19，仅 ESM，TypeScript 由 Node 的类型擦除直接运行；四模块（app / trigger / domain /
  infra）没有构建步骤，只有 web 客户端被打包（ADR-0046 撤掉第五个 case）。
- 相对 import 带 `.ts` 扩展名；只用可擦除语法（没有 `enum`、`namespace`、参数属性），tsconfig 强制。
- 缩进用 tab，双引号，分号；除非第三方类型所迫，不用 `any`。
- 每包一个 `src/types.ts` 收纳该包的导出 interface/type（[ADR-0033](docs/adr/0033-per-package-types.md)）：
  app / trigger / infra / web 各一份；domain 用 `agent/types.ts`，而它自 2026-11-24 起是 agent 包
  **唯一**的类型之家（[ADR-0055](docs/adr/0055-model-subpackage-and-one-types-home.md)）——八个子包
  不再各有 types.ts（那七份已并入根、文件删除），R2 的合法住址只剩根那份加三个根归一文件。
  class 与非导出类型不搬；存储端口接口（根 `agent-repository.ts` 的 `AgentRepository`，
  ADR-0036）、ADR-0028 的
  `BashSettings` / `ModeSettings` 与 ADR-0031 的 Context 家族是锚点、不搬。
- **文档与源码注释用中文，可保留必要的英文。** `docs/`、`README.md`、`AGENTS.md` 一律中文；代码
  标识符、路径、命令、API 名、线上协议保持英文。源码注释也用中文（标识符、术语该是英文的地方照写
  英文）——2026-11-12 由「注释用英文」改判，原规则连同它的两个既有例外（`scripts/wire/client.ts`
  与 `proxy.ts` 的中文注释，见 `.scratch/mux-landing/issues/08-smoke-wire.md` 的登记）一并作废，
  全树统一。面向人的字符串按用到它的地方写：窗口文案是简体中文（只有一个 locale），诊断日志（服务端
  与客户端，多为 `mux: ` 前缀）也是简体中文，状态行的 `total`、`cache`、`context` 保持英文。
- 工具失败即抛出：一个抛出的工具会被作为错误结果报告给模型。
- 每个工具路径都经过 `resolveToolPath(cwd, …)`：绝对路径原样、相对路径按 `cwd` 解析，没有围栏。

## 命令

```bash
node scripts/install-deps.ts .   # 解析并解包依赖（为什么不用 npm install 见 README）
npm run check                    # 对五模块与 web 跑 tsc，加 token 审计与分层守卫
npm run dev                      # http://127.0.0.1:8080，Vite 服务客户端
npm run build:web && npm run start   # 改为服务预构建的客户端
npm run desktop                  # 构建客户端，然后打开桌面窗口
npm run desktop:dev              # 同样，但由 Vite 服务客户端
```

三个坑：外壳只能通过 `npm run desktop`（`packages/desktop/scripts/launch.mjs`）启动，有
`ELECTRON_RUN_AS_NODE` 时会悄悄把 Electron 变成普通 Node；它服务的是 `packages/web/dist` 而不是源码，
所以客户端改动要 `npm run build:web`，或者用 `npm run desktop:dev` 迭代；**编辑源码要用编辑器工具，
绝不要走 shell 的文本往返**——`Get-Content -Raw` / `Set-Content` 按机器的 ANSI 代码页读写，会把一个
UTF-8 文件的行连起来、把每一个非 ASCII 字符换成 `?`。

## 规则

- 绝不提交或打印供应商凭据：密钥只在 `<agent home>/models.json` 里，只骑在一次请求所用的模型上
  （`Model.apiKey`），从不发给客户端——`GET /api/models` 只报 `hasApiKey`，不要加回显密钥的字段。
- 客户端对供应商 SDK 一无所知，只看得到协议消息。
- 不先删掉一个运行时依赖、或不在提交里解释为什么，就不加新的运行时依赖。
- 第一版不做委派（子代理）、插件和 MCP：不要以「先加一对工具」的方式把它们塞回来。要加，先改这条规则
  和对应的架构文档，再动代码。
- 加一个端点 = trigger 的控制器上一个方法 + `createRoutes()` 里一条记录：`Router` 之外没有东西解释 URL，
  会话文件对的闸住 infra、`SessionManager` 经端口方法的原子性进出，trigger 与编排层一概不感知
  （[ADR-0023](docs/adr/0023-holds-into-session-manager-veto-delete.md)、[ADR-0030](docs/adr/0030-five-module-layering.md)）。**mux 的上行帧不是端点**——`open` / `cancel` 不走
  URL，所以这条形状管不到它们，加一个帧类型也不违反它。
- 改完代码跑 `npm run check` 和对应的 smoke（都不需要供应商密钥）：domain 用 `scripts/smoke-tools.ts`，
  模型用 `smoke-models.ts`，会话注册表用 `smoke-sessions.ts`，HTTP 表面用 `smoke-api.ts`，wire 表面用
  `smoke-mux.ts`；清单见 README 的*验证一次构建*。
- 窗口 UI 只读设计 token。`packages/web/src/style.css` 里一个字面颜色就是一个 bug；把值放进
  `tokens.css`，而 `npm run check` 会拒绝一个被引用却从未定义的 `--dsw-*` 名字。
- 跟随**会话**的控件属于输入框，活得更久的控件属于设置面板（模型及其 thinking level、以及一行打开时的
  默认 level 就是这么分的）。会话那一列是窗口存在的唯一理由；输入框下面的状态行只携带 token
  总数、**这一轮**从缓存里读回的 token 数（会话均值在 tooltip 里）和上下文占用。

## Agent skills

### Issue tracker

Issue 与 spec 以本地 markdown 文件形式存放在 `.scratch/<feature>/` 下。见 `docs/agents/issue-tracker.md`。

### Triage labels

五个规范的分诊角色，每个标签字符串与它的角色名相同。见 `docs/agents/triage-labels.md`。

### Domain docs

单上下文：仓库根目录的 `CONTEXT.md` 与 `docs/adr/`。见 `docs/agents/domain.md`。
