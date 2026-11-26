# 0059：连接只有两个对象——`WebSocketConnection` 与 `MuxConnection`

日期：2026-11-26 · 状态：已接受，**已落地**（同日 `npm run check` 与 mux 系 smoke 全绿）；
**决定 1–3 已由 [0061](0061-ws-controller-restored.md) 取代**（同日：ws 面恢复 controller + 连接值，
`WebSocketConnection` 吸收 `Wire` / `FrameSink` 与「连接上所有帧只经一个队列」两条不变）。

取代：[0058](0058-ws-controller-and-connection-record.md) 的决定 1、2、3、4（`MuxController` 每进程一份、
`MuxConnection` 是一份值、`MuxServer` 只收 controller、`wire` 一个字不动），以及
[0024](0024-mux-only-frames.md) 里把 `wire` 当作独立一层的分层表。

## 背景

0058 为换"两条入口同形"把 ws 面拆成三样：`MuxController`（动词，每进程一份）、`MuxConnection`
（状态，每条连接一份）、`Wire`（写侧策略，每条连接一个）。代价写在它自己的"背上的"一节里：
一次 `open` 的阅读路径跨两个文件，`types.ts` 出现一个带 `wire` 字段却没有任何方法的对象。

实际用起来，一条帧从产生到 `socket.write` 是四跳：

```
Agent → MuxController → frames → Wire.send → FrameSink.send → WebSocketConnection.send → socket
```

其中 `MuxController` 每个进程只有一个、`MuxConnection` 只是它的状态参数、`FrameSink` 是 10 行的
适配器对象。这三个"层"没有一个回答的问题需要跨文件阅读——它们是把同一条连接拆成了三段。

## 决定

**一条连接就是两个对象：**

1. **`WebSocketConnection`（`http/websocket.ts`）** 吸收 `Wire` 与 `FrameSink`：
   协议机械（握手、帧编解码、分片、掩码、UTF-8、Close 握手、Pong）与写侧策略（有界队列、
   背压、停滞期限、`1013`、ping 计数、应用心跳）合成一个类。它的 `send` 收 `ServerFrame`，
   编码一次、队列里存字节。`FrameSink` 作为对象消失，只留一个 `SocketLike` **类型**作为构造入参——
   生产传 `Duplex`，smoke 传 `write` 返回 `false` 的桩。
2. **`MuxConnection`（`mux.ts`，类）** 吸收 `MuxController`：状态（观看表、overview 扣帧队列、
   全局订阅的退订函数、`disposed`）与动词（`begin` / `handle` / `dispose` 及十个私有方法）同住。
   它构造只收 `(agent, socket)`，每连接一份。
3. **`MuxServer`（`mux.ts`）** 退回 0058 之前的形状：构造收 `(agent, options)`，只留连接集合、
   两个定时器与关停。`muxUpgrade` 负责握手，随后把连接交给它。

运行时对象图：

```
MuxServer
 └─ Set<MuxConnection>
     └─ MuxConnection
         └─ WebSocketConnection
             └─ Duplex socket
```

**每条连接两个对象，没有第三个。**

## 保留的不变量

1. **帧序**：一条连接上的所有帧只经 `WebSocketConnection` 的同一个队列写出。
2. **两半保证**：编排层保证「注册与快照原子」；`MuxConnection` 保证「baseline 帧先于本观看
   backlog 的任何帧」。缝仍是 `subscribe` 的返回拍。
3. **恰好一次**：`baselineSink` 的 `wanted()` 读 `!disposed && watching.get(id) === watcher`。
4. **删除顺序**：流先 `end`，行后 `gone`。
5. **订阅不占持有**（ADR-0023）。
6. **裸连接的写法**：`send` 同步、`void`；`write()` 返回 `false` 之后入队，4 MiB / 10 秒，
   超限 `1013`；peers 不通就用 `terminate`。
7. **overview 之前的上行帧**：`MuxServer.accept` 仍 `await begin()`，`muxUpgrade` 在它返回之后
   才 `start` 挂监听器——期间到达的字节留在 socket 缓冲里（加上 `replay(head)`），不需要一个
   `waiting` 数组。这是本次顺带删掉的对称性：行增量扣在 `overviewBacklog`，帧则交给内核。

## 代价

- **`Wire` 不再可单独构造**。`smoke-backpressure` 改为构造一个 `WebSocketConnection` + 假
  `SocketLike`，断言从"帧对象"变成"解码后的帧"；覆盖的行为一条没少（预算、期限、`1013`、
  恢复后按序冲刷、泵到一半再停滞）。
- **`SocketLike` 是新的公开类型**（`types.ts`）。它是一条构造入参的形状，不是一个层：生产里没有
  对象实现它，`Duplex` 结构上就满足。
- **`MuxConnection` 认识 `agent`**。0058 用"controller 收 agent、连接是值"换可检查性；这里用
  "每条连接持同一个 agent 引用"换一层。引用是共享的，不是 per-connection 状态。
- **ws 面与 REST 面不再同形**。REST 仍是 `Router → controller → agent`；ws 是
  `socket → MuxConnection → agent`。加一条上行帧要改 `MuxConnection.handle` 里的分支——这是
  0058 想消除的那件事，本次明确接受它，因为一条连接的动词总共只有 `open` / `cancel` 两个。

## 没有被取代的

- `frames.ts` 仍是纯函数、没有类型、没有状态、没有生命周期。
- `MuxServer` 仍只持有连接集合与两个定时器，仍不认识会话。
- `wire` 信封（domain 的 `wire.ts`）、`ServerFrame` / `ClientFrame` 与前端零改动。

## 不可逆性

改回去要重新拆出 `Wire`、`FrameSink` 与 `MuxController` 三个文件/类型，并改回 5 个构造点
（`app/src/start.ts` + 四个 mux smoke）。论证与两次选择的差别见 0025、0058 与本篇：0058 用
"一处代码"换可检查性，本篇用可检查性换"一条连接只有两个对象"。
