# 0071：`RunInput` 收敛为四槽——两只半、请求窗口与起点

日期：2026-11-28 · 状态：已接受，已落地（`npm run check` 绿；smoke-tools / sessions / mux / models / approval-queue / approval-recovery / resume / replay / ledger-view / prompt-content 全绿；`smoke-api` 只剩 `parentId` 断言为本任务前既有失败，`smoke-approval` 只剩子进程健康检查因本机 Node 22.14 无默认类型擦除而失败，`smoke-stream` 的 405 与 [ADR-0070](0070-resume-run-start-and-live-approvals.md) 状态行登记的既有失败相同）

取代：[0069](0069-run-settings-frozen-per-run.md) 的**派生住址**——「入口备好、循环只消费」改为
「循环开头就地派生、整轮冻结」；冻结语义（每运行一次读盘、运行期间改全局设置下一次运行生效）
原样保留。0069 决定 1（`startRun` 是唯一入口、包住生命周期与收尾）与决定 3（`prepareRequest`
只做随消息变化的部分）不变。（其中的 `overheadTokens` 半句后来回到 `prepareRequest`，见文末 2026-11-29
注记。）

注记（2026-11-29）：账本槽的**形状**由 [0073](0073-runinput-ledger-slot-is-data.md) 钉死——纯数据袋
`session: Session`，同日的 `RunLedger` 句柄方案被否决并回滚。四槽、决定 2/3 与代价不变。
注记（2026-11-29）：决定 1 的**第一个槽退场**——会话状态不再进 `RunInput`，循环按 `sessionId` 从表里
现取（[0078](0078-runinput-carries-no-live-half.md)）；四槽变四槽但换了成员（`sessionId` / `cwd` /
`context` / `start`），决定 2 的派生住址与冻结语义不变。
注记（2026-11-29）：`start` 槽随后也退场——起点在入口被兑现，循环只收 `prompt`
（[0079](0079-start-fenced-off-from-the-loop.md)）；决定 2 与冻结语义仍不变。
注记（2026-11-29）：`context` 槽只剩 system + tools（`messages` 每轮由 `prepareRequest` 从账本重放），
`prompt` 槽退场——入参自此只剩三槽，见 [0080](0080-runinput-frozen-half.md)。
注记（2026-11-29）：`context` 槽随后回到**整只请求容器**（messages + system + tools）——窗口由运行
持有、落账即入窗，不再每轮重放；账本也从 `runLoop` 的实参挪到会话状态上。见
[0081](0081-context-is-the-run-window.md)；决定 2 的派生住址与冻结语义、0074/0078 的「入参只带值」不变。
注记（2026-11-29）：决定 2 里**`overheadTokens` 的派生住址**改回使用点——它不再在循环开头量一次，
改由 `prepareRequest` 在每次请求的填充链开头按冻结的 `context.system` 与 `context.tools` 量一次
（[0051](0051-compaction-measures-whole-request.md) 决定 4 的原住址）。冻结的只是值，不是量测的住址：
运行期间改盘上的 prompt 来源仍是下一次运行生效；这一改让触发线在每一次请求上都与它将要发送的
prompt／声明同源，且在有人未来于运行中改动窗口的 system/tools 时不会静默过期。代价回到 0051 记过的
那一条——每次请求一次 `JSON.stringify` 声明；决定 2 的其余派生与冻结语义不变。

## 背景

0069 把每运行一次的准备收进 `startRun`，产物全部作为值装进 `RunInput` 递给 `runLoop`——十四个
扁平字段：`agentState` / `session` / `signal` / `cwd` / `answers` / `settings` / `model` /
`toolChain` / `context` / `startPrompt` / `basePrompt` / `overheadTokens` / `emit`。

这批字段里真正**不可推导**的只有四样：live 半、账本袋、请求窗口、起点。其余都是它们的派生：
`cwd` 抄自袋的设置半；`model` 由设置一次 `createModel`，而 live 半本就为栈外快照养着
`live.model` 槽位（同值两处携带）；`toolChain.sessionId` 抄自袋、`toolChain.declared` 与
`context.tools` 是同一数组；`overheadTokens` 是 `basePrompt` 与声明数组的一行纯函数；`emit` 是
`dispatchEvent` 的箭头；`answers` / `resume` / `startPrompt` 是起点 `RunStart` 的三个碎片区。
`runLoop` 是 `Agent` 的私有方法、服务全在 `this` 上——把派生产物当参数递，等于让一条已经在
对象身体内部的方法假装自己被隔着边界调用。

## 决定

1. **四个槽位。** `RunInput = { agentState, session, context, start }`：
   - `agentState`——live 半（两条队列、在飞运行、模型槽位、partial、重试与挂起位）；
   - `session`——运行袋（ADR-0013），账本视图随写随新，落账写回它；
   - `context`——**请求窗口，只有三样**：`messages`（账本视图的副本）、`system`（入口折好的
     `basePrompt`，整轮这一份）、`tools`（请求携带的声明数组，也是执行链解析所依据的同一份）；
   - `start`——起点三变体整体递入（`RunStart`，ADR-0070）：被提示、带审批答案的恢复、纯继续。
2. **循环开头就地派生、整轮冻结。** `runLoop` 的第一段从 `this` 与两只半上现取一次：模型读
   `live.model` 槽位（入口写入、`finally` 清空）、signal 读 `live.activeRun.abortController`、
   `cwd` 读袋的设置半、`emit` 现造箭头、`toolChain` 就地装配（闸门闭包捕获 `start.answers`）。
   冻结语义与 0069 完全一致：运行期间再改磁盘上的全局设置，下一次运行才生效。（`overheadTokens`
   不在此列：它随请求在 `prepareRequest` 里量，见文首 2026-11-29 注记。）
3. **`ContextRequest` 直接收 `Model`。** 「一次请求的配置就是模型本身」（`createModel` 的纪律）：
   窗口、预算与档位都在记录上，`ContextRequest` 不再另列 `contextWindow` / `maxTokens` /
   `thinkingLevel` 三字段让编排层拆回配置行；`compact()` 的 `createModel` 往返随之消亡——摘要
   请求用的就是运行冻结的那只模型。

## 代价

模型从参数变成 live 槽位读，引擎对入口多了一条「槽位已备好」的隐含契约（`runLoop` 开头一行为
引擎 bug 兜底抛错）；`context.tools` 一数两用（请求声明 + 执行解析）从两处等值复制变成显式共享。
两者都以「循环是私有方法、服务在 `this` 上」为前提——若引擎再次被抽出对象边界，槽位读法要跟着
回到参数。
