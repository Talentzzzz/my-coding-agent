# 0056：失败的上报收敛回编排层——`publishFailure` 私有化，trigger 只留日志

日期：2026-11-24 · 状态：已接受，**已落地**（`npm run check` 绿）

调整：[0047](0047-subscriptions-into-agent.md)（**部分**——决定 2「公开面新增 `subscribe` /
`snapshotFor` / `subscribeGlobal` / `publishFailure`」里的**最后一项**：`publishFailure` 不再是公开面，
订阅表与另外三个动词原样不动）。
不取代：[0024](0024-mux-only-frames.md) 的「帧只从 mux 出」；[0046](0046-case-layer-retired.md) 的
`sessionListeners` 接线；[0012](0012-agent-facade.md) 的「trigger 只认编排层公开面」（本篇正是让这条
纪律少一个例外）。

## 背景

0047 把 hub 的能力并进 `Agent` 时，`publishFailure` 是随订阅表一起搬过来的公开方法：trigger 的
`onRunFailure` 拿到一次运行的 rejection，就调它把那句话扇给会话的订阅者。

落地后读代码才发现这条路比名字暗示的窄得多。**真正的运行失败不走它**：`runEngine` 的 catch 里
`handleRunFailure` 已经把死因合成一条 assistant 消息（`stopReason: "error"` + `errorMessage`），经
`emit` 落盘并扇出——窗口收到的是一条普通消息，不是 `failure` 帧。`publishFailure` 接的是剩下那一档：
**连"报告失败"这条路也断了**（`emit` 的落盘就是死掉的那个），以及**第一条消息就写不进账本**。

这一档有个共同点：它的事实完全在编排层内部成立——不需要谁告诉它"这次失败了"，它自己知道。公开它
只是让 trigger 拿到一个自己无权判断的出口：那句话什么时候该说，取决于 202 有没有发出去，而那是传输层
的事实。trigger 因此只能靠 `floated` 这个布尔去近似，并在同一种错误（`UnknownSessionError`）上按
时间分岔。

## 决定

1. **`Agent.publishFailure` 转私有**，职责收窄为「落盘失败后的最后一条路」：不落盘，直接推一帧给
   会话的订阅者。空表即无声，不是错误。
2. **两个调用点都在编排层内**：
   - `runEngine` 的 catch——`handleRunFailure` 自己抛了（报告失败的落盘也坏了），用**原始错误**的
     文案推一帧，然后照旧 `return []`；
   - `startPromptedRunOn`——第一条用户消息落盘失败，推一帧之后**仍然抛给调用方**（它需要知道这条
     请求没被受理：内容没进账本）。
3. **trigger 的 `onRunFailure` 只剩 `console.error`**。它拿到的是一件事的第二个人：帧由编排层自己推，
   空订阅表意味着帧没有读者，日志是那种失败仍然可闻的唯一地方。
4. **`SessionListener.onRunFailure` 的契约改为日志副本**：不承担任何交付责任，丢掉它只丢日志。
5. **404 不变**：`UnknownSessionError` 仍由 controller 的 catch 在 202 之前应答；202 之后晚到的同一种
   拒绝不再上书流——会话被删时，订阅者本来就会收到 `gone` / `end` 收场。

## 决策记录

- **为什么不让 trigger 判断，而让编排层说**：判据是「这次失败有没有人还能从 HTTP 那头听见」，那是一个
  传输层事实。domain 不拥有它，也不该拥有它；而"报告失败本身失败"这件事，domain 在 `emit` 抛出的那一
  拍就知道了，不需要任何人通报。
- **为什么私有化不会造成静默失败**：常规运行失败的可见性来自 `handleRunFailure` 的合成消息（落盘 +
  事件流）；`publishFailure` 只是它的兜底。私有化收掉的是"外部代说"这条路，不是失败可见性。
- **为什么坚持推原始错误而不是 `reportError`**：用户要知道的是运行死于什么，而不是"它没能被写下来"的
  原因（通常是 ENOSPC 一类的盘故障，对读者没有行动价值）。后者进日志。
- **为什么不给 `run` 加一个「失败时是否广播」的开关**：那等于把"这次有没有人在听"的策略传进引擎，
  而 `createAndPrompt` 出生时订阅表本就是空的——空表推帧是无害的 no-op，开关只会增加一个必须被正确
  传递的参数。

## 后果与代价

- `Agent` 公开面少一个成员；trigger 对"运行时该说什么"零知识，`onRunFailure` 退化为日志钩子。
- **代价一条**：202 之后晚到的存在性拒绝在流上不再有一帧。兜底是删除路径本身——`endSession` 会给
  每个订阅者 `gone`，mux 随即发 `end`，窗口不会停在"转圈等一条永不到来的流"。
- 改回来要动：`agent.ts` 的两处 catch 与 `publishFailure` 的可见性、`sessions.ts` 的 listener、
  `types.ts` 的 `SessionListener`、`mux.ts` / `agent/types.ts` 的两处注释、本篇。

## 被放弃的选项

- **保留公开、由 trigger 判断（0047 现状）**：把"该不该说"放在不拥有事实的一层，代价是 `floated`
  那种时间近似，以及同一种错误按到达时刻走两条路。
- **把 `try` 只包在 `await this.run(...)` 外面、全部内部消化**：`open` 的同步抛会被一起吞掉，
  404 失去唯一的出口。
- **让 `run` 自己无条件推帧**：`createAndPrompt` 的运行失败被重复报告（`handleRunFailure` 一次、推帧
  一次），且它仍需要把错误抛回去删袋——"既说又抛"是两份政策写在一个函数里。
