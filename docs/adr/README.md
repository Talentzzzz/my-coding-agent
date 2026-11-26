# ADR：决定记录

一条 ADR 只回答一个问题：**这个决定为什么是现在这样，以及它被改过没有。**

- **实况**（现在长什么样）在 [`../architecture.md`](../architecture.md)。
- **结论清单**（哪些结论作废、哪些还在）在 [`../notes.md`](../notes.md) 第一节。
- **术语**（现在的词是什么意思）在 [`../../AGENTS.md`](../../AGENTS.md) 的 `## 术语`。

三处都不重复理由：ADR 是理由唯一的家，另外两处只链接过来。

## 清单

| 编号 | 决定 | 状态 |
|---|---|---|
| [0001](0001-transport-websocket-mux.md) | 传输改为一条常驻的 WebSocket mux | 已接受（2026-10-12），取代 `notes.md` 第一节的若干条 |
| [0002](0002-queued-writes-at-drain.md) | 排队消息在取走点落盘——store 的顺序就是循环回放的顺序 | 已接受（2026-10-15，20 号拍板并落地），取代「运行中接受的 prompt 立刻持久化」 |
| [0003](0003-shell-sandbox-switches-removed.md) | 外壳不再自带 `no-sandbox` 与 GPU 开关——那是给一台已经变了的机器打的补丁 | 已接受（2026-10-16，03 号落地），取代一段**从未提交过**的工作区补丁 |
| [0004](0004-modes-are-a-tool-config-choice.md) | 模式是一次工具集与审批集的选择，不是一个新状态层 | 已接受（2026-10-17，03 号拍板并落地） |
| [0005](0005-stateless-session-architecture.md) | 会话架构改为无状态服务与每请求重放，审批改为结束重启 | 已接受（2026-10-31，已落地，见 `.scratch/stateless-agent/`）；「薄壳门面」条款由 0006 重开 |
| [0006](0006-services-drop-instance-state.md) | 五个单例服务不持有实例状态——聚合袋拆除，「薄壳门面」条款重开 | 已接受（2026-11-01，已落地——08 号票跑绿 check 与 smoke 全套并总校文档，见 `.scratch/pure-services/`） |
| [0007](0007-loop-merged-into-agent.md) | 删掉 `Loop` 对象与 `packages/loop`——引擎并入 `agent.ts`，放弃与上游的逐文件对照 | 已接受（2026-11-02，已落地——03 号票合并并删包，见 `.scratch/loop-into-agent/`），取代 0001「`packages/loop` 一行都不改」那一半；决定 1/2 曾经历一轮「搬进独立对象又搬回」的往返，由 [0016](0016-loop-is-orchestration.md) 终止并恢复原状 |
| [0008](0008-session-two-file-format.md) | 会话是两个文件——`.json` 快照管「是什么」，`.jsonl` 日志管「说过什么」；打不开的配对直接删 | 已接受（2026-11-03，已落地——session-split 02 号拍板并落地，06 号票入档，见 `.scratch/session-split/`），取代 v≤4 的单文件格式与更早的「rename 是一条 entry」机制 |
| [0009](0009-open-session-over-mux.md) | 会话的打开与切换只走 mux 基线——`retain` 即导航，REST 读从前端导航路径退场 | 已接受（2026-11-03 用户拍板，已落地——01–04 号票跑绿 check、build:web 与 smoke 全套，见 `.scratch/mux-only-open/`） |
| [0010](0010-llm-folded-into-core.md) | 把 `packages/llm` 折叠进 core——全树只剩一个 `Context` 与一个 `Tool` | 已接受，已落地（2026-11-06，01–04 号票，`check` 与 `build:web` 绿、smoke 与改动前逐条同色零新红，零行为变化），取代 0007 决定 6 的 `AgentContext` 命名与「形状也住 `types.ts`」那一半，及其「llm 没有被并入任何人」的现状陈述 |
| [0011](0011-tool-manager-instance-table.md) | 工具回到一张常驻实例表——`ToolManager` 持有全部 `Tool`，引擎经它执行 | 已接受，已落地（2026-11-06，07–09 号票；2026-11-07 由 11 号票全量验收：`check` 与 `build:web` 绿、smoke 与改动前逐条同色零新红），部分取代 0005 / 0006 / 0010 |
| [0012](0012-agent-facade.md) | server 只认 `Agent` 公开面——Manager 的消费者收进 core，构造由 `createSessionAgent()` 吸收 | 已接受，已落地（2026-11-07，hub-agent-facade 01–07 号票，`check` 含新守卫 `check-server-facade` 与 `build:web` 绿、smoke 与基线逐条同色零新红），部分取代 0006 / 0011 |
| [0013](0013-table-holds-live-half-only.md) | 表只装 live 半——会话每次操作现读，`AgentState` 不再有 `session` | 已接受，已落地（2026-11-10，`check` 绿、smoke 与改动前逐条同色），整体取代此前「表内嵌会话记录」的形态 |
| [0014](0014-flat-session-store.md) | store 改平——`sessions/<id>.{json,jsonl}`，id 就是地址；旧布局惰性迁移，`Agent` 不再记路径 | 已接受，已落地（2026-11-10，`check` 绿；smoke 做了机械改写、未全量执行，见 ADR 文末），部分取代 0008 的「每工作目录一个 store 目录」 |
| [0015](0015-snapshot-suspended-marker.md) | 快照加 `suspended` 标记——冷启动审批点是纯显示缓存，账本仍是唯一事实 | 已接受，已落地（2026-11-11，cold-start-approval-dot 01–04 号票，`check` 绿、相关 smoke 单独跑全绿），0005 后果一节「可从磁盘重建的缓存」口子的实例，不取代任何决定 |
| [0016](0016-loop-is-orchestration.md) | loop 就是编排——删掉 `LoopManager`，一次运行回到 `Agent` | 已接受（2026-11-13，wayfinder 票 003），已落地（落地归票 004、验证归票 005、文档同步归票 006，见 `.scratch/wayfinder/loop-back-into-agent/`）；取代此前「独立运行对象 + 白名单回调」的全部安排，终止引擎归属的六次往返 |
| [0017](0017-fanout-folded-into-agent.md) | fanout 并入编排——删掉 `session/fanout.ts` 与 `SessionServices` 参数袋 | 已接受，已落地（2026-11-14，`check` 绿、smoke-sessions / smoke-api / smoke-mux 过、smoke-tools 与基线 c667b9f 逐字同色）；取代 0012 / 0016「没有被取代的」中保护 fanout 参数袋的两条 |
| [0018](0018-session-holds-mode-pointer.md) | 会话存模式指针——工具配置从「值的快照」改成「名字 + 审批增量」，`PUT /tools` 删除 | 已接受，已落地（2026-11-15，`check` 绿、README 清单 smoke 全跑——smoke-tools / smoke-api / smoke-desktop-observability 与基线同色）；取代 0004 的决定 3（施加模式 = 两条命令写值、座位按值匹配），盘上格式升至 v6，旧会话按约删除 |
| [0019](0019-settings-two-layers.md) | 设置三层——`GlobalSettings` / `SessionSettings` / 每次现算的 `Settings`；删掉项目级 settings.json | 已接受，已落地（2026-11-15，`check` 绿、smoke-settings / smoke-session / smoke-sessions / smoke-mux / smoke-models 等全绿——smoke-boot / smoke-api / smoke-approval 与 smoke-tools 的一个断言为环境既有失败，与改动前同色）；`tool-config.ts` 与 `model-choice.ts` 退场，解析语义收进 `resolveSettings` 一处 |
| [0022](0022-drop-send-reference.md) | send 引用撤销——mux 的 `wait` / `unwait` 帧与 hub 的 `waiting` 表删除，删除守卫从四道减为三道 | 已接受，已落地（2026-11-17，`check` 绿、smoke-mux / smoke-mux-client / smoke-sessions / smoke-projection / smoke-session 等全绿；smoke-boot / smoke-mux-live / smoke-liveness 的失败为本机 Node 22.14 与 ADR-0021 落地前的既有漂移，与改动前同色）；部分取代 0001「订阅与 hold 永不互相换算」论证里多客户端裁判的那一半，整体取代 issue 13 的结论 |
| [0023](0023-holds-into-session-manager-veto-delete.md) | holds 迁入 SessionManager——按会话文件对键控的文件闸，删除改否决式（停掉再删） | 已接受，已落地（2026-11-17，holds-into-manager 01–03 号票——core 的闸、编排层否决序、server 簿记退场与 202、check 收紧；04 号票补否决式冒烟、05 号票同步文档，见 `.scratch/holds-into-manager/`）；修订 0001 的 hold 住址与持有者（「core 无 hold/release 动词」保持成立）与 0006 的无属性服务（第二个常驻表例外），取代 0022 的「守卫刻意只有三道」 |
| [0024](0024-mux-only-frames.md) | mux 只认帧——传输劈成 `wire` 与会话流 `session stream`，hub 收敛成一张订阅表加一个全局通道 | 已接受，已落地（2026-11-18，wire-stream-split 01–05 号票——黑盒 smoke、拆 `wire`、拆 `session stream`、hub 合表、projection 改推 hub、文档同步，见 `.scratch/wire-stream-split/`）；修订 0001 的 no-gap 住所（帧序半从 mux 搬到 session stream）与 0013 的分发面，取代 `AGENTS.md` 里按 id 分发订阅面的说法。**决定 4 与分层表的 `mux` 行由 [0025](0025-mux-is-the-connection-controller.md) 取代** |
| [0025](0025-mux-is-the-connection-controller.md) | mux 就是连接的 controller——注入 hub / projection / 答案表，`session stream` 退场，翻译退成 `frames.ts` 的纯函数 | 已接受，已落地（2026-11-18，`check` 绿、9 个 smoke 全绿；协议零变化）；取代 0024 的决定 4 与它的分层表 `mux` 行，0024 的决定 1/2/3 与全部不变量继续成立 |
| [0026](0026-projection-folded-into-hub.md) | 行存储并入 hub——`projection.ts` 退场，controller 与 mux 只认一个 service，`publishRows` / `publishGone` 退成私有 | 已接受，已落地（2026-11-19，`check` 绿、9 个 smoke 全绿；语义零变化）；取代 0025 分层表的 `projection` 行，0025 的其余决定与不变量继续成立 |
| [0027](0027-rows-computed-not-stored.md) | 行存储退场——行是现算的快照加增量推送，服务端不为行养内存；`session_row` 帧变 `SessionRowPatch`，客户端逐字段合并 | 已接受，已落地（2026-11-19，`check` 绿、24 个 smoke 全绿）；取代 0026 的决定 1/2，0026 的其余部分与 0025 的分工继续成立；顺带补上闸感知的第二次删除 404 |
| [0028](0028-settings-ownership-per-manager.md) | 设置归属按持有者拆散——每簇一个持有者、一份自己的文件，`SettingManager` 退场；`resolveSettings` 的组合视图半原样保留 | 已接受，已落地（2026-11-20，settings-redistribution 代码票全部落地、07 号文档票同步；文档票不跑 `check`——代码由各实现票验证）；取代 0019 的所有权半（global 设置住一只 `SettingManager`、一份 `settings.json`），0019 的组合视图半（`resolveSettings` 唯一答案、每次现算）继续成立 |
| [0030](0030-five-module-layering.md) | 五模块分层——domain / case / trigger / infra / app，domain 对存储只认自己声明的端口，hold 闸下沉 infra | 已接受，已落地（2026-11-21，分层重构六步迁移步 5，spec 见 `.scratch/layered-modules/`；`npm run check` 含 check-layering R1/R1b/R2/R3、验收 smoke 与基线同色）；部分取代 0012 / 0023 / 0028（取代者注记见各篇），0016 / 0006 / 0010 的取代者注记由此兑现 |
| [0031](0031-context-folded-into-session.md) | context 并入 session、prompt 拆为独立叶子包 `@my-agent/prompt`——`ContextManager` 类解散，AGENTS.md 收集端口化 | 已接受，已落地（2026-11-21，`npm run check` 四棒绿——含六模块 R1 与三子包 R2、smoke-tools / smoke-sessions / smoke-boot 全绿；零行为变化）；部分取代 0006 / 0016 / 0030（取代者注记见各篇）与分层重构 spec §3 的「决策半 / 施加半」两半拆分。**决定 3 与决定 5 的守卫半由 [0032](0032-prompt-folded-into-domain.md) 部分取代** |
| [0032](0032-prompt-folded-into-domain.md) | prompt 叶子包并入 domain 作第四个子包 `agent/prompt/`——回到五模块，R1 的两条特例边撤销 | 已接受，已落地（2026-11-22，`npm run check` 四棒绿——五模块 R1 与四子包 R2、smoke-tools / smoke-sessions / smoke-api / smoke-mux 全绿；零行为变化）；部分取代 0031 的决定 3 与决定 5 守卫半（取代者注记见该篇），0030 的五模块形状回到字面 |
| [0034](0034-ports-consolidated.md) | 六份端口声明归一——agent 根一份 `agent-repository.ts`，子包不再自带仓储，消费方包内的住址半退场 | 已接受，已落地（2026-11-22，`npm run check` 四棒绿——R2 向上清单扩为根 types.ts + 根 agent-repository.ts、smoke-tools / smoke-models / smoke-sessions / smoke-api / smoke-mux 全绿；零行为变化）；部分取代 0030 决定 3 / 0031 决定 4 / 0032 决定 2 / 0033 决定 3 的端口住址半（取代者注记见各篇） |
| [0035](0035-ledger-sinks-below-port.md) | 账本下沉存储——行与树成为 infra 的私有实现，domain 只见会话视图与记录动词 | 已接受，已落地（2026-11-22，`npm run check` 绿、smoke 全套与基线同色；盘上格式 v6、wire、行为零变化）；部分取代 0008（条目族共享内核半）/ 0031（施加半住 session 包半）/ 0013（袋重放条目流半），取代者注记见各篇 |
| [0036](0036-agent-repository-one-interface.md) | 六份端口并成一个 `AgentRepository`——一对 read/write、home 唯一、infra 组合类 `AgentFileStore`、注入面六字段收单字段 | 已接受，已落地（2026-11-22，`npm run check` 绿、smoke 全套；路径、盘上格式、协议零变化）；部分取代 0034（「六份声明」半——归一文件住址、不设 ports 包、子包不自带仓储不变）与 0030（端口面形状半——三份同形设置端口并成一对 read/write） |
| [0037](0037-context-split-from-session.md) | 上下文策略拆出 session 包——新 `context` 子包与 `ContextManager` 记录动词 | 已接受，已落地（2026-11-22，`npm run check` 四棒绿——五模块 R1、五子包 R2；smoke-tools / smoke-ledger-view / smoke-session / smoke-mux / smoke-branch / smoke-replay / smoke-session-view 全绿；盘上格式、wire、事件与行为零变化）；部分取代 0031（决定 1 的三个压缩文件搬回、决定 2 的 `ContextManager` 重新立起来）与 0035（不落盘会话内存镜像的住址半） |
| [0038](0038-prompt-split-systemprompt-instructions.md) | prompt 包拆成 `systemprompt` 与 `instructions` 两个平级子包——项目指示认多家约定（AGENTS.md / CLAUDE.md / GEMINI.md / .cursorrules / .github/copilot-instructions.md），组合点上提到 agent 根 | 已接受，已落地（2026-11-22，`npm run check` 四棒绿——五模块 R1、六子包 R2；smoke-tools / smoke-sessions 绿；盘上格式、wire、事件零变化，唯一的行为变化是那三家约定文件从此进 prompt 的第四段、标签改相对路径）；部分取代 0032 的决定 1（「prompt 并入 domain 作一个包收指令文本」——仍在 domain，但一拆为二），0032 的模块形状与 0031 的端口化不变。**决定 2 与代价第 2 条（组合点住根 `request-prompt.ts`）由 [0039](0039-request-prompt-inlined.md) 部分取代**，决定 1 的 instructions 文件划分与决定 3 的清单住址由 [0048](0048-instructions-manager.md) 整理（拆包本身不动），后果节的「按请求现读」由 0048 改为进入循环之前一次 |
| [0039](0039-request-prompt-inlined.md) | prompt 的组合点就地住进 `Agent.prepareRequest`——`request-prompt.ts` 退场，两个 prompt 子包之间不再有中间文件 | 已接受，已落地（2026-11-22，`npm run check` 四棒绿——五模块 R1、六子包 R2；smoke-tools / smoke-sessions 绿；公开面、wire、盘上格式与行为零变化）；部分取代 0038 的决定 2 与代价第 2 条（R2 的理由不动，0038 的拆包与其余决定全部成立） |
| [0040](0040-settings-folded-into-agent.md) | 设置组合折进编排层——`settings.ts` 退场，四个纯函数住 `agent.ts` 的设置组合一节 | 已接受，已落地（2026-11-22，`npm run check` 四棒绿——五模块 R1、六子包 R2；smoke-settings / smoke-sessions 绿且脚本一行未改；公开面、wire、盘上格式与行为零变化）；部分取代 0019 决定 1 的住址半与「一处纯函数」的文件字面（组合视图本身、0028 的输入换窄与 0018 的指针语义全部成立） |
| [0041](0041-hooks-subpackage.md) | hooks 独立成子包——`agent/hooks/` 只装接缝注册表，写边界的兜底折进 `agent.ts` 的写边界一节 | 已接受，已落地（2026-11-22，`npm run check` 绿——五模块 R1、七子包 R2；smoke-session / smoke-tools / smoke-sessions / smoke-approval 全绿；公开面、wire、盘上格式与行为零变化）；不取代任何 ADR，是 0030 / 0037 / 0038 子包清单的增补（第七个）；其「写边界先独立成 `bound.ts`」那一版同日撤回（不值得一个文件，见该篇被放弃的选项） |
| [0042](0042-skills-subpackage.md) | 技能独立成 `skill` 子包——全局 `<home>/skills` 与项目级 `.my-agent/skills`（同名近者赢），清单带文件路径进 prompt（第五段），正文由模型用现成的 `read` 按路径取；不加专用工具 | 已接受，已落地（2026-11-22，`npm run check` 绿——五模块 R1、八子包 R2；smoke-skills 新增并全绿，smoke-session / smoke-tools / smoke-tool-settings / smoke-modes / smoke-api 全绿；工具集、盘上格式与没有技能时的 prompt 零变化，行为变化只是有技能时 prompt 多一段）；不取代任何 ADR，是 0038 子包族的第三个成员、0039 组合点纪律与 0036 单端口形状的延续 |

## 门槛

只有下面三条**同时**成立才值得一条 ADR：

1. **难以逆转**——改回来要动的不止一处；
2. **没有上下文会让人困惑**——读代码的人会问"为什么不是另一种更简单的写法"；
3. **是一次真实取舍的结果**——有被放弃的选项，且放弃它有代价。

不够格的结论写进 [`../notes.md`](../notes.md)；改主意时，那一条就地划线并指向取代它的 ADR。

## 编号规则

- **只增不改。** 四位数左补零（`0001`）。
- **改写一条已接受的 ADR 时不改原文**：新开一条，被取代的那条留在原处，把它的 `取代者` 一行指向新的，并让新 ADR 的 `取代` 一行指向它。
- **压缩（2026-11-14 修订）**：被整体取代、且其理由已被取代者逐条收编的 ADR，可整条删除；引用处改指取代者或就地内联，删除不留墓碑。删除后清单**重新连续编号**（重编只改编号、文件名与清单行，不改正文的决定与日期），编号不留空洞——这是对「只增不改」的唯一例外。
- 文件名是 `<编号>-<kebab-case 的短名>.md`；标题是 `<编号>：<一句话的决定>`。
| [0046](0046-case-layer-retired.md) | 会话应用层退场——删掉 `packages/case`：订阅表、baseline 交付与行折算搬进 trigger 的 `SessionEvents`，wire 信封回到 domain 的 `wire.ts`，controller 直接拼 `Agent` | 已接受，已落地（2026-11-23，`npm run check` 绿——四模块 R1、R1b 只剩 trigger；smoke-boot / mux / mux-live / stream / subscribe / sessions / approval / approval-endpoint / liveness 全绿，build:web 绿；`SessionHub` 与网关退场，行为零变化）；取代 0030 的五模块形状与 0033 的信封住址，撤销「trigger 对 domain 盲」 |
| [0047](0047-subscriptions-into-agent.md) | 订阅与行并入 `Agent`——`SessionEvents` 与 `SessionSink` 退场，hub 的两张表、baseline 交付、行折算与行读动词落在编排层自己身上 | 已接受，已落地（2026-11-23，`npm run check` 绿；smoke-boot / session / mux / mux-live / stream / subscribe / sessions / approval / approval-endpoint / liveness / tools 全绿，build:web 绿）；取代 0046 的决定 2、3，以及「per-session 分发表归宿主」那一半；**交付顺序半与订阅表形状由 [0062](0062-subscriptions-own-delivery-order.md) 补齐**（同日） |
| [0048](0048-instructions-manager.md) | 项目指示也收成一只 `InstructionsManager`——`conventions.ts` / `format.ts` 并入 `manager.ts`，与 `SkillManager` 同形：一个 `instructionsForRun(abs)`（进入循环之前一次收取）、零静态动词 | 已接受，已落地（2026-11-23，`npm run check` 绿——四模块 R1、八子包 R2；prompt 文本、infra、端口与行为零变化，唯一差异是运行中途的磁盘编辑改为下一次运行生效）；不取代任何 ADR 的形状决定，部分取代 0038 / 0039 的「项目指示仍按请求现读」那半句 |
| [0049](0049-spill-decision-into-context-manager.md) | 写边界的归档判定收进 `ContextManager`——`spillIfOversized` 与 `prepare` 同一主语，`spill.ts` 退回门槛/路径/折视图的纯机械 | 已接受，已落地（2026-11-23，`npm run check` 绿、`smoke-tools` 四条 spill 断言全绿；行为零变化，公开面少三个名字）；部分取代 0037 的「判定留作包级函数」那一半，0037 的搬包与 0036 的端口、0041 的写边界兜底全部成立 |
| [0050](0050-context-request-window-and-budget.md) | 阶梯只收窗口与预算——`Model` 与 `signal` 退出 `ContextRequest`，取消点与 abort/失败的判别回到编排层 | 已接受，已落地（2026-11-23，`npm run check` 绿、`smoke-session` / `smoke-tools` 全绿；触发线、摘要预算与事件语义零变化）；部分取代 0037 的「模型由调用方构造好传入」那半句 |
| [0051](0051-compaction-measures-whole-request.md) | 压缩的触发线量整个请求——prompt 与工具声明由编排层量好、作为 `overheadTokens` 进 `shouldCompact`，两处拼装提到压缩之前 | 已接受，已落地（2026-11-24，`npm run check` 绿；`smoke-tools` / `smoke-session` 全绿，含新增的「消息还在线下、越线的是整份请求」）；部分取代 0050 的「只借窗口与预算两个数字」那半句，报告出去的数字与盘上格式零变化 |
| [0052](0052-model-port-and-context-convergence.md) | 模型请求立兄弟端口 `ModelPort`——`Summarize` 接缝退场，context 包收敛为两个作用的公开面；`ContextRequest` 重新收模型值与 signal（对 0050 字面的显式反转，「只收值」精神保留） | 已接受，已落地（2026-11-24，实现归票 01/02、smoke 归票 03、文档归本票，spec 见 `.scratch/model-port-context/`；`npm run check` 绿——R2 合法住址清单收根 `model-port.ts`；四个压缩事件、spill 文案、三段摘要 prompt 与引擎重试面零变化）；部分取代 0050 的「`Model` 与 `signal` 退出 `ContextRequest`」（取代者注记见该篇）与 0036 的「唯一端口」措辞（指存储域，注记见该篇）；一处角落行为变化（占位行的摘要失败文本）如实记录在正文；**决定 1 的「一次性补全、不流式」契约与 `cacheRetention` 固定在实现内由 [0053](0053-model-port-the-only-road.md) 取代**（取代者注记见该篇） |
| [0053](0053-model-port-the-only-road.md) | 模型请求收成唯一正路 `ModelPort`——`ChatTransport` 退场，流式进端口契约（决策记录：引擎的重试泵三件事全骑在流上），实现半搬 infra（`createModelPort()`，与 `AgentFileStore` 同构），组合根必填清算（`?? anthropicMessages` wart 消亡），词汇半归根共享内核 `model-wire.ts` | 已接受，已落地（2026-11-24，实现归票 01/02、文档归本票，spec 见 `.scratch/model-port-infra/`；`npm run check` 绿、smoke 与票前逐字节一致——wire、REST 面、流式逐字渲染、entry、spill 文案、摘要 prompt、重试面零变化）；部分取代 0052（取代者注记见该篇）、0010 / 0036 / 0007 的住址与措辞半（注记见各篇） |
| [0054](0054-llm-subpackage-model-cluster.md) | llm 子包回归——模型簇的持有者（`ModelManager`）与行/目录管理词汇（`rows.ts`）住 domain 的 `agent/llm/`（管理模型列表、模型配置），wire 半留守 `model-wire.ts`、`RetrySettings`/`ModelChoice` 因方向纪律留根，发请求的机械仍在 infra（0053 决定 4 原样有效） | 已接受，已落地（2026-11-24；`npm run check` 绿、smoke 输出一致）；调整 0053 决定 4 的「`llm/` 目录消亡、子包清单回到七个」（注记见该篇），子包清单回到八个 |
| [0055](0055-model-subpackage-and-one-types-home.md) | `agent/llm/` 改名 `agent/model/`（编成与职责不动）；七个单主子包的 types.ts 并入根 `agent/types.ts` 并删除——根那份自此是 agent 包**唯一**的类型之家（限界上下文），R2 合法住址收成四处 | 已接受，已落地（2026-11-24；`npm run check` 绿、smoke 输出一致，对外出口名与消费者 import 零改动）；调整 0054 的子包名、**取代** 0043 的「单主子包类型的家」、收窄 0033 在 domain 的「共享内核」措辞（注记见各篇） |
| [0056](0056-failure-reported-by-orchestrator.md) | 失败的上报收敛回编排层——`publishFailure` 私有化（只剩「落盘失败后的最后一帧」两处内部调用），trigger 的 `onRunFailure` 退化为日志钩子 | 已接受，已落地（2026-11-24；`npm run check` 绿）；部分调整 0047 决定 2 的「公开面新增 `publishFailure`」 |
| [0057](0057-approvals-batch.md) | 审批成批——`approval_request` / `approval_settled` 各带一个数组，`POST /api/sessions/{id}/approvals` 一次收整批答案并要求覆盖全部待审批；窗口一张卡片、每项单独选、统一提交 | 已接受，已落地（2026-11-26；`npm run check` 绿，approval / subscribe / mux 系列 smoke 全绿）；取代单项端点与单项帧，`respondApproval` 退为批入口的包装；**决定 1 的下行半（两个差量帧与 `MuxWatcher.pending`）由 [0060](0060-session-phase-and-approvals-as-state.md) 取代**（同日） |
| [0058](0058-ws-controller-and-connection-record.md) | ws 面也有 controller——`MuxController`（`controllers/mux.ts`）每进程一份、构造只收 `agent`、把 `connection` 当参数接；`MuxConnection` 退成值（`{ wire, watching, overviewBacklog, stopped, disposed }`），`MuxServer` 不再知道 `agent` | 已接受，已落地（2026-11-26；`npm run check` 绿，mux 系 smoke 全绿，协议零变化）；取代 0025 的决定 2 与分层表的 `mux` 行（注记见该篇）；**决定 1–4 与「`wire` 一个字不动」由 [0059](0059-two-object-connection.md) 取代**（注记见该篇） |
| [0059](0059-two-object-connection.md) | 连接只有两个对象——`WebSocketConnection` 吸收 `Wire` 与 `FrameSink`（协议 + 写侧队列/背压/心跳），`MuxConnection` 吸收 `MuxController`（状态 + 动词）；`MuxServer` 回到 `(agent, options)` | 已接受，已落地（2026-11-26；`npm run check` 绿，subscribe / backpressure / mux / stream / approval / boot 全绿，协议零变化）；取代 0058 的决定 1–4 与 0024 的 `wire` 分层表行；**决定 1–3 由 [0061](0061-ws-controller-restored.md) 取代**（同日；`Wire` / `FrameSink` 的并吞保留） |
| [0060](0060-session-phase-and-approvals-as-state.md) | 会话状态收成一个闭合联合 `SessionPhase`（`idle` / `running` / `retrying` / `awaiting_approval`），审批作为 `status` 帧的全量字段（空数组也带）；删除两个审批差量帧、按观看的 `pending` 影子表与 `approvalDiff` | 已接受，已落地（2026-11-26；`tsc` 两次、`check-tokens`、`check-layering` 与相关 smoke 绿，两处与本次无关的既有失败见正文）；取代 0057 决定 1 的下行半，0057 的决定 2–4 保留 |
| [0061](0061-ws-controller-restored.md) | ws 面恢复 controller——`MuxController`（`controllers/mux.ts`）每进程一份、构造只收 `agent`、方法收 `(connection, 帧里的参数)`；`MuxConnection` 退回一份记录（`types.ts`，`socket` / `muxWatcherMap` / `pendingRowList` / `cancelGlobalSubscription` / `disposed`）；`MuxServer` 收 `(controller, options)`，`handle` 解析帧后分派 | 已接受，已落地（2026-11-26；`npm run check` 绿，mux / subscribe / stream / approval / backpressure 五个 smoke 全绿，协议零变化）；取代 0059 的决定 1–3，实质恢复 0058 的决定 1–3（`Wire` / `FrameSink` 的并吞保留）；**交付契约与连接字段由 [0062](0062-subscriptions-own-delivery-order.md) 取代**（同日） |
| [0062](0062-subscriptions-own-delivery-order.md) | 订阅所有权与交付顺序收进编排层——订阅以 owner 键控、baseline-first 与重发都在编排层，`MuxConnection` 只剩 `socket`，`MuxController` 四动词，`MuxServer` 以连接集合判活 | 已接受，已落地（2026-11-26；`npm run check` 绿，subscribe / mux / stream / approval / backpressure / boot 全绿，协议零变化）；取代 0061 的决定 2 与「保留的不变量」第 2、3 条、0047 的决定 1/2/5 与后果的「连接持有连接 × 会话」半（注记见各篇） |
| [0063](0063-connection-is-socket.md) | 连接就是 socket——删掉只剩一个字段的 `MuxConnection` 与 `createMuxConnection`，`WebSocketConnection` 直接当订阅 owner；`MuxController` 四动词与 `MuxServer` 直接收它，`accept` 收成 `Promise<void>` | 已接受，已落地（2026-11-26；`npm run check` 绿，subscribe / mux / stream / approval / backpressure / boot / mux-live / frame / liveness 全绿，协议零变化）；取代 0062 决定 6 的「连接只剩 `socket`」那半（注记见该篇） |
| [0064](0064-cwd-scoped-lists.md) | 列表读取按客户端 `cwd` 收窄——`GET /api/directories?cwd=`、`GET /api/sessions?cwd=` 与 `/mux?cwd=` 同一个过滤词，缺席落回服务器目录；快照字段 `workDir`→`cwd`（兼容读、版本不动、不迁移）；全局订阅 `cwd` 与 `baseline` 均必填 | 已接受，已落地（2026-11-27；两个 tsc、`check-tokens`、`check-layering` 绿，smoke 见正文；已知红为票前既有与 HEAD 已删端点的遗留，与本篇无关）；部分取代 0062 决定 5、0027 的「mux 无法按目录压制增量」后果、0014 的列表过滤措辞（注记见各篇） |

## 写法

- **正文用中文**，代码标识符、路径、命令、API 名、线上协议保持英文（与仓库其余文档一致）。
- 一份 ADR 至少要有四件东西：**背景**（被改主意前的形态，以及当初为什么这么定）、**决定**、**后果**（换来了什么、背上了什么）、**不可逆性与代价**。写"为什么改主意"的 ADR 再加两节：**被取代的是什么**（逐条对照）与**没有被取代的**（明确不动、读者不该一起重开的东西）。
- 只记**已定**的。未定的写成"尚未决定"，未确认的事实单独列一节，并说清哪些判定**不依赖**它们——否则下一个人会把猜测当结论。
