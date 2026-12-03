# 架构

一个 Node 进程，一个窗口。agent、会话文件、以及供应商密钥都活在进程里；窗口只是它所服务的服务器的一个客户端。

```
窗口 (packages/web)  --REST 命令-->  trigger (packages/trigger)  -->  domain (packages/domain)  -->  供应商
                     <--一条常驻 WebSocket--  传输面（controller + mux）    编排层 + 它身后的域服务
                        （其上是 N 条逻辑流）                                                      ▲
                                        infra (packages/infra) 实现 domain 声明的端口；app (packages/app) 是唯一的组合根，
                                        把 home 路径翻译成 infra 实现、注入 domain、装配会话面与 trigger
```

agent 不在浏览器里，原因有两个：凭据绝不能进入渲染进程；而读写文件是它的本职，浏览器做不到。它工作的地方是这台机器上**真实的目录**，不是虚拟文件系统。

命令用 `POST`，事件走一条**常驻的 WebSocket**（`/mux`），因为两个方向的性子不同：命令是每个用户动作一条，要的是状态码；事件是每秒多条、跨会话、要的是有序且无缺口。一条连接的生命周期是**连接**而不是某一次运行：它随标签页存活、跨多次运行、跨会话切换，其上的逻辑流身份是 `streamId`（就是会话 id）。值得点名的后果是 `abort` —— 它继续留在 REST 上（`POST /api/sessions/{id}/abort`），不是 mux 上的一帧，所以卡住的标签页、一个脚本、另一个标签页，都能停掉同一次运行；而"取消订阅"与"中止运行"是两回事，mux 上行的 `cancel` 帧只用来关掉一条逻辑流，从不中止运行（[ADR-0001](adr/0001-transport-websocket-mux.md)）。

另一个后果是"命令的承诺在哪里结束"。`Agent.prompt()` 在**运行**结束时才 resolve，所以一个 await 它的控制器会把请求和它启动的那轮运行一起攥上几分钟，然后在 `202` 所宣告的那件事结束时报 `202`。控制器的做法是启动运行然后立即返回；由订阅的流报告它——**包括启动前就失败的运行**，因为到那时已经没有响应可供失败了。

## 各 package 的职责

包按模块分层（[ADR-0046](adr/0046-case-layer-retired.md) 起四模块，会话应用层 case 已退场；五模块的来历见 [ADR-0030](adr/0030-five-module-layering.md)、[ADR-0031](adr/0031-context-folded-into-session.md)、[ADR-0032](adr/0032-prompt-folded-into-domain.md)）：**domain** 是无头的 agent 本体，**trigger** 把它架到线上，**infra** 是它对存储的实现，**app** 是唯一的组合根（system prompt 拼装与项目指示收集自 [ADR-0032](adr/0032-prompt-folded-into-domain.md) 起就在 domain 里、不再是一片叶子库，[ADR-0038](adr/0038-prompt-split-systemprompt-instructions.md) 起拆成 `systemprompt` / `instructions` 两个平级子包，[ADR-0042](adr/0042-skills-subpackage.md) 再加技能的 `skill`）。允许的 import 边只有 `app → {domain, infra, trigger}`、`trigger → {domain, infra}`、`infra → {domain}`、`domain → 零本仓依赖`；禁止一切反向边。`npm run check` 的 `check-layering` 守卫让这张方向表成为机器检查的不变量（R1 方向、R1b 成员禁令、R2 子包隔离、R3 domain 禁 fs；`scripts/` 豁免——smoke 有意直接 import 各包的名字）。

```
app（组合根，→ 全部）
  ├── trigger（传输面）──→ domain（零本仓依赖）
  ├── infra（存储实现）───┘        ▲
  └── domain
```

**domain** 是无头的：工作目录、导入的模型、工具、会话管理器、系统提示词、审批闸门，对 HTTP 和 DOM 一无所知，也**不知道「真实的 home」**——它对存储只认自己声明的端口（见*分层与端口*），触盘的只有 infra。它是 **ADR-0006 的无属性服务**——账本、模型行、工具三个域平级互不依赖，`Agent` 是编排层、只做跨域编排（持常驻表的一处例外：`ToolManager` 的一张实例表，[ADR-0011](adr/0011-tool-manager-instance-table.md)；第二张常驻表——hold 的文件对簿记——随端口化住 infra 的 `agent-repository.ts`，[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)）；一个会话在内存里只有**一件东西** `SessionState`——两条队列、在飞运行、partial、重试与挂起位，由 `Agent` 按 id 键控持有，第一次写入时才出生、观察不创建（id 不在它身上，[ADR-0075](adr/0075-live-half-carries-no-id.md)、[ADR-0077](adr/0077-session-state-named-and-born-on-write.md)）；会话记录不在里面，它就是那两个文件，每次操作现读（[ADR-0013](adr/0013-table-holds-live-half-only.md)）。账本、工具表与各设置簇的持有者由 `createSessionAgent()` 在构造时按注入的端口造出、只被编排层消费（设置按关注点拆给三个持有者，每簇一份自己的文件，[ADR-0028](adr/0028-settings-ownership-per-manager.md)），公开面在命令与引擎之外另有会话生命周期、纯数据窄读与设置/模型目录三类方法（[ADR-0012](adr/0012-agent-facade.md)）。它发出 `AgentSessionEvent` 值 —— `types.ts` 的 `AgentEvent`，加上它自己的成员：队列深度、压缩、消息落地、配置变更、重试。运行引擎是 `Agent` 的私有方法（[ADR-0016](adr/0016-loop-is-orchestration.md)）：一次运行的引擎、每请求的填充（消息/压缩/组装）与压缩的编排半、重试泵都写在编排层里；工具批（准备/审批/执行）与恢复遍归 `ToolManager`，声明面、cwd、审批映射、signal、会话状态与账本（后两样只为转交给事件出口）以及 `Agent.handleEvent` 本身由引擎按批一样一个实参递进去（没有聚合袋），事件仍经唯一的 `handleEvent` 落账并扇出（[ADR-0089](adr/0089-tool-batch-into-tool-manager.md)），压缩的**决策半**是 context 包的模块级函数、阶梯由同一包的 `ContextManager` 执行（[ADR-0037](adr/0037-context-split-from-session.md)；施加半住 session 包的 `ledger.ts`，[ADR-0106](adr/0106-session-entries-back-into-domain.md)，见*分层与端口*），三个运行入口各自把**会话状态**与**整只请求窗口**（`Context`：messages + system + tools，[ADR-0081](adr/0081-context-is-the-run-window.md)）递给 `Agent.runLoop`（清零、登记、收尾、prompt 折叠与起点的兑现都在入口 `startRun` 完成，模型等派生由循环开头从 `this` 与会话状态上现取一次、整轮冻结，会话 id 与 cwd 从账本上现读，[ADR-0069](adr/0069-run-settings-frozen-per-run.md)、[ADR-0082](adr/0082-runinput-retired-two-arguments.md)），一次运行只走一条链 `Agent.prompt → startRun → runLoop → prepareRequest → handleEvent`（`handleEvent` 是唯一的事件出口：落盘、清队列、投影的组合政策是编排层与窗口契约的另一半，实现留在编排层）；运行与命令面读同一批服务；事件与投影走 `Agent` 的私有发布方法（[ADR-0017](adr/0017-fanout-folded-into-agent.md)）。模型那一侧只认自己声明的端口 `ModelPort`（见*分层与端口*）：曾经的 `agent/llm/` 传输机械随网络归 infra 搬走（[ADR-0053](adr/0053-model-port-the-only-road.md)；出身见 [ADR-0010](adr/0010-llm-folded-into-core.md)），`model/` 子包（原名 `llm/`，2026-11-24 改名，[ADR-0055](adr/0055-model-subpackage-and-one-types-home.md)）随 [ADR-0054](adr/0054-llm-subpackage-model-cluster.md) 以「模型簇管理」的身份回归——持有者与行/目录管理词汇住那里，对发请求零知识——domain 对 HTTP 与 DOM 一无所知的陈述重新字面为真。

**trigger** 拥有传输面：REST 路由与控制器、mux / wire / frames、静态文件。会话应用层退场后（[ADR-0046](adr/0046-case-layer-retired.md)），订阅表、交付顺序（baseline-first）与行折算**不在这一层**——它们随 hub 的能力一起住 `Agent`（[ADR-0047](adr/0047-subscriptions-into-agent.md)、[ADR-0062](adr/0062-subscriptions-own-delivery-order.md)）；trigger 只剩两个服务器默认值与一层薄壳：连接本身就是 `WebSocketConnection`（订阅的 owner），`MuxController` 四个动词，`MuxServer` 的连接集合就是存活判断（[ADR-0061](adr/0061-ws-controller-restored.md)、[ADR-0062](adr/0062-subscriptions-own-delivery-order.md)、[ADR-0063](adr/0063-connection-is-socket.md)）。`MuxController.open()` 只把这条连接（owner）与它的帧回调交给 `agent.subscribe(...)`，baseline 之前的域事件 / 快照由编排层扣住，两处状态因此不再有第二份。侧栏的行**不在内存里**——它与 `SessionSnapshot` 同一个模式：读取时从磁盘现算（按目录的 `Agent.getSessionRowList()` 冷半扫描，或工作区视图按登记 id 的 `Agent.getSessionRowListByIds()`，都叠同一个活半），之后随事件推增量（[ADR-0027](adr/0027-rows-computed-not-stored.md)）。会话状态的那张表也归编排层：每 id 一份 `SessionState`（两条队列、在飞运行、partial、重试与挂起位），进程里唯一的跨栈内存会话态，由运行自己的结束路径与 `Agent.deleteSessionBySessionId` 删除（[ADR-0013](adr/0013-table-holds-live-half-only.md)）。模型是**每次请求**都从 `models.json` 读，而不是缓存成一份目录；会话在每次请求前从它命名的那一行重新推导自己的模型，所以设置面板的一次编辑——密钥、端点、窗口、wire id——能抵达**每一个已经打开的会话**。

**连接那一侧是 mux**：`Router` 把请求变成对某个 controller 的一次调用，WS 那一侧的对应物是两个对象加一个连接本身——`MuxController`（`controllers/mux.ts`，每进程一份）把解析好的帧参数变成 `Agent` 的一个动词，与 REST 的 controller 同形；它只持 `agent`，四个动词都把连接本身（`WebSocketConnection`，`http/websocket.ts`）当一级参数收下、自己不留连接级字段；订阅的地址就是这条连接（owner），「已经看到哪儿」与 baseline 之前的缓冲住编排层的私有订阅记录（[ADR-0062](adr/0062-subscriptions-own-delivery-order.md)、[ADR-0063](adr/0063-connection-is-socket.md)）。`WebSocketConnection` 把帧送到 socket，并承担有界队列、背压、停滞与存活探测。`MuxServer` 只持连接集合、两个定时器与关停，`handle(connection, text)` 是 ws 侧的 `Router`（解析一帧、把参数交给 controller），存活判断用连接集合本身。帧长什么样交给 `frames.ts` 的纯函数，**订阅不占闸**（[ADR-0061](adr/0061-ws-controller-restored.md)、[ADR-0062](adr/0062-subscriptions-own-delivery-order.md)、[ADR-0026](adr/0026-projection-folded-into-hub.md)）。域词汇与 wire 信封直接来自 `@my-agent/domain`（信封住它的 `wire.ts`，ADR-0046）——触发面不再经网关；对 infra 至多纯 fs 读——今天服务 `web/dist` 的 `static.ts` 直接用 `node:fs` 完成，不产生对 infra 的 import。

**infra** 拥有存储与网络机械：实现 domain 声明的全部端口（见*分层与端口*）——实现全在 `agent-repository.ts` 的一个 `AgentFileStore` 类上（直接实现 `AgentRepository` 的全部方法：会话文件对全家——端口方法 + hold 闸 + `removeGate` 测试缝 + 旧布局迁移 + 文件对路径规则，外加 home JSON 文件族原语、tool-results 归档只写、项目指示收集、技能收集（含 `SKILL.md` 的解析与名字校验）与出生落点的目录三态；账本的行、树与投影**不在**这里——它们自 [ADR-0106](adr/0106-session-entries-back-into-domain.md) 起住 domain 的 session 包；2026-11-29 起五个存储域类合并成这一个类，不再有转发层），`types.ts` 收构造 options 与扫描簿记，`index.ts` 是包入口；模型那一侧是 `llm/`（pi-ai 裁剪副本的网络半：`api/` 全部、`utils/` 的网络半与机械 `types.ts`，以及 `llm/model-port.ts` 的 `createModelPort()`——`ModelPort` 的实现，anthropic-messages 一条 wire，[ADR-0053](adr/0053-model-port-the-only-road.md)；与 `AgentFileStore` 实现 `AgentRepository` 同构），从 `@my-agent/infra/llm` 取。infra import domain 的类型与错误词汇（`UnknownSessionError` 归 domain 声明、infra 抛出），不认识编排。

**app** 是组合根：把 home 路径翻译成 infra 实现、注入给 domain、一行 `createSessionAgent` 造出编排层，再交给 trigger（[ADR-0030](adr/0030-five-module-layering.md)、[ADR-0046](adr/0046-case-layer-retired.md)、[ADR-0047](adr/0047-subscriptions-into-agent.md)）。`start(options)`（原 `bootServer`，随 server 包与 CLI 的退役改名）是服务器的唯一程序化入口：`close()` 编排（mux → 编排层 → http）留在它手里；浏览器 dev 走薄脚本 `packages/app/scripts/serve.ts`（只收 `--workDir` / `--port` / `--vite`，SIGINT/SIGTERM 在这里承接），desktop 进程内 import 同一个 `start`（`port: 0` 让操作系统分配）；`AGENT_HOME` / `APP_NAME` 的解析住这里——生产从不传 homes，测试用一个临时 home 指全隔离。

**web** 拥有呈现：协议消息进，视图模型，DOM 出。它持有一条常驻连接（`client.ts` 的 `MuxClient`），把每条逻辑流的帧喂给对应的一栏，把连接级载荷喂给侧边栏的行表。它永远看不到供应商 SDK、会话文件、或服务器没发过来的任何路径。

| 层 | 归属 | 细节 |
|---|---|---|
| 认证、流式、wire | infra（`src/llm/`） | `llm/api/anthropic-messages.ts` —— 那份裁剪副本里留下的唯一一个 API 实现，导出为 `anthropicMessages`，经 `llm/model-port.ts` 的 `createModelPort()` 对到 domain 声明的 `ModelPort` 上（[ADR-0053](adr/0053-model-port-the-only-road.md) 自 domain 搬来，[ADR-0010](adr/0010-llm-folded-into-core.md)；它与工具声明的关系见*工具契约*） |
| 导入的模型 | 我们 | `domain 的 agent/llm/model-manager.ts`（ADR-0028 的模型簇持有者，ADR-0054 起住回归的 llm 子包）：用户手打的那些行，每行由**手写的一个名字**命名——这个名字既是该行的身份也是它的标签，因为会话记录、配置补丁、选择器三处必须指同一行——每一行都直接变成发请求时用的模型；旧行的 `label` 被读作它的 `name`，这保住了用户选定的名字，代价是一次性的：用旧 slug 构建的引用会失效。上游的 `builtinModels()`、它的每供应商工厂、以及在其中路由的 `Models`/`Provider` 注册表，是被**刻意删除**的 |
| 运行引擎、steering、事件 | 我们 | `agent/agent.ts` 的 `Agent.runLoop`、工具调用、流事件——引擎是编排层的私有方法（[ADR-0016](adr/0016-loop-is-orchestration.md)） |
| 工具 | 我们 | 基于 `node:fs` / `node:child_process` 的六个文件工具（技能不走工具：清单带路径进 prompt，模型用 `read` 取正文，[ADR-0042](adr/0042-skills-subpackage.md)） |
| 会话持久化 | 我们 | `SessionManager`：`.json` 快照（会话是什么）+ 同 stem 的只追加 JSONL 日志（说过什么），配对残缺即删（[ADR-0008](adr/0008-session-two-file-format.md)） |
| 提示词、压缩、视图收缩 | 我们 | domain 的 `systemprompt` 子包（`system-prompt.ts` 五段拼装：身份、上下文标签、环境、工具、技能）+ `instructions` 子包（一只 `InstructionsManager`：构造只收端口，两个对外方法——`instructionsForRun(abs)` 在进入运行循环之前一次收完**启动集**（只有 `cwd` 这一层，不向祖先爬，ADR-0100）并折成请求开头那条 `<system-reminder>` user 消息的正文、32k 预算、不进账本；`instructionAt(absPath)` 在工具批之后按需读 `cwd` 之下被碰过的那几个目录里的指示（`read` / `write` / `edit` 的调用，不论执行成败；只认这一个绝对路径、读不到回答 `undefined`）并折成可直接落账的一段、单份 40,000 字符，目录链、去重、顺序与落账归编排层，ADR-0101；文件约定清单常量 `PROJECT_INSTRUCTION_FILES` 随它出包、没有静态动词，ADR-0048、ADR-0096）+ `skill` 子包（一只 `SkillManager`：构造只收端口，两个对外方法——`getSkillNameList(abs)` 给前端「输入 `/` 弹列表」、`skillsForRun(abs, prompt)` 在进入运行循环之前一次做完收集 + 清单段 + 点名名字（点名**不展开正文**，只让 system prompt 补一句「先 `read` 再动手」），没有静态动词——解析与名字校验住 infra 的 `agent-repository.ts`，磁盘约定常量随它出包，ADR-0042）+ 编排层运行入口 `startRun` 经 `prepareContext` 的那一次串联与 `prepareRequest` 的前置组装（ADR-0038 拆包、ADR-0039 取消中间文件、ADR-0069 折一次整轮固定、ADR-0096 项目指示走消息）+ domain 的 context 包（压缩的决策半——`compaction.ts`、`trim.ts`、`clear.ts` + `ContextManager` 的两个时机与「记哪一行」的决定（请求前的 `prepare`、写边界的 `spillIfOversized`）+ 归档的纯机械 `spill.ts`，ADR-0037、ADR-0049）+ domain 的 session 包（账本的行、树与投影——`ledger.ts` 的索引/投影、`branch.ts` 的分支图与历史分页、`title.ts` 的标题规则，ADR-0106） |
| HTTP + WebSocket | trigger | `node:http`：命令走 REST，事件走一条常驻 WebSocket mux（`/mux`）；RFC6455 手写，不引入 `ws` 依赖 |
| 桌面外壳 | 我们 + Electron | `packages/desktop`：窗口、标题栏、主题，以及进程内的服务器 |
| 窗口 UI | 我们 | Vite + TypeScript，无框架，一个 DOM 渲染器架在常驻通道上 |

运行时依赖里第三方清单随机械搬家：domain 对第三方归零；`@anthropic-ai/sdk`、`partial-json`、`typebox` 三行随机械半住 infra 的 package.json（trigger 对第三方零运行时依赖；trigger 的 `vite` 是 devDep，随 `http.ts` 迁入）。那份 pi-ai 的裁剪子集是一个**目录**，不是一个包：`packages/infra/src/llm/`（[ADR-0010](adr/0010-llm-folded-into-core.md) 并进 core、随分层住 domain 的 `agent/llm/`，[ADR-0053](adr/0053-model-port-the-only-road.md) 随网络归 infra 搬到今天的住址），只追踪到本项目真正触达的文件，逐文件 `@ts-nocheck`（机械搬家票起试拆：14 个文件过了根工程的严格检查，5 个 vendor 语义未过的保留并注明）。包边界撤掉之后，与它一起撤掉的还有那条结构性护栏——从前它们是另一个包的源码，只有进入 core 的 import 被仓库根更严格的 tsconfig 检查；现在它们就在仓库根的 `include` 里，`@ts-nocheck` 是（残留的）唯一屏障。上游对照已放弃（ADR-0007），它由本仓库自己维护。同源的循环（`packages/loop`，来自 `@earendil-works/pi-agent-core`）更早就不在了：引擎先在 ADR-0007 并入 core、随分层住进 domain，如今是 `agent/agent.ts` 里 `Agent` 的私有方法（[ADR-0016](adr/0016-loop-is-orchestration.md)），不再跟踪上游。`pi-tui`、`pi-mcp`、`pi-codemode`、`pi-durable` 和 pico3 harness 都没有取用。

ai 子集比"应用触达的那些文件"还要窄：它是**一个传输层**触达的文件。上游 pi-ai 实现了五种 chat API，把每个实现的 import 都推迟到 `api/*.lazy.ts` 之后，好让宿主只为它实际发送的那一种付费；它还通过一个带 OAuth 和环境变量兜底的凭据存储来解析凭据，并让每个请求都经过一个供应商注册表。本应用这些一个都不做：它**永远**说 Anthropic Messages，用的是用户敲进 `models.json` 的密钥。于是 `api/anthropic-messages.ts` 是静态 import 的，另外四个实现和那些懒包装是**被删除**而不是"仅仅不可达"，注册表也跟着它们一起没了：wire 上再没有任何东西提及供应商——`Model` 和 `AssistantMessage` 都不带这个字段——所以被重放的 thinking level 不再与产生它的那一行做匹配。它也不需要匹配，因为 level 表是**单独从 wire id 推导**的：两行命名同一个 wire id，只可能产出同一套 level，而按行匹配只会在这一个时候丢掉 level——用户把他一直在对话的那一行改了名或重新导入了。`llm/models.ts` 曾留下"一次请求所依赖的、关于某个模型的事实"，而不是曾经拥有这些事实的那次查找——后来连这一件也不剩：唯一的内容（思考档位表）搬进了 `model-manager.ts`，与模型行同住模型簇的持有者，文件随之删除。如此这一侧只剩下 `@anthropic-ai/sdk`（以及流式参数解析用的 `partial-json`）。

## 分层与端口

domain 对存储只认**自己声明**的端口（[ADR-0030](adr/0030-five-module-layering.md)）：唯一的接口
`AgentRepository` 住 domain 的 `agent/agent-repository.ts` 一份（六个具名端口随 [ADR-0034](adr/0034-ports-consolidated.md)
归一住址、随 [ADR-0036](adr/0036-agent-repository-one-interface.md) 并成一个——曾按消费方各住子包一份
`xxx-repository.ts`），不设独立的 ports 包；infra 把全部实现直接写在 `agent-repository.ts` 的
`AgentFileStore` 一个类上（2026-11-29 合并在前：曾逐存储域各一个实现文件、由组合类转发装进一只
对象）；组合根（app）构造它、单字段注入给会话面的装配与工厂。端口面 = 触盘动词；
`AgentRepository` 的会话半自 [ADR-0106](adr/0106-session-entries-back-into-domain.md) 起只搬**行**：行词汇
（八种 kind）、树与投影是 domain 自己的（session 包的 `ledger.ts` / `branch.ts` / `title.ts`），端口把行
当 JSON 读写、不认识它们的语义（[ADR-0035](adr/0035-ledger-sinks-below-port.md) 曾把这三样下沉到 infra）。
自 [ADR-0110](adr/0110-session-address-belongs-to-the-implementation.md) 起**地址也只在实现里**：端口方法
与袋都只认 id，`Session` 上没有路径字段、也没有 store 目录。自
[ADR-0111](adr/0111-birth-belongs-to-the-port.md) 起**出生也在实现里**：袋上没有「是否落盘」「文件是否已
存在」的字段，域每次写入都直接交端口——`beginSession(id, record)` 登记一个新会话，文件何时创建、第一
条消息之前的选择存在哪里，都是实现的自由。

| `AgentRepository` 的成员半 | infra 实现 | 面 |
|---|---|---|
| 会话文件对（12 个方法，全收 id） | `agent-repository.ts`（只搬 JSONL 与文件对机械） | 行与文件对：读 `load(id) → { record, entries }`（fill 的 prune 与 `UnknownSessionError` 契约的继任）、`readEntries(id)`（哑读，树 / 历史 / fork 的源半）、`readSnapshot(id)` / `writeSnapshot(id, record)` / `getSessionPairList()`（每项 `{ id, record }`）/ `mtimeOf(id)`；写 `appendEntry(id, …)`（收据 `{ id, branched }`，唯一诞生者）/ `beginSession(id, record)`（登记一个新 id；文件仍随第一条 user / assistant / system 消息创建）/ `createSessionPair(id, …)`（两文件 `wx`、快照最后写）；`hasSession(id)` / `isDeleting(id)` / `remove(id)` 原样——袋式写路径同步、发现半与 remove 异步。**每个方法只收 id**（[ADR-0110](adr/0110-session-address-belongs-to-the-implementation.md)）：文件叫什么、放在哪、怎么配对是实现的布局知识，domain 不拼也不问路径；实现自己的 `locate(id)` 与 `sessionTranscriptPath(id, storeDir)` / `sessionMetaPath(path)` 不在端口上（smoke 想取路径时直接用）。投影、分支图、历史分页、移叶都不在端口上，它们是行的纯函数；袋只持叶子的那条链，所以树与历史读 `readEntries`（ADR-0106） |
| `read(file)` / `write(file, layer)` | `agent-repository.ts` | home JSON 文件族：`file` 是文件名（`"tools.json"` / `"models.json"` / `"sessions.json"`，以及 legacy 迁移源），文件名与迁移编排留 manager（簇知识），infra 只负责 join home + temp+rename 落盘；home 唯一（ADR-0036） |
| `writeIfAbsent(absPath, text)` | `agent-repository.ts` | 只写归档；读不进端口（模型用 read 工具），清理不发明 |
| `collect(cwd)` | `agent-repository.ts` | 项目指示收集——**只读当前工作目录这一层**（不向祖先爬，ADR-0100）、按 domain 的 `PROJECT_INSTRUCTION_FILES` 收集 AGENTS.md / CLAUDE.md / GEMINI.md / .cursorrules / .github/copilot-instructions.md（ADR-0038），单文件大小上限是实现自己的存储政策；这是**启动集**那一半（ADR-0096） |
| `readInstruction(absPath)` | `agent-repository.ts` | 懒加载的项目指示读一份（ADR-0101）——只认一个绝对路径：不查清单、不走目录链、不判 `cwd` 边界（那三样归编排层）；文件不在、不是普通文件、超懒加载的单文件字节上限或正文为空时回答 `undefined`，内容已 trim |
| `collectSkills(cwd)` | `agent-repository.ts` | 技能收集（ADR-0042）——全局根 `<home>/skills`、项目级根沿工作目录向上的 `.my-agent/skills`，同名近者赢；每条只带目录事实（`name` / `description` / `absPath`），**不再带正文**：正文由模型用 `read` 按路径取，点名不改变收集结果；认哪些位置是 domain 的约定常量，`SKILL.md` 的解析与名字校验、单文件上限与遍历都是实现自己的存储政策 |
| `directoryStatus(absPath)` | `agent-repository.ts` | 出生落点的触盘原语（ADR-0065；`makeDirectory` 半由 ADR-0068 撤掉）：stat 的三态（目录 / 缺席 / 非目录）。**判定不在 infra**——「是现存目录才通过，缺席与非目录一律拒绝」住编排层的 `requireDirectory`；infra 只做 fs 机械，程序从不替用户创建目录 |

**hold 契约三条**写进 `AgentRepository` 的接口文档，闸簿记（`holds` 表、进闸出闸、`closing`）自 SessionManager 迁 infra 的 `agent-repository.ts`：每个触碰文件对的端口方法对该文件对**原子**；撞闸、复活守卫失败、load 打不开、remove 未知 id 全部以 `UnknownSessionError` 拒绝——类型归 domain（消费方词汇）、infra 抛出，读作「没有这个会话」；load 是一次可能删除文件的读取（打不开的配对先 prune 再抛）。domain 连闸的存在都不知道，只见拒绝与错误种类（[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)）。

**模型那一侧是兄弟端口 `ModelPort`**（domain 根 `model-port.ts`，[ADR-0052](adr/0052-model-port-and-context-convergence.md) 立、[ADR-0053](adr/0053-model-port-the-only-road.md) 统一为唯一正路）：单方法 `request(model, context, options?): AssistantMessageEventStream`，**流式返回**——事件协议（start / partial / toolcall_* / done / error）逐字节不变，「一次性补全、不流式」的旧契约（0052）被 0053 显式取代：一次性是摘要消费方 `await stream.result()` 的用法，不是端口契约（决策记录在那边：引擎的重试泵三件事全骑在流上）。请求只收值——`Model` 纯记录（词汇内核住根 `model-wire.ts`：Context、事件协议与流类型与工厂、`createModel` 与行 helpers、`RetrySettings`、窄选项族，R2 合法住址清单收它）+ `Context` + `ModelPortRequestOptions`（`apiKey?` / `signal?` / `maxTokens?` / `cacheRetention?`）；无重试循环（策略归引擎）、取消经 signal、「缺认证时可同步抛出、流一旦返回失败编码进流」随机械原样搬走。实现住 infra 的 `llm/`（`createModelPort()`，anthropic-messages 一条 wire，与 `AgentFileStore` 同构）；**注入必填**——`CreateSessionAgentOptions.modelPort` 没有缺省推导（`modelPortOf(chatTransport ?? anthropicMessages)` 一族 domain 级缺省是 0052 挂账的 wart，随 0053 清算），谁想发就注入：引擎与摘要拿的是同一个端口。

**组合根**是 app（[ADR-0030](adr/0030-five-module-layering.md)）。`start(options)` 的 options 面：`cwd` 必填；`host` / `port` / `sessionId` / `settingsHome` / `modelPort` / `mux` / `vite` 可选——`modelPort` 缺省 `createModelPort()`（import 自 `@my-agent/infra/llm`；这是组合根自己的选择，不是 domain 级缺省，[ADR-0053](adr/0053-model-port-the-only-road.md)；`chatTransport` 选项已随端口统一消亡、`modelsHome` 已随 [ADR-0036](adr/0036-agent-repository-one-interface.md) 的 home 唯一退场）；`BootedServer` 的字段：url、port、cwd、sessionId、agent、muxServer、httpServerHandle、close（`sessionHub` 随 case 退场换成 `sessionId` + `agent`，ADR-0046/0047）。home 是**路径**不是端口——app 是唯一把 home 翻译成 infra 实现的地方：`settingsHome` 翻译成一只 `AgentFileStore`（home JSON 文件族指 home 本身、会话文件对指 `<settingsHome>/sessions`），模型端口用 infra 的 `createModelPort()` 造一只（或由调用方递入，smoke 的假端口走同一条缝）。`AGENT_HOME` / `APP_NAME` 的解析自 domain 迁入 app（`src/agent-home.ts`）；`setSessionsDir` 消亡——「settingsHome 与 storeRoot 两条缝」合一，生产从不传 home，server 级 smoke 一个 home 指全隔离。`close()` 编排（mux → 编排层 → http）留在 `start`；app 不装任何信号 handler——SIGINT/SIGTERM 归 dev 薄脚本，desktop 的 `shutdown.cjs` 原样。desktop 的依赖换 `@my-agent/app`，`main.cjs` 动态 import 包名调 `start({ cwd, host: "127.0.0.1", port: 0, vite })`——四个选项一字不变。

压缩的**决策半**（[ADR-0037](adr/0037-context-split-from-session.md) 自 session 拆出；曾于 [ADR-0031](adr/0031-context-folded-into-session.md) 并入 session；施加半见 [ADR-0106](adr/0106-session-entries-back-into-domain.md)，住 session 包的 `ledger.ts`）是 domain 的 context 包里的模块级函数：触发计算、候选选择、token 估算（`tokens.ts`，纯测量的叶子）、摘要产出与检查点四块（`compaction.ts`；拼装、选取、降级与跨压缩续传的纯函数住 `checkpoint.ts`）/ `trim.ts` / `clear.ts`，对会话视图作答。编排半的形态是 `ContextManager`（同一子包，无属性服务，构造收两端口：`AgentRepository`（ADR-0036）+ 模型端口 `ModelPort`（ADR-0052））：`prepare` 跑三段阶梯，每一步只**构造那一行**（`trim_tool_call_arg` / `clear_tool_result` / `compaction`）、经回调交回编排层的 `SessionManager.adoptEntry`——落盘、id 复核、叶子推进与窗口的就地施加都只在一处（[ADR-0107](adr/0107-running-window-is-the-context.md)：截短 / 清空改那几条消息、折叠由调用方重建前缀）——模型值与取消点随 `ContextRequest` 以值旅行（ADR-0050 的「只收值」精神、经 [ADR-0052](adr/0052-model-port-and-context-convergence.md) 的字面反转），**这一请求的前缀（窗口首条 system 消息与项目指示那条 user 消息）与同一份工具定义也随它进来**——摘要请求原样复用它们（[ADR-0100](adr/0100-compaction-reuses-the-request-prefix.md)、[ADR-0108](adr/0108-two-field-context-and-persisted-system-message.md)）；折叠一步的补全走构造收进的 `ModelPort`、用运行默认的缓存策略（省略即 `"short"`），校验通过后摘要正文装进检查点四块（见*压缩*），编排层只解析设置值递入并提供事件出口（`Summarize` 回调接缝已退场）；阶梯的写口只有 `prepare` 的回调一处——没有人能绕过阶梯直接改账本视图，子包 index 只出两个作用与六个符号，算法层函数经根门面以「smoke 测试缝」的身份继续可达（ADR-0052 的公开面收敛）；超大结果归档也归这只服务——`spillIfOversized`（2026-11-23，[ADR-0049](adr/0049-spill-decision-into-context-manager.md)）在写边界上跑（`finalizeToolResult`，一次），`spill.ts` 只剩门槛、路径推导与折视图的纯机械，两者与阶梯回答同一个「这一条占多少上下文」。system prompt 拼装与项目指示各自住 domain 的 `systemprompt` / `instructions` 两个平级子包（[ADR-0038](adr/0038-prompt-split-systemprompt-instructions.md)，曾同住 [ADR-0032](adr/0032-prompt-folded-into-domain.md) 的 prompt 包）：拼装是纯函数、只收一段已折好的技能清单（项目指示自 [ADR-0096](adr/0096-project-instructions-arrive-as-a-context-message.md) 起不在 system prompt 里，它作为请求开头的 `<system-reminder>` user 消息到达）；认哪些文件名是 instructions 的清单，折段（含那圈外框）、32k 预算与「这是上下文、不是用户说的话」两句同住该包的 `InstructionsManager`（[ADR-0048](adr/0048-instructions-manager.md)），这一块在**进入运行循环之前**折一次、由 `prepareRequest` 前置到每个请求上；同一只 Manager 还有第二条通路 `instructionAt(absPath)`——`cwd` 之下被 `read` / `write` / `edit` 碰过的目录里的指示，按需折成同样的外框、写成账本里的懒加载行（挑哪一份、什么顺序、写过没有归编排层的 `Agent.loadNestedInstructions`），因此它是**窗口**的一部分而不是请求的前缀（[ADR-0101](adr/0101-nested-instructions-load-on-demand.md)）。接起来的一行在运行入口 `startRun` 里（[ADR-0039](adr/0039-request-prompt-inlined.md)：它没有状态也没有策略，不值得一个文件；[ADR-0069](adr/0069-run-settings-frozen-per-run.md)：折一次、整轮固定；`AgentConfig.systemPrompt` 注入点已删——无任何消费者覆盖过的死缝），触盘半是 infra 的 `AgentRepository.collect`，端口随 [ADR-0036](adr/0036-agent-repository-one-interface.md) 并入 `AgentRepository` 的 `collect` 半。**技能**自 [ADR-0042](adr/0042-skills-subpackage.md) 起走同一条形状的第三个子包：`skill/manager.ts` 的 `SkillManager`（构造只收端口，两个对外方法：`getSkillNameList(abs)` 给前端「输入 `/` 弹列表」、`skillsForRun(abs, prompt)` 在**进入运行循环之前**一次做完——收集、折清单段、把开头点名的 `/名字` 折成**已安装**技能名表；循环里的准备请求不碰技能，只带上准备好的清单段。`SkillManager` 没有静态动词——`SKILL.md` 的解析与名字校验住 infra 的 `agent-repository.ts`，消费者只有存储实现）；正文不进 prompt，模型用它自己的 `read` 按清单里的路径取正文——progressive disclosure 的两半，清单在技能存在时无条件出现，不为任何工具做条件。点名**不是装载**：用户消息开头的 `/名字` 只让 `skillsForRun` 交出名字表，system prompt 的 Skills 段在清单之后补一句「先 `read` 再动手」的强指令（没有点名时这一句不出现）；运行 prompt 一个字节都不改写，原样进账本与上下文，压缩决策量的也是它（[ADR-0100](adr/0100-compaction-reuses-the-request-prefix.md)）。

不端口化清单（用户工作目录的固有本地事实直接 `node:fs`）：六个文件工具的文件读写与 shell 执行、路径解析（技能的收集 `collectSkills` 在此之外、走端口——模型的 `read` 是运行期动作，不经这一层，ADR-0042）（AGENTS.md/CLAUDE.md 收集已随 [ADR-0031](adr/0031-context-folded-into-session.md) 端口化——`collect` 半住 agent 根归一文件的 `AgentRepository`、infra 实现）；llm 的供应商 HTTP 自 [ADR-0053](adr/0053-model-port-the-only-road.md) 起也走端口（`ModelPort`，实现住 infra）——这些换 mysql 也不变。

## 目录布局

```
my-coding-agent/
├── package.json, tsconfig*.json, AGENTS.md, README.md, docs/architecture.md
├── scripts/          # install-deps.ts（此处 npm 的替代品）、check-layering.ts（分层守卫）、check-tokens.ts，
│                     #   以及各个 smoke 脚本
└── packages/
    ├── app/src/      # @my-agent/app - 组合根：start.ts（boot.ts 主半的改造——构造 infra、注入 domain、
    │                 #   装配会话面与 trigger、close 编排；WEB_DIR / CLIENT_DIR 解析随迁）、
    │                 #   agent-home.ts（AGENT_HOME / APP_NAME 解析）、
    │                 #   scripts/serve.ts（浏览器 dev 薄脚本：--workDir / --port / --vite）
    ├── trigger/src/  # @my-agent/trigger - 传输面：http.ts、http/（routing.ts 是唯一读 URL 的地方，
    │                 #   websocket.ts 是手写的 RFC6455）、
    │                 #   controllers/mux.ts（`MuxController`：每进程一份，四动词，方法收连接与帧参数，ADR-0061）、
    │                 #   mux.ts（`MuxServer`：连接集合即存活判断、帧解析分派、探活与关停，
    │                 #   ADR-0062；连接本身是 `WebSocketConnection`，ADR-0063）、
    │                 #   frames.ts（帧构造、上行帧解析、失败措辞——纯函数；顺序归订阅契约，不在这里）、
    │                 #   http/websocket.ts（手写 RFC6455 + 写侧队列、背压与心跳）、
    │                 #   controllers/（routes.ts 是 API 表、sessions.ts 是 REST 会话控制器）
    ├── domain/src/agent/  # @my-agent/domain - 无头 agent：agent.ts（编排层：会话表、命令、审批、投影与事件契约，
    │                 #   以及引擎、压缩编排半、重试、闸门，ADR-0016；文件尾是装配两个出口 createSessionAgent / openAgent
    │                 #   ——原 session-factory.ts，2026-11-22 并入，与 assemble / readSessionSnapshot 同住一节；
    │                 #   设置组合一节（`resolveSettings` 族，ADR-0040 自原 settings.ts 并入）；快照一节
    │                 #   （`sessionSnapshot` 族，活半 projectionOf 与冷半 readSessionSnapshot 的唯一构造者，
    │                 #   2026-11-22 自原 snapshot.ts 并入）；写边界一节（`boundToolContent` 与 200 KB 上限
    │                 #   ——spill 写不出去时的兜底））、
    │                 #   types.ts（agent 包的限界上下文，ADR-0055：共享内核 + 引擎契约 + 设置形状与
    │                 #   默认值——原 config.ts 并入；政策常量 ARG_TRIM_TOOLS 一族；agent 根与七个子包的导出
    │                 #   类型全部集中在这一份，子包不再各有 types.ts）、
    │                 #   agent-repository.ts（唯一的存储端口：AgentRepository（只搬行 + 文件对机械，
    │                 #   ADR-0106）+ 一对 read/write 的 home JSON 文件族 +
    │                 #   writeIfAbsent 的归档 + collect / readInstruction 的项目指示收集 +
    │                 #   collectSkills 的技能收集 + directoryStatus 的出生落点校验（ADR-0065、ADR-0068）+
    │                 #   UnknownSessionError / InvalidDirectoryError，
    │                 #   ADR-0036）、
    │                 #   model-port.ts（模型端口 ModelPort 的归一文件——流式 request 契约，ADR-0052 立、
    │                 #   ADR-0053 统一为唯一正路）、model-wire.ts（模型词汇内核：Context、事件协议与
    │                 #   AssistantMessageEventStream 类型与工厂、Model 纯记录 + createModel、
    │                 #   消息词汇构造器 createSystemMessage / getInitialSystemMessage / toToolDefinition /
    │                 #   getSystemMessageText、AnthropicMessagesCompat、RetrySettings、ModelChoice、档位表、
    │                 #   端口窄选项族，ADR-0053）、
    │                 #   retry.ts / overflow.ts（重试泵的分类退避与溢出判别——消费者是
    │                 #   编排层，机械搬家时按 import 方向留在 agent 根，ADR-0053）、
    │                 #   model/（模型簇子包，ADR-0054；2026-11-24 自 llm/ 改名，ADR-0055：
    │                 #   model-manager.ts（ModelManager 持有者，ADR-0028）
    │                 #   + rows.ts（行与目录管理词汇：coerceModelConfig / rowFor / rowOrPlaceholder /
    │                 #   modelFor / 占位行 / NEW_MODEL_DEFAULTS / DEFAULT_MODEL_NAME）
    │                 #   + index.ts——管理模型列表、模型配置，不管理发请求）、
    │                 #   context/（上下文策略，ADR-0037 自 session 拆出：compaction
    │                 #   （触发、折叠准备与摘要产出）、checkpoint（检查点四块的拼装、选取、
    │                 #   预算降级与跨压缩续传的解析，ADR-0100）、tokens（token 估算与图片占位
    │                 #   的纯测量叶子，ADR-0100）、trim、clear 五个决策半 + manager.ts 的
    │                 #   ContextManager（阶梯顺序与「记哪一行」的决定，落盘经 prepare 的回调交回
    │                 #   编排层的 adoptEntry）+
    │                 #   spill.ts（门槛、归档路径与头尾折视图——判定在 ContextManager.spillIfOversized，
    │                 #   ADR-0049）；形状住根 types.ts；施加半住 session/ledger.ts，
    │                 #   ADR-0106）、
    │                 #   session/（会话管理器、账本的行与树（ledger.ts 索引/投影、branch.ts 分支图与
    │                 #   历史分页、title.ts 标题）、会话袋（叶子的链 + 叶子 + 整份文件的用量）、
    │                 #   快照、事件、状态；ADR-0106）、
    │                 #   workspace/（工作区登记子包，ADR-0114：manager.ts 的 `WorkspaceManager`
    │                 #   ——`workspace.json` / `archive.json` 的读写、首次对账与成员变更；
    │                 #   形状 Workspace / WorkspaceRegistry 住根 types.ts）、
    │                 #   systemprompt/（五段拼装子包，ADR-0038：system-prompt.ts（身份 + 上下文标签 + 环境 +
    │                 #   工具 + 技能清单；技能那一份由调用方递进来，项目指示自 ADR-0096 起不在 system prompt 里）、
    │                 #   index.ts；形状 SystemPromptInput 住根 types.ts）、
    │                 #   instructions/（项目指示子包，ADR-0038：manager.ts（InstructionsManager——文件约定清单
    │                 #   PROJECT_INSTRUCTION_FILES：AGENTS.md / CLAUDE.md / GEMINI.md / .cursorrules /
    │                 #   .github/copilot-instructions.md + 两个对外方法：instructionsForRun（进循环前一次收取
    │                 #   启动集并折成带 <system-reminder> 外框的一块：32k 预算、最近的放最后）与
    │                 #   instructionAt（批之后按需读一个绝对路径、折成可落账的一段：单份 40,000 字符上限；
    │                 #   目录链、去重、顺序与落账归编排层，ADR-0101）+ 没有静态动词，转发端口的 collect /
    │                 #   readInstruction）、index.ts；
    │                 #   2026-11-23 整合成一只 Manager，ADR-0048；2026-11-30 起启动集那一块是请求开头那条
    │                 #   user 消息的正文，不再进 system prompt，ADR-0096；同日起第二条通路把按需的几份写成
    │                 #   账本行，ADR-0101；形状 ProjectInstructionFile 住根 types.ts）、
    │                 #   skill/（技能子包，ADR-0042：manager.ts（SkillManager——磁盘约定常量
    │                 #   GLOBAL_SKILLS_DIR / PROJECT_SKILLS_DIR / SKILL_FILE_NAME + 两个对外方法：
    │                 #   getSkillNameList（前端弹列表的名字）与 skillsForRun（进循环前一次做完收集/清单段/
    │                 #   点名名字——点名不展开正文，只写 system prompt 里那句「先 read」）+ 没有静态动词，
    │                 #   解析与名字校验住 infra 的 agent-repository.ts）、
    │                 #   index.ts；形状 Skill 住根 types.ts——技能的全部形状只住那一份，
    │                 #   作用域只是收集顺序不是字段）、
    │                 #   tool/（每工具一个文件 + manager.ts + validation.ts + result.ts + optional.ts + workdir）
    │                 #   ——组合点不在文件里：进循环前 agent.ts 的 prepareContext（运行入口 startRun 调一次）
    │                 #   调 SkillManager.skillsForRun（收集/清单段/点名名字），同一处 instructionsForRun
    │                 #   收项目指示并折成上下文块、拼出整轮固定的 basePrompt（带上技能清单那一段）（ADR-0038、ADR-0039、ADR-0042、ADR-0048、ADR-0069、ADR-0096）；项目指示那一块在 prepareRequest 里前置成请求的第一条 user 消息
    ├── infra/src/    # @my-agent/infra - 存储实现与网络机械：index.ts（包入口，转发 agent-repository.ts
    │                 #   的实现与 types.ts 的导出类型）、types.ts（构造 options + 一个 stem 两个文件的
    │                 #   词汇：SessionFilePair / SessionTranscript / SessionMeta，ADR-0106 起账本行词汇不在这里）、
    │                 #   agent-repository.ts（一个 AgentFileStore 类直接实现唯一的 AgentRepository——
    │                 #   会话文件对全家（端口方法 + hold 闸 + removeGate 测试缝 + 旧布局迁移 + 文件对
    │                 #   路径规则）+ transcript 的行读写与 fork 的写目标半（行语义归 domain，ADR-0106）+ home JSON 文件族原语 +
    │                 #   归档只写 + 项目指示收集与单份读取（collect / readInstruction）+ 技能收集与 SKILL.md 解析 + 出生落点三态；ADR-0036）、
    │                 #   llm/（pi-ai 裁剪副本的网络半：api/、utils/ 的网络半、机械 types.ts，以及
    │                 #   model-port.ts 的 createModelPort——ModelPort 的实现，anthropic-messages 一条 wire；
    │                 #   @ts-nocheck 试拆后 5 个 vendor 文件保留，ADR-0053 自 domain 搬来）
    ├── desktop/      # @my-agent/desktop - Electron 外壳：main.cjs、preload.cjs、scripts/launch.mjs、
    │                 #   scripts/inspect.cjs
    └── web/src/      # @my-agent/web - 窗口客户端：main.ts、api.ts、client.ts（MuxClient）、
                      #   types.ts（本包导出类型的集中地，ADR-0033）、rows.ts（连接级行表）、
                      #   groups.ts（工作区登记 → 侧栏分组，ADR-0114）、state.ts、
                      #   composer.ts、dom.ts、ui-settings.ts（ADR-0029 的
                      #   客户端设置存储）、tokens.css、style.css、render/
```

## 装配与设置

`Agent` 只用被交给它的东西，别的什么也不用：构造只收**服务**——会话管理器、上下文服务（`ContextManager`，构造收 `AgentRepository` 与模型端口 `ModelPort` 两端口——摘要补全走后者，ADR-0036、[ADR-0052](adr/0052-model-port-and-context-convergence.md)）、工具表（`ToolManager`）、模型簇持有者（`ModelManager`，retry 随模型簇住在 `models.json`——设置按关注点拆给三个持有者，每簇一份自己的文件，[ADR-0028](adr/0028-settings-ownership-per-manager.md) 及其 2026-11-20 修正；UI 簇不归服务端，它随 [ADR-0029](adr/0029-ui-settings-move-to-client.md) 迁往客户端自己的存储）、模型端口（构造收进的 `ModelPort`——引擎的每次请求走它，ADR-0053）、项目指示 / 技能收集（`AgentRepository` 的 `collect` / `collectSkills` 半，ADR-0031 端口化、ADR-0032 随子包并入、ADR-0036 并入单接口、ADR-0038 归 instructions 子包、ADR-0042 加技能）——它的每个公开方法都以会话 id 打头，每样数据在用到它的那一行向属主现取：**live 的一半**是表里的 `SessionState`（两条队列、在飞运行、partial、重试与挂起位）——一份状态是一件东西（[ADR-0013](adr/0013-table-holds-live-half-only.md) 的形状）；**durable 的一半不在这份状态里**：会话就是那两个文件，每次操作现开一只袋、用完就丢（一次运行读一次、带着走；一条命令读一次），所以进程里不存在一份会漂的副本（[ADR-0013](adr/0013-table-holds-live-half-only.md)）。这五个构造字段由 `createSessionAgent()` 依注入的端口现造后递进（见下），递东西的手是组合根的会话面装配。状态经 `Agent.assembleSessionState`（类私有，装配并进表）进表、由运行自己的结束路径与 `Agent.deleteSessionBySessionId` 出表——公开面上剩 `createAndPrompt`（造，[ADR-0021](adr/0021-lazy-session-identity.md)）、`snapshotOf` / `readSessionSnapshot`（读）与删除动词（出表），何时装配、递哪只会话袋子进表不是调用方的动词（[ADR-0012](adr/0012-agent-facade.md) 决定 2）；工作目录从会话自己的快照设置半读（`session.settings.cwd`），"这个会话在哪个模型上"是每次现算的组合（`resolveSettings` 的模型半：文件记录的选择 → 设置里的默认行，见*输入框的模型座位*）。它不读设置文件、不构建工具、也不挑模型（项目指令 `AGENTS.md` 是每次运行现读的提示词输入，本身不进状态），所以打开一个会话和恢复一个会话是同一条链（装配出 live 半、经那扇私有的门进表，[ADR-0005](adr/0005-stateless-session-architecture.md) §2；会话由端口的 `load` 每次现读成会话视图袋，见*SessionManager 是真相之源*）。

构造只收服务这件事有一条直接的后果：**一个进程只需要一个编排层**。组合根在装配会话面时以一行 `createSessionAgent({ agentRepository, modelPort, sink: events.sink })` 建它一次——端口由 app 的组合根翻译自 home 路径——此后每个会话都经它、以 id 调用（[ADR-0012](adr/0012-agent-facade.md)：模型端口是进程级不可变配置，不是会话状态；工具表是同一类构造注入的进程级东西，只是它可增键，[ADR-0011](adr/0011-tool-manager-instance-table.md)）；而"想独占一个会话"的调用者——一个 smoke、或只跑一个会话的调用方——自己组一个，两条路走的是同一对函数：

```
assemble(sessionManager, tools, modelManager, { session, … })                                                          # 装配出一个会话是什么（`Assembled`），只装配、不激活
createSessionAgent({ agentRepository, modelPort, toolManager?, sink? })                                                       # 一个编排层，各 Manager 与设置持有者由它按
                                                                                                                        # 注入的端口现造（toolManager / sink 缝仅测试）；
                                                                                                                        # 两端口必填——modelPort 没有缺省推导（ADR-0053 清算了 ADR-0052
                                                                                                                        # 挂账的 `?? anthropicMessages` wart）
        -> agent.assembleSessionState(options)   -> agent.prompt(sessionId, …)                                   # 状态经那扇私有的门入表；公开方法一律以 id 打头

openAgent(options) == createSessionAgent(…) + agent.assembleSessionState(options)    # 一次性的那对，给测试与子会话
```

`openAgent()` / `createSessionAgent()`（domain 的 `agent/agent.ts` 文末的两个出口）与装配（同一个文件里的 `assemble` / `readSessionSnapshot`）负责向外伸手。各 Manager 与设置持有者不再是调用者的决定（[ADR-0012](adr/0012-agent-facade.md)）：工厂照注入的端口现造它们，test-only 的 `toolManager` / `sink` 缝除外；存储端口与模型端口全必填——domain 造不出 infra，「缺省真实 home」与「缺省真实端口」都不再是 domain 的知识。"要打开**哪一个**会话"仍是宿主的问题，但答案现在是打给编排层公开面的一个方法：controller 的出生端点用 `createAndPrompt` 回答它，测试在 `openAgent` 的 `session` 上递一只内存里的会话袋。要自己的设置的冒烟在临时 homes 上播种（自造 infra 实现指临时目录、注入端口，例如 `createToolManager({ agentRepository: new AgentFileStore({ home, storeDir: join(home, "sessions") }) })`，像 `scripts/smoke-tools.ts` 那样），完全不碰机器自己的文件。模型及其 level 在任何地方都遵循同一套优先级：文件记录的选择 → 设置里的默认行 → `off`（没人要求过，就不要求）；这套顺序只有一个实现，就是 `resolveSettings`（[ADR-0019](adr/0019-settings-two-layers.md)、[ADR-0028](adr/0028-settings-ownership-per-manager.md)）的模型半。

设置不再共用一只门——曾经共用一只 `SettingManager`（[ADR-0019](adr/0019-settings-two-layers.md)），设置归属重构把它拆散（[ADR-0028](adr/0028-settings-ownership-per-manager.md)）——而是按关注点分给三个持有者，每簇一个、且只有一个，各有一份自己的文件：工具簇（`tools` / `modes` / `approval` / `bash`）归 `ToolManager`（`tools.json`），会话簇（`steeringMode` / `followUpMode`）归 `SessionManager`（`sessions.json`），模型簇归 `ModelManager`（`models.json` 的行加 `defaultModel` / `defaultModelSeeded` / `retry` 三个可选键——retry 曾住编排层私有的 `engine.json`（`EngineSettings`），2026-11-20 的 ADR-0028 修正把它并入模型簇，旧持有者与文件退场）。持有者全部无状态、每次现读、构造只收注入的端口（单字段 `agentRepository`——infra 的 `AgentFileStore` 一只组合实现满足全部存储域，[ADR-0036](adr/0036-agent-repository-one-interface.md)），读写各内联十几行、不共享抽象。旧的 `<agent home>/settings.json` 只作迁移源：各持有者首次读取时若自己的文件不存在且旧文件存在，就捡走自己的簇、补默认落盘（簇字段全缺省也写——让「迁移过」成为磁盘事实）；`models.json` 例外，它今天就存在，按「键」迁移——缺 `defaultModel` / `defaultModelSeeded` / `retry` 键且旧文件有对应字段才捡（`retry` 的旧来源按优先级：退场持有者的 `engine.json` → 旧 `settings.json`），`false` 的 seeded 标记是值不是缺席、原样搬运。旧文件此后被完全忽略，永不删除、永不写入。UI 簇（外观、隐藏目录、目录改名）不在服务端的表上：它是窗口自己的视图决定，随 [ADR-0029](adr/0029-ui-settings-move-to-client.md) 迁往客户端自己的存储（`packages/web/src/ui-settings.ts` 的双路适配器——桌面外壳经 preload 桥写 Electron userData 下的文件，浏览器回落 origin 作用域的 `localStorage`），服务端不再按设置的隐藏目录过滤列表——它只按客户端指名的 `cwd` 收窄（[ADR-0064](adr/0064-cwd-scoped-lists.md)）。类型与规范化函数随簇搬进各持有者的文件；`GlobalSettings`（设置形状与默认值住根 `types.ts` 文末一节，原是独立的 `config.ts`）留守作门面读模型与补丁的形状。`Settings`（domain 的 `agent/types.ts`，类型随 ADR-0033 归拢）是会话快照的设置半（`Session.settings`：模式指针、模型选择）与 `ToolManager` / `ModelManager` 各一次现读在**每次读取时现算**的组合（`resolveSettings(session, toolDefaults, modelView, known)`）——活跃工具集、有效审批、模式座位与完整模型行，闸门、prompt、请求构建与快照从这同一份作答，产物用完即丢，从不进任何袋。编排层读持有者，控制器经编排层公开面读它（[ADR-0012](adr/0012-agent-facade.md)）：`Agent.getGlobalSettings()` 从三个持有者现读、组装出 `GlobalSettings` 形状的读模型——设置面板的读模型，不是所有权壳；`Agent.applySettings(patch)` 按字段名逐簇分发，每簇独立原子落盘。要自己的设置的冒烟在临时 homes 上播种（见上）。`applyConfig` 搬运会话自己的东西——两条队列的模式（队列住在 `agentState.live` 里，循环只在取走点拉取）——而把值经 `SessionManager` 写回文件。模型和 thinking level 根本不在补丁里：两者都属于某一次对话，也都随使用它们的消息一起到达（见*输入框的模型座位*）。

变更一律写到被点名的簇自己的文件。嵌套对象做合并，所以一个只命名某个工具审批的补丁不会动到文件里的其他条目。文件按它写下的原样保留，未知键也在内，而补默认后的视图是单独归一化的；写之前会重读文件，所以进程运行期间的手工编辑能存活。写入是同步的，而一个无法解析的设置文件会**抛出并点名该文件**，而不是悄悄按默认值跑下去。（曾经的项目级 `<workDir>/.my-agent/settings.json` 层由 [ADR-0019](adr/0019-settings-two-layers.md) 删除——磁盘上的旧文件被忽略，不迁移不删除；旧的全局 `settings.json` 在 [ADR-0028](adr/0028-settings-ownership-per-manager.md) 的迁移之后同样被忽略。）

工具簇的文件（`tools.json`）为 `approval` 与 `tools`（全局默认活跃工具集，缺省即全量）提供的是**一个新会话打开时的默认值**。会话自己的选择记录在它 `.json` 快照的 `mode`（模式指针）字段里，并在它存活期间覆盖那些文件——所以 `PATCH /api/settings` 移动的是默认值，`PATCH /api/sessions/{id}` 移动的是该会话。窗口里没有单独编辑会话那半边的入口：它的工具与审批由输入框左下角的模式座位施加，那正是这条 PATCH 的 `mode` 键。

**模式是这两半的命名预设，不是第三个状态层**（[ADR-0004](adr/0004-modes-are-a-tool-config-choice.md)、[ADR-0018](adr/0018-session-holds-mode-pointer.md)）。`modes` 字段整表存在工具簇的文件里（`tools.json`；`ModeSettings[] = { name, tools, approval }`，`PATCH /api/settings` 一次替换整份）；内置「默认」模式不被存储——它就是全局默认的活视图，所以选「默认」就是让会话的指针缺席。设置 → 模式里「默认」与普通模式读起来一样：一行摘要，点开是同一套行内表单；它的名字只读，保存写的是全局 `tools`/`approval`，不写 `modes` 列表。会话存的是**指针不是值**：施加一个模式就是审批 `PATCH` 一条命令（`{ mode: 名字 | null }`），写快照的 `mode` 字段，激活集与审批基线随它每次读取活态解析——模式改了内容，指向它的会话跟着变；指针悬空（改名/删除）读作默认但保留，模式再出生时重新挂上。输入框的座位显示哪个模式，就是快照的 `mode` 字段本身。

## 输入框的模型座位

哪个模型来回答、以及被要求思考得多用力，是输入框上的**一个**控件——也是**一个**随消息同行的值：`POST /api/sessions/{id}/messages` 携带 `{ text?, images?, behavior?, model?, thinkingLevel? }`，`Agent.prompt` 在运行开始前施加这一对（`applyModelSelection`）。

消息的**内容**（`text` 与 `images` 合成的部分）是 `UserContent`（`string | (TextContent | ImageContent)[]`，domain 根 `types.ts`，[ADR-0067](adr/0067-prompt-content-user-content.md)）：`text` 与 `images` 至少有一个非空，只带图不带字也是合法的一条；解析器把 `images` 的 `{ data, mimeType }` 补成账本的 `type: "image"` 块，MIME、张数与单张大小在那里定死。两个运行入口（`Agent.prompt` / `createAndPrompt`）收的也是它——`role` 与 `timestamp` 由编排层构造，调用方不写账本记录。

它之所以不是一次独立的配置变更，是因为这两半在"用它们发出一次请求"之前都**不是真的**。会话的 `.json` 快照只存**当前值**——`model` 与 `thinkingLevel` 两个字段——而 `applyModelSelection` 在收到的当下就改写它（[ADR-0013](adr/0013-table-holds-live-half-only.md)：袋不再留在内存里，所以"等请求来了再写"没有地方寄存；袋上也没有这两格，写的是补丁，[ADR-0113](adr/0113-session-bag-is-the-chain.md)）。写进去的是三样：行名、行当前的 wire id、以及 level——wire id 必须一起写，因为磁盘格式在两半都在时才落一行，只写名字的补丁会得到一份"没有模型"的快照。运行入口 `startRun` 里的 `recordSelection` 因此通常是一次空操作，它只补一件手势不知道的事：这一行**现在**的 wire id 与快照里记的比起来是不是动了（行被编辑、端点换了），动了就补一次补丁。四种「最后一条赢」的配置 entry（`rename`、`model_change`、`thinking_level_change`、`tool_config`）随两文件格式一起消失了（[ADR-0008](adr/0008-session-two-file-format.md)）——它们的历史从来无人读，快照只留当前值。

「这个会话在哪个模型上」不是一个被存下来的值，而是**派生**：`resolveSettings(session, toolDefaults, modelView, known)`（domain 的编排层 `agent.ts` 设置组合一节，[ADR-0040](adr/0040-settings-folded-into-agent.md)；其类型 `Settings` 随 [ADR-0033](adr/0033-per-package-types.md) 归拢进 `agent/types.ts`；[ADR-0019](adr/0019-settings-two-layers.md) 的组合视图半由 [ADR-0028](adr/0028-settings-ownership-per-manager.md) 原样保留）的模型半按「文件记录的选择 → 设置里的默认行」现算，并直接给出从目录现查的完整行（`Settings.model.config`），每次快照、每次请求、每次压缩各算一次。没有 `model` 行、也从没选过的会话仍然**在**某个默认行上，派生让这两件事不矛盾。出生时的选择（随 `POST /api/sessions` 的 body 一起到达的 `mode` / `model` / `thinkingLevel`）由 `createAndPrompt` 在第一条消息落盘之前写到快照上（[ADR-0021](adr/0021-lazy-session-identity.md)）——两个文件在出生那一刻就带着它，不存在「还没有文件的选择」这种状态。

level 本身骑在模型上（`Model.thinkingLevel`——一份由 `createModel(config, level)` 现造的纯记录，词汇内核住 domain 根 `model-wire.ts`，[ADR-0053](adr/0053-model-port-the-only-road.md)），而不是在传输层选项里待在它旁边。这就是"哪个端点"和"多用力"成为**一个**发请求时用的对象的原因，也是发请求只有一个入口（`modelPort.request(model, context, options)`，[ADR-0053](adr/0053-model-port-the-only-road.md)）的原因：effort 在 `buildParams` 里从模型上读取，而一个不带 level 的模型与 `off` 是同一次请求——都是显式把开关关掉。四档（`off`、`low`、`high`、`max`）对每一行都一样，所以档位是客户端的：输入框随消息带来它，行上没有默认档，`GET /api/models` 发出的 `thinkingLevels` 只是让输入框有一个能读的形状。

## 循环（`Agent.runLoop`），端到端

这一段里的「循环」就是 `Agent.runLoop`——引擎是 `Agent` 的私有方法（[ADR-0016](adr/0016-loop-is-orchestration.md)；在此之前它的归属往返过五次）；账本、settings、tools、模型端口都在编排层自己身上。每运行一次的准备住在入口 `startRun`：设置现读一次，模型与工具面整轮冻结（[ADR-0069](adr/0069-run-settings-frozen-per-run.md)）；system prompt 与技能清单只在会话第一次运行时折（[ADR-0108](adr/0108-two-field-context-and-persisted-system-message.md)）——技能那一份交给 `systemprompt` 拼进 prompt、由入口写成账本第一行，此后每次运行从账本读同一个对象；项目指示每次运行都折一次、随窗口递给循环（[ADR-0038](adr/0038-prompt-split-systemprompt-instructions.md)、[ADR-0039](adr/0039-request-prompt-inlined.md)、[ADR-0048](adr/0048-instructions-manager.md)）；`prepareRequest` 做随请求变化的部分——从窗口首条 system 消息与项目指示拼出这一请求的前缀、量固定开销、在前缀上压缩，再用同一份前缀组装（系统消息 + 项目指示那条 user 消息 + 窗口）——并把请求交给模型端口（[ADR-0096](adr/0096-project-instructions-arrive-as-a-context-message.md)、[ADR-0100](adr/0100-compaction-reuses-the-request-prefix.md)）。项目指示还有第二条通路（[ADR-0101](adr/0101-nested-instructions-load-on-demand.md)）：`cwd` 之下被 `read` / `write` / `edit` 碰过的目录（不论执行成败），在批之后按需折成同样的外框、写成账本里的懒加载行——它不在请求开头，而是窗口里跟着工具结果的那一段。压缩的决策半是 context 包的模块级函数、阶梯由同一包的 `ContextManager` 执行（[ADR-0037](adr/0037-context-split-from-session.md)；施加半住 session 包的 `ledger.ts`，[ADR-0106](adr/0106-session-entries-back-into-domain.md)，见*分层与端口*），下面每一步里「循环做的事」都是 `agent.ts` 里的编排与它委托出去的决策半。入口递给循环四个实参——**会话状态**、这次运行的**账本**（写目标，入口把它已经打开的那一只递进来）、**整只请求窗口**（`Context`：messages + system + tools）与项目指示那一块（`string | undefined`，[ADR-0096](adr/0096-project-instructions-arrive-as-a-context-message.md)：它不在账本也不在窗口里，派生不出来）；窗口的消息数组是**这次运行的事实**（[ADR-0107](adr/0107-running-window-is-the-context.md)）：入口折出一次（账本投影），之后每一次落账都同时就地改它（`push` / `splice`），`prepareRequest` 直接发它、不再重取投影；冷读、resume 与快照仍按行重放（[ADR-0081](adr/0081-context-is-the-run-window.md) 的窗口语义、[ADR-0084](adr/0084-run-ledger-is-a-parameter.md) 的写目标、[ADR-0106](adr/0106-session-entries-back-into-domain.md) 的「行是唯一事实来源」）。会话 id 与 cwd 不单独递入：循环开头从账本上现读（[ADR-0082](adr/0082-runinput-retired-two-arguments.md)）；工具批与恢复遍随 [ADR-0089](adr/0089-tool-batch-into-tool-manager.md) 迁入 `ToolManager`：循环只把本批的声明面、cwd、审批映射、signal、会话状态与账本（后两样只为转交）以及 `this.handleEvent` 本身一样一个实参递过去（没有聚合袋），事件仍落回唯一的 `this.handleEvent`（[ADR-0083](adr/0083-dispatch-event-only-outlet.md)，改名见 [ADR-0102](adr/0102-event-outlet-renamed.md)）。`RunStart` 的三个起点由入口 `startRun` 兑现——恢复遍在那里跑完（它只认账本尾部与这一轮的工具面），随后请求窗口（技能清单、项目指示与 system prompt）才折一次，起点消息最后写好并回显；循环不认识「继续」与审批答案（[ADR-0079](adr/0079-start-fenced-off-from-the-loop.md)、[ADR-0080](adr/0080-runinput-frozen-half.md)、[ADR-0093](adr/0093-start-inlined-into-the-entry.md)、[ADR-0095](adr/0095-recovery-before-prompt-fold.md)）。

1. 输入框发送 `POST /api/sessions/{id}/messages`，带 `{ text?, images?, behavior?, model?, thinkingLevel? }`（`text` 与 `images` 至少一个非空，[ADR-0067](adr/0067-prompt-content-user-content.md)）。会话的第一条消息走的是另一条路：`POST /api/sessions` 是出生证明（[ADR-0021](adr/0021-lazy-session-identity.md)），body 用同一对 `text?` / `images?`、可选 `cwd?` / `mode?` / `model?` / `thinkingLevel?`，会话与两个文件在同一个请求里原子出生，应答 201 `{ sessionId }`。
2. `SessionController.prompt` 认领会话，在它上面调用 `prompt`，并回答 `202`。
3. 会话施加这个选择，并调用 `Agent.prompt(sessionId, message)` —— 消息**不在这里落盘**：启动运行的那条由入口在循环之前写进账本并回显（[ADR-0080](adr/0080-runinput-frozen-half.md)），流式期间到达的那条则由同一个入口按 `behavior` 排进会话自己的 steer / followUp 队列，等循环在取走点取走时写（[ADR-0002](adr/0002-queued-writes-at-drain.md)）。
4. 入口 `startRun` 已经读了一次设置（`resolveSettings`）、派生模型与工具面，并在恢复遍之后拿到这次运行的前缀：system prompt 在会话第一次运行时拼好、写成账本第一行（[ADR-0108](adr/0108-two-field-context-and-persisted-system-message.md)），此后从账本读；项目指示每次运行都折（[ADR-0095](adr/0095-recovery-before-prompt-fold.md)）。`prepareRequest` 做随请求变化的部分：先按工具定义与项目指示那一块量好消息之外那部分的大小（system prompt 已经在窗口的消息里，ADR-0108；压缩的触发线量的是整份请求，[ADR-0051](adr/0051-compaction-measures-whole-request.md)），并把这一请求的前缀拼出来——窗口首条 system 消息与（有项目指示时）那条 `<system-reminder>` user 消息（[ADR-0096](adr/0096-project-instructions-arrive-as-a-context-message.md)）；窗口里另有按需加载的行（[ADR-0101](adr/0101-nested-instructions-load-on-demand.md)），它们**不前置**，就排在账本链给它们的位置上——通常紧跟着触发它的那条工具结果，wire 上被折进同一个 user turn。再从**窗口自己**测一次该不该压 —— 压缩就地施加在窗口上（截短 / 清空按行指名改那几条消息，折叠换掉前缀，[ADR-0107](adr/0107-running-window-is-the-context.md)）—— 压缩请求原样复用这份前缀与同一份工具定义、只在末尾多一条摘要指令（[ADR-0100](adr/0100-compaction-reuses-the-request-prefix.md)），所以**普通请求**的组装顺序不变（`[system] + [项目指示] + [窗口]`），**压缩之后**的数组是 `[system] + [项目指示] + [检查点] + [之后的新消息]`（项目指示与检查点都是 user 消息，wire 装配会把相邻的它们折成一条）；然后交给这次请求的模型开始流式：`Context` 带着冻结的那份工具定义（元素是 name / description / parameters，ADR-0108）交给 `modelPort.request(model, context, options)`（[ADR-0053](adr/0053-model-port-the-only-road.md) 的流式端口契约），wire 在那里拼进请求体；对话中段的 system 消息按模型的兼容性发出去或并进开头那条（同一条 ADR）。
5. 工具调用到达：一批调用是一个决定（[ADR-0090](adr/0090-atomic-tool-batch.md)），批归 `ToolManager`（[ADR-0089](adr/0089-tool-batch-into-tool-manager.md)）——`beforeExecuteToolCalls` 只判定：`prepareToolCall` 逐个解析、校验、判中止，任一调用准备失败就交回 `hasArgumentError`，受闸调用交回 `suspended`（决定这一批里哪些要问人，[ADR-0086](adr/0086-batch-approval-per-call-decisions.md)、[ADR-0087](adr/0087-approval-is-an-explicit-step.md)），两个标志都不发事件、不写结果；执行段按它们收尾——参数有错 → `abortToolCallBatch` 整批作废，逐个写错误结果、不弹卡片、运行继续；受闸 → 引擎直接暂停，一个结果都不写、全部调用留作悬空；两条短路都不发生才 `executeToolCalls` 全跑（串行 / 并行选择不变）。写边界（`appendMessage`）兜底归档没人约束过的超大结果。
6. 每个会话事件都作为 `{ type: "event", event }` 发给每一条订阅了该会话的逻辑流；连接级的心跳与行表走 `streamId: null` 那条道。
7. 排队消息在各自的取走点写进 JSONL 文件，运行自己的那条在入口、循环之前写——两者都是先写后回显（[ADR-0002](adr/0002-queued-writes-at-drain.md)、[ADR-0080](adr/0080-runinput-frozen-half.md)）；assistant 与 toolResult 在 `message_end` 落盘；浏览器从事件增量修补它的 DOM。

事件序由此固定：`agent_start` →（有悬空调用时）恢复遍的事件 → 起点消息的 `entry_appended` → 起点回显的 `message_start(user)` / `message_end(user)` → 第一个 `turn_start` → 请求（[ADR-0080](adr/0080-runinput-frozen-half.md)）。`turn_start` 仍是每轮一次，只是不再包住该轮的 user 消息。

## 工具契约

一个工具就是一个 `Tool`：名字、描述、一个 TypeBox schema、以及 `execute`——**一个类型**，不是两个（[ADR-0010](adr/0010-llm-folded-into-core.md)）。请求只携带声明的一半——`ToolDefinition` 的 `name` / `description` / `parameters`（[ADR-0108](adr/0108-two-field-context-and-persisted-system-message.md)）；执行的那一半（`label` / `outputSchema` / `execute` / `replay` / `executionMode`）留在进程内的实例表里，按名字回 `ToolManager` 解析。`Context.toolDefinitions` 里装的是**表里那些实例**按本轮活跃名单投影出的定义数组（数组每请求新建，`parameters` 每次深拷贝，请求与表不共享可变对象），`streamAssistantResponse` 原样把它交给 `modelPort.request`——wire 直接读这三段（[ADR-0053](adr/0053-model-port-the-only-road.md)、[ADR-0100](adr/0100-compaction-reuses-the-request-prefix.md)）。压缩请求带的是**同一份工具定义**（同一组元素、同一顺序）——工具声明排在消息之前，少一条整段前缀就作废，摘要调用也就无从命中缓存。于是「给工具加一个字段」只改一个类型，而「请求不携带 `execute`」是结构上的：声明半里根本没有它。**没有插件注册表。**

工具那一侧分三样东西，都住这一只服务里。`ToolManager`（`tool/manager.ts`，[ADR-0011](adr/0011-tool-manager-instance-table.md)）是进程的**实例表**——一张 `Map<name, Tool>` 装全部实例，六个内置由零参工厂造出、首次访问时一次填满，`register` 进来的测试工具也进同一张表（只加新名字，同名连内置也抛错，条目与 Map 对象永不替换）。因为 `Tool` 不认目录、也不持有设置——`execute` 的第三个实参是本轮的 `cwd`（会话事实，由本轮栈上携带），第四个是本工具自己的配置（工具只声明 `needsConfig`，`ToolManager` 按工具名每次调用现读 `tools.json`、切出已校验的那一块递进来）——一个实例就能服务所有会话，设置改动也在下一次调用生效。公开面因此有五个方法：`getToolNameList` / `get` / `select` / `validateCall` / `register`——`get(name)` 取实例，`select(名单)` 把本轮名单投影成声明数组，`validateCall(名单, toolCall)` 解析并校验一个调用；真正的执行在私有的 `executePreparedToolCall` 里，它查表、按工具名现切配置后转发，是生产代码里**唯一**调 `Tool.execute` 的地方（2026-11-29：原本两跳——公开的 `execute(...)` 只做转发——合成一步，公开面因此少一个纯转发方法）；一次工具批的五个入口 `beforeExecuteToolCalls`（判定：解析、校验、审批）/ `executeToolCalls`（执行）/ `abortToolCallBatch`（参数有错时整批作废）/ `failToolCalls`（截断判失败）/ `recoverPendingToolCalls`（恢复遍），与它们共用的准备、审批、串行/并行执行、事件与结果投影；以及工具簇设置的两个动词 `toolDefaults` / `applyToolDefaults`（[ADR-0028](adr/0028-settings-ownership-per-manager.md)）。批的每一步收的是一次运行的那几样事实（声明面、cwd、审批映射、signal、会话状态与账本、`Agent.handleEvent` 本身，[ADR-0089](adr/0089-tool-batch-into-tool-manager.md)），一样一个实参、谁读谁收：审批映射由引擎现读一次、事件经 `handleEvent` 落回 `Agent.handleEvent`，所以「闸门与扇出归引擎」没有变，变的是哪只类做批的决定（2026-11-29：查表与校验合成同一个服务的两半，`validation.ts` 随之从 agent 根搬进本子包）。

另一件是"这一轮能调哪些、哪些要问"：**一次选择**，纯数据 `ToolState`，从快照的 `activeTools` / `approval` 字段派生、随每次读取到达，**不进那张表**——表只回答"存在什么"，引擎手里那个本轮派生的 `ReadonlySet<string>` 回答"这个会话现在能不能调"。每一次路径解析都经过同一个 `resolveToolPath`：绝对路径原样接受、相对路径按 `cwd` 解析，**没有围栏**——工具可以碰目录之外的任何东西。工具失败即抛出；`ToolManager.executePreparedToolCall` 把一次抛出变成给模型的错误结果。

执行模式是**每个工具上的字段**，不是表的状态：`read`、`glob`、`grep` 是 `parallel`；`write` 和 `edit` 是 `sequential`，因为对同一个文件的两次并发编辑会竞争；`bash` 是 `sequential`，因为并发命令交错在一起的输出无法阅读。

`write` 和 `edit` 的回答不只是文本。除了模型读到的那份内容，它们结果的 `details` 还携带一个 `FileDiff` —— 形状在 domain 的 `types.ts`、经 `protocol.ts` 网关转发（ADR-0033）—— 包含这次变更的每一行、它在旧文件和新文件里的行号、哪些行是新增、以及一条被重写且**确实不同**的行的字符范围。`tool/diff.ts` 只计算一次：剥掉公共的头和尾，然后对剩下的部分做 LCS，并做了预算控制，使得整段都是变更的中间部分被报告为**一次重写**而不是一张二次方的表，最后按三行上下文切成 hunk。`diffText` 把同一份报告的"模型那一半"投影出来，所以模型据以自查的文本和读者看到的卡片不可能描述不同的变更。这份报告骑在循环自己的 `tool_execution_end` 事件上，所以 wire 不需要为它加成员；而循环记录整个结果——因此会话把报告保留在工具文本旁边。**它永远不会被发给任何供应商**：一次请求只携带工具结果的 content，且只有 content，而 `estimateTokens` 量的是同一个字段，所以一份报告既不花 token，也不会导致更早的压缩。

`setActiveTools(names)` 记录这个决定（改写快照的字段，不是写进表），而这一轮的名单就是循环判活的依据——它在运行入口（`startRun`）派生一次、整轮冻结，作为 `ReadonlySet<string>` 穿过执行链，也是循环对一次脚本化调用说"不"的依据：`ToolManager.prepareToolCall` 只对本请求声明过的数组按名解析（声明面随这一批的实参抵达，工具链接缝已退场，ADR-0072、[ADR-0089](adr/0089-tool-batch-into-tool-manager.md)），名单外的名字（包括一个已经停用、表里却仍有实例的工具）拿到 `Tool <name> not found`，一个错误结果，而不是静默成功。会话的**打头 system 消息**是账本第一行：会话第一次运行时拼一次、写入账本，此后每次运行从账本读同一个对象（[ADR-0108](adr/0108-two-field-context-and-persisted-system-message.md)）——同一段 prompt 跨运行逐字节相同，缓存才有东西可命中。**工具是请求的参数，不是消息内容**：入口把这一轮名单在表上投影成 `toolDefinitions`（name / description / parameters），传输层直接拼成请求体的 `tools`，执行时按名字回 `ToolManager`；改工具集只需要下一次运行。构建器拿到的是这一轮活跃的工具名，和会话的**有效审批映射**——模式（或全局默认）的基线，**包括那些未激活的工具**，所以一个被收窄掉的受闸工具仍然被声明为受闸，而不是被静默丢掉。工具面在运行开始时重建一次；一次已经在飞的运行保持它启动时的那套（ADR-0069）。

模式指针是**会话自己的**，由 `applyConfig` 写进 `.json` 快照的 `mode` 字段——两者一份快照，因为在 UI 里"启用一个工具"和"选择它的审批"是同一个决定。设置文件保持它们的角色：新会话打开时的默认值；一个会话里的切换不再抵达该目录上的其他每个会话。`applyConfig` 写快照的 `mode` 字段，队列模式则归会话簇——经 `SessionManager.applySessionDefaults` 落 `sessions.json`；会话级命令不触碰任何全局默认文件。这个字段是**状态，绝不是对话**：请求每一轮都重建，而工具面与审批来自运行入口的一次读取（ADR-0069），所以它对提示词毫无贡献。

## 扩展点

今天没有宿主扩展点：hook 面（`context` / `before_tool` / `after_tool`）在 2026-11-29 整体退场
（[ADR-0088](adr/0088-hook-surface-retired.md)），等下一次大迭代有真实消费者时再设计。两件曾被误当成
「接缝」的事本来就属于引擎：

- **审批**仍是引擎的显式一步（引擎现读本批的有效映射，`ToolManager.toolCallIdsAwaitingApproval` 回答「哪些要问人」，[ADR-0089](adr/0089-tool-batch-into-tool-manager.md)），不由扩展点决定（[ADR-0087](adr/0087-approval-is-an-explicit-step.md)）：一批调用先整批解析、校验，再由审批那一步回答「哪些要问人」，然后才执行——而**批是一个决定**（[ADR-0090](adr/0090-atomic-tool-batch.md)）。任一调用准备失败 → 整批作废：逐个写错误结果、**不弹审批卡片**、运行继续；任一调用受闸 → 整批停驻：**一个结果都不写**，全部调用留作悬空，运行结束等答案；两条短路都不发生才执行，进入执行即全跑。`pendingApprovals` 只报悬空里受闸的那些——停驻时未受闸的兄弟调用也悬空，但它们不是问题（卡片集合 = 悬空 ∩ 受闸）。**拒绝任意一条等于放弃整批**：被拒的写它自己的理由，其余写「同批被否决」，已 grant 的也不执行。**审批只属于活进程**（[ADR-0070](adr/0070-resume-run-start-and-live-approvals.md)）：`pendingApprovals` 只由本进程里真正停在审批上、且已安顿的运行产生；重启后账本里的悬空 call 不再画成审批卡片，尾部的「可继续」由窗口从消息现算（`resumableOf`，[ADR-0113](adr/0113-session-bag-is-the-chain.md)），点「继续」让调用重新过审批。中断（`abort`）同样只停不弃：被砍的轮次以 `aborted` 的 assistant 收尾，未得结果的调用留在账本里：「继续」让它们重新过闸门，下一条普通 prompt 则把它们整批补上「没等到结果」的结果（[ADR-0094](adr/0094-prompted-run-closes-dangling-calls.md)）。
- **写边界**是结果落账前的最后一道长度闸（`finalizeToolResult`，`appendMessageEntry` 内的一次性裁决，[ADR-0017](adr/0017-fanout-folded-into-agent.md)）：超过 80,000 字符（`SPILL_RESULT_CHARS`）的整份归档、模型拿头尾各 2,000 字符加归档路径；归档写不出去时 `boundToolContent` 仍把文本限制在 `MAX_TOOL_RESULT_BYTES`（200 KB；这两个自 2026-11-22 起折进 `agent.ts` 的「写边界」一节，ADR-0041）。**改写即定稿**：账本里 tool result 的 content 就是最终版，请求、快照与重启后的进程读到的都是同一份。

## 会话事件

`Agent.onEvent` 发布**一个**扁平的联合类型 `AgentSessionEvent`：

```ts
type AgentSessionEvent =
  | Exclude<AgentEvent, { type: "message_update" }>                                       // 循环的词汇，未改动
  | { type: "message_update"; delta: { timestamp: number; kind: "text" | "thinking"; contentIndex: number; text: string } }
  | { type: "queue_update"; queued: QueuedPrompt[] }              // 已接受、尚未被取走的消息本身（text；时刻要到取走点才有）
  | { type: "compaction"; summary: string; firstKeptEntryId: string; summarized: number; tokensBefore: number; contextTokens: number }
  | { type: "compaction_failed"; message: string }
  | { type: "tool_results_cleared"; cleared: number; tokensBefore: number; contextTokens: number }
  | { type: "tool_call_args_trimmed"; trimmed: number; tokensBefore: number; contextTokens: number }
  | { type: "entry_appended"; entryId: string; kind: "message" }
  | { type: "instruction_loaded"; path: string }                  // 按需加载的那份项目指示：显示用相对路径（相对 cwd，ADR-0101）
  | { type: "config_changed"; model?: string; thinkingLevel?: string; approvals?: Record<string, boolean>; tools?: string[] }
  | { type: "retry_scheduled"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: "retry_start"; attempt: number; maxAttempts: number }
  | { type: "retry_end"; success: boolean; attempt: number; finalError?: string };
```

循环的事件是这个联合的**成员**，而不是一个嵌套字段，所以消费方只需对 `event.type` 保持**一个** `switch`；这之所以安全，只是因为没有任何 `AgentEvent` 名字与这里新增的名字相撞，而**新的会话事件绝不能复用循环的某个名字**。

`message_update` 是唯一一个**被替换**而不是照搬的成员。循环的版本同时带着整条 partial 消息和供应商的 delta；会话只把 delta 发出去——两个 delta 之间真正移动的只有一个增量，而每 token 重传整条回答会让帧长随答案线性增长，客户端还得重读全文才知道变了什么。整条消息仍走三处：`message_start`、`message_end`，以及中途接入时基线里的 `snapshot.partial`（没有它，一个在回答写到一半时打开的窗口只能从下一个 delta 开始画）。toolcall 的 delta 不占帧：工具卡由工具事件建。

工具输出**不再走增量**：`tool_execution_update` 已在 [ADR-0091](adr/0091-tool-progress-updates-retired.md) 退场，工具卡只有 `tool_execution_start`（调用与参数）与 `tool_execution_end`（全量 result）两帧，`web` 在 end 那一刻用 `contentToText(result)` 整段填卡。被删掉的是一整条链路：工具曾每 150ms 报一次「此刻的全部输出」，编排层为了不把同一段文本重复发上线，把累积快照折成字符增量（`textDelta`），并为此维护「上一帧窗口显示的那个字符串」这一份状态。它换来的是一张会自己生长的卡片，代价是一条事件成员、`Tool.execute` 的第六个参数、四个工具里的上报点、以及窗口侧的追加逻辑——而上游 pi 的同一功能是**全量转发**（`AgentHarnessToolUpdateCallback` 的注释就叫 "Synchronous full-snapshot progress callback"），增量在它那里只发生在进程内的 shell 捕获器里，从不上线。窗口的卡片如今在工具跑完时一次性成形（[ADR-0091](adr/0091-tool-progress-updates-retired.md) 记了为什么选择删掉而不是退回全量）。

| 成员 | 何时发出 |
|---|---|
| `queue_update` | 队列**真正变化**的三个地方：一条消息被接受进 follow-up 队列时、取走点取走消息时、以及随运行丢弃未取走消息时。事件带的是队列的**内容**（`QueuedPrompt[]`），不是计数；没有去重基线——调用了就是变了，steer 入队、无害的清空都不发 |
| `compaction` | `Agent.compact` 的末尾，在会话管理器记录该 entry 之后；`summary` 是最终检查点正文（含四块） |
| `compaction_failed` | 同一位置，当摘要请求抛出时（含 `error` / `length` / 妄图调用工具 / 空摘要，以及「检查点加保留段并没有变小」）：会话未被改动 |
| `tool_results_cleared` | 同一位置，在 `recordClearedResults` 命名了被清掉的结果之后——它们没有自己的行，所以这是唯一说明它发生过的东西 |
| `tool_call_args_trimmed` | 同一位置，在 `recordTrimmedArgs` 命名了被缩短的参数之后 |
| `entry_appended` | 每一条 message 行落地之后，来自 `prompt` 和来自 `handleEvent`（今天只有消息行发它，`kind` 恒为 `"message"`） |
| `instruction_loaded` | 批之后每写成一条懒加载项目指示行发一次，带显示用相对路径。它不是消息行，所以不借用 `entry_appended`（[ADR-0101](adr/0101-nested-instructions-load-on-demand.md)） |
| `config_changed` | `applyModelSelection`、`applyConfig`、`setActiveTools` —— 只带变化了的字段 |
| `retry_scheduled`、`retry_start`、`retry_end` | 重试策略的三个回调，各一个事件 |

成员在**事实发生处**发出，而不是在方便处发出；`config_changed` 只携带移动了的东西，所以重发当前设置是静默的，而不是在声称有什么变了。`onEvent` 发布事件，而 `onChange` 发布快照：队列在两者中都出现（都是 `QueuedPrompt[]`），因为事件是活的，而快照是晚到的订阅者据以重建的状态。

## 流式期间的输入

在一次运行正在流式时发出的 prompt 是**被接受**而非被拒绝的。`prompt(text, { behavior })` 把它交给循环，**不在接受时写盘**——运行自己的第一条 prompt 由入口在循环之前写并回显（[ADR-0080](adr/0080-runinput-frozen-half.md)），排队消息在各自的取走点落盘（[ADR-0002](adr/0002-queued-writes-at-drain.md)）。队列装的是**内容**而不是消息：那条 `Message` 连同它的时间戳在取走点才成立（`drainTranscribed` 造、盖戳、写），所以排队这一步不必打开会话文件（[ADR-0092](adr/0092-queued-input-is-content.md)；随消息到达的模型选择仍在 `applyModelSelection` 里读一次）：

| `behavior` | 队列 | 循环何时看到它 |
|---|---|---|
| `steer` | steering | 在正在跑的那一轮的下一个取走点，所以它能改变这一轮做什么 |
| `followUp`（默认） | follow-up | 当 agent 本来要停下来时，这会开启另一轮 |

`SessionManager` 的 `sessionDefaults()`（`steeringMode` / `followUpMode`，`"all"` 或 `"one-at-a-time"`，默认 `one-at-a-time`，落 `sessions.json`）决定每个取走点注入多少条排队消息。`snapshot.queued` 报告已接受、循环还没取走的消息**本身**（`QueuedPrompt[]`：文本——排队中的东西还不是消息，没有时刻可报）——**只算 follow-up**，steer 进的是正在跑的那一轮；`applyConfig` 重新施加这两个模式；`settle()` 等的是**队列被取空**，而不只是当前这一轮结束——唯一的例外是闸门结束的那次运行，见下。

**user 消息的落盘点有两条**：排队消息在各自的取走点写（[ADR-0002](adr/0002-queued-writes-at-drain.md)，见其文末修订），启动一次运行的那条 prompt 在入口、循环之前写并紧接着回显（[ADR-0080](adr/0080-runinput-frozen-half.md)）——调用方只把消息交给 `run`，两条都不由它写。循环在取走点直读会话自己的两条队列（`drainTranscribed`），并在**取走的那一刻**把消息写进 store——文件里的位置就是模型遇到它的位置。于是 store 同时是请求的来源（`prepareRequest` 从它建）和基线的来源（重连、重载、冷会话重开都按它重建 items），而两者读到的是同一个顺序：循环回放的那个。回显因此**从不落盘 user 消息**（入口的与循环的都一样）——凡走到回显的 user 消息都已被写者在回显之前写好，`message_end` 只落 assistant 与 toolResult（ADR-0002 文末修订）。代价是 202 只承诺「已接受、运行已在飞」，不承诺应答返回时消息已在盘上（[ADR-0066](adr/0066-prompt-written-at-first-drain.md)、[ADR-0080](adr/0080-runinput-frozen-half.md)）。计数从**被接受**算到**被取走**，而不是从队列深度的一比一换算算——`one-at-a-time` 下一次取走只消费一条，排着的不止一条。

一次运行结束时**还没被取走**的消息随运行一起丢弃（发送契约即发即弃：取走即落盘，没被取走就没人会回答它），只清空会话自己的两条队列，让深度归零——`settle()` 等的就是这个（[队列住在会话里](adr/0002-queued-writes-at-drain.md)）。中止、失败、以及恰好在循环决定不再找消息之后到达的那条 prompt，都走这一步。

**闸门结束的那次运行是唯一的例外。** 它把队列留下（`live.suspended`），因为**恢复运行就是来取走它们的**：批准或拒绝之后开的那次运行，在它的取走点上把消息取走、落盘，位置在恢复出来的工具结果之后——那也是 provider 唯一接受它的位置（`tool_result` 必须紧跟 `tool_use`，所以它不能提前写）。等它的人因此看到的是「排队中 1」一直亮着，而不是那句话悄悄消失。相应地，`settle()` 把「有悬空调用在等人答」读作**一个问题而不是活**，所以停驻的袋照样能落定。真正没人来接的时候（`abort` 结束运行）由 `dropQueued` 一并丢弃队列：那是「不会再有运行来取」的通知，不是又一处随意丢弃。被中断的运行不再合成 deny 结果，悬空调用留在账本里：「继续」让它们重新过闸门、下一条普通 prompt 把它们整批补上结果（[ADR-0070](adr/0070-resume-run-start-and-live-approvals.md)、[ADR-0094](adr/0094-prompted-run-closes-dangling-calls.md)）。

## 重试

一次瞬时失败的供应商调用——过载、被限流、连接掉线——过去会结束这一轮，让用户重新发一次 prompt。现在它**在引擎之下**重试，用的是编排层自己的工具箱（domain 根 `agent/retry.ts`——消费者是编排层，机械搬家时按 import 方向留在 domain，[ADR-0053](adr/0053-model-port-the-only-road.md)）：`RetryPolicy`、`retryDelayMs`、`isRetryableAssistantError`、以及 `retryAssistantCall`，后者拥有尝试次数、延迟和取消。

模型簇的 `RetrySettings`（归 `ModelManager`，落 `models.json` 的 `retry` 键，[ADR-0028](adr/0028-settings-ownership-per-manager.md) 及其 2026-11-20 修正）就是这个策略逐字段的翻版：`enabled`（默认 `true`）、`maxRetries`（`3`）、`baseDelayMs`（`2000`）、`maxAgentDelayMs`（`60000`）。第 `k` 次尝试等待 `min(baseDelayMs * 2^(k-1), maxAgentDelayMs)`；`maxRetries` 数的是**重试**而不是调用，而 `0` 是一个设置值，不是一个缺失值。

**接缝在重试泵上，在引擎之下。** 另一个候选是引擎在两轮之间留的钩子 `prepareNextTurn`，它行不通：错误响应是一次硬退出，引擎发出 `turn_end` 和 `agent_end` 就返回了，**根本走不到下一轮**。该钩子在 vendored 循环里从未被装配过，随合并一起删除；引擎如今是 `Agent` 的私有方法 `run`（[ADR-0016](adr/0016-loop-is-orchestration.md)），而它不再收到一个 `streamFn`：策略装在编排层的 `pumpAttempts` 里——它对每次尝试调一次 `modelPort.request(model, context, options)`（[ADR-0053](adr/0053-model-port-the-only-road.md) 的流式端口契约；per-run 的 transport 包装对象已随端口统一消亡），所以它拦得住引擎的每一次请求。`pumpAttempts` 包裹每一次尝试，把它的 `AssistantMessageEventStream` 排进会话自己的流，并让 `retryAssistantCall` 来分类：

- 成功尝试的事件原样通过；
- 将被重试的尝试，除了它的**终态事件**之外全部通过——所以循环从不记录它，而被重试的尝试的增量会**原地覆盖**同一个 assistant 槽位。循环必须看到每次请求**恰好一个** `start`，否则它会追加第二条 assistant 消息，而不是替换那条被放弃的；
- 策略放弃的失败，让它的终态事件通过，运行就像重试存在之前那样结束。

于是会话只增长**一条** assistant 消息，它之后的请求没有残余的错误需要解释，而用户的 prompt 从不被写两次。

**上下文溢出是唯一的例外。** 它是压缩的问题，且从不瞬时：一次溢出的尝试在分类器看到它之前就离开了重试循环，运行以那个错误结束。`snapshot.phase === "retrying"` 和 `snapshot.retryAttempt` 报告晚到的订阅者无法从事件里看到的状态；`abort()` 取消一次只在等待退避的重试——运行的中止信号正是 `retryAssistantCall` 所睡于其上的那个——而 `settle()` 等待一次挂起的重试，而不是在它下面 resolve。浏览器把这三个事件渲染成一行 `retrying in Ns (attempt k/m)`。

## SessionManager 是真相之源

`Agent` 自己不保留会话记录，`SessionManager`（domain 的 `session/session-manager.ts`）也不保留——它是**一个无状态门面**（[ADR-0006](adr/0006-services-drop-instance-state.md)；曾经的例外——一张按会话文件对键控的持有簿记表——已随端口化迁 infra 的 `agent-repository.ts`，Manager 的触盘方法经 `AgentRepository` 端口各自的原子性呈现，[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)），不是会话记得去写的一个文件，也不是一份缓存：它提供"打开一个会话收一份视图、往它记一行"的那些动词（`open` / `appendMessage` / `appendUsage` / `adoptEntry` / `viewOf` / `branch` / `resetLeaf` / `getBranchGraph` / `getBranchTip` / `getHistoryPage` / `setTitle` / `patchSnapshot` / `recordOf` …），每次调用都作用在调用方递进来的那只袋上（[ADR-0006](adr/0006-services-drop-instance-state.md)、[ADR-0013](adr/0013-table-holds-live-half-only.md)）。**账本的行、树与投影是 domain 的事，只有 JSONL 的读写是 infra 的事**（[ADR-0106](adr/0106-session-entries-back-into-domain.md)，反转了 [ADR-0035](adr/0035-ledger-sinks-below-port.md) 的那两半）：八种 kind 的行（`message` / `compaction` / `clear_tool_result` / `trim_tool_call_arg` / `leaf` / `usage` / `instruction`，加更年轻构建写下的骨架行）、行串成的树、以及把行投影成消息的施加半——全部住 domain 的 `session/`（`ledger.ts` 的索引与 `sessionViewOf`、`branch.ts` 的分支图与历史分页、`title.ts` 的标题规则）；袋（`Session`）**只剩三格**：`sessionId`、`cwd` 与**叶子的那条链**（`entries`，根 → 叶子、含链上的状态行；**叶子就是链尾**，袋上不另存这一格，读者用 `leafIdOf` 现算，[ADR-0112](adr/0112-leaf-is-the-chain-tail.md)）。快照的当前值（`title` / `model` / `thinkingLevel` / `mode`）与整份文件的用量 `usage` 都**不在袋上**（[ADR-0113](adr/0113-session-bag-is-the-chain.md)）：前者向端口的 `readSnapshot` 现读、写的时候交补丁（`patchSnapshot`）；后者由 `viewOf` 每次从 `readEntries` 现折。袋自 [ADR-0111](adr/0111-birth-belongs-to-the-port.md) 起也没有 `persist` / `fileCreated` 或嵌套的 `settings`；端口交回的是全部行，树、历史分页与 fork 都读 `readEntries`，分支图不在袋上也不在快照里——它要整份文件，只有 `GET /api/sessions/{id}/branch-graph` 在打开分支页时现读现算（[ADR-0112](adr/0112-leaf-is-the-chain-tail.md)、[ADR-0113](adr/0113-session-bag-is-the-chain.md)）。domain 在用到视图的那一行现算**会话视图**：投影后的 `messages`（每条带着自己那一行的 `id` 与自己的 `timestamp`，一条消息一个时间；切口/截短/清空已应用）、`leafId`、整份文件的用量汇总 `usage`、标题回落 `firstUserText`、时间戳下限 `lastStamp`、推导出的 `loadedInstructions`。投影只在一处读行时间——**消息行读消息体、状态行读行时间**：消息行原样交出消息体，时间就是消息自己的 `timestamp`；压缩摘要与懒加载指示这些状态行没有消息体可依，取那一行自己的 `timestamp`（[ADR-0103](adr/0103-one-message-one-timestamp.md)）。所以"发给供应商的"、"恢复的进程看到的"、"磁盘上的"是同一件东西，而不是三件需要保持同步的东西——行是唯一的事实来源，视图是它的纯函数（每次读取现算、不缓存、不在袋上留第二份），施加半只有一个家；上下文阶梯只决定「记哪一行」，落盘与袋的推进只在 `SessionManager.adoptEntry` 一处（[ADR-0037](adr/0037-context-split-from-session.md)、ADR-0106）；唯一的缓存是快照里的 `resumable` 显示标记——**这一条已由 [ADR-0113](adr/0113-session-bag-is-the-chain.md) 删除**：那个判断现在只由窗口从消息现算，服务端不存也不发。账本的形状是 ADR-0005 的：`Session`（袋）是纯数据，端口的 `load` 是磁盘到状态的**唯一**入口——打开一个会话、读一份快照、进程重启后重开，走的都是它，而这三种情形读到的都是**新的一份**；经端口落盘的每次写入都在闸内（闸本身住 infra 的实现），运行在飞的写入由删除否决序的第一步（中止 + 等收尾）覆盖——两半相加是全部写入方（[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)），追加与快照重写都即时落盘。

在磁盘上，一个会话是**两个**文件，位于 `<agent home>/sessions/<id>.{json,jsonl}`，按 stem 配对（[ADR-0008](adr/0008-session-two-file-format.md)、[ADR-0014](adr/0014-flat-session-store.md)）。store 是**平的**，id **就是**地址：定位一个会话是一次存在性检查，不是一次全店遍历；它属于哪个项目记在快照的 `cwd` 字段里。`cwd` 仍是行的过滤词与相对路径基准，但侧栏的组不再从行现算——它是工作区登记里的一条记录（见*工作区与归档*）。**`.json` 是快照**：盘上是 `SessionRecord` 的三个身份字段（`version`、`id`、`cwd`）加一个由端口自己持有的创建时刻 `timestamp`（诞生写对时盖、之后每次重写沿用——它是文件的事实，domain 的类型不声明它，[ADR-0109](adr/0109-creation-time-belongs-to-the-file.md)），再加四个当前值（`title`、`model`、`thinkingLevel`、`mode`——缺席意味着「从未选择」，这是区分「选了 off」和「没选过」的东西）。旧文件里多出的 `resumable` / `pendingApproval` 读时忽略、不再写（[ADR-0113](adr/0113-session-bag-is-the-chain.md)：那个显示缓存退场了）。每次变更整体原子重写（temp + rename），但写的是**补丁**：端口在闸内读旧 record、把补丁里的键合进去、值真的变了才写回（`patchSnapshot`），所以一次改名不会抹掉盘上的模型或模式（[ADR-0113](adr/0113-session-bag-is-the-chain.md)）；`CURRENT_SESSION_VERSION = 6` 的判定落在这份文件上。**`.jsonl` 是日志**：不可变的行流，每一行携带 `id`、`parentId`、`timestamp` 和一种 kind——**这些行词汇是 domain 的公开词汇**（[ADR-0106](adr/0106-session-entries-back-into-domain.md)；[ADR-0035](adr/0035-ledger-sinks-below-port.md) 曾把它们下沉 infra）：domain 的 `types.ts` 声明七种 kind 的类型（加一条前向兼容的骨架行），投影、分支图与历史分页都是对它们的纯函数（`session/ledger.ts` / `branch.ts`），infra 只负责 JSONL 的读写。父链接是让这个文件成为一棵树的东西；文件的叶子（最后一条 `leaf` 行指名的那一行，或最后一行）是对话当前所在之处，而移动它就是窗口在这棵树上行走的方式——袋不把位置留成第二格，`leafIdOf` 从链尾现算（[ADR-0112](adr/0112-leaf-is-the-chain-tail.md)）——见*会话树*。存在七种本构建认识的 kind（加更年轻构建写下的骨架行）：

- `message`，持有循环产生的或用户发出的 `Message`；
- `compaction`，一个检查点（见下）；
- `clear_tool_result`，它命名那些其文本被从视图中清掉的工作结果（见下）；
- `trim_tool_call_arg`，它命名那些其记录的 tool-call 参数被缩短的 assistant 消息（见下）；
- `leaf`，对话**去了哪里**的记录——`branch()` / `resetLeaf()` 在位置真的移动时写出的一条状态行，重放（`recordedLeafOf` 按文件序）让它活过变冷与进程退出（见*会话树*）；
- `usage`，一笔**不挂在任何消息上**的模型花销：`operation`、`model` 与整份 `usage`。这个构建已经不再写它（委派不在第一版范围内），但读取照旧——老文件里的记录照样按文件序计入总额，未知的 `operation` 按普通花销读，不拒绝；
- `instruction`，一行懒加载的项目指示（[ADR-0101](adr/0101-nested-instructions-load-on-demand.md)）：`absPath` 是去重键、`text` 已带 `<system-reminder>` 外框。与压缩、清空、截短同族的状态行——投影成一条**没有消息 id** 的 user 消息，不产生「一条消息行」的身份。

别的任何东西都整份保留并原样交回：**这个构建不认识的 kind 必须能活过一次读取**，因为是更新的构建写了它，而日志从不被重写。读取是逐行独立解析的，所以一行读不了不会让会话的其余部分也读不了。`prune` 和 `argtrim` 这两个更早构建的名字则不复存在——它们只出现在 v≤4 文件里，而那样的文件整对删除（见下），归一化这一层随之消失。

配对残缺或版本不对的会话**直接删，不迁移**：扫描（`settleSessionFiles`）按 stem 配对两文件，只有一半、`.json` 版本不是本构建的、`.jsonl` 空而 `.json` 在——一律删两边；`load` 打不开时同样先删再抛（[ADR-0008](adr/0008-session-two-file-format.md)）。

**行的构造只读快照，不读账本。** 行由 `buildSessionRow` 从快照拿身份与当前值（标题随首条 user 消息在追加时落档，缺席即「新会话」），最近活动取端口的 `mtimeOf`——账本流自己的文件修改时间，与资源管理器同一问法、不读内容。行的 `phase` 冷读恒为 `idle`；**行上没有任何「可继续」标记**（[ADR-0113](adr/0113-session-bag-is-the-chain.md)）：那个判断要读账本尾部，只有真正画着这条会话的窗口才付得起，它从自己的 `messages` 用 `resumableOf` 现算。`running` / `retrying` / `awaiting_approval` 构造上不出现——只有执行运行的进程才知道。活半在场的会话由投影以账本派生的 live 阶段覆盖行，袋散去后以一次冷读（`snapshotOf`）settle 行（[ADR-0070](adr/0070-resume-run-start-and-live-approvals.md)）。

**按 `cwd` 分组的规则只有一份，但侧栏不再走它。** 行的 `cwd` 在建行时就 `resolvePath` 过，所以分组只是一次字符串比较：`groupSessionsByDirectory`（住 `agent/types.ts`）按目录归组，组内与组间都按最近活动降序；`SessionManager.getSessionGroupList` 与 `/api/directories` 仍用它，供按目录收窄的读取与脚本。侧栏的工作区组来自 `workspace.json` 的记录，不来自行的 `cwd`——组可以空、有 id、可改名，这三样从行里推不出来（[ADR-0114](adr/0114-workspace-registry-and-archive.md)）。

**把行变成发给模型的东西是 domain 的投影**（[ADR-0106](adr/0106-session-entries-back-into-domain.md)，`session/ledger.ts` 的 `sessionViewOf`）：走袋里那条链（重放时由 `recordedLeafOf` 定位叶子、`chainOf` 沿父链接取出），在那条链上找到最新的 `compaction` 行，从它的 `firstKeptEntryId` 起全部取用、并丢掉之前的（换成这个检查点），然后清掉任何 `clear_tool_result` 记录命名的结果、缩短任何 `trim_tool_call_arg` 记录命名的参数，再把这条链投影成消息——检查点投影成包着标签的 user 轮次，懒加载指示投影成一条无 id 的 user 消息，其余状态行不贡献任何东西。`SessionManager.viewOf` 就是这条投影（链 + **现折的** `usage`：每次 `usageOf(readEntries(id))`，[ADR-0113](adr/0113-session-bag-is-the-chain.md)）；上下文阶梯拿它计量，快照拿它算用量——施加半只有一个家。**运行中的窗口是这条投影的例外，也不是例外**（[ADR-0107](adr/0107-running-window-is-the-context.md)）：一次运行在入口把窗口折出一次（就是这条投影），之后就地改它，而施加用的是与投影**同一批消息级函数**（`applyTrimmedArgs` / `applyClearedResult`）——所以「就地改」与「重放」不可能各执一词；冷读、resume 与快照仍按行重放。

写入是同步的，两类各走各的格式：行的写入（`appendMessage`、`appendUsage`、`adoptEntry`——压缩/截短/清空/懒加载/移叶那几行都由它落账）把新行链接到 leaf、推进 leaf，并往日志追加一行（domain 收回收据、袋随之推进）；五个快照方法与读法（`setTitle`、`setModel`、`setThinkingLevel`、`setMode` 交补丁，`recordOf` 现读）都作用在**文件**上而不是袋上（[ADR-0113](adr/0113-session-bag-is-the-chain.md)）：`patchSnapshot` 在闸内读旧 record、合并、值没变不重写（还没诞生的会话把这次写入留在端口的登记里，[ADR-0111](adr/0111-birth-belongs-to-the-port.md)）。**会话随第一条 user/assistant 消息出生**：`SessionManager.createSession` 只铸袋并调 `beginSession(id, record)` **登记**这个新 id，不写任何文件；两份文件在那条消息的追加里**同时**出现（诞生的角色检查住 infra 的 `appendEntry`）——先 `.jsonl` 全量、后 `.json` 快照，所以 `.json` 的存在就是「会话存在」的 commit marker，出生半途而废留下的单边文件由扫描清掉。第一条 user 消息由入口在循环之前写（`startRun`，[ADR-0080](adr/0080-runinput-frozen-half.md)、[ADR-0093](adr/0093-start-inlined-into-the-entry.md)），所以出生请求的文件出现在运行启动之后、进入循环之前那一刻；写入失败时入口不合成 assistant 错误消息（那会把失败的出生写成会话），而是把错误原样交回调用方；写盘发生在任何 `turn_start` 之前，所以失败的出生不再留下一个没有 `turn_end` 的孤立 `turn_start`。没人说过话的会话在盘上没有痕迹、在侧边栏没有一行；出生之前 state 的变更留在端口的登记里，随出生写出。pi 的延迟创建因此被保留下来，代价是 id 在那之前不可寻址，而这段窗口由编排层的那张表承担——创建即装配并入表，id 从此可寻址，因为唯一会把这个 id 发出去的就是服务端自己；进程重启，这份窗口一并消失，那条会话本来也没有内容可丢。标题在快照里有 `title` 时用它，没有才从第一条**有文本的**用户消息推导——活会话和列表一视同仁，读的都是同一份快照。

**用量是按文件记的账，不是按分支。** 状态行的 token 总数由 **domain 的投影折成 `UsageSummary`**（[ADR-0106](adr/0106-session-entries-back-into-domain.md)：`usageOf` 的 `entryUsageOf` 循环，`SessionManager.viewOf` 每次现折，[ADR-0113](adr/0113-session-bag-is-the-chain.md)）：扫**整个文件**、按文件序，把三处来源（assistant 消息身上的 `usage`、`compaction` 行存的摘要调用花销、`usage` 行记的委派花销）逐个交给 `addUsageSummary` 折进一份汇总——而不是从活跃分支的消息折：被切走的分支上烧掉的 token 也烧掉了，压缩之前的消息不再出现在上下文里、可它们的请求曾经发出，这两个事实都不随 leaf 在哪而改变。这也是它每次读取都要整份文件一遍的由来（链上折不出来，而每个状态帧都要它）。视图因此只带汇总的五个值（`totalTokens` / `cacheHitRate` / `uncachedInput` / `cacheRead` / `output`），`sessionUsage` 只在上面补两个值（`contextTokens` / `contextWindow`），不再自己求和。口径是闭合的：`prompt = input + cacheWrite + cacheRead`、`uncachedInput = input + cacheWrite`、`totalTokens = uncachedInput + cacheRead + output`、`cacheHitRate = cacheRead / (uncachedInput + cacheRead)`（0–1 的原始比值，没有 prompt token 时缺席）——`cacheWrite` 折进未缓存输入、不再单独出现，`cost` 不进汇总（模型行没有价格，它恒为 0，且没有读者）。汇总里唯一的例外是 `contextTokens`（当前上下文占用）：它不是累计值，而是活跃分支最后一条带 usage 的 assistant 消息报出的占用量，属于 leaf 所在的那条分支；`contextWindow` 是模型设置，两者都留在 `UsageTotals` 上而不属于「整份文件的花费」。窗口客户端在 `turn_end` 上增量折 assistant 消息、由 `status` 帧与服务端的总额对齐，所以一笔 `usage` 记录落账后，客户端在下一个状态帧到来时收回这笔账。

这就是窗口要紧的原因：它让供应商请求和文件一致，无论会话是一秒前创建的还是重启后恢复的——运行期间请求发的就是那只窗口，而**窗口的每一次改动都同时落了一行**（[ADR-0107](adr/0107-running-window-is-the-context.md)），所以冷启动读这个文件重放出来的就是同一份会话。落盘的 content 就是最终版，也不需要任何按请求的现算（写边界兜底归档超大结果），请求、快照与 wire 读到的是同一份；result 被清掉时 clear 后到后赢，被压缩折掉时消息连同它的版本一起离开窗口与视图。

### 压缩

一段长对话是**被折叠**的，不是被截断的。触发条件量的是**整个请求**，而那个数优先来自 provider：`estimateContextTokens` 拿最近一次成功响应报告的 `input + cacheRead + cacheWrite + output` 当锚，再加上锚之后新增消息的本地估算；锚算不算数由 `lastMeasuredAnchor` 判（成功响应、usage 非零、同 api 同模型、且它之前没有更新的消息——压缩检查点的戳比被它替换的消息新，所以压缩之后旧锚自动失效）。没有可用锚时（首个请求、压缩之后、截短 / 清空改写过账本的那一步之后）退回全量 `estimateTokens` 加 `overheadTokens`（`prepareRequest` 每次请求按工具定义与项目指示量一次；system prompt 已经在窗口的消息里，ADR-0108；[ADR-0051](adr/0051-compaction-measures-whole-request.md)）；有锚时那一段已经含在 usage 里，不再另加。本地那把尺子 ASCII 四字符一 token、非 ASCII 一字符一 token、图片按固定占位计入（[ADR-0099](adr/0099-context-measured-anchor.md)）。这样量出来的数再与模型的上下文窗口减去固定的 33,000 token 保留量（`compactionThresholdFor`）比较，所以同一份会话在小窗口模型下会压缩，在大窗口下不会；保留量如今只兜住两件量不到的事——即将生成的那条回复、以及尾部估算的误差。一个拿不出 33k 的窗口改为拿出自己的一半，因为非正的触发条件会被读成"永不压缩"。报告出去的两个数字（`tokensBefore` / `contextTokens`）仍是消息自己的估算，与事件和账本一贯的含义一致。

**先截参数，再清结果，只有还不够时才摘要。** `maybeCompact` 走三步：

1. `write` 和 `edit` 记录下来的参数——`ARG_TRIM_TOOLS`（根 `types.ts` 的政策常量，由 context 包的决策半消费）里仅有的两个——携带的正文就活在它们改过的那些文件里，所以一旦某次调用的结果上了分支，视图就只保留它们的前 200 个字符加一个 `... [truncated] ...` 标记。这一步不花钱、也不需要时钟，所以即使会话是热的它也照跑。
2. 一小时没有请求，意味着供应商已经丢掉了这个提示词的缓存，所以此后每个没人看过一眼的结果都在被全额计费；context 包 `clear.ts` 的决策半命名那些**可重新取得**的——`REFETCHABLE_TOOLS`，一次运行通过重新跑一遍就能产出的所有东西——**除了最新的五个**。这份清单说的是"哪些可以走"，不是"哪些必须留"：一份只写过一次的报告、或对话本身产出的任何其他答案，无论多旧都保留，因为再问一次也复现不出来。
3. 只有到这时才为一份摘要付费。

缓存是否已经没了，是从最新的 **assistant** 消息——最后一次供应商调用——量的，而不是从最新的 entry 量：用户刚敲的消息只有几秒大，关于被缓存了什么它什么也没说。如果截短后或清空后的视图已经在触发条件之下，那就到此为止、不发请求——这正是排序的意义所在，因为重写一段供应商已经读过的提示词的中间部分，比它省下的 token 更贵。

前两步是决定，并且被**记录成决定**：`ContextManager` 的阶梯构造 `trim_tool_call_arg` 和 `clear_tool_result` 行（命名它们所覆盖的内容），经 `prepare` 的回调交给 `SessionManager.adoptEntry` 落账，施加半（domain 的 `ledger.ts` 里那两个消息级函数）随即**就地**改窗口，读取时由投影用同一批函数施加它们，所以下一次请求、窗口、以及明天读这个文件的进程，看到的都是同一份会话，不必重新决策（决策半住 context 包、施加半与落账住 domain 的 session 包，[ADR-0037](adr/0037-context-split-from-session.md)、[ADR-0106](adr/0106-session-entries-back-into-domain.md)、[ADR-0107](adr/0107-running-window-is-the-context.md)）。它们命名的东西在文件里原封未动——这种格式从不重写一行——这正是让文件保持为完整记录、而会话只是它的一个视图的原因。

摘要**折叠每一个已完成的轮次**，但检查点不再只剩一段散文：模型写出的摘要之外，**用户原话、已加载技能的正文、最近读过的文件**按预算逐字装进同一份检查点（四块，见下），所以压缩之后模型仍看得到最初的要求、中途的约束与刚读过的内容；只有**正在飞的那一轮**——最新的 turn start 及其之后的一切——作为消息逐字存活。尾部仍然没有 token 预算，所以一个不断压缩的会话会不断扩展**同一份**检查点（模型在上一份的基础上精修，续传块由代码按标签合并）。切口就是那个最新的 turn start，在 `prepareCompaction` / `findCutPoint`（context 包 `compaction.ts`，ADR-0037）里，而遍历从最新的检查点之后开始。只有 turn start 能作为候选，因为供应商会拒绝一个其调用缺失的工具结果（[ADR-0100](adr/0100-compaction-reuses-the-request-prefix.md)）。

这次请求**不是另一只请求**：它就是这一轮本来要发的那只，原样复用前缀——窗口首条 system 消息、项目指示那条 user 消息、窗口里的消息，以及**同一份工具定义数组**——只在末尾追加一条摘要指令的 user 消息（[ADR-0100](adr/0100-compaction-reuses-the-request-prefix.md)、[ADR-0108](adr/0108-two-field-context-and-persisted-system-message.md)）。指令里带着结构化检查点的输出格式与边界（这条指令之前的那个用户请求是在飞的请求，不回答、不总结；扩展上一份摘要时用 update 变体），摘要专用的 system prompt 与「把对话序列化成一段文本」都已退场。于是前缀与普通请求逐字节相同，prompt 缓存照旧命中；请求经 `ContextManager` 构造收进的模型端口 `ModelPort` 发出（[ADR-0052](adr/0052-model-port-and-context-convergence.md)），用的是编排层从会话现行设置解析成值递入的那一行：它携带的 key、端点和窗口与对话发送时所用的一致；端口流式返回（[ADR-0053](adr/0053-model-port-the-only-road.md) 把「一次性」降为消费方的用法），摘要自己 `await stream.result()` 收干、`cacheRetention` 不传（省略即实现的缺省 `"short"`，与引擎请求一致）——传 `"none"` 会让前缀相同也不读缓存。它仍是唯一一次不经过循环的认证调用，所以 key 由调用方随请求点名（`apiKey` 进 options），而调用方不点名时实现回落到模型自己的 key——一个点名了端点却没点名凭据的请求会在 setup 阶段被拒绝，而这正是从前"某个会话的行一直都有 key，摘要却失败"的原因。响应的 `stopReason` 必须是干净的：`error` 和 `length` 都抛出，因为一份残缺的摘要会静默丢掉它声称代表的那段历史。写下来的是一条 `compaction` entry：`summary`（现在是最终检查点正文，含各块）、`firstKeptEntryId`、`tokensBefore`、摘要调用的 usage。提示词不在其中——它已经作为账本第一行存在，压缩只替换对话的中段（ADR-0108）。产不出摘要的压缩把会话原样留下，并被报告为 `compaction_failed` 而不是抛出：为它让这一轮失败，会用请求路径内部的一次崩溃去替换一个清楚的上下文溢出错误；`error` / `length` / abort / 妄图调用工具 / 空摘要，以及「检查点加保留段并没有变小」都在这一条出口上。

## 工作区与归档

侧栏不再是「当前项目的会话列表」：它现在是**这台机器登记了哪些工作区、每个工作区有哪些会话**，外加一块归档（[ADR-0114](adr/0114-workspace-registry-and-archive.md)）。工作区是 home JSON 里的一条**列表记录**，不是会话文件上的字段，也不是从行的 `cwd` 现算的分组。

**两份同形的登记文件。** `<agent home>/workspace.json`（活动）与 `<agent home>/archive.json`（归档）都是 home JSON 文件族的成员，经 `AgentRepository.read` / `write` 读写；infra 只负责 join home + temp+rename，形状、读时修补与成员变更住 domain 的 `WorkspaceManager`（`agent/workspace/manager.ts`）。一份登记是 `{ workspaceIds, workspaces }`：`workspaceIds` 是作者顺序索引，`workspaces` 以 id 键控到 `{ id, path, title, sessionIds, createdAt, updatedAt }`。标题取目录 basename，每份登记里同一路径至多一条；活动区允许空工作区（刚添加的目录必须可见），归档区在取消归档、删除名下最后一个会话与对账时去掉空掉的工作区。

**会话文件不因登记而改变。** `sessionIds` 只是引用：归档把一个 id 从活动登记搬到归档登记，取消归档搬回来；`.json` / `.jsonl` 一个字节都不动，所以归档的会话仍可按 id 打开、仍可继续。删除是唯一碰文件对的列表操作——文件删掉之后，`forgetSession` 把 id 从两份登记里摘掉。出生与 fork 只把新 id 记进对应目录的工作区（`rememberSession`）；出生失败把它摘掉。

**首次读取对账一次，之后登记是权威。** 每个 `WorkspaceManager` 第一次读登记时：收养盘上已有、两份登记都没提到的会话（按它快照的 `cwd` 放进活动工作区）；摘掉两份里已经不在盘上的 id；同一个 id 两份都有时以活动那份为准，归档里空掉的工作区退场。之后不再扫盘——这是升级（旧版本只有会话文件）与手工动过文件之后的修复，不是每次列表的常态。`updatedAt` 在成员变更、改名、归档 / 取消归档与每条消息落账（`touchSession`）时推进；它是工作区「最近动过」的唯一来源，行的「最近活动」仍是 `.jsonl` 的 mtime。

**打开软件是两步读取。** `GET /api/workspaces` 与 `GET /api/archive` 只交记录，不交行：登记是权威、行是现算的，两件事在协议上分开（[ADR-0027](adr/0027-rows-computed-not-stored.md)）。客户端冷启动时把两份 `sessionIds` 去重后一次 `POST /api/sessions/lookup` 要行；服务端只对名单里的 id 现算快照 + `mtimeOf`，顺序照名单，不在盘上的 id 安静跳过。通道 live 时行由 mux 的全局基线给（`/mux?scope=all`），登记仍然每次刷新——登记变化不在 mux 上推。侧栏的形状因此是「活动工作区列表（组标题按 本窗口遗留的 `directoryNames` → 登记的 `title` → 文件夹名 取值，空工作区也留）+ 底部可折叠的归档区」；组按名下最新的行排，一行都没有的工作区按自己的 `updatedAt` 排（`groupsOfWorkspaces`，`workspaceIds` 只在活动相同时当稳定兜底）。添加目录是 `POST /api/workspaces`（不再改 URL、不再重载页面），改目录名是 `PATCH /api/workspaces/:id`，归档 / 取消归档是两条 `POST /api/sessions/:id/...`。

## 谁拥有一个会话

会话应用层退场后（[ADR-0046](adr/0046-case-layer-retired.md)、[ADR-0047](adr/0047-subscriptions-into-agent.md)），本进程只剩一个编排层：它是唯一的一份，方法一律以会话 id 调用，controller 直接拼它；账本、工具表（`ToolManager`，[ADR-0011](adr/0011-tool-manager-instance-table.md)）与各设置簇的持有者由 `createSessionAgent()` 按注入的端口造、只被编排层消费（[ADR-0028](adr/0028-settings-ownership-per-manager.md)）；编排层对上层只暴露公开面（[ADR-0012](adr/0012-agent-facade.md)；模型行归 `ModelManager`，见*装配与设置*）；会话状态的那张表在编排层手里——每 id 一份 `SessionState`（两条队列、在飞运行），进程重启即从零重建（[ADR-0013](adr/0013-table-holds-live-half-only.md)）。它另外记两张按 owner 键控的表：一张按会话（`Map<sessionId, Map<SubscriptionOwner, …>>`，emit 点直查它分发）与一张全局（`Map<SubscriptionOwner, …>`，一个 `cwd` 的列表——每条订阅只收它，首部、行与整表重发都从这里扇出）；订阅的交付契约见 [ADR-0062](adr/0062-subscriptions-own-delivery-order.md)，`cwd` 过滤与 `baseline` 必填见 [ADR-0064](adr/0064-cwd-scoped-lists.md)。改变会话的并发保护不住在这里——闸住 infra 的 `agent-repository.ts`（[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)）：一张按会话文件对键控的持有计数表（键是 `.jsonl` 的规范文件键，锁的单位与它保护的 `.json` + `.jsonl` 重合），触碰文件对的端口方法各自原子，`remove` 是唯一跨 await 的持有者、闸罩它全程；撞上闸内的一次删除即以 `UnknownSessionError` 拒绝——读作「没有这个会话」。**闸不拼装任何东西**——袋由运行自己装配、空闲自散（[ADR-0013](adr/0013-table-holds-live-half-only.md)）。**订阅不拥有会话**：一条逻辑流是编排层订阅表里的一行（owner × 会话，owner 就是那条连接），它不占闸、也不让会话跑起来。所以一个会话可以在没人在看的情况下运行，而一个开着却闲置的窗口连一份状态都不必替它留着——它要的每一帧都来自一次读或一次运行。

读会话不算在内，而且**读不装配任何东西、也不留下任何东西**（[ADR-0013](adr/0013-table-holds-live-half-only.md)）：`SessionController.read()` 不占闸，直接调编排层的 `snapshotOf()`，后者现开一只袋、从两个文件重放、回答、丢掉——表里的成员资格既不增加也不减少。没有驱逐边，也没有哪次读取替谁收尾：袋的离开是它自己的事——运行自己的结束路径散袋、`abort` 末尾自己散、停驻在审批闸门上的袋拒绝散。**窗口打开一个会话也不走这条路**：打开与切换都是一次订阅，`open` 帧以一份基线作答（[ADR-0009](adr/0009-open-session-over-mux.md)），导航路径上没有一次读取；`read()` 是命令面的读一半，脚本与诊断用它。页面加载也没有例外：窗口停在欢迎态，第一次导航就是人的一次手势，所以这条路上没有"先问一下该开哪一个"。订阅也一样：`Agent.subscribe(owner, sessionId, 订阅)` 把记录挂进那张按会话、按 owner 键控的表，兴趣由「实现了哪几个可选方法」表达——窗口声明 `event` / `state` / `baseline` / `baselineFailed` / `gone` / `failure` 里它要的那几个，侧栏的行没有自己的订阅——增量在 emit 点就地折算成 `SessionRow` 推给全局通道（[ADR-0027](adr/0027-rows-computed-not-stored.md)），服务端不为行养任何内存。注册的**同一拍**就交付 baseline（在声明了 `baseline` 时）：活半同步交回袋里的在飞状态，冷半读盘后异步交回，恰好一次；冷读失败交 `baselineFailed`，此后这个订阅不再有交付。`gone` 只在会话被删除或进程收摊时到达，观看中的流以 `end` 作别。退订宽容且幂等，且只清「这个 owner 拿到的那一格」——迟到的退订不得替同 id 上后来的订阅清表。它不拼装、不持有任何东西，观看不占闸、也不让会话跑。

no-gap——先看到状态，再看到其后的每个变更，按发生顺序——不是两处各保证一半，而是**一条订阅契约**（[ADR-0062](adr/0062-subscriptions-own-delivery-order.md)）。`subscribe` 在 `Agent` 内部一体完成注册、活冷分岔与 baseline 交付——活半在返回之前的同一个同步块里 `snapshotNow` 并同步交回快照（`baseline(snapshot)` 也在这一拍，注册后、快照前没有任何 `await`、没有任何事件循环拍）；冷半读盘（`snapshotOf`）后异步交回**恰好一次**；冷读取失败交回原始 error，**恰好一次**，此后除 `gone` 的告别外不再有交付。于是旧写法里「注册之后必须在同一同步块内写 baseline」那条**约定**退场了：分岔在编排层内部完成，调用方只收结果——没有拿到"一半决策权"的写法，想违反都没有违反的写法。重发路径（已订阅流上的第二个 `open`、分支移动）不重新注册，走 `subscribe` 的内部重发：同一 `(owner, sessionId)` 的第二次订阅只再交一份 baseline；`branch_changed` 先交事件、再由编排层为每条相关订阅重发 baseline。

**顺序也是订阅契约的另一半**：每条订阅的 baseline 恰好一次，且**先于**该订阅的任何 `event` / `state` / `failure`。活半的 baseline 在 `subscribe` 返回前同步交付，此后的事件只能落在下一个事件循环拍；冷半读盘期间到达的交付按发生顺序扣在编排层的私有记录里，baseline 交付后按原序放。被扣住的是域事件 / 快照 / 失败，不是线上帧——连接对象（`WebSocketConnection`）不再有 backlog。

**缝在域值与帧的措辞之间**：编排层只交域值（快照、事件、行或原始 error），`frames.ts` 决定它们长什么样，`MuxController` 只决定挂到哪条流上；失败时「先 `refusal` 后 `end`」与 `baselineFailureText` 的文案仍归帧层。判据仍是分层那一条：离开 HTTP/WS 还成立的问题归编排层，所以读盘、顺序与幂等归它，帧文案留帧层。

```
一条常驻连接 ─┐ 订阅表（owner × 会话，不占闸）
一次请求      ─┼─ 经端口的写入 ─> 文件闸（infra 的 agent-repository.ts：按文件对键控的
运行在飞      ─┘                        持有计数 + closing；同步进出瞬时，remove 唯一跨 await）
                                 └ id -> SessionState（队列、在飞运行）(Agent)
                                 └ 一个 Agent 服务全部 id   (domain)
                                 └ 会话每次操作现读两个文件（ADR-0013）
```

（图里的两半写入方各归各的覆盖：闸罩「经端口的写入」，运行在飞的一轮由删除否决序的第一步——中止 + 等收尾——覆盖，两半相加恰好是全部写入方（[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)）。）

每个 id 一份所有权就是全部要点：**把所有权按连接而不是按会话来决策**，就意味着同一个会话上的两个标签页各自往同一对文件上跑、各自独立地追加，而没有一处能回答"这个会话现在是谁在跑"。（编排层本身已经是全进程一份，所以这条代价今天不再表现为两个 `Agent` 对象，而是表现为两条运行争一份会话——结论没变，形状变轻了。）文件闸是唯一数进闸的东西——经端口改变会话文件对的每个方法都经过它（在 infra 内部）——而订阅故意绕开它："谁在改变这个会话文件对"（闸回答的）与"这条连接要不要这个会话的内容"（订阅回答的）是两个永不互相换算的问题（[ADR-0001](adr/0001-transport-websocket-mux.md)；该论证里默认多客户端互不知情的那一半已由 [ADR-0022](adr/0022-drop-send-reference.md) 撤销，分离本身仍成立）。一个标签页落在哪个会话上由它记住的 id 决定，所以重载恢复的是它当时在看的那段对话，而不是服务器会默认到的那个。

一条逻辑流结束（客户端 `cancel`）只是停止转发：它**刻意不**中止——正在飞的运行继续跑、继续持久化，所以刷新页面、关掉标签页、或切换会话都不可能截断一份会话记录。观看不需要任何重绑：分发按 id 查那张按会话的订阅表，冷会话与活会话的订阅者拿的是同一张表的入口，观看中的会话开始运行的那一刻事件自然流入。`undefined`（一帧 `end`）只在一个时刻到达：会话被删除（或进程收摊）——"从来没在跑"与"看着的会话停了"都不是它的时刻。

出闸是即时的，但**仅此而已**：最后一个持有者离开只是把计数减到零、条目删除——没有收摊（reap），没有宽限，没有随之而来的任何生命周期机器。**"开着"这个概念不存在了**：袋随运行生灭——运行自己的结束路径散袋、`abort` 末尾自己散、停驻在审批闸门上的袋拒绝散——磁盘上的两个文件才是唯一事实。一个停在审批上的会话因此可以停驻任意久：袋就在表上，答案经审批端点到达后启动恢复运行，恢复运行的结束路径把袋还回去。中断不再关闭悬空调用（[ADR-0070](adr/0070-resume-run-start-and-live-approvals.md)）：它们留在账本里，尾部保持「可继续」（窗口现算，[ADR-0113](adr/0113-session-bag-is-the-chain.md)），由「继续」重新过闸门、或由下一条普通 prompt 整批补上结果（[ADR-0094](adr/0094-prompted-run-closes-dangling-calls.md)）；进程收摊走 `events.close()` → `Agent.closeAll()`，同样只停不弃——运行比发起它的请求活得久（202 语义），只有编排层的表知道谁在跑：

```
出闸     -> 计数减一、归零删条目，仅此而已（袋的去留与它无关）
停驻的袋 -> 自己留在表上；回答 -> 恢复运行 -> 它的结束路径散袋
中断/孤儿 -> 悬空调用留在账本（abort / closeAll 都只停不弃）；「继续」让它重新过闸门，普通 prompt 整批补上结果
删除     -> 否决式三步（ADR-0023）：中止在飞运行并等收尾（有界复查）
            -> 闸内 rm（先 .json 提交标记、后 .jsonl 流） -> 出表；202 应答先到
```

删除不再以「有人在用」为由失败——409 退场，删除的失败只剩真正的病态（文件已损、id 非法）。删除的串行化在文件闸的 `closing` 上（[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)）：删除在闸内立起它，rm 的 await 窗口里一切进闸尝试撞上它、以 `UnknownSessionError` 拒绝——读作「没有这个会话」，而不是等待后在文件消失之处打开。遗忘是安全的，因为磁盘上的两个文件才是持久副本。由此有三个后果：持久化不依赖传输层监听者，所以没人看的一轮也照样落盘；一个无视自己中止信号的工具会让它的会话常驻，所以 `bash` 遵守它，未来任何长跑工具也必须遵守；关闭会先结束每条连接（`MuxServer.close()` 让它们放弃订阅），正是这一点让 `Agent.closeAll()` 得以完成。

**谁限制写？** 一条常驻连接就是一个 `Writable`，而对端不读时"继续写"的官方后果是无界缓冲，直到进程被自己的内存压垮。所以写侧**必须有界**：`write()` 返回 `false` 之后停写，后续帧进一个有界队列（4 MiB / 10 秒），超限用 `1013`（"try again later"）关掉**整条连接**。这是隔离性付的账——一条连接卡住不会拖住 agent 循环，代价是恢复要靠客户端重连 + 逐条重放订阅 + 一份新基线。这个上限（10 秒）刻意低于客户端的读超时（15 秒），好让"通道卡住"以服务端的 close 收场，而不是等客户端把 watchdog 耗完。

**关停那件事也要说准。** 不是"一条泄漏的流就是一台关不掉的服务器"，而是：**只要有一条响应没结束，`server.close()` 的 `'close'` 回调就不发生**（`server.closeAllConnections()`——Node v18.2.0+——能收掉空闲的 keep-alive 连接，但收不掉已经 upgrade、不再是一条响应的那些 socket）。所以服务端自持 upgrade 后的每条 socket，关停时直接 `destroy()` 它们，这是让进程能干净退出的出口。

## 会话树

entry 自格式变更起就携带 `id` / `parentId`，所以一个会话的文件一直都是**一棵树**，而叶子（链尾）是对话当前所在之处（袋不另存这一格，`leafIdOf` 现算，[ADR-0112](adr/0112-leaf-is-the-chain-tail.md)）。有两样东西挂在这上面，窗口把两者都画出来：一个**分支**，是同一个文件里的另一条路径；一个**派生子会话（fork）**，是另一个文件。

### 分支

`SessionManager.branch(entryId)` 把 leaf 移到更早的一条 entry，于是下一次追加成为它的子节点，而原来在那里的 entry 就不再处于活跃链上。什么都不被重写、删除或复制。`Agent.branchTo(entryId, descend)` 是窗口移动的**唯一**方式：当它选择对话**已经有的**另一条走法时，它落在 `entryId` 最新的 tip 上——这正是切换分支的含义；当它回退去写一条新的时，它落在这条 entry 本身。它在一次运行正在飞时拒绝执行，因为循环会往 leaf 上追加：在它下面做一次移动，会把那一轮剩下的部分归到该轮并未在回答的一条分支下。

让这棵树可导航的是 `SessionManager.getBranchGraph()`（`session/branch.ts` 的 `branchGraphOf`，[ADR-0106](adr/0106-session-entries-back-into-domain.md)）：一条对话从它**以多于一种方式继续过**的消息，每种继续方式一个选项。它要整份文件，所以**不缓存、不在袋上留第二份、也不进快照**：每次调用现读一遍 `readEntries` 再纯算，只有 `GET /api/sessions/{id}/branch-graph`（`Agent.getBranchGraph`）在窗口点开分支页时问它一次（[ADR-0112](adr/0112-leaf-is-the-chain-tail.md)、[ADR-0113](adr/0113-session-bag-is-the-chain.md)）。一个子节点只在**有一条消息能通过它抵达**时才算数。`compaction`、`clear_tool_result`、`trim_tool_call_arg`、`leaf`、`usage`、`instruction` entry 是状态，而不是对话可以被恢复到的位置，所以一条位于消息之前的状态 entry 会被**穿过去**，而不是被当作一个空选项提供出来——回退、切换模型、再问一次是**一条**继续，不是两条。每个选项用它下方最早的那条消息来打标签，这正是让窗口能说出"它**没有**展示的那个选项通向哪里"的东西。

**报告的是整份日志，不是活跃链。** 一次走遍文件里的每一条 entry，把每一处分叉都报出来，只有 `options[].current` 是与链相关的（哪一条选项是 leaf 现在走的那条）。这是树的**归属**问题：树是这段对话的形状，不是 leaf 当前位置的形状。只报链上的分叉时，回退到第一条之后，它下面的岔就从图上消失了——同一个会话，同一个文件，位置一动就少一半树，而"我能回到哪里去"正是这张图唯一要回答的问题。每个分支点因此还带一个 `anchor`：窗口按 entry 摆卡片（线上的一句 user 消息，或更早某个分叉点已经画出来的那条走法），`anchor` 就是这个点上方最近的那张卡。点本身不一定在线上，`anchor` 一定是它的祖先——所以按文件序折进来的窗口，永远在摆一个点之前就摆好了它要挂上去的那张卡。

**选择是会话的，不是分支的。** 两文件格式之前，工具与审批配置随分支走——`branchTo` 移动 leaf 后重放目标分支的 `tool_config` entry。快照化之后这套重放不存在了：`activeTools` 与 `approval` 是会话 `.json` 里的当前值，与模型、标题同属「会话是什么」的那一半，移 leaf 改不了它们，`branchTo` 因此不再发 `config_changed`（[ADR-0008](adr/0008-session-two-file-format.md)）。要改选择，走的仍是与分支无关的那两个命令。

**只有 entry id 在传。** `BranchOption` 携带子节点的 id 和一个标签——**从不**携带那个选择所通向的 tip。一条分支在它的 tip 上生长，所以一个被记住的 tip 在那条分支被继续的那一刻就成了过期指针，而一个持有它的窗口会回退到对话早已离开的地方；服务器在做选择时从 id 往下走。图不在快照里（[ADR-0113](adr/0113-session-bag-is-the-chain.md)）：它是 `GET /api/sessions/{id}/branch-graph` 单独交的一份，所以一个无视它的客户端画的仍然只是它一直在画的那一条链。

在 HTTP 上，一次移动是 `POST /api/sessions/{id}/branch`，带 `{ entryId, descend? }`，用会话的新状态作答。一棵变了的树不只是发问客户端的私事，所以 `Agent` 在事件上发出 `branch_changed`，而每条订阅用一帧新的 `baseline` 来回应它——重发由编排层自己完成（先发事件、再发 baseline；已经欠着一份 baseline 时不再要第二份），controller 只是把每条帧挂到它那条流上。有两样东西发出它，而它们是同一件事从两侧看：一个移动了的 leaf（一个窗口选了另一条走法——否则显示旧链的第二个标签页会把它的下一条 prompt 发往一条它并未在展示的分支），以及在一条**已有继续**的消息**之后**追加（回退再问一次就是这样把那条消息变成一个分支点的）。没有第二种情况，窗口会一直留着它从旧快照读到的分支点，而它刚写下的那条走法的切换器要等到重载才出现。

leaf 自己也在文件里。一次**真的移动了位置**的移动——`SessionManager.branch`，也就是 `Agent.branchTo` 落到会话服务的那个动作——写出一条 `leaf` 状态行：`leafId` 字段记对话**去了哪里**（一个行 id，或 null 意为"第一条行之前"），而行自己以移动前那个 leaf 为父节点追加、且这次追加**不推进** leafId——树的位置记"这次追加发生在哪"，`leafId` 字段记"对话去了哪"，两个事实各占一个字段。移动到当前所在之处不写（`recordSelection` 同款守卫），所以连续的空移动不增长文件；普通的追加推着 leaf 走，不需要记录——文件最后一条行就是位置。重放（domain 的 `recordedLeafOf`，[ADR-0106](adr/0106-session-entries-back-into-domain.md)）按文件序：`leaf` 行把 leafId 设成它记录的位置，其余每种行把 leafId 设成自己——后写的是最后的话，一条旧记录像一条旧的 `compaction` 一样自然过期；记录的目标不在文件里时（只有手改的文件能造出来）回落到行自己的树位置。`leaf` 记录的加入不需要换版本号——kind 集合本来就是开放的，这个构建不认识的 kind 原样带过；换版本号的是文件的**代**，上一次换它的是两文件格式（[ADR-0008](adr/0008-session-two-file-format.md)）。

没有 `leaf` 记录的文件**不补写**：读路径不得为补一条记录而开始写（"Reading a session must not be an event in it"），第一条 `leaf` entry 由第一次真的移动写出；在那之前，文件按最后一条 entry 读，行为与从来逐字节相同。而这份记录让一次移动第一次活过了进程退出：袋散去之后，下一个读取方——冷读的快照、重开的进程——从文件记录的位置恢复，而不是从最后被写下的那条分支。

### 派生子会话（fork）

一个 **fork** 是同一条链变成第二个文件：

```
SessionManager.forkFrom(sourceId, entryId)   # 按源 id 写出一个持有该分支的新文件，返回新 id
```

`forkFrom` 是唯一的静态方法：它按源**id**读源的两个文件开始（[ADR-0110](adr/0110-session-address-belongs-to-the-implementation.md)：新文件叫什么、落在哪，由实现按新 id 决定），而不是一个活的管理器，这正是让一个并未在运行的会话也能被 fork 的原因。链的挑选与复制分成两半（[ADR-0106](adr/0106-session-entries-back-into-domain.md)）：链由本方法从源行里挑出（`readSnapshot` + `readEntries` + `chainOf`——树是 domain 的词汇），端口的 `createSessionPair` 只负责把给定的一批行写成新的一对；它把**包含** `entryId` 的那条分支写进新 `.jsonl`（`entryId` 为 null 时是整份日志），被复制的那段前缀保持它**原本的** entry id，因为那些就是父级已经写下的 id：这正是让一个 fork 能追溯回它所来自的那些 entry 的东西。然后写出新 `.json`：新 id、目标 `cwd`，title、model 与 thinkingLevel、mode 随拷（`resumable` 不再复制——它已经不在快照里，[ADR-0113](adr/0113-session-bag-is-the-chain.md)）。快照不带任何出身字段：fork 出来的会话与普通会话没有任何区别。什么都不被重写，源只被读取，而它自己的 leaf 不会因为一次 fork 而移动。未知的 `entryId` 沿 `chainOf` 的既有回落（落到最后一条行）而不是报错——这与 `getBranchTip` / `branch` / `getHistoryPage` 的 `Entry <id> not found` 是两套口径，统一要等一次刻意的行为变更（ADR-0106「尚未决定」）。

分叉由 `Agent.forkFrom` 直接完成，controller 只把新 id 答回去——一条分支比请求它的那个请求活得更久，但不需要一个门面替它保存。在 HTTP 上它是 `POST /api/sessions/{id}/forks`，用新 id 作答；调用方随后订阅那个 id，走的是其他每个会话都走的同一条 `open` 帧。`SessionSnapshot` 携带的是活跃链的一页**行**（每条消息带着自己那一行的 `id`；位置是链尾，由 `entries` 的尾指出）与 `history` 游标，**不带分支图**（图走 `GET /api/sessions/{id}/branch-graph`，[ADR-0113](adr/0113-session-bag-is-the-chain.md)），所以一份会话可以就一条它并未看着被写下的消息提供"从这里 fork"。

fork 出来的会话在列表里与普通会话没有任何区别——没有出身字段、没有父子解析，每个会话都是平铺的一行，用自己的存储标题。被复制的条目保留源写入的 id 与 parent 链接（那是账本树内部的行链接），但这只是让 fork 之后的分支导航照常工作，不构成会话层面的任何关系。

## 委派（第一版不做）

`SubAgent` / `SubAgentControl` 曾经是一对**装配出来的**工具：不进进程目录，而是作为 `entry.localTools` 记在登记处条目上，解析工具时与目录合成一个视图（`registryView`）——因为一个子级需要父级的模型、thinking level 与会话文件，而这些东西只有那次打开刚刚解析出来。

第一版把整条链删掉了：工具本身、`localTools` 字段、`registryView`、`subagents: false` 选项，以及它的冒烟用例。现在每个会话跑的就是进程那张表里的那一个实例，"会话自有的工具"这个概念不存在。`usage` 这种「没有消息可搭的花销」仍然可读（见*会话文件*），只是不再有人写它。

## API

命令面全是 JSON 请求与响应；**会话事件不是其中任何一个**——它们是一条常驻 WebSocket 上的帧。`createRoutes()` 就是整张 REST 表，而 `Router` 是唯一读 URL 的东西。mux 的上行帧（`open` / `cancel`）**不走 URL**，所以这张表与它们互不覆盖：表里每一条都是任何人能用 `curl` 发的请求，而帧是窗口说它要订阅什么的方式。

| 方法 | 路径 | 请求体 | 回答 |
|---|---|---|---|
| `GET` | `/api/health` | — | `{ ok, cwd }` |
| `GET` | `/api/models` | — | `{ models: ModelOption[] }` |
| `PUT` | `/api/models` | `{ models: ModelInput[] }` | `{ models: ModelOption[] }` |
| `GET` | `/api/settings` | — | `{ settings: SettingsSnapshot }` |
| `PATCH` | `/api/settings` | `{ patch: { approval?, tools?, modes?, bash? } }` | `{ settings }` —— 目录**默认值**，在任何会话存在之前读取；按会话的审批变更发往 `PATCH /api/sessions/{id}`；`modes` 整表替换（ADR-0004）。外观与目录视图不在补丁里：它们随 ADR-0029 归客户端自己的存储 |
| `GET` | `/api/directories` | `?cwd=<dir>` | `{ directories: SessionGroup[] }`——每组的 `sessions` 是 `SessionRow[]`（含 `modifyTime` / `phase`）；只含 `cwd` 那个目录（至多一组），客户端不该、也不必再过滤。`cwd` 缺席时用服务器自己的目录 |
| `GET` | `/api/sessions` | `?cwd=<dir>` | `{ sessions: SessionRow[] }`——按目录的列表端点，为脚本与诊断作答；与 `/api/directories` 同一个 `cwd` 契约 |
| `POST` | `/api/sessions/lookup` | `{ sessionIds: string[] }` | `{ sessions: SessionRow[] }`——按名单现算行，顺序照名单，不在盘上的 id 安静跳过；工作区登记里的 id 一次要回（[ADR-0114](adr/0114-workspace-registry-and-archive.md)） |
| `POST` | `/api/sessions` | `{ text?, images?, cwd?, mode?, model?, thinkingLevel? }`——`text` 与 `images` 至少一个非空（ADR-0067） | `201 { sessionId }`——带 `cwd` 时会话落在那个目录，缺席时是服务器目录；行随通道的 `session_row` 帧到达 |
| `GET` | `/api/workspaces` | — | `{ workspaceIds, workspaces }`——活动工作区登记（对账后的成员）；侧栏的第一份读取（[ADR-0114](adr/0114-workspace-registry-and-archive.md)） |
| `GET` | `/api/archive` | — | `{ workspaceIds, workspaces }`——归档登记，形状同活动那份；`sessionIds` 里是归档会话 |
| `POST` | `/api/workspaces` | `{ path }` | `201 { workspace }`——把一个已存在的目录加进列表；不铸会话、不建目录；目录缺席或不是目录 `400` |
| `PATCH` | `/api/workspaces/{id}` | `{ title }` | `{ workspace }`——改显示名，活动与归档里同 id 的条目一起改；未知 id `404`，空标题 `400` |
| `POST` | `/api/sessions/{id}/archive` | — | `{ archived: true }`——把 id 从活动列表搬进归档列表；会话文件不动；未知会话 `404`，重复归档是幂等的 |
| `POST` | `/api/sessions/{id}/unarchive` | — | `{ archived: false }`——搬回活动列表的同 id 工作区；未知会话 `404`，不在归档里的会话是 no-op |
| `GET` | `/api/sessions/{id}/history` | `?before=<entryId>&limit=<n>` | `SessionHistory` → `{ entries, hasMore }`——沿游标所在链往链根方向的一页**行**（旧→新，按行分页；system 消息行不进页）；更早的页由客户端按原始历史折成消息（[ADR-0113](adr/0113-session-bag-is-the-chain.md)） |
| `GET` | `/api/sessions/{id}/branch-graph` | — | `{ branchGraph }`——主链上的 user 消息与离开它们的每条路。**不随快照下发**：它要整份日志，只有点开分支页的客户端才付这一遍读（[ADR-0112](adr/0112-leaf-is-the-chain-tail.md)、[ADR-0113](adr/0113-session-bag-is-the-chain.md)）；未知 id `404` |
| `POST` | `/api/sessions/{id}/messages` | `{ text?, images?, behavior?, model?, thinkingLevel? }`——`text` 与 `images` 至少一个非空 | `202 { accepted }` |
| `POST` | `/api/sessions/{id}/abort` | — | `{ stopped }`——只停不弃：账本里没有结果的调用原样留下，下一次「继续」让它们重新过闸门，普通 prompt 则整批补上结果（[ADR-0070](adr/0070-resume-run-start-and-live-approvals.md)、[ADR-0094](adr/0094-prompted-run-closes-dangling-calls.md)） |
| `POST` | `/api/sessions/{id}/resume` | — | `202 { accepted }`——不写用户消息，用账本重放出的上下文接着跑；未知 `404`，没有可继续的尾巴、运行在飞或正等审批 `409`（[ADR-0070](adr/0070-resume-run-start-and-live-approvals.md)） |
| `PATCH` | `/api/sessions/{id}` | `{ patch: ConfigPatch }` | `{ session }` |
| `PUT` | `/api/sessions/{id}/tools` | `{ names: string[] }` | `{ session }` |
| `POST` | `/api/sessions/{id}/approvals` | `{ answers: ApprovalAnswer[] }`——必须覆盖此刻全部待审批，`ApprovalAnswer` 是 `{ toolCallId, approved, reason? }` | `{ answers: { toolCallId, approved }[] }`——批是端点单位：一次模型响应留下的多个悬空调用由同一次恢复遍关闭 |
| `POST` | `/api/sessions/{id}/forks` | `{ entryId: string \| null }` | `201 { sessionId }`——行随通道到达，列表不随应答走 |
| `DELETE` | `/api/sessions/{id}` | — | `202 { removed: true }`——否决式删除（[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)）：存在性校验同步通过后应答先到，中止与收尾在后台跑完；无所指的 id 是 404，第二次删除也是 404 |
| `POST` | `/api/sessions/{id}/branch` | `{ entryId: string, descend?: boolean }` | `{ session }` |

这里没有一行是会话事件的端点——唯一的流式通道是 `/mux`（不在 `/api` 之下，因为它不是一个 REST 资源）；`abort` 也留在 REST 上，不帧化。列表有两种读取：按目录的（`GET /api/sessions?cwd=` / `GET /api/directories?cwd=`，以及 `/mux?cwd=` 的首部与行增量）仍由一个**客户端事实**收窄，三处用同一个过滤；工作区视图是整台机器的（`GET /api/workspaces` / `GET /api/archive` 加 `/mux?scope=all`），先读登记、再按 id 要行，登记是权威、行是现算（[ADR-0114](adr/0114-workspace-registry-and-archive.md)）。**无人在看时一个会话的行也照样更新**（它由事件折算的增量喂，不由某条恰好开着的流喂）；通道不可用时，客户端用 `POST /api/sessions/lookup` 按登记里的 id 要行，与基线给出同一张表。目录的搁置与取回仍是客户端自己的视图决定（[ADR-0029](adr/0029-ui-settings-move-to-client.md)）。

`ModelOption` 是用户导入的一行、**去掉密钥**——`hasApiKey` 说明是否存了一个，而密钥从不离开服务器。`PUT /api/models` 替换整份清单，因为设置面板编辑的是一份清单，而一份被半途施加的清单是没人能推理的状态；一行不带 `apiKey` 送来时，保留存在它名下的那个，这正是让面板能够往返一行"它从未被展示过密钥"的数据的原因。名字是一行的**身份**——会话记录它、配置补丁命名它——所以重复会被 `400` 拒绝（`The name "X" is already in use`），而不是在用户背后把它改成唯一的：一个加了后缀的名字会改变**每一条**命名它的会话记录的含义，而显示这次冲突的那个面板才是修复该发生的地方。变更能抵达活会话而不必重新打开它们，因为编排层每次请求都经 `ModelManager.getModelConfigList()` 现读存储而不是复制一行、并每次都从活行重新推导自己的模型——所以端点、窗口和 wire id 都随密钥一起移动。

`GET /api/directories` 扫描 agent home 的会话目录，但只返回客户端指名的那个 `cwd`（缺席时是服务器自己的目录）；会话属于哪个项目由它自己快照里的 `cwd` 回答，而不是它碰巧坐落的文件夹。`PATCH /api/settings` 刻意比 `PATCH /api/sessions/{id}` 更窄：主题、字号、审批集合、全局默认工具集在任何会话存在之前就要读，所以它们不能住在某一个会话上。

窗口从不读一份会话快照：打开会话就是一次 `open` 帧，基线是那个问题的全部答案（[ADR-0009](adr/0009-open-session-over-mux.md)），所以没有"读一份会话快照"的 REST 端点——脚本与诊断要列表就读 `GET /api/sessions`（行上带 `phase`），要历史就读历史页，要整份快照就走同一条 mux。**没有"该落在哪一个"这个端点**：`--session` 钉住（连同 `MY_AGENT_SESSION`）与 `GET /api/sessions/current` 一起退场——没有 CLI，也就没有钉住——所以窗口永远停在欢迎态（输入框随之隐藏），历史归侧边栏，第一次导航是人的一次手势：点一行、新建一个、或者发出第一条消息。服务器不记"最后创建的会话"，也没有任何东西会为了填一个落点而造一个会话；照着猜的客户端只会静默显示与服务器正在服务的**不同**的对话。

路径参数在控制器看到它们之前按段做百分号解码，所以一个不透明的 id——工具调用 id 可能含冒号——能安然走完这段路而不会被二次编码。失败是 JSON——`{ error }`——配上说明发生了什么的 status：`404` 表示 id 不是会话，`400` 表示请求体不是 JSON、字段类型不对、同一 `toolCallId` 重复、或答案没有覆盖此刻全部待审批，`409` 表示会话拒绝的一次变更（未知工具名、没有任何行提供的模型），或一个不是待回答审批的 `toolCallId`——会话存在、请求合法，但此刻收不下这个答案，`405` 带 `Allow` 表示该路径在另一个动词下存在。审批端点在收下答案之前先做只读检查，所以一次被 409 拒掉的请求不给任何会话留下痕迹，也不会在流上生成任何帧；一批答案必须一次来齐，否则漏掉的那些会被恢复遍当作孤儿关闭。

## wire

服务器推给客户端的一切都住 domain 的 `wire.ts`（[ADR-0046](adr/0046-case-layer-retired.md)；曾住 case 的 `protocol.ts`，[ADR-0033](adr/0033-per-package-types.md)）——客户端与触发面都直接 import 它，信封因此只需要一个主人——分三层：一份 `ServerMessage`（一条逻辑流的内容）、一层 `StreamFrame` / `ConnectionFrame`（一条逻辑流或整条连接的帧），以及最外面的信封 `ServerFrame`。一条 WebSocket 消息就是一个信封，套着一帧；用哪个键载 id，就把两种帧分开了：

```ts
type ServerFrame =
  | ({ streamId: string } & StreamFrame)      // 一条逻辑流，streamId 就是会话 id
  | ({ streamId: null }   & ConnectionFrame)  // 连接自己的载荷
```

于是"把连接级载荷塞进某条会话的流"和反过来都成了**不可表示**的状态，而不只是"不推荐"。信封刻意在 `ServerMessage` 之外、而不是塞进它每个成员的字段里：好几个调用方构造协议消息时背后根本没有流（一次 REST 读取、一次 fork），内联 id 会逼它们去发明一个。

服务器侧把帧送上线的路径只有两个对象（外加连接本身），与本节的线上三层不是一回事：`MuxController` 决定**把哪些域值挂到哪条流上**（四个动词，连接就是 `WebSocketConnection`），`WebSocketConnection` 把帧编码一次、写进那条连接的有界队列，并在写不进去时按预算关掉整条连接；`frames.ts` 只回答"同一件事在线上长什么样"。帧的**顺序**不在这里维护：baseline 先于其后的任何交付是订阅契约（编排层扣住域事件 / 快照 / 行，交付后按序放），controller 只按回调的先后发。理由与取舍见 [ADR-0061](adr/0061-ws-controller-restored.md)、[ADR-0062](adr/0062-subscriptions-own-delivery-order.md)。

一条逻辑流有三种形状（`StreamFrame`），用字段名而不是判别式区分：`item` 装一条 `ServerMessage`，`end: true` 说这条流结束了，`error` 说这条流上出了事。`end` **不带原因**：该分的是"这条逻辑流上有没有过 `baseline`"，不是"服务端为什么结束它"。`error` 也**不是**终帧——流还开着，客户端接下来怎么做取决于它有没有见过 `baseline`。

```ts
type ServerMessage =
  | { type: "baseline"; session: SessionSnapshot }   // 这条逻辑流的起点：每次 open 一份，重复 open 再送一份
  | { type: "event"; event: AgentSessionEvent }
  | { type: "entry"; entryId: string; messageTimestamp?: number }   // entry_appended 背后的那条消息，供 "fork from here" 使用
  | { type: "status"; usage: UsageTotals; phase: SessionPhase; queued: QueuedPrompt[]; retryAttempt: number; pendingApprovals: PendingApproval[] }   // 每次全量，空数组也带
  | { type: "error"; message: string };
```

`baseline` 是一次订阅的**全部起点**：`open` 之后的第一帧就是它。这条保证整体落在订阅契约里（[ADR-0062](adr/0062-subscriptions-own-delivery-order.md)）：`Agent.subscribe(owner, sessionId, sub)` 在返回前的同一个同步块里完成注册、活冷分岔与 baseline 交付（活半同步交快照，冷半读盘后异步恰好一次，见*谁拥有一个会话*）；冷半读盘期间到达的域事件 / 快照 / 失败按序扣在编排层的私有记录里，baseline 之后按原序放——连接层不再有 backlog。所以"基线与增量之间没有缺口"是构造出来的、不是论证出来的。重开一条逻辑流拿到的是一份**新的** `baseline`（替换，不是追加），恢复因此收敛到"现在长什么样"，而不是"我错过了哪几帧"。**`open` 是幂等的**（[ADR-0009](adr/0009-open-session-over-mux.md) 决定 1）：重复订阅不被拒绝，而是再送一份基线，所以"send 还持有引用时切走又切回"这种不产生新订阅的落点，拿到的也是当下的快照——正在跑的会话那份带 `partial`。因此一条逻辑流上的 `baseline` **不止一份**（分支移动的重发同样如此），"第一帧"是事实，"只有一份"不是；窗口按基线到达时自己的点击序号（`openSeries`）决定画不画，迟到的整帧丢弃。

**快照以行交付，不以消息交付**（[ADR-0113](adr/0113-session-bag-is-the-chain.md)）：`SessionSnapshot.entries` 是活跃链上的一页**行**（根 → 链尾；打开会话那一帧只取链尾 `SESSION_BASELINE_TAIL_LIMIT` 行），`history: { hasMore, oldestEntryId }` 说明这一页之外还有没有、以及游标——**本页首行的 id**。投影是读者的事：窗口用 `sessionViewOf(entries, usage)` 折一次得到 `messages`，之后只按 `message_end` 追加；往前翻的页由 `GET /api/sessions/{id}/history` 交更多行，客户端用 `rawMessagesOf` 按原始历史折（不施加切口 / 截短 / 清空）。所以「一页」的单位是行，状态行也占名额——同样 50 行能看到的对话比 50 条消息少，这是这个形状的既定代价。

连接级的那条道（`ConnectionFrame`）也是 `item` / `error` 两种形状，但 `item` 装的是 `ConnectionItem`——**不属于任何会话**的载荷：
```ts
type ConnectionItem =
  | { type: "heartbeat"; everyMs: number }         // 服务端每隔多久发一次，客户端据此校准自己的读超时
  | { type: "sessions"; sessions: SessionRow[] }   // 这个 cwd 的每一行，每连接一次，替换而非追加
  | { type: "session_row"; session: SessionRow };  // 一行变了，整行替换（行小，幂等胜过差量）
```

`heartbeat` 是**应用层**的判活：浏览器一侧根本看不到协议层的 Pong，所以它必须有一个有人读的信号，那正是它能喂给读超时 watchdog 的东西。协议层的 Ping/Pong 另有一份职责，它判的是**客户端**死没死（2 秒一次、容忍两次未回应，第三次 `terminate()`）——两个计时器回答两个不同的问题，刻意不让一个成为另一个的函数。

上行帧 `ClientFrame` 有两个成员，且**没有信封**——帧本身就是协议：

```ts
type ClientFrame =
  | { type: "open"; sessionId: string; window?: unknown }
  | { type: "cancel"; sessionId: string };
```

`open` 订阅一条会话，**重复也照发**（见上：答案是再一份基线）——`cancel` 取消订阅（关一条逻辑流，同 DSH 的 `cancel`；**中止运行只叫 `abort`、只在 REST 上**，两个词不混用）。两条都是**连接上的状态**，不是会话上的：同一会话在一条连接上至多一条逻辑流，所以会话 id 就是全部地址，没有单独的订阅句柄要同步。抵达一条未知 `type` 的上行帧会被丢弃并记一行日志，而不是关掉连接。曾经的第三种话——`wait` / `unwait`（send 引用的服务端信号）——已由 [ADR-0022](adr/0022-drop-send-reference.md) 撤销：单用户产品里删除不需要守卫替用户裁决，删除语义是「最后一个动作赢」（残留的那几道守卫随后也被 [ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md) 的否决式取代——守卫变成动作）。

一个会话 id 可以被多于一条连接订阅，并被任意多个请求读取。编排层为它运行**一个** agent 循环，并把它的事件转发给每一条订阅它的逻辑流，所以 `event` 和 `status` 是**按订阅者**的，尽管它们背后的会话是共享的。这条流是单向的：命令从不是它上面的一帧。扩展任一侧的规则：如果浏览器需要知道某件事，它进一条消息或一个端点；如果只有服务器端需要，它就留在 domain。本构建注册的工具名清单是**进程级事实**而不是会话状态，所以不在快照的合同里（[ADR-0020](adr/0020-tool-names-endpoint.md)）：`GET /api/tools` 作答它，窗口启动时取一次。

`models`、`sessions`、`directories`、`settings` 从前是这条流上的帧；它们现在是端点，因为一个无法订阅任何会话的页面仍然需要填充它的侧边栏、设置面板和窗口 chrome。连接级载荷里唯一替代了旧行为的是 `sessions` / `session_row`：一个窗口的行表由投影喂，不再由它恰好在看的那条流喂——**没人在看时一个会话的行也照样更新**。

审批与阶段住在 `status` 里，是**状态**而不是事件。服务端每次发布状态都带完整名单（`pendingApprovals`，空数组也带）与 `phase`，也都是同一帧里的整体判断；窗口收到时整份替换并只对账卡片——新出现的建卡并标等待，从名单里消失的只摘掉等待标志。没有按观看的差量：编排层的订阅记录只回答「这条订阅还没看到什么」（baseline 之前的扣留缓冲），不保存「这条观看已经告诉过窗口什么」的影子审批表，`frames.ts` 里也没有 `approvalDiff` 一族。理由有两个：窗口没有账本，分不清「正在等审批」与「一条被截断的旧分支」，让它推导只会把服务端已有的规则复制到没有事实的一侧；而差量在「最后一个审批被答完」时只剩「消失」，没有一条可用于通知的变化。结果仍由那次关闭自己的执行事件说——grant 是恢复运行重发调用的真实执行，deny 是恢复遍或批量拒绝写下的合成结果，两者的 `tool_execution_end` 都会流到每一个订阅者。答案无处持久化，因为结果自有其落点；状态帧只负责说「现在还有没有人在等」。**「可继续」不在这一帧里**（[ADR-0113](adr/0113-session-bag-is-the-chain.md)）：服务端只交账本的行，窗口从自己那份 `messages` 用 `resumableOf` 现算，并叠加「不在流式」「没有审批卡片」两个条件。

## 请求流程

```
窗口输入框
  -> POST /api/sessions/{id}/messages          一次 fetch，回答 202
  -> trigger/http/routing.ts                   路由表匹配 method + path
  -> trigger/controllers/sessions.ts           控制器：认领、调用、应答
  -> trigger/mux.ts                            MuxServer.handle：解析一帧，把参数交给 controller
  -> trigger/controllers/mux.ts                MuxController：帧 → Agent 动词（连接只带 socket；顺序归订阅契约）
  -> domain/agent/agent.ts                     Agent.prompt → startRun → runLoop：流、工具调用、审批与执行
  -> ModelPort（domain/agent/model-port.ts 声明）modelPort.request(model, context, options)：事件流逐个泵出；实现住 infra 的 llm/——anthropic-messages 一条 wire，把 Context（含工具声明）拼成请求体（ADR-0053）
  -> domain/agent/tool/*                       经 ToolManager 取实例，在服务器文件系统上执行
  -> domain/agent/agent.ts                     批之后按需加载 cwd 之下的项目指示：目录链归 Agent.loadNestedInstructions、逐份问 InstructionsManager.instructionAt，写成账本行、发 instruction_loaded（ADR-0101）
  -> domain/agent/agent.ts                     追加每条消息和每个工具结果（appendMessageEntry 是写入口）
  -> trigger/controllers/mux.ts + mux.ts        MuxController：订阅与帧的措辞；baseline 与扣住的域值由编排层按序交付；WebSocketConnection 编码、排队、写出
  -> web/client.ts, web/state.ts               按 streamId 分道，解析、折叠，交给渲染器
  -> web/render/*                              增量更新 DOM
```

## 桌面外壳

`packages/desktop` 是字面意义上的外壳。`main.cjs` 启动 `npm run start` 所启动的同一个服务器——`@my-agent/app` 的 `start()`（原 `bootServer`，随 server 包与 CLI 的退役改名），端口用 `0` 好让操作系统分配一个空闲的——并让一个 `BrowserWindow` 指向它返回的 URL。API、会话模型、客户端都不会因为身处窗口而不是标签页而有任何改变。

| 关注点 | 决定 | 理由 |
|---|---|---|
| 后端 | 进程内导入，不 spawn | 只有一条生命周期要管，而 `close()` 就是 dev 薄脚本 `serve.ts` 的信号处理器所调用的同一个调用 |
| 端口 | `0`，由系统分配 | 第二次启动永远不会和第一次撞上，也不必预留任何号码 |
| 传输 | 朴素的 `http://127.0.0.1:<port>` | 服务器本来就既服务客户端、又在 shell 兜底之前校验 API 路由 |
| 标题栏 | Windows 上 `titleBarStyle: "hidden"` + `titleBarOverlay`，macOS 上 `hiddenInset` | 页面自己画 header，所以它能把自己的调色板带进标题栏；Linux 保留自己的边框 |
| 主题 | 页面跟随 `nativeTheme`，通过 `preload.cjs` 同步读取 | 只有一个主题来源，所以标题栏和页面不可能不一致 |
| 桥 | `contextBridge` 暴露原生主题和四条窗口命令 | 渲染进程不需要文件系统、不需要 shell、也不需要 IPC 透传 |
| 失败面 | `observability.cjs` 监听 `child-process-gone` / `render-process-gone` / `uncaughtException` / `unhandledRejection`，启动带一个 20 s 的看门狗；报告先写一行日志，再画一张 `data:` 说明页，原生对话框只在页面画不出来时兜底 | 子进程成批死亡（GPU、network）过去是靠人肉翻日志才看清的，而"什么都没发生"正是 10/13 那次的样子；`data:` 页由外壳自己画、不经过那个没起来的服务器，而**渲染进程死后换上的新渲染进程照样能画它**（本机 `forcefullyCrashRenderer()` 实测），所以它排在原生对话框前面——`showErrorBox` 会阻塞到有人点掉它 |
| 外壳诊断的语言 | **英文**（`desktop: …`），与 `shutdown.cjs` 及 `main.cjs` 既有的行一致；说明页与原生对话框里的文案是中文 | AGENTS.md 把诊断日志划给中文，而外壳从第一行起就是这条规则的例外；新模块跟着邻居比一半中文一半英文更小。用户看得到的字符串仍按窗口文案走中文 |
| 看门狗 | 启动有预算（挂起也会被报告），重试/换端口的**策略**没有 | 失败必须可见是这张表的事；等多久、重试几次是另一个决定，没有它就只是永远没有窗口 |
| 沙箱与 GPU 开关 | **一条都不加**——Chromium 默认的沙箱与进程模型原样使用，`webPreferences.sandbox: true` 因此是生效的配置 | 曾经加过四条（`no-sandbox` 等）来自一段**从未提交**的本机规避；为什么删、什么条件下按什么顺序加回来，全在 [ADR-0003](adr/0003-shell-sandbox-switches-removed.md) |
| 打包 | 未构建 | 安装包、签名、更新、ASAR 布局，在决定要发布之前都太早 |

外壳必须通过 `scripts/launch.mjs` 启动，而不是直接调 `electron` 二进制：环境里**任何地方**设置了 `ELECTRON_RUN_AS_NODE` 都会把 Electron 变成普通 Node，而应用会死在 `require("electron")` 返回一个路径而不是 API 上。客户端从不 import 供应商 SDK 与模型的传输机械（infra 的 `llm/`）、也不 import 它的引擎与其他内部模块——它只看得到 domain 的 `wire.ts` 与公开类型，这正是让第二个界面（终端、RPC）成为一个**新客户端**而不是一次 domain 改动的原因。

## 与原计划的偏离

| 原计划 | 实际构建 | 原因 |
|---|---|---|
| 一条 WebSocket 同时承载命令和事件 | 命令走 REST，事件走一条常驻 WebSocket mux；`channel.ts` 长成 `mux.ts` | 浏览器发的一切都是带状态码的请求，服务器发的一切都是单向的；命令面留在 REST 不动，而事件合流到一条常驻连接上（[ADR-0001](adr/0001-transport-websocket-mux.md)） |
| `channel.ts` 拥有会话 | 一个编排层（domain，订阅表与行也在它身上）；并发保护住在 `SessionManager` 的文件闸（[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)，**订阅不占闸**） | 同一个会话 id 上的两条连接会构建两个 agent 循环、跑在同一对文件上并各自独立追加 |
| 每个会话读一次 `settings.json`，用一个 `SettingsStore` 去写 | 每个目录一个管理器，两层 | 一个目录上的两个会话持有同一个文件的两个版本，最后写的人赢 |
| pi-ai 内置的模型目录 | `<agent home>/models.json`，前面没有注册表 | 存在哪些端点、它们的上下文多大，是**用户的事实**；一行本来就**是**一个端点加一个密钥，所以"每行一个 provider"持有的只是行自己已经有的一个字符串——而那个字符串现在就是该行的 `name`，它既是选择器显示的标签，也是会话记录的身份 |
| 每行一个传输层 | 每一行都走 Anthropic Messages，每模型能力从 wire id 推导 | 本应用只说一种 API，所以传输层选择会是一个没人能采取行动的选择；某个 Claude 模型接受什么仍然必须按模型来，而 wire id 是手打的一行所携带的唯一事实 |
| pi-ai 的懒加载 API，以及它推迟的那四个 API | `api/anthropic-messages.ts` 静态导入，其他实现删除 | 本应用能发的唯一请求就是它一直在发的那一个，所以推迟一个它总要加载的模块买不到什么，却会在树里留下四个任何行都够不到的实现 |
| pi-ai 的服务端拒绝回退：`compat.allowedFallbackModels`、`fallbacks` 请求字段、它的 beta header、标记流中途模型切换的 `fallback` content block、以及为答案计价的目标成本 | 删除 | 被允许的目标是 pi 生成目录的一个事实，而本应用没有那份目录：手打的一行无法说明它的端点接受哪些模型作为回退，所以 `allowedFallbackModels` 从未被设置、没有任何请求携带过 `fallbacks`、每个读它的分支都不可达。这样的响应会把什么价钱算错，不是一个能从 wire id 推导出来的能力，所以它不是本应用声称拥有的能力 |
| pi-ai 的 `Models`/`Provider` 注册表、凭据存储、OAuth 登录、环境变量密钥查找 | 该行自己的密钥，骑在发请求所用的模型上（`Model.apiKey`），并由 `Agent.adoptCurrentRow()` 在每次请求前按活行原地重算整个模型 | 这里的模型**就是**端点加上到达它的密钥，两者都存于 `models.json`；用户没有输入的密钥是本应用看不到的密钥，而浏览器配对和令牌刷新没有可以发生的表面。重新推导而不是在旁边解析密钥，是更强的陈述：对端点、窗口或 wire id 的一次手工编辑，能抵达一个**一直开着**的会话，而不只是它的密钥 |
| 会话属于进程启动时所在的那个目录 | 会话属于它自己快照里的 `cwd` | 从另一个目录分组打开一行，必须按它自己的 `cwd` 解析相对路径 |
| 工具被限制在会话的工作区里（`Workspace.resolve` 拒绝根之外的路径） | 目录只是相对路径的基准：`resolveToolPath(cwd, …)` 原样接受绝对路径、允许 `..` 走出去，`Workspace` 类整个删除 | 「agent 只能碰这个文件夹」把一个本地对话当成了沙箱：要求它改 `/tmp` 里的一份配置、或看 `~/notes` 里的一条日志，用户都得先搬文件。目录仍然决定一个裸路径是什么意思、命令从哪里开始，这就够了；真正的边界不是路径 |
| 模型切换在顶栏、工具集合在弹层、计量表在侧边栏 | 侧边栏角落一个按钮后的统一设置面板，加上输入框上的一个模型座位 | 那些是很少碰的控件，却坐在"对话被读取"的那片 chrome 里；状态行只保留会话的 token 总数、缓存命中率和上下文占用，别无其他。模型及其 thinking level 是证明这条规则的那个例外：它们跟随**对话**，所以属于书写区下方那一行，而新会话打开时的默认值是模型行的字段 |
| 模型和 thinking level 作为 `PATCH /api/sessions/{id}` 的补丁字段 | 消息体上的一个 `ModelSelection`，由 `prepareRequest` 记录 | 配置变更在发出的那一刻就被施加——为的是一个两者都没用它发过请求的会话。会话记录只交代"什么回答了某一轮"，所以记录发生在 `prepareRequest` 改写快照的那一刻，而不是用户指向某个东西的那一刻 |
| thinking level 作为流上的一个选项（`SimpleStreamOptions.reasoning`） | 模型上的一个字段（`Model.thinkingLevel`） | 这里的模型就是一次请求的配置，而 level 是它的一部分：level 待在模型旁边时，wire 就有了同一个强度的两个来源，而 `streamSimple` 原本就是为了把一个翻译成另一个而存在。放在模型上，effort 就在端点所在之处被读取，翻译失去了对象，两个入口也随之合并成一个 `stream` |
| 压缩建立在 vendored 循环的辅助函数上 | 我们的切口规则加 pi 的两段检查点指令，作用在我们的 entry 上（指令随引擎搬进 `agent.ts`，今天作为压缩请求末尾的 user 消息，不再另起一只请求，[ADR-0100](adr/0100-compaction-reuses-the-request-prefix.md)） | pi 的压缩期望它自己的 entry 格式；切口是我们的——每个已完成的轮次折叠、正在飞的轮次保留——而指令文本是 pi 的 |
| `server/protocol.ts` | `packages/domain/src/wire.ts`（信封随 case 退场回到 domain，[ADR-0046](adr/0046-case-layer-retired.md)；曾住 `case/src/types.ts` + `protocol.ts`，[ADR-0033](adr/0033-per-package-types.md)） | 客户端 import 同一套 wire 类型，所以它们属于双方都能触达的地方 |
| 审批作为 `Agent` 内部的逻辑 | `settings.approval` 加 `ToolManager.toolCallIdsAwaitingApproval` 一步（[ADR-0087](adr/0087-approval-is-an-explicit-step.md)），批本身有两条短路：准备失败 → 整批作废、任一受闸 → 整批停驻（[ADR-0090](adr/0090-atomic-tool-batch.md)）；2026-11-29 前这一行是一个默认的 `before_tool` hook，随 hook 面退场（[ADR-0088](adr/0088-hook-surface-retired.md)） | 审批是引擎的显式一步而不是扩展点上的处理器：谁能注册 hook，谁就能让一趟运行停驻；而「批是一个决定」让一个调用的失败或否决不会旁落成同批其余调用的执行 |
| `scripts/` 按原计划的样子 | 加了 `install-deps.ts`、各个 smoke 脚本、`fake-transport.ts` | 这台机器上 npm 取不到最大的那些 packument；而这些脚本在没有供应商密钥的情况下验证循环、会话注册表、导入的模型、审批往返、以及 HTTP 表面；脚本化传输层住在这里而不是 `llm/` 里，因为它是本应用的测试替身，而 pi-ai 附带的那个是建立在那个已经消失的注册表之上的 |

## 未构建的东西

插件、扩展、MCP、图像输入、多用户访问、部署、桌面打包。每一样都会在循环配得上之前先给循环加一个概念。

**第一次真实的模型往返也仍未验证**，因为这台机器上没有配置供应商密钥：token 流式、一次重试退避、压缩的摘要调用，都从未被真实供应商回答过。压缩请求现在与普通请求共享前缀，但「provider 是否按预期命中缓存」与「末尾那条指令是否被模型遵守」同样没有在真实供应商上验证过。它们周围的一切由 `scripts/fake-transport.ts` 覆盖；见 `README.md` 里的 *验证一次构建*。

