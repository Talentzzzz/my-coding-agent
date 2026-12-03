# my-coding-agent

一个带桌面 UI 的编码 agent。六个包：**domain**（无头 agent）、**trigger**（HTTP/mux）、**infra**（存储与
模型机械）、**app**（组合根）、**desktop**（Electron 外壳）、**web**（窗口客户端）。
`packages/infra/src/llm/` 是 `@earendil-works/pi-ai` 0.99.2 的裁剪副本，只剩 Anthropic Messages
一条 wire，由本仓库自己维护，不跟上游同步。

动手前先读：

- [`docs/architecture.md`](docs/architecture.md)——设计参考：请求流程、wire、每个选择背后的理由。改哪个子系统，读对应那节。
- [`CONTEXT.md`](CONTEXT.md)——领域词汇；产出的命名用它，不用它 `_Avoid_` 的同义词。
- [`docs/adr/`](docs/adr/)——某个决定为什么是现在这样、被改过没有。
- [`docs/notes.md`](docs/notes.md)——不得重开的决定、验证过的坑；改 hold / 传输 / 分支 / 审批前先读。

## 布局

- `packages/domain`——无头 agent：`agent.ts`（编排、命令、审批、投影、一次运行的引擎）、
  `agent-repository.ts`（存储端口）、`model-port.ts`（模型端口）、`model-wire.ts`（模型词汇），
  以及七个子包：`model` / `context` / `instructions` / `session` / `systemprompt` /
  `skill` / `tool`。对存储与模型只认自己声明的端口。
- `packages/trigger`——传输面：`node:http`、REST 命令 + 一条常驻 WebSocket mux、静态文件。订阅表与
  交付顺序在 `Agent` 身上，`MuxController` 四个动词，`MuxServer` 以连接集合判活。
- `packages/infra`——端口实现：`index.ts` 是包入口，`agent-repository.ts` 里一个 `AgentFileStore`
  类直接实现唯一的 `AgentRepository`（会话文件对、home JSON、tool-results 归档、项目指示、技能、
  目录校验），导出类型住 `types.ts`；模型侧是 `llm/`（网络机械和 `createModelPort()`，从
  `@my-agent/infra/llm` 取）。
- `packages/app`——组合根：把 agent home 翻译成 infra 实现、注入 domain、装配编排层与 trigger；
  `start(options)` 是唯一程序化入口（没有 CLI）。
- `packages/desktop` / `packages/web`——Electron 外壳 / Vite + TypeScript 窗口客户端。

## 术语

代码把这些词当术语用。定义与理由在 `CONTEXT.md` 和 `docs/architecture.md`；下面只是索引，每条一句。

- **service**——无属性服务：构造只收服务依赖，公开方法收 `(id, …)`，数据在用到它的那一行向属主现取，不传聚合袋。
- **port**——domain 自己声明的接口：存储的 `AgentRepository`（唯一）与模型的兄弟端口 `ModelPort`；实现住 infra。
- **engine**——`Agent.runLoop`：恢复遍 + 双循环 + 每请求填充；它是 `Agent` 的私有方法，没有回调面。
- **context**——上下文策略：请求前的压缩/截短/清空阶梯 + 写边界的超大结果归档；住 `agent/context/`。
- **project instructions**——工作目录里的 AGENTS.md / CLAUDE.md / GEMINI.md / .cursorrules / copilot 指示文件。两条通路：**启动集**只收当前工作目录这一层（不向祖先爬），进循环前收一次、折成请求开头的 `<system-reminder>` user 消息（不进 system prompt，ADR-0096、ADR-0100）；`cwd` **之下**的那些按需加载——`read` / `write` / `edit` 成功碰到文件后沿目录链向上收、写进账本（`type: "instruction"` 行），投影成一条无消息 id 的 user 消息并发出 `instruction_loaded`（ADR-0101）。
- **skill**——一份 `SKILL.md`（frontmatter + 正文），全局与项目级两级；prompt 只放清单与路径，正文用 `read` 取。
- **tool**——`Tool` 的声明与执行两半同型；`ToolManager` 一张实例表，生产代码唯一 `Tool.execute` 调用点。
- **session**——会话就是 `.json` 快照 + 同 stem 的 `.jsonl` 日志；进程里没有副本，随第一条消息出生。
  袋（`Session`）只有链、`usage` 与快照的扁平值：叶子 = 链尾（`leafIdOf` 现算），分支图打开时才读。
- **phase**——`idle` / `running` / `retrying` / `awaiting_approval`，由 live 半现算，客户端不推导。
- **settings**——应用级三簇各一份文件（`tools.json` / `sessions.json` / `models.json`）；会话级只存选择；运行面每个运行读一次、整轮冻结。
- **model**——`models.json` 一行 = 端点 + 密钥 + 模型事实；会话只存选择，行的事实每次运行现查。
- **thinking level**——`off` / `low` / `high` / `max`，骑在请求上，不发 token 预算；档位归客户端。
- **model selection**——输入框随消息带来的 `{ model, thinkingLevel }`，不是一次配置变更。
- **transport**——命令走 REST，事件走一条常驻 WebSocket mux；`Router` 是唯一解释 URL 的地方，mux 上行帧不是端点。
- **mux**——`MuxController`（四个动词）+ `WebSocketConnection`（订阅的 owner）+ `MuxServer`（以连接集合判活）。
- **frames**——会话语义到帧的纯函数；"已经看到哪儿"归编排层的私有订阅记录。
- **connection**——`WebSocketConnection`：协议机械 + 有界写侧（4 MiB / 10 秒，超限 1013 关连接）。
- **hold**——会话文件对的文件级闸，住 infra 的 `agent-repository.ts`；碰撞以 `UnknownSessionError` 拒绝，domain 只见拒绝。
- **approval**——引擎自己的显式一步（`ToolManager.toolCallIdsAwaitingApproval`，`executeToolCalls` 的第二段调一次）：一批调用准备完之后它回答「哪些要问人」；恢复遍不再经它，而是按同一张映射判受闸、并据答案 / 否决 / 停驻收尾。一批是一个决定：任一步短路则整批不跑；拒绝任意一条等于放弃整批（[ADR-0090](docs/adr/0090-atomic-tool-batch.md)）。准备失败 → 整批作废（逐个写错误结果、不弹卡片）；任一受闸 → 整批停驻（一个结果都不写、全部调用留作悬空，卡片只报受闸的那些）；整批答案一次到达，恢复遍按 `toolCallId` 续跑；被提示的运行不为没等到的调用重跑，整批补上「没等到结果」（[ADR-0094](docs/adr/0094-prompted-run-closes-dangling-calls.md)）。审批只属于活进程。
- **resume**——`POST /api/sessions/{id}/resume`：不写 user 消息、直接用账本重放跑；悬空调用重新过审批。
- **tool set / mode**——会话只存模式指针；模式 = 工具集 + 每工具审批映射的命名预设，内置默认模式不存储。
- **fork**——另写一对会话文件，复制当前值；fork 出来的会话没有出身字段。
- **branch**——同一会话内的另一条路径；`branch(entryId)` 移 leaf，分支图覆盖整份日志。
- **compaction**——先截工具调用参数、再清可重取结果、最后模型摘要；检查点分四块（摘要 / 用户原话 / 已加载技能 / 最近读过的文件），日志永远保留全文。
- **retry**——供应商瞬时失败在引擎之下重试（`retryAssistantCall`）；失败的尝试从不记账。
- **queue**——流式期间接受的消息：`steer` 在下个取走点注入，`followUp` 等本轮结束。
- **assembly**——`agent.ts` 里的装配：`assemble(...)` 与 `createSessionAgent()`；产物是 live 半，不是会话记录。
- **SessionState**——一个会话在内存里的那一半：两条队列、在飞运行、partial、重试与挂起位；表以 id 键控，**id 不在它身上**（ADR-0075），**第一次写入时才出生、观察不创建**（ADR-0077）；运行账本是运行时实参、不在它身上（ADR-0084）；会话记录每次操作重放。
- **cwd**——按会话的相对路径基准与命令起点，**不是围栏**；也是列表的过滤词。
- **directory**——侧边栏分组，只是视图；组名与「删除」都是客户端的视图决定。
- **event**——一个 `AgentSessionEvent`：`AgentEvent` 与会话自己的成员扁平合并。

## 约定

- Node >= 22.19，仅 ESM，TypeScript 由 Node 的类型擦除直接运行；只有 web 客户端打包。
- 相对 import 带 `.ts` 扩展名；只用可擦除语法（没有 `enum`、`namespace`、参数属性）。
- tab 缩进、双引号、分号；除非第三方类型所迫，不用 `any`。
- 每包一份 `src/types.ts` 收导出类型（app / trigger / infra / web 各一份；domain 用
  `agent/types.ts`，它是 agent 包**唯一**的类型之家）。class 与非导出类型不搬。
- **文档与源码注释用中文**；标识符、路径、命令、API 名、线上协议保持英文。窗口文案与诊断日志（服务端
  多为 `mux: ` 前缀）也用简体中文；状态行的 `total` / `cache` / `context` 保持英文。
- 参数与局部变量尽量取类型名的首字母小写（`sessionState: SessionState`、`sessionRecord: SessionRecord`、
  `session: Session`）；概念词（如「live 半」）只留在散文与注释里，不拿来当标识符。
- 工具失败即抛出，抛出的工具会作为错误结果报告给模型。
- 每个工具路径都过 `resolveToolPath(cwd, …)`：绝对路径原样、相对按 `cwd` 解析，没有围栏。

## 命令

```bash
node scripts/install-deps.ts .      # 解析并解包依赖（为什么不用 npm install 见 README）
npm run check                       # tsc（五模块 + web）+ token 审计 + 分层守卫
npm run dev                         # http://127.0.0.1:8080，Vite 服务客户端
npm run build:web && npm run start  # 服务预构建的客户端
npm run desktop                     # 构建客户端，然后打开桌面窗口
npm run desktop:dev                 # 同上，但由 Vite 服务客户端
```

三个坑：外壳只能通过 `npm run desktop`（`packages/desktop/scripts/launch.mjs`）启动，有
`ELECTRON_RUN_AS_NODE` 时 Electron 会退化成普通 Node；它服务 `packages/web/dist`，客户端改动要
`npm run build:web` 或用 `desktop:dev` 迭代；**编辑文件用编辑器工具，不要走 shell 的文本往返**——
按 ANSI 代码页读写会把 UTF-8 文件的行连起来、把非 ASCII 字符换成 `?`。

## 规则

- 绝不提交或打印供应商凭据：密钥只在 `<agent home>/models.json`，只骑在请求所用的模型上，从不发给客户端
  （`GET /api/models` 只报 `hasApiKey`）。
- 客户端对供应商 SDK 一无所知，只看得到协议消息。
- 不加新的运行时依赖，除非先删掉一个，或在提交里解释为什么。
- 第一版不做委派（子代理）、hook 面、插件和 MCP。要加，先改这条规则与架构文档，再动代码。
- 加一个端点 = trigger 控制器上一个方法 + `createRoutes()` 里一条记录；`Router` 之外没有东西解释 URL。
  mux 的上行帧不是端点——`open` / `cancel` 不走 URL。
- 改完代码跑 `npm run check` 和对应的 smoke（都不需要供应商密钥；清单见 README「验证一次构建」）。
- 窗口 UI 只读设计 token：`style.css` 里一个字面颜色就是 bug，值放进 `tokens.css`；`npm run check`
  会拒绝被引用却从未定义的 `--dsw-*` 名字。
- 跟随**会话**的控件属于输入框，活得更久的属于设置面板；状态行只带 token 总数、**这一轮**的缓存读回
  与上下文占用（会话均值放 tooltip）。

## Agent skills

### Issue tracker

Issue 与 spec 是 `.scratch/<feature>/` 下的本地 markdown。见 [`docs/agents/issue-tracker.md`](docs/agents/issue-tracker.md)。

### Triage labels

五个规范分诊角色，标签字符串与角色名相同。见 [`docs/agents/triage-labels.md`](docs/agents/triage-labels.md)。

### Domain docs

单上下文：根目录 `CONTEXT.md` 与 `docs/adr/`。见 [`docs/agents/domain.md`](docs/agents/domain.md)。
