# 0066：第一段 prompt 也在取走点落盘——调用方只把消息交给 run

日期：2026-11-27 · 状态：已接受，**已落地**（同日：两个 tsc、`check-tokens`、`check-layering` 绿；
smoke-session / sessions / subscribe / approval-queue / approval-recovery 绿。`smoke-stream` 与
`smoke-projection` 的红是票前既有：前者仍在调已删除的 `GET /api/sessions/:id`，后者是 ADR-0064 登记的
那一条；`smoke-api` 唯一的一条红是它仍在读 `SessionRow.parentId`，而该字段自 ADR-0015 起就不在行的
形状里——三条都与写盘时机无关）

收窄：[0002](0002-queued-writes-at-drain.md) 的**一处例外**——「启动运行的那条 prompt 在循环之前
落盘」（第二段决定与 2026-11-03 修订）。排队消息的落盘点、取走即落盘、回显不落盘 user 消息、即发即弃
全部保留。

注记（2026-11-29）：写的**位置**由 [0080](0080-runinput-frozen-half.md) 从「引擎的第一个取走点」改为
「交棒之前、入口的 `runFromStart`」；「先写后回显」、`InputWriteError`、202 的措辞与「失败不把出生写成
会话」全部不变；本篇「第一条 user 消息在第一次 drain 时让文件出现」的说法改为「在进入循环之前」。

注记（2026-11-30）：那个写者不再是独立方法——`runFromStart` 并入入口 `startRun`（[0093](0093-start-inlined-into-the-entry.md)）；
位置（交棒之前）与上面两条不变。

注记（2026-12-02）：决定 3 / 4 里以 `session.persist && !session.fileCreated`、`session.fileCreated` 为
判据的两处，随 [0111](0111-birth-belongs-to-the-port.md) 换成「袋上的链有没有行」
（`session.entries.length === 0`）：失败的出生仍不合成 assistant 错误消息、其运行也不发行——两条结论
不变，变的只是从哪里读「出生没有」这个事实。

## 背景

ADR-0002 把「运行中接受的 prompt」从「接受即落盘」改到「取走点落盘」，但给启动运行的那条 prompt 留了
一个例外：它在循环之前由调用方写进账本，理由是「它是循环的输入，没有更晚的取走点可等」，且窗口不必
等第一个事件就能看见自己的话。于是同一类数据有两条写盘规则：

- 排队消息：`drainTranscribed` 在取走的那一刻写（先写后回显）。
- 启动运行的 prompt：`startPromptedRunOn` / `createAndPrompt` 在 `run` 之前写，然后才把同一个消息交给
  引擎回显。

两条规则都满足「喂入方在回显之前写」，但读代码的人要同时记住两个落盘点，而传输层的 202 因此承诺了
一件更强的事：「应答返回时消息已在盘上」（`packages/trigger/src/controllers/sessions.ts` 的原注释）。
那条承诺不是产品要求，只是落点选择的一个副作用——它把「已接受」与「已持久化」绑在一起，而
ADR-0002 已经为排队消息解开了这层绑定。

## 决定

**所有 user 消息在引擎的取走点落盘，调用方只把消息交给 `run`。**

1. **两个调用方不再写盘。** `createAndPrompt` 与 `startPromptedRunOn` 只构造消息并 `await
   this.run({ agentState, session, start: { prompt } })`。`createAndPrompt` 的 try/catch 保留（失败的
   出生仍删掉表里的袋并 rethrow），`startPromptedRunOn` 的写盘 try/catch 与 `publishState` 一起删除。
2. **引擎在第一个取走点写。** `runEngine` 的 `pendingMessageList` 首轮循环里，对运行自己的
   `skills.prompt` 先 `appendMessageEntry`、再 `emit(message_start)`——与排队消息「先写后回显」同序。
   排队消息仍由 `drainTranscribed` 在取走的那一刻写，这里只回显，不重复写。
3. **失败不把出生写成会话。** 新增非导出 `InputWriteError`（住 `messageOf` 旁）：第一条消息写不进去
   时，引擎 `publishFailure` 后抛出它；`runEngine` 的 catch 在开头
   `if (error instanceof InputWriteError || (session.persist && !session.fileCreated)) throw error;`
   ——挡住「合成一条 assistant 错误消息」这条失败报告路，否则失败的出生会以一条 assistant 开头的
   会话落盘，并把 id 交出去。
4. **失败的出生不发行。** `run` 的 finally 只在 `session.fileCreated` 时 `publishState`：没有账本的
   会话没有行可发布，否则侧栏会多一只幻影行。其余收尾（清队列、退模型、清挂起标记、出表）照旧。
5. **202 的措辞跟着改。** `SessionController.prompt` 的注释从「应答返回时消息已在盘上」改为「运行
   起步后立即应答；202 承诺已接受、运行已在飞」。运行仍在第一个 await 之前注册（`live.activeRun`），
   所以存在性 404 的宏任务轮与宿主的寿命契约不变。

## 被取代的是什么

| 原事实 | 本次 |
|---|---|
| 「启动运行的那条 prompt 仍然乐观落盘（它是循环的输入，没有更晚的取走点可等）」（ADR-0002「没有被取代的」） | **取代**：它和排队消息一样在第一个取走点落盘；「没有更晚的取走点」只是没找——第一轮 drain 就是它。 |
| 202 承诺「应答返回时消息已在盘上、`running` 已为真」（trigger 注释） | **取代**：只承诺「已接受、运行已在飞」。消息在第一个取走点落盘，`entry_appended` 先于它的 `message_start` 到达。 |
| `startPromptedRunOn` 的写盘 try/catch 与出生前的 `publishState` | **删除**：写盘失败由引擎统一报告（失败帧 + `InputWriteError`），状态发布在出生之后。 |
| `createAndPrompt` 里的 append + publishState | **删除**：出生写入由引擎在第一个取走点做；快照仍带着出生请求写下的 mode/selection。 |

## 没有被取代的

- **排队消息的落盘点**：仍在 `drainTranscribed` 取走的那一刻（ADR-0002 的核心决定）。
- **回显不落盘 user 消息**：`dispatchEvent` 的 `message_end` 仍只写 assistant 与 toolResult；凡走到
  回显的 user 消息都已先被喂入方写好。
- **两文件出生**：第一条 user 消息的追加让 `.json` 与 `.jsonl` 同时出现，`.json` 仍是 commit marker。
- **即发即弃**：运行没取走的消息随运行丢弃；取走即落盘。
- **`createAndPrompt` 的行为**：它仍 await 整个运行，出生请求仍以 201 应答，文件在运行起步后、第一次
  drain 时出现。

## 后果

- **换来**：一条写盘规则。user 消息只有一条路——取走即写；「喂入方在回显之前写」这条位置契约不再有
  例外，给引擎加新的 user 消息来路时也只有一个落点要照看。202 不再替持久化背书，落点选择的副作用不
  再泄露成协议承诺。
- **背上**：202 返回之后、第一次 drain 之前有一个窗口，消息只在内存里。进程在这个窗口里死掉，那条
  消息不在盘上——但它本来也还没被任何运行回答，所以读回来的只是一条永远没人回应的问题，与「从未
  发生」等价（ADR-0002 对排队消息的同一句论证）。出生请求因此不再「应答时文件已存在」；出生端点本来
  就 await 整个运行，窗口在它内部。
- **`InputWriteError` 是一个新类型**，只为一件事存在：别让失败报告把出生写成会话。它不导出、不进
  公开面；排队消息的写盘失败不包这个类型——那些只会发生在已经出生的会话上，仍走引擎自己的失败处理。
- **写进账本的是实际喂入的那条**：`skills.prompt` 而不是调用方手里的原文——点名的展开若发生，落账
  的也是展开版，与 `SkillManager` 与 AGENTS.md 的说法一致。

## 不可逆性

反悔要把写盘放回 `run` 的入口（仍是「进循环前写」，只是从两个调用方收到一处），或者放回两个调用方；
同时恢复 202 的「已在盘上」措辞、`smoke-session` 的三条事件序断言、以及 `run`/`runEngine` 的两条守卫
（`InputWriteError` 与 unborn 的短路不再有存在理由）。若只是想让 202 重新承诺持久化，干净的替代是让
控制器等一个 per-run 的首写信号——那需要一条新的运行信号，机制大于收益，本篇没有选择它。
