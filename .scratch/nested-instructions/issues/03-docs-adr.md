# 03：ADR 0101 与文档收账

Status: resolved
Blocked by: 无（与 01 并行；名字以 01 号票的表格与 `../spec.md` 为准。集成分支上 01 落地后，动笔前读一遍最终代码）

本票只写文档，不碰代码。读者是未来改引擎的人：他们要知道两条通路分界在哪、为什么「已加载」不落盘。

## 做什么

1. `docs/adr/0101-nested-instructions-load-on-demand.md`（编号 0101：0099 已被在飞的上下文计量工作占用，
   0100 是另一条线上已合的压缩前缀 ADR，不重号）。分节照 0096 的篇幅，写清：
   - **为什么懒加载走账本行而不是每请求重放**：窗口是账本的投影（ADR-0035），行让重放逐字可复原；每请求
     重放会另造一份「什么进过上下文」的侧写状态。
   - **与 ADR-0096 的两条通路分界**：启动集是运行级（请求开头、不进账本、每次运行重收），懒加载是会话级
     （跟着工具结果进账本、压缩即消失）；两者共用同一个 `<system-reminder>` 外框与同一份标签规则。
   - **「已加载」是推导量**：`SessionLedgerView.loadedInstructions` 由活跃链加压缩切口现算，分支变短、压缩
     清空、fork 继承、resume 复原都不需要各自的账；`SessionState` 不缓存它。
   - **预算取舍**：单文件 40,000 字符上限（超了送开头 + 一句指路），不设单轮总量上限——压缩是阀门
     （ADR-0037 的阶梯本来就在量整个请求，ADR-0051、0099）。
   - **触发口径**：`read` / `write` / `edit` 三个工具、只认成功结果、路径同 `resolveToolPath`；
     `grep` / `glob` / `bash` 不触发（Claude Code 的 bash「算作读」清单要按平台分 sh/cmd，第一版不做）。
   - **事件与快照**：`instruction_loaded` 只带显示用相对路径；投影出的 user 消息没有消息 id、不进
     `SessionSnapshot.messages`，客户端零改造（除那一行提示）。
2. `docs/architecture.md`：项目指示那节补第二条通路与两个端口动词；请求流程处说明「启动集那条 + 窗口里的
   懒加载行」。
3. `CONTEXT.md`：术语表加 nested instructions（懒加载的项目指示）一条；`project instructions` 词条补两句
   两条通路的分界。
4. `docs/notes.md` 若已有与新端口/事件同族的坑，追加一条；没有就不写。

## 约束

- 中文散文，标识符/路径/命令/协议名英文；ADR 形状照 0096。
- 不发明与代码不符的名字：以集成分支上的代码为准（端口动词、事件负载、上限数字、行种类 `type: "instruction"`）。

## 验收

- 文档与代码逐项对得上（名字、事件负载、40,000 这个数字、`type: "instruction"`）。
- `npm run check` 绿（文档不影响，仍跑一次）。
- 收尾合并集成分支 tip。

## Comments

### 2026-11-30 完成（ticket/03-docs-adr）

- 新增 `docs/adr/0101-nested-instructions-load-on-demand.md`。分节：**背景**、**两条通路的分界**（对照表
  + 共用外框/标签、路径不相交）、**决定**（7 条：账本行 vs 每请求重放、`loadedInstructions` 是推导量、
  触发口径、策略住 domain/读盘住 infra、40,000 上限与不设单轮总量、事件与快照、以及被放弃的替代方案）、
  **后果**、**不可逆性与代价**（4 条）、**没有被取代的**。
- `docs/architecture.md` 收账五处：分层表的「提示词、压缩、视图收缩」行（两个对外方法）、
  「分层与端口」_port 表（`collect` 标注为启动集 + 新增 `collectBelow` 行、会话文件对 17→18 个成员并加
  `recordInstructionLoaded`）、同一节的项目指示散文（第二条通路）、目录布局（`instructions/`、端口、infra、
  组合点四处）、循环端到端（总述 + 第 4 步「启动集那条 + 窗口里的懒加载行」+ 第 5 步批后收账）、会话事件
  联合（`instruction_loaded` 成员 + 成员表一行）、请求流程代码块（批后一条）。
- `CONTEXT.md`：新增 **nested instructions** 与 **project instructions** 两条术语（术语表里原本没有
  `project instructions` 词条，所以两条一起加，两条通路的分界写在后者），并在 **Agent（编排层）** 词条补
  一句第二条通路。
- `docs/adr/README.md` 清单加 0101 一行（编号 0099 不在本分支上、0100 属于另一条线，按票取 0101）。
- `docs/notes.md` **未动**：它的「验证过的陷阱」一节只有传输时代（EventSource / claim / announce）那一族，
  没有与「新端口 / 新会话事件」同族的条目；按票的「没有就不写」处理。批后 `adoptView` 换数组那件事写进了
  ADR 的*后果*与 architecture 第 5 步，不另开 notes 条目（ADR 是理由唯一的家）。
- 名字全部取自 01 号票的表格与 `../spec.md`：`NESTED_INSTRUCTIONS_TITLE`、`nestedInstructionOf`、
  `NestedInstruction`、`SessionLedgerView.loadedInstructions` / `Session.loadedInstructions`、
  `{ type: "instruction_loaded"; path }`、`collectBelow` / `recordInstructionLoaded`、
  `instructionsBelow`、`InstructionJson`（`type: "instruction"`）、`MAX_NESTED_INSTRUCTION_CHARS = 40_000`。
  **动笔与合并时 `integration/nested-instructions` 的 tip 仍是 spec 提交（`9aedf97`），01 / 02 的代码尚未
  落地**，所以 ADR 的状态行与 README 清单行都写成「已接受（落地随 01 / 02）」，没有伪造 `check` / smoke 的
  结果；实现票落地后若名字有出入，改的应是这两处措辞而不是代码。
- 验证：`npm run check` 两次都绿（tsc 两次 + `check-tokens` 137 defined / 111 referenced + `check-layering`
  无违例）——合并前后各一次；`git merge integration/nested-instructions --no-edit` 回答 `Already up to date`。
  这是文档票，没有新增/改动任何 `packages/**`、`scripts/**` 文件，也没有跑 smoke。
- 未做：`AGENTS.md` 的 `## 术语` 索引里 `project instructions` 那一行仍只说启动集（票未要求；若要收，
  建议由 01 / 02 落地后的票一并改）。

