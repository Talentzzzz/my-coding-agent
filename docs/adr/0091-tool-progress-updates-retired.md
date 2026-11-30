# 0091：工具执行不再报中途进度——卡片在 `tool_execution_end` 一次成形

日期：2026-11-29 · 状态：已接受，已落地（实现与验证见文末「落地」）

取代：[0083](0083-dispatch-event-only-outlet.md) 注记里「`executePreparedToolCall` 自己现造 update sink」
那半、[0089](0089-tool-batch-into-tool-manager.md) 决定 1 / 5 / 6 里 `toolUpdateSinkOf` /
`appendableTextOf` / `ToolUpdateSink` 的**存在与住址**（三个名字连同那条事件成员一起消失）。

没有被取代的：事件唯一出口仍是 `Agent.dispatchEvent`（[0083](0083-dispatch-event-only-outlet.md)）、
工具批的住址与 `ToolBatchContext`（[0089](0089-tool-batch-into-tool-manager.md)）、
`tool_execution_start` / `tool_execution_end` 两帧与它们携带的字段、`message_update` 的字符增量、
「工具失败即一条错误结果」、写边界与 `tool_execution_end` 永远带全量 result。

## 背景

`tool_execution_update` 是本仓库**自己加的**，不是上游的形状。它在事件上多带一个可选的 `textDelta`：
`bash` 每 150ms 报一次「此刻的全部输出」，原样转发会让一次长输出的线上字节随输出长度平方增长，窗口
还得每帧整卡重排。所以 `ToolManager.toolUpdateSinkOf` 在每次调用上现造一只闭包，记住「上一帧让窗口
显示的那个字符串」，文本以它为前缀时只发后缀，否则发全量快照。

代价是一整条链：一条事件成员、`Tool.execute` 的第六个可选参数、`ToolUpdateCallback` 类型、四个工具里
的上报点（`bash` 的定时发布、`read` / `grep` / `glob` 的计数）、`executePreparedToolCall` 里八行的
`acceptingUpdates` / `updateEvents` 收集、以及窗口侧「带 textDelta 就追加、否则整段替换」的两分支。
这条链存在与否，只影响**一张卡片在跑的过程中长不长**。

## 证据

上游 pi 0.99.2（本仓库 `packages/infra/src/llm/` 那份裁剪副本的来源）同一个功能的形状是：

- `AgentTool.execute(toolCallId, params, signal?, onUpdate?)`——回调**可选**，不报进度的工具是合法的；
- harness 的工具类型注释就叫 "Synchronous **full-snapshot** progress callback"——到了工具这一层，报的
  就是全量快照；
- agent 循环的 `emitToolExecutionUpdate` 只有八行，原样转发 `partialResult`；pi 的事件类型里**没有**
  `textDelta`（全包 grep 零命中）；
- 增量确实存在，但在更下面一层：`harness/utils/output-capture.js` 的 `updateFrom` 把窗口算成
  `append` / `slide` / `metadata` / `replace` 四种，`AdaptivePublisher` 再以 100ms、100KB/s 节流，最后
  拼回一份快照交给工具。它服务的是**同进程**的 TUI 重绘，从不上线。

结论：工具报进度是 pi 的能力，**在线上次发增量**是因为我们的客户端在 WebSocket 另一头而自己加的一层。
这一层不是必须的——上游证明了「工具不报进度」也是一种合法形态。

## 决定

1. **事件面只剩两帧。** `AgentEvent` 删掉 `tool_execution_update`；工具卡由 `tool_execution_start`
   （调用与参数）与 `tool_execution_end`（全量 result）建。
2. **`Tool.execute` 收五个参数。** 没有回调参数，`ToolUpdateCallback` 类型删除；`BashHooks` 只剩
   `signal`。
3. **机件与上报点一并删除。** `toolUpdateSinkOf`、`ToolUpdateSink`、`appendableTextOf`、`bash` 的
   `UPDATE_INTERVAL_MS` 与 `publish`、`read` / `grep` / `glob` 的 `onUpdate` 调用、窗口的
   `tool_execution_update` 分支与 `toolOutputOf`。
4. **`executePreparedToolCall` 只剩 try/catch。** 它保留的原因是「把一次抛出变成模型可读的错误结果」
   只有这一处，而不是为了携带进度。
5. **卡片在 end 时整段填。** 窗口本来就有这条路径（`contentToText(result)`），因为 end 永远带全量
   result，所以任何中途失配都曾经在那一帧收口——现在那一帧就是唯一的一帧。

**为什么不是「退回全量转发」。** 那是最小改动（sink 塌成八行、与 pi 的 agent 层逐字相同），但线上字节
仍是 O(n²)：150ms 一帧、一条 5 分钟、输出 100KB 的命令约 2000 帧、平均 50KB，合计约 100MB，而真实新增
内容只有 100KB。既然差分这层不想维护、又不想付这笔钱，唯一剩下的简单解就是不要这条通道。

## 后果

**长命令期间卡片是空的。** `bash` 默认超时 2 分钟、上限 60 分钟；在那之前卡片只有「运行中」，跑完才
出现输出。这是直接的体验代价，也是本篇唯一真实的损失。

**过程性计数消失。** `read` 的「N of M lines」、`grep` 的「N matches」、`glob` 的计数不再出现——它们
本来就只在跑的过程中有意义。

**结构变小。** 线上少一种帧；`AgentEvent` 少一个成员；`Tool.execute` 少一个参数；`messageDeltaOf`
成为唯一的增量投影，`agent.ts` 里「事件投影」一节不再声称有两条半边。

**没有变化的：** 中途接入的窗口本来也拿不到 update（它们不进账本），所以这一项不受影响；`tool_execution_end`
的全量 result 一直是卡片的最终来源。

## 不可逆性与代价

加回来不是恢复一段代码：要重新加事件成员与可选字段、`Tool.execute` 的回调参数、四个工具的上报点、
窗口的追加/替换两分支，还得重新决定「全量还是增量」以及基线归谁。真要恢复，先按 pi 的形状（全量转发 +
工具侧自节流）起步，再量一次线上字节；本篇「后果」里那笔字节账是那时的判据。

删掉的是一张会自己生长的卡片，换来的是一条更短的链路——如果将来的使用里长命令占了大头，这个交换值得
重新称一次。

## 落地

同日一次落地，没有留票：

- `AgentEvent` 删掉 `tool_execution_update`（连同它的 `textDelta` / `partialResult` 两半）；
  `ToolUpdateCallback`、`ToolUpdateSink`、`toolUpdateSinkOf`、`appendableTextOf` 一并删除。
- `Tool.execute` 收五个参数；`BashHooks` 只剩 `signal`；`bash` 的 `UPDATE_INTERVAL_MS` / `publish`
  与 `read` / `grep` / `glob` 的三处计数上报删除。
- `executePreparedToolCall` 缩成一次 `this.execute(...)` 加一个 `catch`。
- `web` 的 `tool_execution_update` 分支与随之无用的 `toolOutputOf` 删除；卡片仍在 `tool_execution_end`
  上用 `contentToText(result)` 整段成形。
- 验证：`npm run check` exit 0（五个 tsc + token 审计 + 分层守卫）；`smoke-tools` /
  `smoke-tool-settings` / `smoke-modes` / `smoke-approval` / `smoke-approval-recovery` /
  `smoke-resume` / `smoke-session` / `smoke-replay` / `smoke-subscribe` 全绿。

两处测试面跟着改：

1. `smoke-tools` 有两处直接调 `Tool.execute` 时仍传着第六个 `undefined`，参数表收窄之后是 tsc 错误，
   改成五个。
2. `smoke-approval` 的「坏参数批不弹卡片」原先在整轮过程中读通道上的**每一帧**，却不等收尾：它靠
   「服务端快照已 idle」当同步点，而那只说明**写完了**，帧到客户端还有一个排空的距离。删除更新让这次
   运行更快（每件调用少一次 sink 构造与一次 `Promise.all`），这条抢跑从偶发变成了必失败——诊断时看到
   通道上只到了 baseline 与 `agent_start`，而同一轮的全部帧在几百毫秒后都还在路上。现在它先等
   `phase` 回到 `idle` 的那条状态帧再断言；断言本身一字未改，仍然要求「通道上至少有一帧、且每一帧都
   不报待审批」。这是测试的同步点问题，不是产品行为的变化，记在这里以免下次有人把它当成回归。
