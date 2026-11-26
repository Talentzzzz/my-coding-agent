# 0062：订阅所有权与交付顺序收进编排层——owner-first、baseline-first、连接只剩 socket

日期：2026-11-26 · 状态：已接受，**已落地**（同日 `npm run check` 绿——两个 tsc 工程、
`check-tokens`、`check-layering`；`smoke-subscribe` / `smoke-mux` / `smoke-stream` / `smoke-approval` /
`smoke-backpressure` / `smoke-boot` 全绿，协议零变化；`smoke-projection` 的一条既有红见文末*落地*）

取代：[0061](0061-ws-controller-restored.md) 的决定 2 与「保留的不变量」第 2、3 条；
[0047](0047-subscriptions-into-agent.md) 决定 1 的两张 `Set` 形状、决定 2 的 `snapshotFor` 公开面、
决定 5 的 `GlobalSubscription` 形状，以及后果里「`MuxConnection` 仍是唯一持有『连接 × 会话』事实的
地方……baseline 前的扣帧队列」那半。0059 已由 0061 取代，不在这里重复。

取代者：[0063](0063-connection-is-socket.md)（部分，2026-11-26——决定 6 的「连接只剩 `socket`」再走
一步：那份只剩一个字段的记录也退场，`WebSocketConnection` 直接当订阅 owner；其余决定原样成立）。
[0064](0064-cwd-scoped-lists.md)（部分，2026-11-27——决定 5 的 `baseline?(rows)` 改为必填，全局列表
按客户端指名的 `cwd` 在服务端收窄；交付顺序与重发契约原样成立）。

## 背景

同一个形状在 2026-11-26 被改了第三次。[0058](0058-ws-controller-and-connection-record.md) 给 ws 面
立了 controller，把连接退成一份记录；[0059](0059-two-object-connection.md) 当日把它并回一个类
（顺带把 `Wire` 与 `FrameSink` 并进 `WebSocketConnection`）；[0061](0061-ws-controller-restored.md)
又恢复 controller + 连接记录。三次争的都是同一件事——**状态归谁**——但三次都默认「一条连接已经看到
哪儿」是传输面的问题：观看表、baseline 之前的扣帧队列、全局退订句柄与死亡栓，全挂在
`MuxConnection` 那份记录上。这一次挪的是最后一块：**交付顺序**。

今天的两半长这样：

- 编排层（`Agent`）：按会话的订阅表、baseline 的活冷分岔、恰好一次（[0047](0047-subscriptions-into-agent.md)）。
- 传输面（`MuxController` + `MuxConnection`）：观看表、`pendingFrameList`、`pendingRowList`、
  `cancelGlobalSubscription`、`disposed`，负责把「baseline 帧先于其后的帧」拼出来（[0061](0061-ws-controller-restored.md)）。

同一条契约劈成两半，有四个后果。

1. **「baseline 恰好一次」与「baseline 先于其后」住两个包。** 冷会话读盘期间编排层照常投递，
   传输面只能自己把帧扣住；任何新订阅形态（全局列表、未来别的流）都要重新回答一次「谁扣、扣到
   什么时候」。
2. **连接对象被迫看起来像业务对象。** 一个纯传输记录上挂着五个字段，其中三个是订阅的地址与
   暂存——它们本来属于订阅契约。
3. **重发 baseline 的规则藏在两个地方。** 第二个 `open` 与 `branch_changed` 的触发点在传输面，
   交付在编排层；改重发语义得同时读两个文件。
4. **幂等与撤销都靠地址表。** `cancel` 能工作，靠传输面记得「这个会话 id 对应我注册的哪个
   退订闭包」；那张表与编排层的订阅表是同一关系的两种投影。

[0047](0047-subscriptions-into-agent.md) 把 baseline 的**交付**放进了 `Agent`；本篇把**交付顺序**也放进去——0047 的承诺由此补齐，而不只是被本篇取代了一部分。

## 决定

**订阅的所有权与交付顺序只有一个归属：编排层。传输面只决定把哪些域值挂到哪条流上。**

1. **订阅以 owner 键控。** owner 是一个不透明对象（`SubscriptionOwner = object`），结构上就是
   那条连接；编排层只把它当键，不 import 传输面的任何类型。公开面是
   `subscribe(owner, sessionId, sub)` / `unsubscribe(owner, sessionId)` /
   `subscribeGlobal(owner, sub)` / `unsubscribeGlobal(owner)` / `unsubscribeAll(owner)`——
   不再返回退订闭包，地址就是 owner。
2. **baseline-first 是订阅契约的一半。** 每条订阅的 baseline 恰好一次，且**先于**该订阅的任何
   `event` / `state` / `failure`。活半在 `subscribe` 返回前的同一个同步块内交付；冷半读盘后异步
   交付，期间到达的交付按发生顺序扣在编排层私有的订阅记录里，交付后同步按序放。被扣住的是
   域事件 / 快照 / 失败，**不是**线上帧；缓冲也不进 `SessionSubscription` 的公共形状。
3. **幂等。** 同一 `(owner, sessionId)` 的第二次 `subscribe` 不新增记录、不新增事件流，只重发一份
   baseline；若已经欠着一份（冷读在途），不再要第二份。重发使用已注册的那条记录的 `sub`，
   本次调用传入的新 `sub` 不替换监听者。
4. **重发由编排层触发。** `branch_changed` 先交事件、再由编排层为每条相关订阅重发 baseline；
   同一条流上不得出现两份未交付的 baseline。
5. **全局订阅同契约。** `GlobalSubscription` 增加 `baseline?(rows: SessionRow[])`：声明它就是
   要整表首部，`subscribeGlobal` 由编排层自己发起一次扫盘，扫盘期间到达的 `rows` / `gone` 扣住，
   首部交付后按序放。`subscribeGlobal` 返回的 `Promise<void>` 只是**首部完成的信号**，不是退订句柄；
   撤销走 `unsubscribeGlobal` / `unsubscribeAll`。
6. **连接只剩 `socket`。** `MuxConnection` 的 `muxWatcherMap`、`pendingFrameList`、`pendingRowList`、
   `cancelGlobalSubscription`、`disposed` 与 `MuxWatcher` 类型全部退场；`MuxController` 只剩
   `begin` / `open` / `cancel` / `dispose` 四个动词与失败时「先 `refusal` 后 `end`」的措辞；
   `MuxServer` 用连接集合本身判活（`handle` 先查 `connections.has`），`forget` 的顺序仍是
   「出集合 → `controller.dispose`（一次 `unsubscribeAll`）→ 关 socket」。
7. **`snapshotFor` 从公开面退场。** 它唯一的消费者是传输面的重发路径；重发改由 `subscribe`
   （已订过）与 `branch_changed` 在内部触发，没有第二条路能随手重发一份 baseline。
8. **`frames.ts` 一个字不改。** `baseline` / `event` / `status` / `end` / `refusal` 长什么样、
   `baselineFailureText` 怎么说，仍归它的纯函数。编排层只交域值，帧只是这些域值被交出去时的措辞。

## 被取代的是什么

- **0061 决定 2**（`MuxConnection` 的五个字段与 `MuxWatcher`）、**「保留的不变量」第 2 条**
  （帧序归 `MuxController`）、**第 3 条**（`baselineSink` 的 `wanted()`）——由 0062 取代。
- **0047 决定 1**（两张表的 `Set` 形状）、**决定 2** 的 `snapshotFor` 公开面、**决定 5** 的
  `GlobalSubscription` 形状（新增 `baseline`），以及 0047 后果里「`MuxConnection` 仍是唯一持有
  『连接 × 会话』事实的地方……baseline 前的扣帧队列」那半——由 0062 取代。
- 0059 已由 0061 取代，不在这里重复。

## 为什么 0059/0061 的「帧序归传输层」在这里被推翻一半

- **顺序归订阅契约。** 谁在订、订了什么、还没看到什么是编排层的事实；任何新订阅方（不只是 mux）
  都应自动得到 baseline-first，而不需要自己再养一份暂存队列。
- **帧的措辞仍归 `frames.ts`。** 帧的形状、失败文案与「先 `refusal` 后 `end`」的次序一个字不动；
  被推翻的是「传输层知道帧序」，不是「`frames.ts` 是纯函数」。
- 反过来看也一样：编排层拿到的仍是域值（快照、事件、行、原始 error），它不认识 `ServerFrame`，
  也不认识 socket。这条边界没有因为搬了顺序而移动。

## 后果

- **换来了什么**：一个归属——「这条连接已经看到哪儿」只有编排层能回答；`cancel` 与断线清理都只
  需要一次 `unsubscribeAll`，漏项成为不可能，而不是靠遍历一张本地表；新订阅形态自动获得顺序；
  连接对象不再像业务对象；一次 `open` 的阅读路径是四个动词，不是十个私有步骤。
- **背上了什么**：编排层的每条订阅记录比 `Set` 多两个字段（`awaitingBaseline` / `pending`，外加
  撤销闸 `cancelled`）；这个包因此要认识「首部 / 扣留 / 按序放」这套词汇，但它仍不认识帧
  （`check-layering` R1 继续绿）。`subscribeGlobal` 返回 `Promise<void>` 是对 spec 字面的补充：
  它只报首部完成（或订阅被撤销），不交退订句柄——`begin` 的 `await` 需要一个终点。
- **一处对 spec 字面的必要收窄**：spec 写 `pending: AgentSessionEvent[]`，但契约要求 baseline 先于
  `event` / `state` / `failure` 三者，所以缓冲是三态联合而不是只有事件。这条收窄写在代码注释里，
  也写在这里。
- **行为与协议零变化**：第二个 `open` 仍得到一份新 baseline，`branch_changed` 仍是「先事件、后
  baseline」；`/mux` 路径、帧形状、客户端与桌面外壳一行未改。

## 不可逆性与代价

- 改回来要把「顺序」重新拆回传输面，并让每种订阅形态各自维护暂存；`snapshotFor` 已删除，重发只有
  两条内部入口，「从外面随手重发一份 baseline」不再可表示。
- 撤销与在途冷读的作废从「注册闭包私有的 `cancelled`」改成「按 owner 键控的记录上的 `cancelled`」；
  强度不变，但读代码的人必须去编排层找它，而不是在 controller 的局部变量里。
- 端口与关停顺序零变化：`WebSocketConnection` 的协议机械、写侧有界队列、`MuxServer.close()` 的
  「先结束每条连接再收编排层」都原样。

## 没有被取代的

- `frames.ts` 的函数与帧文案；`WebSocketConnection` 的协议机械与写侧有界队列（4 MiB / 10 秒、
  `1013`、心跳与 Pong）。
- 删除顺序：流先 `end`、行后 `session_gone`。
- 订阅不占持有（[0023](0023-holds-into-session-manager-veto-delete.md)）；行是现算的、不落内存
  （[0027](0027-rows-computed-not-stored.md)）。
- `Agent` 的会话、引擎、存储与设置半；审批的 `status` 全量模型（[0060](0060-session-phase-and-approvals-as-state.md)）。
- domain 的 `wire.ts` 信封、`ServerFrame` / `ClientFrame`、`/mux` 路径与帧形状；`MuxServer` 仍不认识
  会话的持久化与引擎。

## 落地

- `npm run check`：绿（`tsc -p tsconfig.json`、`tsc -p packages/web/tsconfig.json`、`check-tokens`、
  `check-layering`）。
- `smoke-subscribe`：全绿——活半 baseline、冷半恰好一次、冷读在途的第二次 `open` 不再要第二份、
  重复 `open`、未知会话、删除顺序、分支移动的重发、审批整批、断线与全局首部。
- `smoke-mux` / `smoke-stream` / `smoke-approval` / `smoke-backpressure` / `smoke-boot`：全绿。
- `smoke-projection` 仍有一条既有红（`a new root is named from the message it started with`），
  与 [0047](0047-subscriptions-into-agent.md) 末尾记录的是同一条，与本篇无关。
- 协议零变化：`/mux` 路径、帧形状、客户端与桌面外壳一行未改；端口与关停顺序未改。
