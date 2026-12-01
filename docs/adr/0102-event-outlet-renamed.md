# 0102：事件出口改名——`handleEvent` 收进来，`publishEvent` 发出去

日期：2026-12-01 · 状态：已接受，已落地（`npm run check` 四步全 exit 0，事件 / 工具 / 审批 / 会话系列
smoke 全绿，既有红同色——逐条见「验证」）

编号说明：`0100` 与 `0101` 已被同期分支占用（压缩、嵌套指示），本篇取落地时的下一个空闲号 `0102`，
与相邻编号无取代关系。

前提：[0083](0083-dispatch-event-only-outlet.md) 的「事件出口只有一个」**没有**被推翻——出口仍是同一个
方法、同一条落账与扇出路径。本篇只换名字。

没有被取代的：0083 的全部决定（唯一出口、没有第二份落盘 / 扇出）；[0089](0089-tool-batch-into-tool-manager.md)
的批住址与 `ToolBatchContext` 形状；[0017](0017-fanout-folded-into-agent.md) 的扇出住址；
[0075](0075-live-half-carries-no-id.md) 的「需要 id 的方法显式收它」；[0090](0090-atomic-tool-batch.md) /
[0094](0094-prompted-run-closes-dangling-calls.md) 的批与审批语义。一个字都不动。

**2026-12-01 注（[0104](0104-flat-batch-args-and-loader-policy.md)）**：决定 6 的「保留 `emitToolResult`」
由 0104 取代——它在五处结果收尾各写一遍（`tool_execution_end` → `createToolResultMessage` →
`message_start` / `message_end`），那个私有方法删除；`synthesizeToolResult` 保留、内部同样摊开。另外
`ToolBatchContext` 本身也随 0104 撤掉，所以本篇改名表里 `ToolBatchContext.emit` → `handleEvent` 那一行
的**字段已经不存在**：新形状是「`handleEvent` 与会话状态、账本一起直接递进工具服务」，不再有那只值。
**改名本身没有被推翻**——`Agent.handleEvent` / `publishEvent` / `publish*` 与唯一出口一字不动，本篇其余
决定继续有效。

## 背景

这一篇改的**不是行为**（界面、帧、账本、审批都不变），改的是读代码与排障的人要背的那张对照表。同一条
链上有三个词在说同一件事，其中两个说错了自己站的位置：

1. **`dispatchEvent` 听起来只负责分发，实际什么都干。** 它是引擎与编排层之间唯一的事件接口：写账本、
   改活半（`partial`、队列）、投影状态、发布给订阅者。读 `runLoop` 的二十几处
   `await this.dispatchEvent(...)`，看不出其中一次会落盘；要知道这一点，必须先跳进方法体或读到 JSDoc
   的第三行。
2. **它站在接收端，却留着发送端的名字。** [0007](0007-loop-merged-into-agent.md) 合并进 `Agent` 之前，
   这条链路的两端本来是 `dispatchEvent`（引擎侧发送）与 `handleEvent`（`Agent` 侧接收）；合并时两端
   合一，名字留了发送端那一个。今天的 `dispatchEvent` 就是当年的接收端，还要顺手把发送也做了。
3. **`emitEvent` 是类里孤零零的 `emit*`。** 同一个类里已经有 `publishState` / `publishRow` /
   `publishFailure` 三个 `publish*`，它们都在做同一件事——把已经发生的事实交给观察者。`emit` 是 Node
   `EventEmitter` 时代的词，可本类没有 emitter。
4. **工具批的出口字段跨一次边界就换一个词。** `ToolBatchContext` 上的字段叫 `emit`，落点叫
   `dispatchEvent`，再往里还有 `emitEvent`。读工具服务的代码，得先在脑子里维护一张
   「`emit` = `dispatchEvent` = 落账 + 扇出」的对照表。
5. **文档、注释与 ADR 里有一百多处引用这些名字**，其中若干处是「名字 → 行为」的纠正句（「它落盘并
   扇出」）。名字越准，这类纠正句就越少。

改名的阻力不在代码——这些方法全是 `Agent` 的私有方法，调用点全部由编译器覆盖——而在文档：已接受的
ADR 是历史记录，不能改写；名字却活在正文里。所以这件事同时是一次文档编排。

## 决定

1. **一次纯改名：零行为变化、零线上帧变化、零账本变化、零事件类型变化。**

   | 现在 | 改成 | 说明 |
   |---|---|---|
   | `Agent.dispatchEvent(sessionState, session, agentEvent)` | `Agent.handleEvent(...)` | 方法体、签名、`async` 都不动 |
   | `Agent.emitEvent(sessionId, agentSessionEvent)` | `Agent.publishEvent(...)` | 方法体不动 |
   | `Agent.emitQueueUpdate(sessionId, sessionState)` | `Agent.publishQueueUpdate(...)` | 方法体不动 |
   | `Agent.emitConfigChanged(sessionId, changes)` | `Agent.publishConfigChanged(...)` | 方法体不动 |
   | `ToolBatchContext.emit` | `ToolBatchContext.handleEvent` | 字段类型不变 |

2. **方法体一字不动。** 这次唯一的代码变化是标识符；分支顺序、落账时机、扇出顺序、投影内容全部保持
   原样。`handleEvent` 仍收三个实参（会话状态、账本、引擎事件），仍返回 promise；`publishEvent` 仍收
   会话 id 与会话事件，仍同步。
3. **接收与发布是两个动词。** 引擎把事件**交进来**，`handleEvent` 在这里处理它（落账、改活半、投影），
   处理完再 `publishEvent` **发出去**。自上而下读一次运行，动词是成对的：引擎 `handle` 进来，
   `handle` 里 `publish` 出去；工具批的 `handleEvent` 字段交给编排层的 `handleEvent`。
4. **`ToolBatchContext.handleEvent` 是本次唯一跨出 domain 的公开面变化。** 它是导出类型的字段，消费者
   是测试探针与 `smoke-tools` 里手工构造批上下文的那一处；没有线上协议、没有 trigger / app / desktop /
   web 的读者，因此不构成对外 API 的语义变更，只是字段换名。
5. **字段与落点同名。** 选 `handleEvent` 而不是 `dispatch`（把刚退役的词又请回来，字段与落点再次不
   一致）、不是 `emit`（正是要退役的词）、不是 `report`（与失败上报的词汇相混）。它与 DOM
   `EventListener.handleEvent` 同形（一只事件实参），这里恰好是同一个意思：一个可以被交出去的事件
   处理器。
6. **保留 `emitToolResult`。** 它在工具服务内部命名「发出一对结果事件」这个本地动作，不过服务边界；
   跟着改只会把 diff 扩到无关处。工具层保留 `emit` 不违反本决定：退役的是编排层事件出口上的 `emit`，
   不是所有 `emit`。
7. **保留 `publishState` / `publishRow` / `publishFailure`。** 它们已经是目标词族。
8. **不改类型名与回调名**：`AgentEvent`、`AgentSessionEvent`、`SessionSubscription.event`、
   `deliverToSessionRecord`、`onRowEvent`、`deliverBaseline` 全部不动。订阅者回调是另一个词族（观察者
   一侧），不是出口。
9. **不改事件类型字符串、帧、账本格式、订阅交付契约、审批语义。**
10. **文档跟着改名，历史 ADR 不改写。** 已接受的 ADR 正文保留旧名（它们是历史记录，把名字写成决定或
    类型契约的那几篇挂一条注记指过来：`0083` 的决定 3 字面点名、`0089` 的 `emit` 字段契约、`0075` 的
    示例方法名）；`CONTEXT.md` 与 `docs/architecture.md` 这类**现行**文档直接用新名。ADR 文件名不改
    （改了会断掉几十处互相链接）。本篇的改名表是唯一的映射真相：以后 grep 到历史 ADR 里的旧名，从这里
    找新名。
11. **提交形状**：一次只含改名的提交（附文档与新 ADR），不夹带任何其他改动。

## 被否决的选项

- **只改 `dispatchEvent`，把 `emit*` 族留着。** 那样 `handleEvent` 里面还在 `emitEvent`，接收与发布
  仍然不是两个词；而且 `emitQueueUpdate` / `emitConfigChanged` 会变成 `publish` 家族里唯一两个 `emit`
  例外，找动词时还要猜。
- **字段叫 `dispatch`。** 那是把刚退役的词请回一个更显眼的位置，字段与落点再次不一致——正好是这次要
  消的病。
- **字段叫 `report`。** 与本仓库「失败上报」的词汇（`publishFailure`、`reportRunFailure`）相混：那个
  词指的是「出事时往上报」，而这里指的是一条正常的事件通路。
- **把 `SessionSubscription.event` 也改成 `handleEvent`。** 订阅者回调是观察者一侧的契约，不是出口；
  同一刀改会让人以为订阅方与编排层是同一件事。
- **全局把 `emit` 换成 `publish`（含 `emitToolResult`）。** 那会把 diff 扩到工具服务内部的本地命名上，
  而它不过服务边界；改名只该落在说错话的那一层。
- **加一条「旧名零命中」的 `check` 守卫。** 否决：那会永久留下一套迁移脚手架，只为一次改名服务，之后
  每次有人写 `emit` 都要先想起它。
- **在历史 ADR 正文里原地改名。** 那会让历史记录说当时并不存在的话（0083 当时的字面确实是
  `dispatchEvent`），读的人也就看不出「哪一刀改的」。
- **不写 ADR，只像 [0075](0075-live-half-carries-no-id.md) 的槽名那样在文首留一句「纯重命名、未另立
  ADR」。** 那一刀只动一两个名字、也只牵动一篇；这一刀横跨编排层、工具服务、类型之家与三篇现行文档，
  且以后 grep 到旧名的人需要一张表来对照。留一句注记不够当路标。

## 后果

换来的：

- **名字说出它站的位置。** 引擎 `handle` 进来、`handle` 里 `publish` 出去，进、出两层一眼分得开。
- **`publishEvent` 与 `publishState` / `publishRow` / `publishFailure` 同族。** 在类里找一个动词不用
  再猜它叫 `emit` 还是 `publish`。
- **工具批的字段自解释。** `ToolBatchContext.handleEvent` 与它最终落到的方法同名，一次跳转就到位；写
  新工具的人不必先读编排层。
- **纠正句可以少一些。** 名字准了，「它其实落盘并扇出」这类补充说明就不再是必需品。

背上的：

- **一次性的大 diff。** 编排层约五十处（方法定义、定义处 JSDoc、二十余处调用、注释），类型之家一处
  字段与注释，工具服务约二十余处（字段读取、字段类型标注、签名参数），测试探针一处构造点加两处注释，
  再加三篇现行文档与新 ADR。逐行看 diff 是纯名字，但要人看懂它，得先信「这次没有逻辑」。
- **历史 ADR 里的旧名永久留着。** 一百多处引用现在是「当时那个名字」，读的人必须经由本篇的改名表才能
  找到现行名——这是「不改写历史」的代价，也是它可读的原因。
- **两套词汇并存一段时间。** 记忆与旧笔记里还是 `dispatchEvent`，高亮与搜索会指向历史 ADR。

## 不可逆性

反悔要把五个名字反向改一遍、把新 ADR 标记为被取代、再重跑同一批 smoke。没有外部消费者
（trigger / app / desktop / web 一个都不认识这些名字），所以对外零成本；对内成本也只是又一次全量改名
——这正是当初把它做成一次纯改名的原因。

**永久的部分**：历史 ADR 正文里的旧名不会消失，本篇的改名表因此长期是唯一的路标。若将来再改名，新篇
要把表接着往下写，而不是把旧表删掉。

## 验证

- `npm run check` 的四个步骤**全 exit 0**：两次 tsc、token 审计（`137 defined, 111 referenced`）、
  分层守卫（`ok`）。
- 纯改名不需要新的行为测试：改名没有可观测行为，「行为不变」的证据来自既有 smoke（都不需要供应商
  密钥）——`smoke-stream`（帧的形状与顺序）、`smoke-subscribe`（订阅、baseline 与非 baseline 交付）、
  `smoke-tools`（工具批的事件、结果与配置）、`smoke-approval-recovery` / `smoke-approval-queue`（审批与
  恢复遍）、`smoke-session` / `smoke-replay` / `smoke-ledger-view`（账本与投影）、
  `smoke-prompt-content`、`smoke-skills`。除 `smoke-stream` 的三条（0083 记的那三条票前既有失败：`GET
  /api/sessions/:id` 退场留下的 405、随后读 `payload.session.messages` 的 `TypeError`）外全 exit 0，既有
  红同色。
- 漏改由编译器抓，不靠人肉 grep：全量 `tsc` 会让每一个漏改的调用点、字段读取与手工构造点失败。
- 收尾一次 grep 旧名：代码里零命中，历史 ADR 正文与新 ADR 的改名表除外。
- 先例：[0082](0082-runinput-retired-two-arguments.md) / 0083 / 0089 那几刀都是纯重构，落地时只跑既有
  smoke、不新增缝；本篇沿用同一口径。
