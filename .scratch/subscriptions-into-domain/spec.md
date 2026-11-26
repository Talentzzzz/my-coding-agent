# spec：订阅所有权与交付顺序移入编排层

Status: ready-for-agent
日期：2026-11-26
相关：ADR-0047（订阅表、baseline 交付与行折算住 `Agent`）、ADR-0059（连接两个对象）、ADR-0061（controller + 连接记录）
接受后新增：ADR-0062

## Problem Statement

维护者视角：今天「一条连接已经看到了什么、下一条该发什么」被拆在两个地方。

- 编排层（`Agent`）有订阅表（按 `sessionId` 的 `Set<SessionSubscription>`），负责交付 baseline、扇出事件、在会话删除时道别。
- 传输面（`MuxConnection` 那份记录 + `MuxController`）有观看表、两个缓冲（`pendingFrameList` / `pendingRowList`）、全局退订句柄与死亡栓 `disposed`，负责把字段串成「baseline 先于其后的帧」。

后果：

1. **同一条契约劈成两半。** 「baseline 恰好一次」在编排层，「baseline 必须先于其后的帧」在传输面。冷会话读盘期间编排层照样调 `event`，传输面只能自己把帧扣住；任何新订阅形态（全局列表、未来的其他流）都要重新回答一次「谁扣、扣到什么时候」。
2. **连接对象被迫看起来像业务对象。** 一个纯传输对象上挂着 5 个字段，其中三个是「订阅的地址与暂存」——它们本来属于订阅契约。
3. **重发 baseline 的规则藏在两个地方。** 第二个 `open` 与 `branch_changed` 都会触发重发，触发点在传输面，交付在编排层；要改重发语义得同时读两个文件。
4. **幂等与撤销都靠地址表。** `cancel` 能工作，靠的是传输面记得「这个会话 id 对应我注册的哪个句柄」。这张表与编排层的订阅表是同一关系的两种投影。

## Solution

把订阅的**所有权与交付顺序**收进编排层，让「谁在订、订了什么、还没看到什么」只有一个归属：

- 订阅以 **owner**（那条连接）键控：编排层能回答「这个 owner 订了这个会话没有」「这个 owner 的全部订阅是什么」。
- 交付变成 **baseline-first 契约**：baseline 交付之前，编排层扣住该订阅的域事件与状态；交付之后按原序放。这件事与帧无关——被扣住的是域事件，不是线上帧。
- 重发 baseline 的两个触发点也归编排层：同一 owner 对同一会话的第二次订阅只重发、不重复注册；`branch_changed` 由编排层自己给每条订阅重发。
- 全局订阅获得同样的契约：扫盘完成前扣住行增量，首部（整表）先交付。
- 于是 `MuxConnection` 只剩 `socket`，`MuxController` 只剩四个薄动词；帧序成为契约的自然结果，而不再是一段需要在传输面维护的逻辑。

协议零变化：`/mux` 路径、帧形状、客户端一行不改。

## User Stories

1. As a 维护者，我希望「一条连接已经看到哪儿」只住在一个地方，这样我改交付顺序时不用同时读编排层与传输面。
2. As a 维护者，我希望订阅以 owner 键控，这样 `cancel` 与断线清理都能精确说「我这一份」，不会误伤同一会话的其他窗口。
3. As a 维护者，我希望 baseline 之前的域事件由编排层扣住，这样传输面不需要知道「冷会话的 baseline 是异步的」。
4. As a 维护者，我希望「baseline 先于其后的帧」成为订阅契约的一部分，这样任何新订阅方（不只是 mux）都自动得到这条保证。
5. As a 维护者，我希望同一个 owner 对同一会话的第二次订阅只重发 baseline，这样窗格切走再回来不会让帧翻倍、也不会泄漏订阅元素。
6. As a 维护者，我希望 `branch_changed` 的重发由编排层完成，这样触发点与交付点不再各住一个文件。
7. As a 维护者，我希望全局订阅也遵守 baseline-first，这样开场整表与行增量之间的顺序不需要客户端或传输面自己维护暂存队列。
8. As a 维护者，我希望 `MuxConnection` 只剩 socket，这样这个对象不再看起来像持有业务状态。
9. As a 维护者，我希望 `MuxController` 的私有步骤大幅减少，这样一次 `open` 的阅读路径是四行而不是十个方法。
10. As a 维护者，我希望断线时只调用一次「撤掉这个 owner 的全部订阅」，这样清理漏项成为不可能，而不是靠遍历一张本地表。
11. As a 测试作者，我希望在现有 smoke-subscribe 这一个 seam 上就能验证基线顺序、幂等、取消与断线，这样不用为这次改动新开测试面。
12. As a 测试作者，我希望断言只依赖客户端收到的帧与顺序，这样重构内部结构时测试不会假红。
13. As a 窗口（间接），我希望收到一段会话流的帧时，第一条永远是 baseline，这样渲染层不必处理「先来事件、后到快照」的组合。
14. As a 窗口（间接），我希望第二个 `open` 得到的是一份新 baseline 而不是重复的事件流，这样切回窗格不会看到重复消息。
15. As a 窗口（间接），我希望断线后服务端不再为我保留任何订阅，这样无人使用的会话不会因为我留下的句柄而驻留。
16. As a 代码评审者，我希望这次改动有一篇 ADR 说清「为什么同一天第三次改这个形状」，这样历史不会被读成反复横跳。
17. As a 未来的改动者，我希望 owner 是不透明类型、编排层不 import 传输面的任何东西，这样分层检查（`check-layering`）继续绿，方向不会被悄悄反转。
18. As a 未来的改动者，我希望被扣住的是域事件而不是线上帧，这样编排层仍然不认识帧，`frames.ts` 仍然只出纯函数。
19. As a 未来的改动者，我希望重发去重（「已经欠着一份 baseline 时不再要」）仍只有一处实现，这样双重 baseline 不会从两个入口各自复发。
20. As a 未来的改动者，我希望 `snapshotFor` 从公开面退场（它唯一的消费者是传输面的重发路径），这样「重发」不再是一条能从外面随手调用的旁路。
21. As a 运维者，我希望协议、端口与关停顺序都零变化，这样这次重构不需要客户端或外壳同步发布。
22. As a 运维者，我希望 `disposed` 由服务器的连接集合替代，这样存活判断只有一个来源，不会出现「集合里还在、标志说死了」的分裂。

## Implementation Decisions

### 模块与接口

- **编排层（`Agent`）的订阅面改为 owner-first。** owner 是一个不透明对象（`SubscriptionOwner`，结构上就是 `object`）；编排层只把它当键，不 import 传输面的任何类型。公开面：

  ```
  subscribe(owner, sessionId, sub)     // owner 已订过 → 只重发 baseline，不新增元素
  unsubscribe(owner, sessionId)
  subscribeGlobal(owner, sub)
  unsubscribeGlobal(owner)
  unsubscribeAll(owner)                // 会话订阅全部 + 全局订阅；断线走这一条
  ```

  `subscribe` / `subscribeGlobal` 不再返回退订闭包——地址是 owner，撤销走上面三个动词。

- **`snapshotFor` 退为私有。** 它唯一的消费者是传输面的重发路径；重发改由 `subscribe`（已订过）与 `branch_changed` 在内部触发。若实现时发现仍有外部消费者，保持公开并在 ADR 里记一笔，但默认按退场处理。

- **`SessionSubscription` 的公共形状不变**（`baseline` / `baselineFailed` / `event` / `state` / `gone` / `failure`）。扣住的缓冲**不进**这个类型：它是编排层私有的每条订阅记录（`{ sub, awaitingBaseline, pending: AgentSessionEvent[] }`），订阅方无权读写。

- **`GlobalSubscription` 增加 `baseline?(rows: SessionRow[])`。** 首部（整表）经这个回调交付；`rows` 仍只表示其后的一行变化；`gone` 不变。行增量在首部交付之前扣住。

- **传输面：`MuxConnection` 只剩 `socket`。** `muxWatcherMap`、`pendingFrameList`、`pendingRowList`、`cancelGlobalSubscription`、`disposed` 全部删除。`MuxWatcher` 类型随之退场。

- **`MuxController` 只剩四个动词**（`begin` / `open` / `cancel` / `dispose`）与两处帧措辞（失败时先 `refusal` 后 `end`）。`push` / `writeBaseline` / `pushBaseline` / `baselineSink` / `failBaseline` / `failStream` / `unwatch` / `endStream` 全部退场；`baselineFailureText` 仍住 `frames.ts`。

- **`MuxServer`**：存活判断改用连接集合本身（`handle` 先查 `connections.has(connection)`）；`accept` 仍 `await begin()`（保证 overview 先于任何上行帧被处理）；`forget` 的顺序仍是「出集合 → `controller.dispose(connection)`（一次 `unsubscribeAll`）→ 关 socket」。

### 交付契约（这是本次改动的核心）

- **baseline-first**：对每条订阅，`baseline` 恰好一次，且**先于**该订阅的任何 `event` / `state` / `failure`。活半条件下这次交付在 `subscribe` 返回前同步完成；冷半条件下异步完成，期间到达的事件按发生顺序扣住，交付后同步按序放。
- **幂等**：同一 `(owner, sessionId)` 的第二次 `subscribe` 不新增元素、不新增一份事件流，只重发一份 baseline；若已经欠着一份 baseline（冷读在途），不再要第二份。
- **重发**：`branch_changed` 由编排层为每条相关订阅重发 baseline（先发该事件、再发 baseline）；同一条流上不得出现两份未交付的 baseline。
- **撤销**：`unsubscribe` 让该元素的在途冷交付作废（沿用现有 `cancelled` 闸的思想），并把它移出表；`unsubscribeAll` 对整个 owner 做同一件事，再加全局订阅。
- **全局首部**：`subscribeGlobal` 注册后由编排层自己发起一次整表读取，完成前到达的行增量扣住；首部交付后按序放。
- **道别**：`gone` 仍由 `endSession` 触发；触发后该元素从表里移除，迟到的交付不得再发生。

### 数据形状

- 会话订阅表：`Map<sessionId, Map<SubscriptionOwner, 私有订阅记录>>`（同一 owner 对同一会话至多一条）。
- 全局订阅：`Map<SubscriptionOwner, 私有全局记录>`（hold 一个退订所需状态与待发行列）。
- 缓冲里放的是 `AgentSessionEvent` / `SessionRow`，**不是** `ServerFrame`——编排层仍不认识帧。

### 文档

- 新增 ADR-0062：背景交代同日第三次改形状（0058 → 0059 → 0061 → 0062），说明 0059/0061 的「帧序归传输层」这条线为什么在这里被推翻一半（顺序归订阅契约，帧的措辞仍归 `frames.ts`），以及 0047 的承诺（baseline 交付住 `Agent`）由此补齐。
- 更新 `AGENTS.md` 的 transport / mux / frames 三条术语与 `docs/architecture.md` 的对应段落；ADR 索引加 0062，并在 0061 行注明「交付契约与连接字段由 0062 取代」。

## Testing Decisions

**一个 seam：`scripts/smoke-subscribe.ts`。** 它已经具备本次需要的全部入口——自建 `Agent` + `MuxServer`、假 `SocketLike`、直接驱动 `muxServer.handle(connection, frame)`，并断言客户端收到的帧。不新开测试面。

**好测试的标准**：只断言「客户端收到哪些帧、按什么顺序、断线后还收不收」。不读编排层的私有表、不断言实现里的键名。唯一的白盒例外是「没有泄漏」这类否定断言，若现有 `internalsOf` 已提供入口可以复用。

需要新增/强化的断言：

1. 冷会话 `open`：收到的第一帧是 `baseline`；在它之前到达的事件/状态排在其后，顺序不丢。
2. 同一 `open` 两次：只多一份 `baseline`，不出现重复的事件流；两次之间发生的变更只出现一次。
3. `cancel` 之后该流静默；再 `open` 得到新 baseline，且旧订阅的迟到交付不会写进新流。
4. 断线（`forget`）：该连接上的全部订阅被撤销——之后触发会话变化不再产生任何帧；`MuxServer.size` 归零。
5. 全局：`begin` 的 overview 先于任何行增量帧；断线后行变化不再产生帧。
6. 删除会话：先 `end` 后 `gone` 行的顺序不变（现有断言保留）。
7. 审批整批（`status` 全量名单）与 `failure` 帧的行为不变（现有断言保留）。

**回归**：`smoke-mux` / `smoke-stream` / `smoke-approval` / `smoke-backpressure` 原样跑绿；`smoke-session` / `smoke-projection` / `smoke-tools` 因 `subscribe` 签名变化需要机械迁移（各传一个 per-rig 的 owner），断言不动。

**环境**：本机 Node 22.14 低于项目要求的 22.19，`npm run check` 与所有 `.ts` 脚本需加 `NODE_OPTIONS=--experimental-strip-types`。

## Out of Scope

- 前端（`packages/web`）、桌面外壳、REST 面：零改动。
- 线上协议：帧形状、`/mux` 路径、`open` / `cancel` 的语义与超时策略。
- 编排层的会话、引擎、存储、设置半：不动。
- 审批与阶段语义（ADR-0060 的 `status` 全量模型）：不动。
- 除 owner 之外的第二套身份概念（如会话级 token、订阅 id）。
- 「只把字段搬进 `SessionSubscription`、逻辑仍留在传输面」的折中方案：本次不做，因为它不减少任何代码。

## Further Notes

- 阅读顺序建议：先 ADR-0047（订阅与 baseline 本来就在 `Agent`），再 0061（controller + 连接记录），最后 0062（本次）。三篇连读才知道为什么形状改了三回：每次都在挪「状态归谁」，直到把「顺序」也归给订阅契约为止。
- 主要风险是 `branch_changed` 的重发路径：它现在由传输面在事件回调里触发，改由编排层触发后，要确保同一条流上不会出现两份 baseline，且 `event` 与 `baseline` 的相对顺序与今天一致（先事件、后 baseline）。
- 第二个风险是「撤销与在途读盘」：现有的 `cancelled` 闸是按注册闭包私有的变量；改成 owner 键控后要保留同等强度的作废能力，否则 `cancel` 之后迟到的 baseline 会写进已经重开的流。
- `Agent.closeAll` 的收尾需要覆盖新的两张表与两类缓冲（今天它清 `subscribers` 与 `globalSubscribers`）。
- 本次不动 `frames.ts`；如果实现过程中发现框架措辞需要改，那说明越界了，应当停下重新评估。
