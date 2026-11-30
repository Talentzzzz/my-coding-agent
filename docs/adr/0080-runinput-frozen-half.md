# 0080：循环的入参只剩作用域值与请求窗口的冻结半——起点消息在入口写

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0——根 tsc + web tsc + token 审计
`137 defined, 111 referenced` + 分层守卫 `ok`；`node scripts/smoke-session.ts` exit 0，含新顺序断言
「起点消息的 entry 早于第一个 `turn_start`」；`smoke-approval-recovery` / `smoke-approval-queue` /
`smoke-resume` / `smoke-tools` / `smoke-subscribe` / `smoke-replay` / `smoke-prompt-content` 全 exit 0；
票前既有：`smoke-projection` 一条与 `smoke-stream` 三条仍红，见「验证」）

取代：[0071](0071-runinput-four-slots.md) 决定 1 的 `context` 槽里**消息那一格**（请求窗口在入参里只剩
`system` + `tools`）、[0079](0079-start-fenced-off-from-the-loop.md) 决定 2 的 `prompt` 槽（起点消息的写
与回显搬进 `runFromStart`）、以及 [0066](0066-prompt-written-at-first-drain.md) 的**写盘位置**半（从
「引擎的第一个取走点」改为「交棒之前、入口的 `runFromStart`」）。

没有被取代的：[0002](0002-queued-writes-at-drain.md) 的排队消息落盘点（取走即写）一个字不动——启动
运行那条 prompt 的例外早已由 0066 接管，这次只是再前移一步；[0074](0074-runinput-scope-scalars.md) /
[0076](0076-run-bag-is-a-parameter.md) / [0078](0078-runinput-carries-no-live-half.md) 的「入参只带值、
账本是参数、会话状态按 id 现取」全部成立；[0079](0079-start-fenced-off-from-the-loop.md) 的恢复遍、挂起
出口、三变体与「起点是入口的事」同样不变。

注记（2026-11-30）：决定 2 的**住址**半由 [0093](0093-start-inlined-into-the-entry.md) 改掉——起点消息的
写者现在是入口 `startRun` 里的一段直线，不再是 `runFromStart`；写盘位置（循环之前）与顺序不变。

注记（2026-11-29）：本篇决定 1 的**槽形状**与决定 3 的「`messages` 每轮由 `prepareRequest` 从账本重放」
由 [0081](0081-context-is-the-run-window.md) 取代——`context` 回到整只 `Context`（消息数组就是账本投影的
那只、落账即入窗），账本也从 `runLoop` 的实参挪到会话状态上。**本篇的起点写盘与顺序契约（入口在循环之前
写、回显、再进循环）一个字不动。**

注记（2026-11-29）：决定 3 留的那一票（「`newMessageList` 与返回值不动，另起一票」）由
[0085](0085-agent-end-carries-nothing.md) 兑现——`agent_end` 不再带 `messages`，`runLoop` /
`runFromStart` / `startRun` 返回 void；本篇后果里「`agent_end.messages` 不再包含运行自己的那条 user
消息」那条例外随之整体退场。决定 4 的「帧的成员集合不变」只在这次之前成立。

## 背景

这是同一天连着下的第三刀。0078 把会话状态从入参里拿掉，0079 把起点从入参里拿掉——但两刀都只换了
**槽**，没有动槽旁边那两处遗留：循环仍替入口写一条消息，请求窗口里仍有一份没人读的消息数组。第三刀
才把它们清掉。

落这一刀之前有三个事实：

1. **循环仍写一条 user 消息，并靠对象身份认它。** `RunInput.prompt` 是唯一一条还没落盘的消息；
   `runLoop` 把它放进 `pendingMessageList` 的初值，首轮取走时用 `message === startPrompt` 认出它、
   `appendMessageEntry` 写盘，再回显。可这件事回答的是「这次运行怎么开始」——入口的事（上一票刚把
   恢复遍搬出循环），不是循环的事。
2. **入参里的 `messages` 只被入口的恢复遍用一次。** `startRun` 把账本视图抄进 `context.messages`，而
   唯一读它的是 `runFromStart` 里那一行 `danglingToolCallsOf(...)`；`prepareRequest` 每轮又从账本重放
   一份，循环自己从来不用入参里那份。
3. **入口为了一条消息抄一份无人读的副本。** `messages: [...session.messages]` 是纯分配——唯一的读者
   是上面那次扫描，而它完全可以读 `session.messages` 本身。

净效果：读 `runLoop` 的人先遇到一段与循环无关的写盘，而签名还声称它要一份它不读的消息数组。

## 决定

1. **三槽与冻结半。** `RunInput = { sessionId, cwd, context: Omit<Context, "messages"> }`。第三槽是
   请求容器的**冻结半**：`system`（入口折好的 `basePrompt`，整轮这一份）与 `tools`（请求携带的声明
   数组，也是执行链解析所依据的同一份）。字段名与读法不变（`input.context.system` / `.tools`），
   `prepareRequest` 的签名不动；`Context` 仍是请求容器的类型名，`RunStart` 仍是入口的类型，三个变体
   不变。**字段集合不得扩张**：`messages` 不许以任何名字长回来——它每轮由 `prepareRequest` 从账本
   重放，是那次重放的产物，不是一次运行的输入。术语表把「上下文」「context」列为 `_Avoid_`，针对的
   是**概念**（不要把它说成上下文策略、不要拿它当容器）；`RunInput` 第三槽的字段名 `context` 是记录
   在案的例外（本 ADR 保留）。
2. **`runFromStart` 是起点消息的写者。** 它收七样实参：起点、展开后的起点消息、循环入参、账本、
   会话状态、abort signal、事件出口；没有打包成聚合对象。顺序固定：**恢复遍 → 挂起出口 → 写起点
   （`appendMessageEntry`）→ 回显（`message_start` / `message_end`）→ `runLoop`**。恢复遍扫**账本
   视图**（`session.messages`）而不是入口抄的副本，因此入口不再建那份副本；等价性依据是：从入口到
   恢复遍之间没有任何东西往账本接入消息，并发的输入进的是队列。恢复出的工具结果也不再多推一份进
   请求窗口——账本已经有它们（`dispatchEvent` 的 `message_end` 写的就是同一批）。写失败仍是
   `publishFailure` + `InputWriteError`，只是现在发生在任何 `turn_start` 之前。只有被提示的运行有这条
   消息要写；带答案的恢复与「继续」一个字都不写。
3. **`runLoop` 只跑循环。** 删掉 `prompt` 槽、起点消息的局部、对象身份比较与首轮写盘；待取走列表
   仍从空数组起步、由 drain 填充，取走点只剩回显与「入窗口」两行。循环自己的请求窗口每轮被
   `prepareRequest` 的返回值整体覆盖；`newMessageList` 与往窗口 `messages` 里 push 的装饰性记账不动
   （另起一票）。返回值是「循环产出的消息」，恢复遍的产物由 `runFromStart` 拼在前面。
4. **顺序契约（线上）。** `agent_start` →（有悬空调用时）恢复遍的事件 → 起点消息的
   `entry_appended` → `message_start(user)` → `message_end(user)` → 第一个 `turn_start` → 请求。账本
   位置不变：恢复出的工具结果之后、第一个请求之前。帧的**形状与成员集合**不变；`turn_start` 仍是每轮
   一次，只是不再先于该轮的 user 消息——今天全仓没有 `turn_start` 的消费者，所以这是一次协议澄清，
   不是一次破坏。唯一的内容例外是 `agent_end.messages`，见「后果」。

## 被否决的选项

- **把写放进 `startRun` 体内**：入口同时成为生命周期与引擎的第一段。0079 拒绝把恢复遍塞进
  `startRun` 的理由在这里同样成立——那两段的读者不是同一批人，而一个具名方法让这条接缝可指、可单独
  读。
- **给循环留一个改名后的 `startPrompt?` 槽**：名字换了，分支还在；签名仍在替循环宣称一件它不做的事，
  而这一刀要消的正是那句宣称。
- **用聚合对象缩短 `runFromStart` 的实参**：本仓的方法只收它要的那几样；参数多不是把它们捆起来递的
  理由。聚合还会让下一刀更难判断哪个字段在空转。
- **让循环在第一个请求之后再写起点**：位置会落到模型已经读过它之后——账本与请求的顺序当场分家，而
  「起点消息在它自己的 entry 落地之后、第一条 assistant 之前」正是窗口看得到的契约。
- **保留 `messages` 只作拷贝**：空转字段正是这一刀要清的东西；一份会过期的副本还要一条「它为什么
  存在」的解释，而解释只有一个：入口曾经要扫它。

## 后果

换来的：

- **读循环的人先见派生与双循环。** `runLoop` 的开头只剩从 `this`、会话状态与两个作用域值上的就地
  派生，接着是内外两层循环。
- **签名每个字段都被读。** 三槽：id 用来取会话状态，`cwd` 给工具执行与提示，`context` 的 `system` /
  `tools` 进请求与声明。没有一槽要读者猜。
- **起点只在一处被解释。** 三种起点都由 `startRun` 与 `runFromStart` 消费；加第四种起点时不必同时改
  循环。
- **少一次分配、少一份会过期的副本。** 入口不再抄账本视图；恢复遍读的就是账本。
- **写失败的形状变干净了。** 它发生在任何 `turn_start` 之前，所以失败的出生不再留下一个没有
  `turn_end` 的孤立 `turn_start`。

背上的：

- **`runFromStart` 实参偏多**（七样），换来的是每一个都被读、且顺序在签名旁边一目了然。
- **读一次运行多一层跳转**：入口 → `runFromStart` → `runLoop`。
- **`turn_start` 的语义被澄清**：它不再包住该轮的 user 消息。若将来有客户端用它划分轮次，这次顺序
  改变会打破它；今天没有消费者，现在改最便宜。
- **`agent_end.messages` 不再包含运行自己的那条 user 消息。** 它在改动前经首轮 drain 进入循环的产出
  数组；现在循环不认识起点，所以不重复它。帧的**形状与成员集合**不变，仓库里没有读者
  （`packages/web/src/state.ts` 的 `agent_end` 只把 `streaming` 置 false；`createAndPrompt` 返回
  sessionId 而不是消息）。这是本 spec「帧内容不变」那句的唯一例外，如实记录。

## 不可逆性

反悔要同时恢复三样：`RunInput.prompt` 槽与 `pendingMessageList` 的初值分支、取走点里的对象身份比较
（`message === startPrompt`）与首段写盘，以及 `scripts/smoke-session.ts` 里那条顺序断言（「起点消息的
`entry_appended` 早于第一个 `turn_start`」）。后一条正是为这次搬家立的报警器：把写挪回循环，它会
立刻红。还要撤销本批给 [0066](0066-prompt-written-at-first-drain.md) /
[0002](0002-queued-writes-at-drain.md) / [0071](0071-runinput-four-slots.md) /
[0079](0079-start-fenced-off-from-the-loop.md) 加的注记——四篇原文都还在，改回来不是改历史，而是再开
一条 ADR 说明为什么又变了。

## 验证

- `npm run check`：**exit 0**（根 tsc + web tsc + token 审计 `137 defined, 111 referenced` + 分层守卫
  `ok`）。纯类型收窄的机械断言：任何还在读 `input.context.messages` 的地方都会编译失败。
- `node scripts/smoke-session.ts`：**exit 0**，含票 02 的顺序断言
  `the prompt entry lands before the first turn_start`，其余既有断言全绿。
- 回归全绿（均 exit 0）：`node scripts/smoke-approval-recovery.ts`、`smoke-approval-queue.ts`、
  `smoke-resume.ts`、`smoke-tools.ts`、`smoke-subscribe.ts`、`smoke-replay.ts`、
  `smoke-prompt-content.ts`。
- 票前既有、与本篇无关：`smoke-projection` exit 1，一条（`a new root is named from the message it
  started with`）；`smoke-stream` exit 1，三条（`a cold read answers 405`、`an unknown session is a
  404` 实得 405、以及随后读 `payload.session.messages` 撞上的 `TypeError`）。都是
  `GET /api/sessions/:id` 退场后路由答 405 留下的（见 0070、0077、0078、0079）。
