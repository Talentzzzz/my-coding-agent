# 04 — 术语表与架构文档同步：三槽、冻结半、起点在入口写

Type: task
Status: done
Blocked-by: 01, 03

## 目标

让「实况」与「词」跟代码一致：`CONTEXT.md` 的 `RunInput` 词条收成三槽并给循环入参里的那一半一个名字，
请求容器词条补一句它不再整只进循环；`docs/architecture.md` 的循环一节同步。**不写理由**——理由归
`docs/adr/0080-runinput-frozen-half.md`（票 03），这里只链接。

## 指针

- Spec：`.scratch/runloop-input-shrink/spec.md` 的 Implementation Decisions 末节「文档与决定记录」与
  User Stories 19–23。
- `CONTEXT.md`：
  - `**RunInput**` 词条（约 L37–46）——现在是「四个槽 … `prompt` …」。
  - `**Context（请求容器）**` 词条（约 L109–112）。
  - 词条的写法约定：一句定义 + 括号内的出处 + `_Avoid_:` 一行；术语用代码里的概念词，不用 `_Avoid_` 的
    同义词。
- `docs/architecture.md`（循环一节约 L223–233，另 L30 / L46 / L296–320 / L364 有相关句子，逐条 grep）：
  - 「入口递给循环的入参只有四样值——`sessionId`、`cwd`、请求窗口与一条待写的消息」。
  - 「消息**不在这里落盘**，它在引擎的第一个取走点才写进账本」。
  - 「user 消息在它们的取走点写进 JSONL 文件（运行自己的 prompt 与排队消息都是先写后回显）」。
  - 「所有 user 消息的落盘点都在取走点上…启动一次运行的那条 prompt 在第一个取走点」。
  - 「第一条 user 消息由引擎在第一个取走点写…出生请求的文件出现在运行起步之后、第一次 drain 那一刻」。

## 改动

### 1. `CONTEXT.md`

- 重写 `**RunInput**` 词条：一次运行的入参，**三个槽**——`sessionId`、`cwd`（两个作用域值）、`context`
  （**请求窗口的冻结半**：`system` + `tools`；走同一只 `Context` 类型、去掉 `messages`）；`messages` 不在
  入参里，它每轮由 `prepareRequest` 从账本重放；起点消息由入口在 `runFromStart` 写，循环不认识任何起点
  （`RunStart` 三变体在入口被兑现）。保留「全部是值：没有方法、没有账本袋、没有会话状态」那段与
  出处链（0071 / 0074 / 0076 / 0078 / 0079 / 0080）。`_Avoid_:` 加一条「把 `messages` 说成循环的输入」。
- 新增词条 `**请求窗口的冻结半**`（放在 `RunInput` 与 `Context（请求容器）` 之间或之后，紧邻后者）：
  请求容器进循环的那一半——`system` 与 `tools`，整轮一份、运行期间不变；`messages` 不在其中，它每轮
  重放。`_Avoid_`: 把它叫成「上下文」「context」（那是容器与策略的名字）。
- `**Context（请求容器）**` 词条补一句：它整只只交给 `ModelPort.request` 与 `prepareRequest` 的产物；
  进循环的只有它的冻结半（ADR-0080）。
- 同一批口径的词（若在正文里出现「四个槽」「第一个取走点写 prompt」）一并改掉；不新增与本 spec 无关的词条。

### 2. `docs/architecture.md`

- 循环一节的入参句：**三样值**——`sessionId`、`cwd`、请求窗口的冻结半（`system` + `tools`）；`messages`
  每轮由 `prepareRequest` 从账本重放；起点消息由入口在循环之前写、在循环之前回显（ADR-0080），
  恢复遍住 `runFromStart`（ADR-0079）。
- 「消息不在这里落盘 / 在第一个取走点才写」那句：改成「排队消息在各自的取走点写；运行自己的那条在
  入口、循环之前写——两者都是先写后回显」。
- 事件序的反向引用（`agent_start` → 起点写入 → 起点回显 → 第一个 `turn_start`）在合适位置写一次，
  别把 `turn_start` 说成「包住用户消息」。
- 落盘点表（「所有 user 消息的落盘点都在取走点上」那段）与出生段（「文件出现在第一次 drain 那一刻」）
  按新事实改写，并保留「202 只承诺已接受、运行已在飞」。
- 每处新事实后面挂 `[ADR-0080](adr/0080-runinput-frozen-half.md)` 链接；已存在的 0066 / 0002 链接按新措辞
  调整（它们仍在讲「先写后回显」的那一半）。

## 判据（DoD）

- 全仓再 grep 一遍过期说法：`第一个取走点`（只应剩排队消息的语境）、`四个槽`、`RunInput.prompt`、
  `请求窗口与一条待写的消息`、`在取走点写进账本`——每一处要么改掉，要么确实与新事实一致。
- 所有新增/保留的 ADR 链接都指向存在的文件；`CONTEXT.md` 与 `architecture.md` 不写理由（只链接）。
- 中文正文、标识符 / 路径 / 命令 / API 名保持英文。
- `npm run check` 绿（确认没顺手动到代码）。

## 提交与合并

- 分支：`ticket/04-glossary-architecture`；worktree 由 lead 建好，基点 = `integration/runloop-input-shrink`
  的 tip（01、02、03 已合并）。
- 完成前把 integration tip merge 进本票分支。
- 把本票 `Status:` 改成 `done`，追加 `## Result`（改了哪些条目/句子、grep 的复核结论）。不要 merge 到
  integration。

## Result

### 改了什么

`CONTEXT.md`（3 个词条）

- `**RunInput**` 重写：四槽 → 三槽（`sessionId` / `cwd` / `context` = **请求窗口的冻结半**，同一只
  `Context` 类型去掉 `messages`）；写明 `messages` 不在入参、每轮由 `prepareRequest` 从账本重放；起点
  消息由入口在 `runFromStart` 写与回显、循环不认识任何起点；出处链补 ADR-0080；`_Avoid_` 加「把
  `messages` 说成循环的输入」。
- 新增 `**请求窗口的冻结半**`（住「类型与边界」，紧邻 `Context（请求容器）` 之前）：请求容器进循环的
  那一半——`system` 与 `tools`，整轮一份、运行期间不变；`messages` 不在其中；`_Avoid_` 写明不叫
  「上下文」「context」。
- `**Context（请求容器）**` 补一句：整只容器只出现在 `prepareRequest` 的返回值与 `ModelPort.request`
  的实参里；进循环的只有它的冻结半（ADR-0080）。

`docs/architecture.md`（9 处，含 L30 的两句）

- domain 概述（L30）：`RunInput` 枚举改三槽 + 冻结半（挂 0071 / 0080）；运行链补 `startRun →
  runFromStart`。
- 循环一节开头（L225）：入参句改「三样值」，补 `messages` 每轮重放、起点在 `runFromStart` 写与回显，
  挂 0078 / 0076 / 0079 / 0080。
- 步骤 3（L229）：拆成「启动运行的那条由入口在循环之前写并回显（0080）／流式期间到达的进队列、取走点
  写（0002）」。
- 步骤 7（L233）：拆成「排队消息在各自取走点写 / 运行自己的那条在入口、循环之前写，两者都先写后
  回显」。
- 新增一段（L235）：事件序 `agent_start` →（有悬空调用时）恢复遍事件 → 起点 `entry_appended` → 起点
  回显的 `message_start(user)` / `message_end(user)` → 第一个 `turn_start` → 请求；并写明 `turn_start`
  不再包住该轮的 user 消息。
- 「流式期间的输入」开头（L312）：入口写起点（0080）／排队消息取走点写（0002），删掉「两者都在各自
  取走点」。
- 落盘点段（L321）：标题句改「user 消息的落盘点有两条」；「回显从不落盘 user 消息」扩到入口与循环
  两处；202 的出处补 0080。
- 出生段（L366）：第一条 user 消息由入口在循环之前写（0080），文件出现在「运行启动之后、进入循环之前
  那一刻」；补「写盘早于任何 `turn_start`，不再留下孤立 `turn_start`」。
- 请求流程图（L571）：运行链补 `startRun → runFromStart`。

理由一律只挂 `[ADR-0080](adr/0080-runinput-frozen-half.md)` 链接，未复述论证。

### grep 复核（全仓）

| 词 | 全仓 | `CONTEXT.md` / `docs/architecture.md` | 其余 |
|---|---|---|---|
| `第一个取走点` | 18 | **0** | 11 在 `docs/adr/**`（历史记录；0066 已带 0080 注记）；7 在代码注释（见下） |
| `四个槽` | 3 | **0** | 3 在 `docs/adr/**`（0071 / 0073 的历史决定） |
| `RunInput.prompt` | 2 | **0** | 2 在 `docs/adr/0080-runinput-frozen-half.md`（本批决定记录，写明它退场） |
| `请求窗口与一条待写的消息` | 0 | 0 | — |
| `在取走点写进账本` | 1 | 0 | 1 在 `docs/adr/0007-loop-merged-into-agent.md`，语境是排队消息（与新事实一致） |
| `第一次 drain` | 3 | 0 | 2 在 `docs/adr/0066`（历史与注记）；1 在 `packages/domain/src/agent/agent.ts:1068`（旧口径） |

ADR 链接：两个文件里 62 个不同的 `adr/*.md` 链接逐个 `Test-Path`，全部存在（含新增的 0080）。

### 票面禁区内仍有的旧口径（未改，需另开一票）

`第一个取走点` / `第一次 drain` 在代码与脚本注释里还剩 7 处，说的都是启动运行的那条 prompt（新事实：
入口、循环之前写）：`packages/domain/src/agent/agent.ts:1067`、`:1068`、`:1078`、`:2649`；
`packages/trigger/src/controllers/sessions.ts:374`、`:383`；`packages/web/src/state.ts:577`；
`scripts/smoke-stream.ts:139`。本票硬约束禁止改 `packages/**` 与 `scripts/**`（ADR 归票 03），所以只
记录、未动。它们与本票改出来的文档口径直接冲突，建议由 lead 另开一张只同步注释的小票。

### 验证

- `npm run check`：**exit 0**（根 tsc + web tsc + token 审计 `137 defined, 111 referenced` + 分层守卫
  `ok`）。纯文档改动，未碰代码。
- merge：`git merge integration/runloop-input-shrink` → **Already up to date**（基线就是 91080c1）。

### 与票面的偏离

1. 票面点名 `docs/architecture.md` 的循环一节与 L30 / L46 / L296–320 / L364；额外同步了请求流程图的
   运行链（L571），因为 `runFromStart` 现在是入口与循环之间的一站，旧链少了它。L46 是工具表里的
   「引擎是编排层的私有方法」，不涉及本次事实，未动。
2. 硬约束（不改 `packages/**`、`scripts/**`）与 DoD「`第一个取走点` 只应剩排队消息语境」在代码注释上
   冲突；按硬约束执行，结论如实记在上一节。
3. `docs/adr/**` 里 0079 / 0067 / 0069 仍有旧措辞（历史决定记录；票 03 只给 0066 / 0002 / 0071 /
   0079 加了注记）；按「不改 ADR」不碰。
