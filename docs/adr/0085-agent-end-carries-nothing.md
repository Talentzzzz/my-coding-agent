# 0085：`agent_end` 不带消息——运行产出的清单与返回值一起退场

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0；`smoke-session` / `smoke-tools` /
`smoke-subscribe` / `smoke-approval-recovery` / `smoke-approval-queue` / `smoke-resume` / `smoke-replay` /
`smoke-prompt-content` / `smoke-ledger-view` / `smoke-sessions` 全 exit 0；`smoke-projection` 一条与
`smoke-stream` 三条仍红，与改动前同色，见「验证」）

取代：[0080](0080-runinput-frozen-half.md) 决定 3 的**返回值半**（「返回值是『循环产出的消息』，恢复遍的
产物由 `runFromStart` 拼在前面」，0080 自己把它记成「另起一票」）、决定 4 的「帧的**成员集合**不变」、
以及「后果」里那条关于 `agent_end.messages` 的例外（「不再包含运行自己的那条 user 消息」——现在整个载荷
都不在了）；[0081](0081-context-is-the-run-window.md) 决定 3 里「`newMessageList` 仍是这次运行产出的消息」
那一句。同时删掉 [0079](0079-start-fenced-off-from-the-loop.md) / 0080 建立起来的「引擎返回运行的产出」
这个形状。

没有被取代的：`agent_end` 仍是运行的**终帧**、仍是最后一个事件，且仍在会话为它落盘与扇出之后才算空闲
（[0005](0005-stateless-session-architecture.md) §5 的投递语义）；事件的其余成员与顺序、`turn_end` 的
`toolResults`、`message_*` 的逐个回显、落账即入窗（0081）、恢复遍的写与事件一个字不动。

## 背景

`newMessageList` 是循环自己记的「这次运行产出了什么」。它有两个出口：`agent_end` 的载荷与
`runLoop` → `runFromStart` → `startRun` 的返回值。语义上它确实不是窗口的别名——窗口是跨运行的整段对话、
会被压缩整条换掉，而清单只增、按产出顺序，还不含入口写的那条 user 消息（0080）。

但它没有读者，而且这一点 0080 已经记过：`packages/web/src/state.ts` 的 `agent_end` 分支只把 `streaming`
置 false；`createAndPrompt` 返回 sessionId；四个 `startRun` 调用点全部丢弃返回值。清单唯一的「消费者」
是它自己——`runFromStart` 把它拼上恢复产物，再交回没人接的手里。

还有一个从未被发现的偏差，正好是这份清单没人读的证据：**带答案的恢复里，`agent_end` 的载荷只有循环产出
的部分**，不含 `runFromStart` 拼在前面的恢复结果；挂起分支发的却是含恢复结果的那一版。两份载荷对不上，
而没有任何一条测试或客户端察觉到。

0080 当初把这件事记成「另起一票」（决定 3 只说不动的部分，后果里如实记了「仓库里没有读者」）。这一票到期。

## 决定

1. **`agent_end` 只有 `{ type: "agent_end" }`。** 事件成员删除，终帧只剩「运行结束」这一件事。
2. **运行产出的清单删除。** 循环里的 `newMessageList` 与三处 push（取走点回显、assistant 响应、工具结果）
   一并退场；恢复遍的产物也不再被收集——它们已经经 `message_*` 落账与回显（`dispatchEvent` 的
   `message_end` 写了它们）。
3. **`runLoop` / `runFromStart` / `startRun` 返回 `Promise<void>`。** 签名不再承诺一个没人读的值；
   `startRun` 的 `catch` 分支 `return []` 随之变成 `return`。
4. **失败路径不变形状。** `handleRunFailure` 仍合成一条 assistant 失败消息、经 `message_start` /
   `message_end` / `turn_end` 发出，`agent_end` 只是把运行关掉的终帧。
5. **线上帧少一个成员。** 这是协议成员删除：唯一的客户端（`web`）从来只读 `type`，但 `docs/adr` 的
   「帧内容不变」这句话从此不字面成立——如实记在这里，而不是留给下一个人猜。

## 被否决的选项

- **保留清单，只把恢复结果并进去。** 把一个没有读者的数组修一致，代价是三处拼装与一次发送点调整；
  一致性本身不产生读者。
- **保留返回值、只删载荷。** 返回值比载荷更没人读（四个调用点全丢弃），删一半等于继续维护一个空承诺。
- **让 `agent_end` 带 `usage` 或「最后一条消息」。** 这是另一件事，而且客户端已经能从 `turn_end` 的
  消息与 `status` 帧拿到同样的东西；加回去要重新论证谁读、读来做什么。
- **把 `agent_end` 的发出挪到 `runFromStart`。** 那只是换发送点；既然没有载荷，终帧由循环在自己的最后一个
  事件之后发出（挂起分支由 `runFromStart` 发、失败分支由 `handleRunFailure` 发）仍然是准确的：谁结束这次
  运行，谁发终帧。

## 后果

换来的：

- **事件类型少一个可变成员**，`AgentEvent` 的 `agent_end` 从「带一个数组」退回「一个标记」；线上帧更小。
- **循环少一个数组与三处 push**，`runLoop` 的注释不必再解释「清单与窗口无关」。
- **三个方法的签名不再承诺没人用的值**——`runFromStart` 的七样实参、`startRun` 的返回类型都更诚实。
- **恢复路径那个隐性不一致随载荷一起消失**：不再有两份对不上的「运行产出」。

背上的：

- **线上帧的成员删除**是事实上的协议变化。仓库里唯一的读者忽略它，但外部脚本若读过 `agent_end.messages`
  会看到 `undefined`——这一条写在这里，而不是只留在提交信息里。
- **「一次运行的产物」不再有现成答案**：要重建就沿 `turn_end` 序列收，或者读快照 / 历史。这正是 0080
  那条「没有读者」的结论在两轮之后的兑现。

## 不可逆性

反悔要恢复 `AgentEvent` 的成员、循环里的清单与三处 push、`runFromStart` 的拼接与返回类型、`startRun`
的返回类型；文档侧要恢复 0080 决定 3 / 4 与后果里的注记。恢复之后还得决定「恢复产物要不要也进载荷」——
那个一致性问题会一起回来。

## 验证

- `npm run check`：**exit 0**（两次 tsc、token 审计 `137 defined, 111 referenced`、分层守卫 `ok`）。
- 十条 smoke 全绿（exit 0）：`smoke-session`、`smoke-tools`、`smoke-subscribe`、`smoke-approval-recovery`、
  `smoke-approval-queue`、`smoke-resume`、`smoke-replay`、`smoke-prompt-content`、`smoke-ledger-view`、
  `smoke-sessions`。
- `smoke-projection` 一条（`a new root is named from the message it started with`）与 `smoke-stream` 三条
  （退场的 `GET /api/sessions/:id` 留下的 405 与随后读 `payload.session.messages` 的 `TypeError`）仍红，
  与改动前逐条同色——都不是这次改动引入的。
- `smoke-api`（临时 home 上起活服务器跑）唯一的红是 `the fork lists parentId=undefined`——[0060](0060-session-phase-and-approvals-as-state.md)
  起登记的既有失败（`SessionRow` 自更早的决定起就没有 `parentId`），与这次改动无关。
- 线上：`agent_stream` 的帧集合与顺序不变，只是 `agent_end` 少了 `messages` 字段；`turn_end.toolResults`
  与 `message_*` 的逐条回显一字未动。
