# 0063：连接就是 socket——`MuxConnection` 退场，`WebSocketConnection` 直接当 owner

日期：2026-11-26 · 状态：已接受，**已落地**（同日 `npm run check` 绿——两个 tsc 工程、
`check-tokens`、`check-layering`；`smoke-subscribe` / `smoke-mux` / `smoke-stream` / `smoke-approval` /
`smoke-backpressure` / `smoke-boot` / `smoke-mux-live` / `smoke-frame` / `smoke-liveness` 全绿，
协议零变化）

取代：[0062](0062-subscriptions-own-delivery-order.md) 决定 6 的「连接只剩 `socket`」那半——不是把
`MuxConnection` 收到只剩一个字段，而是把这份记录本身删掉。0062 的其余决定原样成立。

## 背景

[0062](0062-subscriptions-own-delivery-order.md) 把订阅的所有权与交付顺序收进编排层之后，
`MuxConnection` 已经只剩一个字段：

```ts
export interface MuxConnection {
	readonly socket: WebSocketConnection;
}
```

`createMuxConnection(socket)` 只是 `return { socket }`。controller 与 server 的每一次调用都写成
`connection.socket.send(...)` / `connection.socket.close()` / `connection.socket.isClosed`。

这层包装不再回答任何问题：

1. **它不加信息。** controller 能访问的成员与直接拿到 `WebSocketConnection` 时完全相同；它也不
   遮蔽什么——`connection.socket` 本来就是那个对象。
2. **它不加约束。** `readonly socket` 只防止替换字段，不限制调用方拿它做什么。
3. **它不提供身份。** 订阅 owner 需要的唯一性来自「每次 `accept` 一个 `WebSocketConnection`
   实例」，而记录与实例一一对应、同一拍创建——键仍然稳定，只是多了一层无意义的间接。
4. **它让每次调用多一跳。** 读代码的人要穿过 `MuxConnection` 才能知道「连接」到底是什么，得到的
   答案是「它就是一个 `WebSocketConnection`」。[0058](0058-ws-controller-and-connection-record.md) /
   [0059](0059-two-object-connection.md) / [0061](0061-ws-controller-restored.md) /
   [0062](0062-subscriptions-own-delivery-order.md) 这四步已经把状态从记录上搬空；记录本身是最后
   一块可以收走的。

旧的形状是「ws 面也有一个请求对象，像 REST 的 `(params, request, response)` 一样递给 controller」
（[0058](0058-ws-controller-and-connection-record.md)、[0061](0061-ws-controller-restored.md)）。
但 REST 那个 `request` 携带 URL、方法、头与 body；这里的记录只剩一个已经在手里的对象。保留它只是
为了对称，不是因为有内容。

## 决定

1. **删除 `MuxConnection` 接口与 `createMuxConnection` 工厂。** `types.ts` 不再声明这份记录；
   `mux.ts` 不再造它。连接就是 `WebSocketConnection`（`http/websocket.ts`），每连接一个实例。
2. **`MuxController` 的四个动词直接收 `WebSocketConnection`。** `begin(connection)` /
   `open(connection, sessionId)` / `cancel(connection, sessionId)` / `dispose(connection)` 的参数类型
   改为它，方法体里的 `connection.socket.send(...)` 收成 `connection.send(...)`，
   `connection.socket.heartbeat()` / `connection.socket.isClosed` 同理。订阅 owner 仍然是这条连接。
3. **`MuxServer` 直接以 `WebSocketConnection` 记账。** `connections: Set<WebSocketConnection>`；
   `accept(connection): Promise<void>` 只做「登记 → 挂 onClose → `controller.begin` → 探活」，不再
   创建、不再返回（调用者本来就在手里）；`handle` / `forget` / `pingAll` / `heartbeatAll` 的参数或
   迭代元素类型改为 `WebSocketConnection`，成员访问去掉 `.socket` 一跳。
4. **公开面少两个名字。** `index.ts` 不再导出 `MuxConnection` 与 `createMuxConnection`；
   smoke 自己持有 `new WebSocketConnection(...)` 的引用并交给 `accept`。
5. **订阅 owner 仍是不透明对象**（domain 的 `SubscriptionOwner = object`），编排层继续只把它当键，
   不 import 触发面类型；这条边界不因删掉包装而移动。

## 被取代的是什么

- **[0062](0062-subscriptions-own-delivery-order.md) 决定 6 的「连接只剩 `socket`」**：该决定把
  `MuxConnection` 的五个字段收到只剩 `socket`，并把记录保留下来当 ws 面的「请求对象」。本篇把这
  份记录也删掉。0062 的其余部分——owner 键控、baseline-first、幂等重发、全局订阅同契约、
  `snapshotFor` 退场、`frames.ts` 一个字不改——全部原样有效。
- **[0061](0061-ws-controller-restored.md) 决定 2 的记录形状**早已由 0062 收到只剩 `socket`，本篇
  是同一收敛的最后一步；0061 的 controller/服务器分工不变。
- 历史 ADR 正文不改：按仓库的 ADR 纪律，只在 0062 头部补一条「取代者」指针，其余留在原处。

## 没有被取代的

- **四个动词与它们的语义。** `begin`（心跳 → overview → 全局订阅）、`open` / `cancel`、`dispose`
  （一次 `unsubscribeAll`）以及失败时「先 `refusal` 后 `end`」的措辞。
- **订阅契约。** owner 键控、baseline 恰好一次且先于其后的任何交付、第二个 `open` 只重发 baseline、
  `branch_changed` 先事件后 baseline、被扣住的是域值而非线上帧。
- **`frames.ts` 的纯函数与帧文案。**
- **`WebSocketConnection` 的协议机械与写侧策略**：RFC 6455、有界队列（4 MiB / 10 秒）、`1013`、
  ping/Pong、应用心跳。
- **`MuxServer` 以连接集合判活**，`forget` 的顺序仍是「出集合 → `controller.dispose` → 关 socket」。
- **协议与行为零变化**：`/mux` 路径、帧形状、客户端与桌面外壳一行未改。

## 后果

- **换来了什么**：少一层间接——controller 与 server 面对的就是连接本身，读代码不必再回答
  「`MuxConnection` 与 `WebSocketConnection` 谁是谁」；公开面少两个名字；`accept` 的职责收成
  「登记并开场」而不是「创建并返回」。
- **背上了什么**：controller 现在签名里就是具体的 `WebSocketConnection` 类，理论上能看到它的全部
  公开成员（`start` / `close` / `tick` 等），不再借 `socket` 一个字段名暗示「只读它」。这不是新增的
  能力——`connection.socket` 本来就把同一个对象交到手里——所以没有新增耦合，只是少了一个不再承担
  任何职责的边界。
- **一处对既有 story 的收尾**：`MuxServer.accept` 从「返回连接」变成 `Promise<void>`；调用者
  （`muxUpgrade`、smoke）本来就持有 `webSocket`，改为直接用它。

## 不可逆性与代价

- 改回来要重新引入 `MuxConnection` 与工厂，并把 controller/server 的参数与成员访问改回
  `connection.socket.*`。这是一次纯内部重构：没有数据格式、没有 wire、没有协议可回滚。
- owner 的稳定性从「记录对象」换成「`WebSocketConnection` 实例」，两者的生命周期完全一致
  （`accept` 创建、`forget` 结束），所以订阅表的行为不变；风险只在有代码误把同一实例重复 `accept`，
  这与旧形状下重复包一层记录同样荒谬，且没有调用点。

## 落地

- `npm run check`：绿（`tsc -p tsconfig.json`、`tsc -p packages/web/tsconfig.json`、
  `check-tokens`、`check-layering`）。
- `smoke-subscribe` / `smoke-mux` / `smoke-stream` / `smoke-approval` / `smoke-backpressure` /
  `smoke-boot` / `smoke-mux-live` / `smoke-frame` / `smoke-liveness`：全绿，协议零变化。
- 代码面：`types.ts` 删接口、`mux.ts` 删工厂并直接以 `WebSocketConnection` 记账、`controllers/mux.ts`
  四个动词换参数类型、`index.ts` 收两个导出、`scripts/smoke-subscribe.ts` 自己持有连接实例；相关注释
  （`frames.ts`、`http/websocket.ts`）与 `AGENTS.md` / `docs/architecture.md` 同步更新。
