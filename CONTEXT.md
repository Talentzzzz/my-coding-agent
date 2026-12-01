# my-coding-agent

带桌面 UI 的编码 agent 的领域词汇表。这里的词是代码与 ADR 里当术语用的名字；定义只说它是什么，
理由与取舍在 `docs/adr/` 与 `docs/architecture.md`。

## Language

### 编排与运行

**Agent（编排层）**：
持有会话表、命令面、审批账本与投影的服务；运行的宿主。压缩的算法半是 context 包内的模块级函数、
阶梯与记录动词由同一包的 `ContextManager` 执行（ADR-0037；record 动词自 ADR-0052 起转私有），
编排层只解析设置值递入与事件出口——`Summarize` 摘要回调接缝已随 ADR-0052 退场；
system prompt 拼装就地串起 `systemprompt` + `instructions` 两个子包（ADR-0038、ADR-0039）；
项目指示那一块由 `InstructionsManager.instructionsForRun(abs)` 在进入循环之前折好、由 `prepareRequest`
前置成每个请求的第一条 user 消息（ADR-0048、ADR-0096）；它的来源只有**当前工作目录这一层**
（`collect(cwd)` 不向祖先爬，ADR-0100），`cwd` 之下按需的那几份走第二条通路、由引擎在工具批之后写成
账本行（`instructionAt(absPath)` 只读一份、目录链与去重归引擎，ADR-0101）。存储经自己声明的端口触达。
_Avoid_: orchestrator、编排器

**context（上下文策略）**：
回答「这一次请求（或这一条结果）装多少上下文」。住 domain 的 `context/` 子包（ADR-0037，曾于
ADR-0031 并入 session）：请求前的阶梯（触发计算、截短、清空、折叠）由决策半
（`compaction.ts` / `tokens.ts` / `trim.ts` / `clear.ts`）、检查点四块的拼装与续传解析
（`checkpoint.ts`）与服务 `ContextManager`
（阶梯顺序；`recordTrimmedArgs` / `recordClearedResults` / `recordCompaction` 已转类私有，
落盘经 `AgentRepository` 写 entry、不落盘会话就地施加）组成；`tokens.ts` 是 token 估算与图片占位的
纯测量叶子（ADR-0100）；模型值与取消点随 `ContextRequest`
以值旅行（ADR-0050 的「只收值」精神、经 ADR-0052 的字面反转），摘要请求走构造收进的
`ModelPort` 的 `request`、自己 `await stream.result()` 收干（ADR-0053：端口流式返回，缓存策略用
运行默认——省略即 `"short"`，与引擎请求一致）；摘要请求 = 本请求的骨架（`RequestPrefix` 的
`messages` 与 `tools`）加末尾一条指令，检查点分四块（摘要 / 用户原话 / 已加载技能 / 最近读过的文件，
用户原话跨多次压缩续传，ADR-0100）；写边界的超大结果归档也归这只服务
（`spillIfOversized`，ADR-0049；`spill.ts` 只剩门槛、路径与折视图的纯机械）——时机不同
（结果落账前一次 vs 每次请求前），问题相同。公开面恰好是两个作用对应的符号（ADR-0052 的收敛）。
_Avoid_: 压缩管理器、session 包的压缩半、prompt builder

**压缩的算法半（compaction）**：
触发计算、候选选择、token 估算与摘要产出，住 domain 的 context 包（`compaction.ts` /
`checkpoint.ts`，纯测量在叶子的 `tokens.ts`）。函数收显式参数、零持有；折叠的编排（摘要回调、
事件）仍是 `Agent` 的私有方法（ADR-0016）。计量优先拿 provider 上次响应报的 usage 当锚、本地尺子
只估锚后增量（ADR-0099）；尺子对 ASCII 四字符一 token、非 ASCII 一字符一 token。压缩请求复用本请求
的骨架与工具实例、只在末尾多一条摘要指令；检查点分四块
（摘要 / 用户原话 / 已加载技能 / 最近读过的文件），各有预算与总量上限，保留项的选取只从**账本视图**
扫（不读盘），跨压缩续传由代码按标签合并——用户原话也在其中（ADR-0100）。
_Avoid_: 压缩管理器、ContextManager（那是阶梯与记录的**服务**名，不是算法半）

**运行入参（`runLoop` 的四个实参）**：
循环只收四样：`SessionState`（这个会话在进程里的那一半）、这次运行的账本（写目标，入口从它已经打开的那一只
递进来，ADR-0084）、**整只请求窗口**（`Context`：`messages` + `system` + `tools`，入口在循环之前拼好，
ADR-0082）与项目指示那一块（`string | undefined`，入口在循环之前折好；它既不在账本也不在窗口里，派生不
出来，ADR-0096）。没有包装记录，也没有单独的会话 id / cwd 槽——那两个值从账本上现读。`messages` 就是账本投影的
那只数组本身——落账即入窗，压缩由 `prepareRequest` 把窗口指向新视图（ADR-0081）；起点消息由入口
`startRun` 写与回显，循环不认识任何起点（`RunStart` 的三变体在入口就被兑现，ADR-0079、ADR-0080、ADR-0093）。全部
是纯数据：没有方法、没有回调。同一条规则往下走一层：循环自己调用的流读取也只收会话状态、账本与
这次调用的值，事件由它自己调 `this.handleEvent`——没有 sink 值在方法之间旅行（ADR-0083，改名见
ADR-0102）。工具批与恢复遍已迁往工具服务（ADR-0089）：调用点把本批的声明面、cwd、审批映射、signal
与会话状态、账本、`this.handleEvent` 一样一个实参递过去（没有聚合袋），事件仍落回唯一的
`this.handleEvent`，所以账本与扇出没有第二处。
运行要用的服务是 `Agent` 自己；清零、登记、收尾、prompt 折叠、恢复遍的调用点与起点的写和回显都在运行
入口 `startRun`（ADR-0093），顺序是恢复遍 → prompt 折叠 → 起点消息——只有**请求**才需要的材料最后折
（ADR-0095）；其余派生由循环开头从 `this` 与会话状态上现取一次、整轮冻结（ADR-0069 语义不变）。
_Avoid_: RunInput、LoopOptions、参数袋、loopOptions、把派生产物当参数递、把句柄或回调塞进入参、把窗口说成
「重放出来的副本」

**SessionState（活的那一半）**：
一个会话在进程里活着的那一半：两条队列、在飞运行、partial、重试与挂起位。进程按会话 id
把它放在编排层的表里（`Agent.sessionStateMap`），**它自己不携带 id**（ADR-0075）：需要 id 的方法显式收
字符串，需要内容的方法收它。账本不在这里（ADR-0084）：它是这次运行的写目标，从入口作为实参进引擎，所以
空闲的会话状态仍然准确回答「这个会话此刻没在做什么」。**它在第一次写入时出生，观察不创建**（ADR-0077）：
出生、开始一次运行、恢复、交审批答案或显式激活时造一只并进表；快照、侧栏行与订阅只造一只用完即弃的临时值，
用完就丢——于是「表里有它」继续等于「这个会话有文件回答不了的东西」。持久的那一半不在这里：会话记录是一对
文件（`SessionRecord` 是它在盘上的形状），每次操作现开现放（ADR-0013）。进程重启丢弃全部。代码里它的参数与
局部变量按类型名小写叫 `sessionState`；「live 半」是它的概念词，只留在散文里。
_Avoid_: AgentState、Live、拿 SessionState 指盘上那份（盘上那份叫 SessionRecord）

**run bag（运行袋）**：
一次运行开跑时重放一次盘得到的会话记录，整条运行只带这一只；落选择的写经 `Agent.recordSelection`
进行——需要另开全新袋时由编排层在自己的会话表上开，没有第二条开袋路径（ADR-0013）。它是运行的
**写目标**，所以不能按 id 重开一只副本（`persist: false` 的会话更没有文件可开）：它从运行入口作为实参进
引擎（`runLoop` / `startRun` 的 `session` 实参，ADR-0084），不挂在会话状态上、也不按 id 重开（ADR-0082）。
_Avoid_: 会话缓存、session 副本、运行句柄、会话状态上的账本

### 分层与存储

**端口（repository）**：
domain 对存储只认**自己声明**的唯一接口 `AgentRepository`（住 `packages/domain/src/agent/agent-repository.ts`
一份——曾按消费方各住子包一份 `xxx-repository.ts`，ADR-0034 起归一、ADR-0036 起六个具名接口并成一个；
infra 的 `AgentFileStore` 一个类直接实现全部方法、组合根单字段注入）；
端口面 = 触盘动词，hold 契约写在 `AgentRepository` 的接口文档里（ADR-0030、ADR-0031）。
「唯一」指存储域：模型那一侧另有兄弟端口 `ModelPort`（见下），端口归一按外界分两份（ADR-0052）。
_Avoid_: ports 包、storage layer、子包自带的仓储文件、SessionRepository 等旧端口名

**ModelPort（模型端口）**：
domain 对模型的兄弟端口（住 `packages/domain/src/agent/model-port.ts`，与存储端口归一文件并排
同级；ADR-0052 立、ADR-0053 统一为唯一正路）：单方法 `request(model, context, options?)`，
**流式返回** `AssistantMessageEventStream`——0052 的「一次性补全、不流式」契约被 0053 显式取代
（决策记录在那边：引擎的重试泵三件事全骑在流上），「一次性」是摘要消费方
`await stream.result()` 的用法、不是端口契约。请求只收值：`Model` **纯记录**（词汇内核住根
`model-wire.ts`——Context、事件协议与流类型与工厂、`createModel` 与行 helpers、`RetrySettings`、
窄选项族，R2 合法住址清单收它）+ `Context` + `ModelPortRequestOptions`
（`apiKey?` / `signal?` / `maxTokens?` / `cacheRetention?`）；无重试循环（策略归引擎）、取消经
signal（abort 折成 `stopReason: "aborted"` 的终局消息）。现役消费者是引擎（每次请求）与
context 阶梯的摘要；实现住 infra 的 `createModelPort()`（anthropic-messages 一条 wire，与
`AgentFileStore` 同构）；注入必填——domain 级模型缺省（`modelPortOf(chatTransport ?? 
anthropicMessages)` 一族）已清算，组合根缺省 `createModelPort()` 是它自己的选择。
_Avoid_: 模型回调、summarize seam、ModelRepository（它不仓储）、ports 包、双端口形态
（complete / stream 两条路——只有一条 `request`）、domain 级模型缺省

**skill（技能）**：
一段可复用的流程，落成一个目录一份 `SKILL.md`——frontmatter 的 `name` / `description` 加正文。两种作用域：
**全局**住 `<agent home>/skills`、对每个会话生效，**项目级**住工作目录及其祖先的 `.my-agent/skills`
（同名时近者赢）。认哪些位置、解析 frontmatter 与折进 prompt 的清单住 domain 的 `skill/` 子包
（ADR-0042）；逐目录遍历与读取住 infra 的 `SkillStore`（端口的 `collectSkills` 唯一动词）。
system prompt 只放清单（名字 + 一句话描述 + 相对工作目录的文件路径），正文由模型用现成的 `read` 按路径取，不加专用工具。
用户 `/名字` 点名时也**不展开正文**：只在清单之后补一句「先 `read` 再动手」的强指令（ADR-0100）。
_Avoid_: 提示词模板、规则（rules 是另一层，带作用域）、`.claude/skills`（不认别家的目录）

**project instructions（项目指示）**：
工作目录里的 `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `.cursorrules` / `.github/copilot-instructions.md`，
认哪些位置是 domain `instructions` 子包里的 `PROJECT_INSTRUCTION_FILES`。两条通路，界线是会话的 `cwd`：
**启动集**只收 `cwd` 这一层（`collect` 不向祖先爬，ADR-0100），进入运行循环之前收一次、折成请求开头
那条 `<system-reminder>` user 消息——运行级，不进账本，每个请求都重新前置（ADR-0096）；`cwd` **之下**
的那些按需加载，跟着工具结果写进账本——会话级，压缩即消失、fork 继承、resume 复原（ADR-0101）。两条
通路共用同一个外框与同一份标题规则，收文件都是只读端口（`collect` 收一层、`readInstruction` 读一个
绝对路径）；两条通路的区别只有标签：启动集那一块用相对 `cwd` 的正斜杠路径，懒加载那一份的头是绝对
路径（管理器不认识 `cwd`）。
_Avoid_: 把它说成 system prompt 的一段（ADR-0096 起不在 system prompt 里）、规则（rules 是另一层）、
按目录向祖先收集、把两条通路说成「同一份清单的两次收集」

**nested instructions（按需加载的项目指示）**：
`cwd` 之下的那份项目指示：`read` / `write` / `edit` 成功碰到某个文件之后，沿它所在的目录链向上（到
`cwd` 为止、**不含** `cwd`）把还没加载过的指示收进来，由远及近；一份文件在一条分支上只加载一次
（ADR-0101）。正文是账本里的一种行（`type: "instruction"`），投影成一条**没有消息 id** 的 user 消息，
因此就落在触发它的工具结果之后；「哪些已经加载」是 `SessionLedgerView.loadedInstructions` 现算的推导量，
不是持久字段、也不在 `SessionState` 里缓存。`grep` / `glob` / `bash` 不触发。
_Avoid_: 子目录项目指示、嵌套规则、把「已加载」当成会话状态里的一个集合

**组合根（app / start）**：
`@my-agent/app` 的 `start(options)`——把 home 路径翻译成 infra 实现的唯一地点（`AgentFileStore`
一只、模型端口 `createModelPort()` 一只——后者缺省来自组合根自己的选择，不是 domain 级缺省，
ADR-0053），随后注入 domain、造出编排层（`createSessionAgent`，订阅与行都在它身上）并交给
trigger。
_Avoid_: boot、CLI

### 类型与边界

**请求窗口的冻结半**：
请求容器里整轮不变的那一半——`system` 与 `tools`，入口拼一次、运行期间不动。它不是一个独立的入参：
入参里的窗口就是整只 `Context`（ADR-0081、ADR-0082），冻结的只是这两样；`messages` 随运行增长、压缩时被
替换。它同时是**压缩请求必须逐字节复用的前缀**：摘要请求原样带着同一份 `system` 与工具实例，只在末尾
多一条指令（ADR-0100）。
_Avoid_: 把它叫成「上下文」或「上下文策略」、拿它当容器——这条针对的是概念；入参里那个字段名
`context` 是另一件事（ADR-0080 保留的命名，不违反本条）

**Context（请求容器）**：
一次模型请求的完整输入——`messages`、`system`、`tools`。类型住根 `model-wire.ts` 的词汇内核；编排层的
`prepareRequest` 是它的装配点，也是压缩改写它的地方，不是它的归属。运行期间它同时是**运行窗口**
（ADR-0081）：`runLoop` 递的就是整只容器，`messages` 与账本投影是同一只数组，进 `ModelPort.request` 的
实参由 `prepareRequest` 从它组装。压缩请求就是这只容器的骨架原样（同一 `system`、同一 `tools`）加末尾
一条指令，所以冻结半必须逐字节复用（ADR-0100）。
_Avoid_: 把 context/ 子包说成它的家；叫它「上下文策略」。

**contextWindow**：
模型事实：一次请求能装多少 token 的静态上限。策略的触发线由它现算。
_Avoid_: 与策略、容器混称。

**类型之家（root types.ts）**：
agent 包的 `agent/types.ts` 是**唯一**的类型住址（ADR-0055）：共享内核、引擎契约、编排层与设置
组合、子包原先各自的 types.ts 都在这里。子包一律向它 import；它仍是运行期叶子（除 node 内建与
typebox 外零本仓依赖）。
_Avoid_: 把它读成「公共倾倒场」；把子包间的 import 限制读成「子域不能互用」。

**子域（subdomain）**：
agent 上下文内部的七个子包，按权威划分：session 管账本、tool 管工具、context 管预算、model 管模型列表
与配置。不是限界上下文。
_Avoid_: 把子包称作「限界上下文」——上下文边界是语义边界，不是目录边界。

**限界上下文（bounded context）**：
一门领域语言的适用范围。核心是 `packages/domain` 整包（子包 + 编排层 + 共享内核合起来才构成完整的
agent 语言）；infra 是顺从者（模型 wire 翻译住它的 `llm/`），trigger / web 是下游，Anthropic 是外部。
_Avoid_: 把「domain 是一个上下文」读成「内部可以随便互用」。
