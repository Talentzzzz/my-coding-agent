# 04 — 术语表与架构文档同步：三槽、冻结半、起点在入口写

Type: task
Status: open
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
