# 0079：起点在循环之外兑现——恢复遍搬出 `runLoop`

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` 绿；smoke 见「验证」）

取代：[0071](0071-runinput-four-slots.md) 决定 1 的 `start` 槽与 [0070](0070-resume-run-start-and-live-approvals.md)
决定 1 的**投递方式**（`RunStart` 三变体整体递进引擎）。三变体本身、`resumableOf` 判据、abort 只停不弃、
恢复遍按 `toolCallId` 配对，全部不变。

注记（2026-11-29）：起点消息的**写与回显**随 [0080](0080-runinput-frozen-half.md) 从循环搬进
`runFromStart`，`prompt` 槽与对象身份比较删除；本篇的恢复遍、挂起出口、三变体与「起点是入口的事」
不变。

注记（2026-11-30）：`runFromStart` 这个方法本身由 [0093](0093-start-inlined-into-the-entry.md) 删去，身体
并入入口 `startRun`；本篇的分层（起点在循环之外兑现）、恢复遍、挂起出口与「起点是入口的事」不变。

## 背景

0071 把「起点三变体整体递入」写进 `RunInput`，本意是让一次运行的事实「一眼读全」。代价是把三种起点的
**处理**留在了 `runLoop` 的开头：解构 union、`answers ?? {}`、`resume === true`、扫上下文里的悬空调用、
按变体重跑或合成结果、挂起时置位并发 `agent_end` 后直接 return。

那段代码一次请求都不发，跑完才轮到双循环。它和循环其余部分（`turn_start`、两个取走点、
`prepareRequest`、流、工具、`agent_end`）只有一处交集：循环要知道**第一个取走点有没有一条自己的消息
要写**。三个变体里只有 `prompt` 那个有。

所以 `runLoop` 的签名与开头在说两件不同的事：它既跑循环，又是「起点解释器」。想读懂循环的人得先穿过
一段与循环无关的分支；而想改恢复遍的人，会以为它属于循环。

## 决定

1. **新私有方法 `runFromStart(start, input, session, sessionState, signal, emit)`。** 恢复遍原样搬进去。
   挂起（本次运行据以恢复的 grant 没有真正过闸门）时置 `sessionState.suspended = true`、发 `agent_end`、
   返回已关闭的调用——与今天同一个出口；否则把恢复出的消息推进 `input.context.messages`，再
   `return await this.runLoop(input, session)`，返回值是「恢复遍的在前、循环的在后」。
2. **`RunInput.start` 换成 `prompt: Message | undefined`。** 循环只认识「这次运行在第一个取走点要写进
   账本的那条消息」（ADR-0066）。`RunStart` 仍是**入口**的类型，变体不变，只由 `startRun`（取 prompt、
   技能点名展开）与 `runFromStart`（取 answers / resume）消费。
3. **`runLoop` 删掉起点解构、`runAnswers`、`isResume`、恢复遍与恢复挂起的出口。** 它的文档改成一句
   事实：循环不知道这次运行是怎么起步的。
4. **`executeToolCalls` / 串行 / 并行不再收 `answers`。** 活跃批的调用是模型刚发出的，不可能在答案表里
   ——答案是恢复遍的东西。`prepareToolCall` 仍收（恢复遍按 `toolCallId` 放行 grant），活跃批传空表。

## 被否决的选项

- **只把 union 摊平成三个字段**（`prompt?` / `answers?` / `resume?` 留在 `RunInput`）：循环仍处理
  「继续」，只是换了个形状；而且三个字段里总有两个是 `undefined`，正是 union 在入口更清楚、在循环里
  根本不需要的那份表达。
- **把恢复遍塞进 `startRun` 体内**：入口已经是「清零、登记、每运行一次的准备、收尾」四段；恢复遍要
  `emit`、要一个挂起出口、要往请求窗口里推消息，塞进去让入口同时是生命周期与引擎的第一段，而这两段
  的读者不是同一批人。具名方法让这条接缝可指、可单独读、也解释了「为什么 Pi 的引擎没有它」。
- **给 `runLoop` 一个布尔 `continue: boolean`**：名字换了，分支还在。
- **把 `runFromStart` 做成公开动词**：起点是入口的事。宿主不该能指定「用哪个变体跑」——那会绕过
  `resume` / `respondApprovals` 的守卫（在飞、停驻、账本尾部可继续）。

## 后果

换来的：

- **`runLoop` 只剩循环**：入口 → 双循环（`turn_start`、两个取走点、按请求填充、流、工具）→ `agent_end`。
  读它的人不再需要先弄明白三种起点。
- **恢复遍有了名字与单一出口**：它是「这次运行怎么开始」的答案，挂起出口与循环里的挂起在同一个位置
  收尾。
- **起点 union 只在两处被读**：`startRun` 看 `prompt`（技能展开），`runFromStart` 看 `answers` /
  `resume`。

背上的：

- `startRun` 与循环之间多一层，读一次运行要跟一次跳转。
- `runLoop` 的返回值不再包含恢复遍关闭的调用——拼接由 `runFromStart` 负责。这个返回值的读者本来就
  只有一个入口，所以形状变化没有扩散。
- 恢复遍的事件顺序不变：`agent_start` → 技能 / 项目指示 / prompt 折叠 → 恢复遍 → 第一个 `turn_start`。
  它只是换了函数，位置没动——也在同一处被「技能展开后的 prompt」的写入顺序约束着。

## 验证

- `npm run check` 绿（两次 tsc + token 审计 + 分层守卫）。
- `smoke-session` / `smoke-tools` / `smoke-ledger-view` / `smoke-replay` / `smoke-approval` /
  `smoke-approval-endpoint` / `smoke-approval-queue` / `smoke-approval-recovery` / `smoke-resume` /
  `smoke-prompt-content` / `smoke-subscribe` / `smoke-mux` 全绿——恢复遍的三条路（grant、deny / 孤儿、
  继续）与「恢复中途再次挂起」都在 `smoke-approval-recovery` 与 `smoke-resume` 里被直接驱动。
- 票前既有、与本篇无关：`smoke-projection` 一条与 `smoke-stream` 三条（`GET /api/sessions/:id` 退场
  留下的 405 与随后读 `payload.session` 的 `TypeError`，见 0070、0077）。
