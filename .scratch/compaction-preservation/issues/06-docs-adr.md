# 06：ADR-0100 与文档

Status: resolved

Blocked by: 01, 02, 03, 04, 05

Type: task

## 范围

把 01–05 的实际决定写成一条新 ADR，并改掉所有还在描述旧口径的文档。行号与逐字引文见
`C:\Users\a1368\Desktop\mc-worktrees\notes\exploration-docs.md`（§1、§2、§3、§6），格式规矩见
`docs/adr/README.md`。先读 [`../decisions.md`](../decisions.md) 全文，再读 01–05 的票面与结果。

## 新 ADR

`docs/adr/0100-compaction-reuses-the-request-prefix.md`，标题
`# 0100：压缩请求复用本请求的前缀，检查点分四块保留`。

- **编号**：本分支基线（`master` 113b6e2）最高是 0097；**0098 / 0099 已被同期两条分支占用**
  （用量汇总、上下文计量），所以本分支用 0100，并在文首一句说明与 0098/0099 无取代关系。
- 必备四节（README 的规矩）：背景 / 决定 / 后果 / 不可逆性与代价；按需加"被取代的是什么"与
  "没有被取代的"。
- 决定至少覆盖：① 压缩请求 = 本请求骨架（system 消息 + 项目指示消息 + 工具声明 + 账本投影）
  + 末尾一条摘要指令，`cacheRetention` 用运行默认；② 检查点四块（`<compaction-summary>` /
  `<user-messages>` / `<loaded-skills>` / `<recent-reads>`）与各自的预算、总量上限、降级规则、
  "没变小就不写"的闸门（数字抄 decisions §3，与代码常量逐一对齐）；③ 跨压缩续传由代码按标签
  抠出并合并（同键取新），不靠提示词；④ 项目指示 `collect(cwd)` 只读当前工作目录一层；
  ⑤ 点名技能不再展开、改为"先 read"强指令；⑥ 账本零变化（entry 形状、标签、版本都不动）。
- **被放弃的选项**必须点名 spec 的两个：技能正文进 system prompt（每请求重发、压缩够不着、
  与 ADR-0042 的清单形状冲突）；保留原工具结果（正文会吃回刚腾出的空间、反查路径要扫账本）。
- **没有被取代的**要点名：ADR-0037（切点与标签）、0042（清单形状）、0048（收取时机）、
  0051（整请求口径）、0053（选项族）、0081/0082/0084（窗口）、0096（前置消息）、0097（行地址）。
- 若代码里的常量与 decisions §3 有出入，以代码为准并把真实数字写进 ADR，回来改 decisions。

## 编辑既有文档

- `docs/adr/README.md`：清单末尾（0097 之后）插入 0100 一行。
- `docs/adr/0053-model-port-the-only-road.md`：在 `cacheRetention: "none"` 那处补一条**注记**
  （不新开取代 ADR）：该实参今天不再传 `"none"`，改用运行默认。
- `docs/architecture.md`
  - §压缩 374 行那段"摘要不逐字保留任何东西"重写：保留项进检查点四块，切点与"只保留在飞那一轮"
    不变。
  - 376 行整段重写：压缩请求的形状（骨架 + 末尾指令、无专用 system prompt、工具声明原样、
    `cacheRetention` 运行默认）；保留 `stopReason` 校验、`compaction` entry 四字段、
    `compaction_failed` 不抛出三件事。
  - 222 / 227 行（请求流程的排序句）：`[system] + [项目指示] + [窗口]` 在普通请求上不变，
    压缩是"同一骨架 + 末尾指令"，压缩后是 `[system] + [项目指示] + [检查点] + [之后的新消息]`。
  - 236 行（工具契约）：压缩请求带同一份声明数组。
  - 49 行（技能子包）：删"点名展开"，改为"清单 + 先 read 强指令"。
  - 84 行（context 包）：`ContextRequest` 多收骨架、摘要用运行默认缓存策略、检查点四块。
  - 288–289 行（事件表）：`compaction.summary` = 最终检查点正文；`compaction_failed` 多
    "没变小"分支。
  - 607 / 616 行：pi 提示词对不再作为独立请求的 prompt；"未验证"的范围重述。
- `CONTEXT.md`：context 条目（去掉 `cacheRetention: "none"` 的说法、补骨架与四块）、
  压缩的算法半（四块 + 前缀复用 + 从账本选取）、skill 条目（点名不展开、加"先 read"）、
  Agent 条目（项目指示只认 cwd 一层）；**新开一条「项目指示（project instructions）」词条**
  （作用域一层、每请求前置、不进账本、压缩够不着）；「请求窗口的冻结半」与「Context（请求容器）」
  各加一句"冻结半就是压缩请求必须逐字节复用的前缀"。
- `AGENTS.md` 的 `## 术语`：project instructions 那行补"只收当前工作目录一层"；compaction 那行
  补"检查点分块"。
- `docs/notes.md`：核对后若确无冲突条目，不动；有则按既有格式补。

## 断言

- 文档里不再有"摘要不逐字保留任何东西"、`SUMMARIZATION_SYSTEM_PROMPT`、"点名即装载/展开"的
  现役说法（历史 ADR 的原文当然保留）。
- ADR 里写的预算数字与 `checkpoint.ts` 的常量逐一相等（逐条对照一遍）。
- `docs/adr/README.md` 的清单与文件名一致。

## 验收

```bash
npm run check
node scripts/check-layering.ts
```

`check` 全绿即可；文档不改行为，但 `check` 会扫注释里的引用。

## 结果

已完成（2026-11-30，worktree `C:\Users\a1368\Desktop\mc-worktrees\t06`，分支 `ticket/06-docs-adr`）：
提交 `0b572fc`；`git merge integration/compaction-preservation` → `Already up to date`（tip `14e5fb4`，
无冲突，HEAD 未变，故合并后无需复跑）。

改动（6 个文件，+370 / −24）：

- 新增 `docs/adr/0100-compaction-reuses-the-request-prefix.md`：标题与四节（背景 / 决定 / 后果 /
  不可逆性与代价）+ 被取代的是什么 / 被放弃的选项 / 没有被取代的；文首编号说明（基线最高 0097，
  0098 / 0099 已被同期两条分支占用，本篇与它们无取代关系）；预算数字逐条抄自 `checkpoint.ts` 实常量。
- `docs/adr/README.md`：在 0097 行之后插入 0100 一行（清单与文件名一致）。
- `docs/adr/0053-model-port-the-only-road.md`：决定 2 的 `cacheRetention: "none"` 处加 2026-11-30
  注记——该实参改为运行默认（省略即 `"short"`），「谁决定」与选项族不变，不新开取代 ADR。
- `docs/architecture.md`：§压缩 374 / 376 两段重写（四块保留；骨架 + 末尾指令、无专用 system prompt、
  工具声明原样、`cacheRetention` 运行默认；保留 `stopReason` 校验、`compaction` entry 四字段、
  `compaction_failed` 不抛出）；请求流程 222 / 227 的排序句（普通请求 `[system] + [项目指示] + [窗口]`
  不变，压缩是同一骨架 + 末尾指令，压缩后为 `[system] + [项目指示] + [检查点] + [之后的新消息]`）；
  236 工具契约补「压缩请求带同一份声明数组」；49 / 84 / 157 / 162 与端口表 74 / 75 的「点名展开 /
  命中带 content / collect 向上爬」旧口径；事件表 288–289（`compaction.summary` = 最终检查点正文、
  `compaction_failed` 多「没变小」分支）；607 / 616 的 pi 提示词对与「未验证」范围。
- `CONTEXT.md`：context 条目（去掉 `cacheRetention: "none"`，补骨架与四块）、压缩的算法半（四块 + 前缀
  复用 + 从账本选取）、skill（点名不展开、加「先 read」）、Agent（项目指示只认 cwd 一层）；**新开
  「项目指示（project instructions）」词条**（作用域一层、每请求前置、不进账本、压缩够不着）；
  「请求窗口的冻结半」与「Context（请求容器）」各加一句「冻结半就是压缩请求必须逐字节复用的前缀」。
- `AGENTS.md` 的 `## 术语`：project instructions 补「只收当前工作目录一层」；compaction 补「检查点
  分四块」。
- `docs/notes.md`：已核对（压缩 / 缓存 / 前缀 / 技能 / 项目指示均无条目），未改。

ADR 的决定清单（简写）：① 压缩请求 = 本请求骨架（system + 项目指示 + 工具声明 + 账本投影）+ 末尾一条
摘要指令，`cacheRetention` 用运行默认；② 检查点四块（`<compaction-summary>` / `<user-messages>` /
`<loaded-skills>` / `<recent-reads>`）与各自预算、总量上限、降级顺序、「没变小就不写」；③ 跨压缩续传
由代码按标签抠出并合并（同键取新），不靠提示词；④ 项目指示 `collect(cwd)` 只读当前工作目录一层；
⑤ 点名技能不再展开、改为「先 read」强指令；⑥ 账本零变化（entry 形状、标签、版本都不动）。

实际常量（ADR 与 `checkpoint.ts` 逐条对齐）：总量 `2_000` / `20_000`；份额 `0.4`（用户原话）/
`0.35`（技能）/ `0.25`（最近读）；`40` 条 user 消息；`5` 条最近读；单条 `5_000` / `4_000` token；
`budget = min(20_000, max(2_000, floor(compactionThresholdFor(window) * 0.1)))`；触发线
`window − 33_000`（小窗口取一半）；摘要 `maxTokens = floor(0.8 × 16_384)`（13_107；模型上限
8_192 时 8_192）；降级条目文本逐字一致。

命令与 exit code（最终工作区上跑）：

```
npm run check                → 0（tsc 两处 + tokens ok 137/111 + layering ok）
node scripts/smoke-tools.ts  → 0（all tool checks passed，含 checkpoint blocks / canned compaction）
```

grep（这台机器的 PowerShell 里没有 `grep` 命令，用仓库的搜索工具在指定路径上核）：

- `SUMMARIZATION_SYSTEM_PROMPT`：`packages` / `scripts` / `docs/architecture.md` / `CONTEXT.md` /
  `AGENTS.md` **零命中**；只有新 ADR-0100 提到它（说明它退场），属有意保留。
- `点名展开|展开进提示词|不逐字保留任何东西`：上述路径**零命中**；历史 ADR `0079` / `0095` 仍含
  「点名展开」（当时的现役口径，按「历史 ADR 原文保留」的规矩不动）。
- `cacheRetention: "none"`：上述路径**零命中**（0053 的新注记与本 ADR 的叙述除外）。

偏差 / 文档与代码的差异（均未改代码、未改 decisions）：

- decisions §3 写 `clamp(compactionThresholdFor(contextWindow) × 0.1, 2_000, 20_000)`；代码先
  `Math.floor` 再夹（`checkpointBudgetFor`）。ADR 按代码写成 `floor(threshold × 0.1)`。
- decisions §3 没写 `<user-messages>` 的「至少留 2 条」下限；代码是
  `minimumKeptUserMessages = Math.min(2, userTextList.length)`，所以该块的份额是软上限。ADR 如实写明。
- 额外修了票面清单之外的旧口径（不修就会与票 05 的代码直接矛盾）：architecture 端口表的
  `collectSkills(cwd, designatedNames?)` 与「命中带 `content`」、目录布局两处「点名展开」、
  §分层里技能段的「展开后的 prompt 进账本与上下文」。
- 编号：本 worktree 只有到 0097，没有 0098 / 0099 文件；0100 与其无取代关系，已在 ADR 文首写明。

