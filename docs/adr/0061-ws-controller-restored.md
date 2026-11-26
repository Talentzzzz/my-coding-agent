# 0061：ws 面恢复 controller——`MuxController` 每进程一份、`MuxConnection` 退回一份记录

日期：2026-11-26 · 状态：已接受，**已落地**（同日 `npm run check` 绿，mux / subscribe / stream / approval /
backpressure 五个 smoke 全绿，协议零变化）

取代：[0059](0059-two-object-connection.md) 的决定 1、2、3（`MuxConnection` 吸收 `MuxController` 的形态、
`MuxServer` 收 `(agent, options)`），实质上是恢复 [0058](0058-ws-controller-and-connection-record.md) 的决定
1、2、3，只换掉 0058 里已经被 0059 赢下的那一半。

取代者：[0062](0062-subscriptions-own-delivery-order.md)——决定 2 与「保留的不变量」第 2、3 条
（交付契约与连接字段）自此归订阅契约。

## 背景

0058 为「两条入口同形」立了 `MuxController`（每进程一份、方法收 `connection`），并把 `MuxConnection`
退成一份值。0059 当日以三个理由把它并回一个类：

1. 一条帧从产生到写出跳四跳，中间两跳（`Wire.send`、`FrameSink.send`）是适配器；
2. 一次 `open` 的阅读路径跨两个文件；
3. `types.ts` 里出现一个「带 `wire` 字段却没有任何方法」的对象。

0059 还顺带把 `Wire` 与 `FrameSink` 并进了 `WebSocketConnection`。这两件事是独立的：**适配器层该死**
（这一点没有争议），**controller 该不该存在**是另一件事，0059 把两件事绑在同一个决定里一起判了。

现在反悔的是后半。恢复它的理由只有一个，但是硬的：`open` / `cancel` 是 ws 面的命令，
`MuxConnection.handle` 里那个 `if` 让「加一条命令」的形状是「改一个 470 行文件里的分支和私有方法」，
而 REST 侧是「controller 加一个方法、路由表加一行」。这不是审美问题——它决定了两条入口能不能用同一套
心智去改。

而且这次恢复**没有 0059 的第一条代价**：`Wire` 与 `FrameSink` 已经不存在了，帧路径回到三跳：

```
Agent → MuxController → frames.ts → connection.socket.send → WebSocketConnection → socket
```

## 决定

**一条连接三个对象，各管一段：**

1. **`MuxController`（`controllers/mux.ts`）** 是 ws 面的 controller，与 `SystemController` /
   `SessionController` 平级。每进程一份，构造只收 `agent`。公开面四个动词，全部收这条连接当一级参数：
   `begin(connection)`、`open(connection, sessionId)`、`cancel(connection, sessionId)`、
   `dispose(connection)`；十个私有步骤（`push` / `writeBaseline` / `pushBaseline` / `baselineSink` /
   `failBaseline` / `failStream` / `unwatch` / `endStream` / `open` / `cancel`）同样收 `connection`。
   **状态不是字段**——这是 0058 的论证，也是 ADR-0006 的纪律：状态在用到它的那一行现取，服务本身无属性。
2. **`MuxConnection`（`types.ts`）是一份记录**，纯数据、没有方法：`socket`、`muxWatcherMap`、
   `pendingRowList`、`cancelGlobalSubscription`、`disposed`；每个观看的 `pendingFrameList` 与 `undo`
   归 `MuxWatcher`。它由 `createMuxConnection(socket)` 一处造出，`MuxServer.accept` 持有并把参数递给
   controller。
3. **`MuxServer`（`mux.ts`）** 构造收 `(controller, options)`，只剩连接集合、两个定时器与关停。
   `handle(connection, text)` 是 ws 侧的 `Router`：解析一帧，把**参数**交给 controller；`forget` 出集合
   → `controller.dispose` → 关 socket。

**组合根同形**：REST 是 `createRoutes({ systemController: new SystemController(agent, …), … })`，
ws 是 `createMuxServer(new MuxController(agent), options.mux)`。

## 与 0058 的差别

- **controller 收参数，不收文本**。0058 的 `handle(connection, text)` 把原始帧交给 controller；这里由
  `MuxServer.handle` 先解析，controller 收到的是 `open(connection, id)` 与 `cancel(connection, id)`。
  这样 controller 的参数形状与 REST 的 `(params, request, response)` 真正一致，也把「看不懂的帧记日志
  丢弃」这条传输策略留在传输侧。
- **字段名是今天的**：`pendingFrameList` / `pendingRowList` / `cancelGlobalSubscription` / `muxWatcherMap`。
- **没有审批差量**：`MuxWatcher.pending` 与 `approvalDiff` 已由 [0060](0060-session-phase-and-approvals-as-state.md)
  删除，不随之回来。

## 保留的不变量

1. **帧序**：一条连接上的所有帧只经 `WebSocketConnection` 的同一个队列写出。
2. **两半保证**：编排层保证「注册与快照原子」；`MuxController` 保证「baseline 帧先于本观看
   `pendingFrameList` 的任何帧」。缝仍是 `subscribe` 的返回拍。
3. **恰好一次**：`baselineSink` 的 `wanted()` 读 `!connection.disposed && connection.muxWatcherMap.get(id) === watcher`。
4. **删除顺序**：流先 `end`，行后 `gone`。
5. **订阅不占持有**（ADR-0023）。
6. **裸连接的写法**：`send` 同步、`void`；`write()` 返回 `false` 之后入队，4 MiB / 10 秒，超限 `1013`；
   peers 不通就用 `terminate`。
7. **overview 之前的上行帧**：`MuxServer.accept` 仍 `await begin()`，`muxUpgrade` 在它返回之后才
   `start` 挂监听器——期间到达的字节留在 socket 缓冲里（加上 `replay(head)`）。

## 代价

0059 指出的四点，逐条承认并接受：

- **一次 `open` 的阅读路径跨两个文件**：`MuxServer.handle` 一行分派 → `MuxController.open` → 私有步骤。
  换来的是「加一条命令改哪里」有了唯一答案。
- **`MuxConnection` 没有方法**：读它不必同时理解行为，但要找「谁在写它」得去 controller。这与 REST
  controller 与请求对象的关系同构，不是新的负担。
- **加一条上行帧要改两处**：`MuxServer.handle` 的分支 + controller 的一个方法。0059 已接受过这一点，
  理由是上行帧总共只有 `open` / `cancel` 两个。
- **`MuxServer` 认识帧信封**（`frame.parseClientFrame`）。这是有意的对称，不是泄漏：解析只产出参数，
  不产出会话语义——`parseClientFrame` 是 `frames.ts` 的纯函数，帧的词汇归它。

## 没有被取代的

- `frames.ts` 仍是纯函数、没有类型、没有状态、没有生命周期。
- `WebSocketConnection` 继续吸收 `Wire` 与 `FrameSink`（协议机械 + 写侧队列/背压/心跳），`SocketLike`
  仍是构造入参的形状，不是一层。
- domain 的 `wire.ts` 信封、`ServerFrame` / `ClientFrame`、前端零改动；`/mux` 路径与帧形状一字未动。
- `MuxServer` 仍不认识会话的持久化与引擎——它认识 `sessionId`，但那是帧参数，不是它的知识。
