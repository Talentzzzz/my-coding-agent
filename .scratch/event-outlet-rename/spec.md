# 事件出口改名：`handleEvent` 收进来，`publishEvent` 发出去

Status: done（单票规格：一次纯改名，已合入 `master`（`b557027`，rebase 到 `d98cd5c` 之上、快进合并，
master 上只多这一个提交）；ADR 取 0102——0100 已在 master、0101 被嵌套指示分支占用。
验收见文末「落地记录」。）

## 问题陈述

这不是一个面向终端用户的功能：界面、帧、账本、审批都不会有任何变化。要解决的问题全部落在读代码、
排障与实施的人身上——**事件出口这一层的名字在说谎，而且同一条链上说了三个不同的词**：

1. **`dispatchEvent` 听起来只负责分发，实际什么都干。** 它是引擎与编排层之间唯一的事件接口：
   写账本、改活半（`partial`、队列）、投影状态、发布给订阅者。可读 `runLoop` 的二十几处
   `await this.dispatchEvent(...)`，看不出其中一次会落盘；要知道这一点，必须先跳进方法体或读到
   JSDoc 的第三行。
2. **它站在接收端，却留着发送端的名字。** 合并进 `Agent` 之前，这条链路的两端本来是
   `dispatchEvent`（引擎侧发送）与 `handleEvent`（`Agent` 侧接收）；合并时两端合一，名字留了发送端
   那一个。今天的 `dispatchEvent` 就是当年的接收端，还要顺手把发送也做了。
3. **`emitEvent` 是类里孤零零的 `emit*`。** 同一个类里已经有 `publishState` / `publishRow` /
   `publishFailure` 三个 `publish*`，它们都在做同一件事——把已经发生的事实交给观察者。
   `emit` 是 Node EventEmitter 时代的词，可本类没有 emitter。
4. **工具批的出口字段跨一次边界就换一个词。** `ToolBatchContext` 上的字段叫 `emit`，落点叫
   `dispatchEvent`，再往里还有 `emitEvent`。读工具服务的代码，得先在脑子里维护一张
   「emit = dispatchEvent = 落账 + 扇出」的对照表。
5. **文档、注释与 ADR 里有一百多处引用这些名字**，其中若干处是「名字 → 行为」的纠正句（「它落盘并
   扇出」）。名字越准，这类纠正句就越少。

改名的真正阻力不在代码——这些方法全是 `Agent` 的私有方法，调用点全部由编译器覆盖——而在文档：
已接受的 ADR 是历史记录，不能改写；名字却活在正文里。所以这件事同时是一次文档编排。

## 方案

一次**纯改名**：零行为变化、零线上帧变化、零账本变化、零事件类型变化。

- **`Agent.dispatchEvent` → `Agent.handleEvent`。** 引擎把事件交进来，它在这里处理：落账、改活半、
  发布。名字回到它在 0007 合并前所属的那一端（接收端）。
- **`Agent.emitEvent` → `Agent.publishEvent`。** 先把事件折成侧栏行的增量扇给全局通道，再交给这条
  会话的订阅者。它与 `publishState` / `publishRow` / `publishFailure` 归入同一个词族。
- **`Agent.emitQueueUpdate` → `Agent.publishQueueUpdate`；`Agent.emitConfigChanged` →
  `Agent.publishConfigChanged`。** 两者都只是拼一只事件再交给发布出口，是同一族的成员，留着
  `emit*` 前缀会让新名字显得孤立。
- **`ToolBatchContext.emit` → `ToolBatchContext.handleEvent`。** 工具服务把事件交回编排层的那条路，
  与它最终落到的方法同名；一次跳转就到位。
- **文档跟着改名，历史 ADR 不改写。** 新开一篇 ADR 记「改名、决定不变」并附一张旧名 → 新名对照表，
  作为唯一的映射真相；在把名字写成决定或类型契约的那几篇 ADR 上挂一条注记指过去。当前文档
  （词汇表、架构文档）直接用新名。

改完之后自上而下读一次运行，动词是成对的：**引擎 `handle` 进来，`handle` 里 `publish` 出去；
工具批 `handleEvent` 交给编排层 `handleEvent`。**

## 用户故事

1. 作为第一次读一次运行的人，我希望事件出口的名字说出「这里在处理事件」，这样我不必先读注释才知道
   它会写账本。
2. 作为排障的人，我希望从一句引擎调用就能找到处理点，这样我不会以为事件只是被转发。
3. 作为维护者，我希望「接收」与「发布」是两个不同的词，这样我能一眼分出进、出两层。
4. 作为维护者，我希望 `publishEvent` 与 `publishState` / `publishRow` / `publishFailure` 同族，
   这样我在类里找一个动词时不用猜它叫 `emit` 还是 `publish`。
5. 作为工具服务的读者，我希望 `ToolBatchContext` 上的出口字段和我最终要读的方法同名，这样一次跳转
   就到位。
6. 作为工具服务的作者，我希望我只认识一只回调，不必知道它内部还分「接收」与「发布」两段。
7. 作为 ADR-0083 的读者，我希望那条「唯一出口」的决定仍然成立且可读，这样我不会把这次改名读成
   决定被推翻了。
8. 作为 ADR-0007 的读者，我希望知道 `handleEvent` 在合并前指的是哪一端，这样我不会把历史的两端
   读反。
9. 作为做 code review 的人，我希望 diff 里只有名字、没有逻辑，这样我能逐行确认零行为变化。
10. 作为实施 agent，我希望每一处漏改都由 `tsc` 报错，这样我不需要人肉 grep 所有调用点。
11. 作为实施 agent，我希望「行为不变」由既有 smoke 证明，这样我不必为一次改名发明新测试。
12. 作为以后 grep 这个名字的人，我希望代码里只剩一处真相；历史 ADR 里的旧名能通过新 ADR 的对照表
    找到新名字。
13. 作为读 `CONTEXT.md` 的人，我希望词汇表里的例子用现行名字，这样术语表和代码不会打架。
14. 作为读架构文档的人，我希望「事件经 `emit` 落回 `Agent.dispatchEvent`」这类句子改写成现行名字，
    这样我不会去找一个不存在的字段。
15. 作为维护者，我希望这次改名不重开任何行为决定（落账时机、扇出顺序、订阅契约、审批语义），这样
    它只是一次词汇整理。
16. 作为维护者，我希望新 ADR 的编号不撞同期分支（压缩分支已占 0100），这样合并时不用改号。
17. 作为以后想再改名的人，我希望这次的理由被记下来——哪些名字是深思过的、哪些是历史遗留——这样
    下一刀知道边界在哪。
18. 作为客户端与传输层的读者，我希望线上帧与事件类型完全不变，这样客户端一个字都不用改。
19. 作为跑验证的人，我希望改名后同一批 smoke 仍然全绿，这样「零行为变化」是可验证的，不是声称的。
20. 作为写新工具的人，我希望批上下文里的字段是自解释的（`handleEvent`），这样我不必去读编排层才
    知道它做什么。

## 实现决策

### 改名表

| 现在 | 改成 | 说明 |
|---|---|---|
| `Agent.dispatchEvent(sessionState, session, agentEvent)` | `Agent.handleEvent(...)` | 方法体、签名、`async` 都不动 |
| `Agent.emitEvent(sessionId, agentSessionEvent)` | `Agent.publishEvent(...)` | 方法体不动 |
| `Agent.emitQueueUpdate(sessionId, sessionState)` | `Agent.publishQueueUpdate(...)` | 方法体不动 |
| `Agent.emitConfigChanged(sessionId, changes)` | `Agent.publishConfigChanged(...)` | 方法体不动 |
| `ToolBatchContext.emit` | `ToolBatchContext.handleEvent` | 字段类型不变 |

### 边界与形状

- **方法体一字不动。** 这次唯一的代码变化是标识符；分支顺序、落账时机、扇出顺序、投影内容全部保持
  原样。`handleEvent` 仍收三个实参（会话状态、账本、引擎事件），仍返回 promise；`publishEvent` 仍收
  会话 id 与会话事件，仍同步。
- **`ToolBatchContext.handleEvent` 是本次唯一跨出 domain 的公开面变化。** 它是导出类型的字段，消费者是
  测试探针与 smoke 里手工构造批上下文的那一处；没有线上协议、没有 trigger / app / desktop / web
  的读者，因此不构成对外 API 的语义变更，只是字段换名。
- **字段与落点同名。** 选 `handleEvent` 而不是 `dispatch`（把刚退役的词又请回来，字段与落点再次不
  一致）、不是 `emit`（正是要退役的词）、不是 `report`（与失败上报的词汇相混）。它与 DOM
  `EventListener.handleEvent` 同形（一只事件实参），这里恰好是同一个意思：一个可以被交出去的事件
  处理器。
- **保留 `emitToolResult`。** 它在工具服务内部命名「发出一对结果事件」这个本地动作，不过服务边界；
  跟着改只会把 diff 扩到无关处。工具层保留 `emit` 不违反本决定：退役的是编排层事件出口上的
  `emit`，不是所有 `emit`。
- **保留 `publishState` / `publishRow` / `publishFailure`。** 它们已经是目标词族。
- **不改类型名与回调名**：`AgentEvent`、`AgentSessionEvent`、`SessionSubscription.event`、
  `deliverToSessionRecord`、`onRowEvent`、`deliverBaseline` 全部不动。
- **不改事件类型字符串、帧、账本格式、订阅交付契约、审批语义。**
- **文档策略**：已接受的 ADR 正文不改写；新 ADR 记决定与理由，并附旧名 → 新名对照表；在把名字写成
  **决定**或**类型契约**的 ADR 上挂一条注记指向新 ADR（`0083` 的决定 3 字面点名、`0089` 的 `emit`
  字段契约、`0075` 的示例方法名）；ADR 文件名不改（改了会断掉几十处互相链接）。其余 ADR 里的引用
  是历史叙述，保留，读的人从对照表找新名。
- **新 ADR 编号取落地时的下一个空闲号。** 0100 已被同期压缩分支占用（其票面写死），本分支预计用
  `0101`；若合并顺序变化，改写编号并在文首一句说明与相邻编号无取代关系。
- **提交形状**：一次只含改名的提交（附文档与新 ADR），不夹带任何其他改动。

## 测试决策

**什么算好测试**：只断言外部可观测的行为——发出去的帧、从账本重放出的视图、订阅交付的顺序。不断言
私有方法的名称、调用次数或内部字段。改名本身没有可观测行为，所以它不需要新的行为测试。

**缝**：**不新增缝**（已与用户确认）。唯一机械抓漏改的手段是编译：全量 `tsc` 会让每一个漏改的调用点、
字段读取与手工构造点失败——这比任何运行时断言都完整。行为不变的证据来自既有 smoke：

- `smoke-stream`：帧的形状与顺序；
- `smoke-subscribe`：订阅、baseline 与非 baseline 交付；
- `smoke-tools`：工具批的事件、结果与配置；
- `smoke-approval-recovery` / `smoke-approval-queue`：审批与恢复遍；
- `smoke-session` / `smoke-replay`：账本与投影。

按 README「验证一次构建」的清单跑；这些都不需要供应商密钥。

**先例**：0082 / 0083 / 0089 那几刀都是纯重构，落地时只跑既有 smoke、不新增缝；本 spec 沿用同一
口径。

## 不在范围内

- **不改 `emitToolResult`。** 工具服务内部的本地命名，见实现决策。
- **不改 `publishState` / `publishRow` / `publishFailure`** 等已经是目标词族的成员。
- **不改类型名、事件类型字符串、wire、账本格式、订阅契约、审批语义。**
- **不把 `SessionSubscription.event` 改名**：订阅者回调是另一个词族（观察者一侧），不是出口。
- **不重写已接受的 ADR 正文**，只加注记；ADR 文件名不动。
- **不新增依赖、不改 `check` 脚本、不加「旧名零命中」守卫**（用户已否决：那会永久留下迁移脚手架）。
- **不触 desktop / web / trigger**：它们不认识这些名字，改完自然不受影响。

## 补充说明

- **改名依据（写进新 ADR）**：0007 合并前，`dispatchEvent` 是引擎侧的发送端、`handleEvent` 是
  `Agent` 的接收端；合并后方法站在接收端却留了发送端的名字。`emit` → `publish` 则是并入类里已有的
  `publish` 家族。两条理由都不是审美，是「名字与它站的位置对不上」。
- **落地顺序建议**：(1) 代码改名 + `tsc` 修到全绿；(2) 跑既有 smoke；(3) `CONTEXT.md` 与
  `docs/architecture.md` 改现行名；(4) 写新 ADR 与三处注记、README 清单加一行；(5) 最后 grep 旧名，
  除历史 ADR 正文与新 ADR 的对照表外应零命中。
- **需要逐处过的文档**：`CONTEXT.md`（运行入参与编排层两处）、`docs/architecture.md`（domain、
  工具批、订阅三处）、`docs/adr/README.md`（清单加一行）、`0083` / `0089` / `0075`（注记）。
  其余 ADR（`0007`、`0013`、`0017`、`0047`、`0066`、`0071`、`0073`、`0076`、`0078`、`0080`、
  `0081`、`0082`、`0084`、`0085`、`0091`、`0092`）里的引用是历史，保留。
- **代码面粗估**：编排层约五十处（方法定义、定义处 JSDoc、二十余处调用、注释），类型之家一处字段与
  注释，工具服务约二十余处（字段读取、字段类型标注、签名参数），测试探针一处构造点加两处注释。
- **风险：半改名比不改更糟。** 旧名残留在注释里会制造第二份真相；因此文档按上面的清单一次过完，
  并在最后做一次 grep 收尾。另一个风险是文档与新 ADR 编号撞车——0100 已被压缩分支占用，落地前再确认
  一次下一号。
- **验收命令**：`npm run check`（tsc + token 审计 + 分层守卫）加事件 / 工具 / 审批 / 会话系列
  smoke；不需要供应商密钥。

## 落地记录

单票规格，一次提交 `b557027`（14 个文件，+263 / −95）落完并合入 `master`，无票、无分支图。

- **代码**：五个名字全改（编排层 58 处、类型之家 3 处、工具服务 28 处、探针 2 处、`smoke-tools`
  1 处构造点）；`emitToolResult` 与 `publishState` / `publishRow` / `publishFailure` 保留。
- **文档**：`CONTEXT.md` 两处、`docs/architecture.md` 三处（domain / 工具批 / 订阅）改用现行名；
  `0102` 新篇 + `0083` / `0089` / `0075` 注记 + `docs/adr/README.md` 一行；历史 ADR 正文未动。
- **编号**：0100（压缩，已在 master 上）、0101（嵌套指示，另一分支）均已被占用，本篇取 **0102**，文首
  已说明与相邻编号无取代关系。
- **验收**：`npm run check` 四步全绿（tsc ×2、token 审计 `137 defined, 111 referenced`、分层守卫
  `ok`）；`smoke-tools` / `smoke-session` / `smoke-replay` / `smoke-ledger-view` / `smoke-subscribe` /
  `smoke-approval-recovery` / `smoke-approval-queue` / `smoke-prompt-content` / `smoke-resume` /
  `smoke-skills` 全 exit 0；`smoke-stream` 三条失败（ADR-0083 记的那三条票前既有失败）经未改名前同
  worktree 的基线复现，同色。
- **合并**：`cffabe2` 原基于 `integration/usage-summary` 的尖端；按「只合改名」的要求 rebase 到 master
  （`d98cd5c`）之上成为 `b557027`，两处冲突（`docs/adr/README.md` 的索引行、`docs/architecture.md` 的
  `prepareRequest` 段）按「保留压缩分支措辞 + 套上改名」解开，随后 master 快进。usage-summary 的 23 个
  提交未被带上。
- **grep 收尾**：代码与现行文档里旧名零命中；余下命中只在历史 ADR 正文、`0102` 的对照表与
  `.scratch/` 里的调研缓存。
- **偏差**：spec 说「本分支预计用 0101」，实际 0101 已被同期分支占走，按 spec 自带的口径改取 0102。
