# 02 - 全局订阅 owner-first、`MuxConnection` 只剩 socket、`MuxServer` 以连接集合判活

Type: task
Status: ready-for-agent
Blocked-by: 01

## 背景与指针

- Spec：`Z:/my-coding-agent/.scratch/subscriptions-into-domain/spec.md`。
  本票覆盖 **Implementation Decisions → 模块与接口**的后三条、**交付契约**的「全局首部」、
  **数据形状**的全局半，以及 User Stories 7、8、10、15、22。
- 前置：票 01 已完成——`Agent.subscribe(owner, sessionId, sub)` / `unsubscribe` /
  `unsubscribeAll`（会话半）、baseline-first 缓冲、`snapshotFor` 删除、`MuxWatcher` 与
  `muxWatcherMap` 退场。
- 现状代码（票 01 之后）：
  - `packages/domain/src/agent/agent.ts`：`subscribeGlobal`（仍是 `(sub) => unsubscribe`）、
    `publishRow`、`forgetRow`、`closeAll`、`unsubscribeAll`。
  - `packages/domain/src/agent/types.ts`：`GlobalSubscription`。
  - `packages/trigger/src/controllers/mux.ts`：`begin`（心跳 → 注册全局 → `getSessionRowList` →
    冲刷 `pendingRowList`）、`dispose`。
  - `packages/trigger/src/types.ts`：`MuxConnection`（`socket` / `pendingRowList` /
    `cancelGlobalSubscription` / `disposed`）。
  - `packages/trigger/src/mux.ts`：`createMuxConnection`、`accept`、`handle`、`forget`、`muxUpgrade`。
  - `scripts/smoke-projection.ts` L93-99 与 L320：全局订阅的既有消费者。
- 本票**不改** `frames.ts` 的函数、不改线上帧形状。

## 改动 A：domain 的全局订阅面

### A1. 公开形状

```ts
subscribeGlobal(owner: SubscriptionOwner, sub: GlobalSubscription): Promise<void>
unsubscribeGlobal(owner: SubscriptionOwner): void
```

- **不返回退订闭包**（spec 明确）。返回 `Promise<void>` 是为了保留今天 `begin` 的
  「overview 写出后 `accept` 才返回」语义：首部交付完成（或订阅被撤销）时 resolve；整表读取失败时
  reject。spec 只禁止返回退订闭包，没有禁止返回首部完成的信号；这条选择写进 JSDoc。
- `unsubscribeAll(owner)` 在票 01 的会话半之后追加 `this.unsubscribeGlobal(owner)`。
- `GlobalSubscription` 增加：

```ts
/** 首部（整表）：声明它 = 要初始列表；没有这个方法就不扫盘、不交首部。 */
baseline?(rows: SessionRow[]): void;
```

`rows` / `gone` 形状不变。

### A2. 表与私有记录

```ts
interface GlobalSubscriptionRecord {
	sub: GlobalSubscription;
	awaitingBaseline: boolean;
	pending: PendingRow[];
	cancelled: boolean;
	/** 首部 promise 的兑现口；恰好一次。 */
	finish: (error?: unknown) => void;
}

type PendingRow =
	| { kind: "row"; row: SessionRow }
	| { kind: "gone"; sessionId: string };
```

表：`private readonly globalSubscriberMap = new Map<SubscriptionOwner, GlobalSubscriptionRecord>()`
（替换今天的 `Set<GlobalSubscription>`）。

### A3. 契约

1. **注册即扫盘**：`sub.baseline === undefined` 时不扫盘、不扣行，`awaitingBaseline = false`，
   promise 立即 resolve（与 `subscribe` 的「没有 baseline 就不读盘」同一条纪律）。
2. **首部恰好一次**：声明了 `baseline` 时，`awaitingBaseline = true; pending = []`，然后由
   **编排层自己**发起一次 `getSessionRowList()`。完成前到达的 `rows` / `gone` 按序进 `pending`；
   完成后先 `sub.baseline(rows)`，再按序 flush。
3. **失败**：整表读取失败 → 标 `cancelled`、清 `pending`、从表里移除、`reject(error)`。
   `GlobalSubscription` 不新增 `baselineFailed`（spec 只加 `baseline`）；失败经 promise 的
   rejection 交给 `begin` 的 `await`，保持今天「`accept` 被拒绝」的路径。
4. **幂等/重登记**：同一 owner 再次 `subscribeGlobal` 时，先撤销旧记录（标 `cancelled`、
   清 pending、resolve 旧 promise），再按新 sub 注册。全局列表没有「在已注册的流上重发首部」的
   语义，`begin` 也只调用一次；这条选择写进 JSDoc。
5. **撤销**：`unsubscribeGlobal(owner)` 标 `cancelled`、清 pending、删记录、resolve 在途 promise。
   在途首部落地时若记录已不在表里（或 `cancelled`），不得再调 `sub.baseline` / `rows` / `gone`。
6. **`gone`**：`forgetRow` 仍只在行消失时调用；首部前进 `pending`，首部后直接调。
7. **`closeAll`**：会话半照旧（`gone` 后清表）；全局半把每条记录标 `cancelled`、清表、resolve
   在途 promise。今天 `closeAll` 不对全局调 `gone`，这一点不变。

### A4. 投递

- `publishRow` / `forgetRow` 改为经统一的 `deliverToGlobal(record, pending)`：
  `cancelled` → 丢；`awaitingBaseline` → push；否则调 `sub.rows` / `sub.gone`。

## 改动 B：trigger 收尾

### B1. `MuxConnection` 只剩 `socket`

`packages/trigger/src/types.ts`：

```ts
export interface MuxConnection {
	/** 这条连接唯一的写出口。 */
	readonly socket: WebSocketConnection;
}
```

删除 `pendingRowList` / `cancelGlobalSubscription` / `disposed` 三个字段与它们的文档。
`createMuxConnection(socket)` 返回 `{ socket }`。

### B2. `MuxController` 的 `begin` 与 `dispose`

```ts
async begin(connection: MuxConnection): Promise<void> {
	if (connection.socket.isClosed) return;
	connection.socket.heartbeat();
	await this.agent.subscribeGlobal(connection, {
		baseline: (rows) => connection.socket.send(frame.sessions(rows)),
		rows: (row) => connection.socket.send(frame.row(row)),
		gone: (sessionId) => connection.socket.send(frame.gone(sessionId)),
	});
}

dispose(connection: MuxConnection): void {
	this.agent.unsubscribeAll(connection);
}
```

- 首部与行增量的顺序由 domain 的 baseline-first 保证，controller 不再有 `pendingRowList`
  与冲刷逻辑。心跳仍在注册之前发出（客户端把先到的心跳当作「这条连接活着」）。
- `begin` 用 `connection.socket.isClosed` 判活，而不是已删除的 `disposed`——这是 socket 自己的
  事实，不是第二份服务器级存活标志。
- `dispose` 不再需要幂等标志：`unsubscribeAll` 幂等；`MuxServer.forget` 的集合删除已保证只走一次。
- `begin` 仍是 `async` 且被 `MuxServer.accept` await；`muxUpgrade` 仍在它返回之后才 `start` +
  `replay(head)`，所以「overview 先于任何上行帧的处理」不变。

### B3. `MuxServer` 的存活判断

```ts
handle(connection: MuxConnection, text: string): void {
	if (!this.connections.has(connection)) return;
	// …解析与分派不变
}
```

- `accept`：`await this.controller.begin(connection)` 之后，只在连接仍在集合里且 socket 未关时
  `socket.ping()`。
- `forget`：顺序不变——`connections.delete`（不在集合里则直接返回）→ `controller.dispose`
  （一次 `unsubscribeAll`）→ `socket.close()`。
- `muxUpgrade` 的 `.then` 仍检查 `webSocket.isClosed` 后 `forget`；把提到 `disposed` 的注释改成
  集合判活的说法。

## 改动 C：机械迁移

- `scripts/smoke-projection.ts` L93-99：`const listenOwner = {};` →
  `void agent.subscribeGlobal(listenOwner, {...})`（它不声明 `baseline`，所以立即 resolve、
  行为与今天一致）；L320 的 `stopListening()` → `agent.unsubscribeGlobal(listenOwner)`。
- 其他 `subscribeGlobal` 消费者只有 `packages/trigger`。
- **不得改任何断言。**

## 测试（TDD）

- 先为「首部先于行增量」「首部前扣住行」「撤销后不再交付」「失败 reject」写最小断言
  （可临时并入 `smoke-projection` 或 `smoke-subscribe`，但完整用例集归票 03）。
- 必须全绿：
  - `scripts/smoke-subscribe.ts`（含 `begin` 的 overview 顺序）
  - `scripts/smoke-projection.ts`（机械迁移后断言原样）
  - `scripts/smoke-mux.ts` / `smoke-stream.ts` / `smoke-approval.ts` / `smoke-backpressure.ts` /
    `smoke-boot.ts`
  - `npm run check`（含 `check-layering`）

环境：

```powershell
$env:NODE_OPTIONS="--experimental-strip-types"
npm.cmd run check
node scripts/smoke-subscribe.ts
```

## 验收

1. `GlobalSubscription` 有 `baseline?(rows)`；`subscribeGlobal(owner, sub)` 不再返回闭包；
   `unsubscribeGlobal(owner)` 与 `unsubscribeAll(owner)` 覆盖全局半。
2. 首部（整表）先于其后的任何 `session_row` / `session_gone`；首部前的行增量被扣住并按序放。
3. `MuxConnection` 只有 `socket` 一个字段；`createMuxConnection` 只造它。
4. `MuxController` 的 `begin` 不再读/写任何连接级暂存；`dispose` 只有一行 `unsubscribeAll`。
5. `MuxServer.handle` 用 `connections.has` 判活；`forget` 顺序不变；`size` 仍可用。
6. 协议、帧形状、`/mux` 路径、`frames.ts` 的函数零变化。

## 完成后

在文件底部追加 `## Answer`（做了什么、验证命令与结果、偏离 spec 的地方），`Status:` 改 `resolved`，
向合并者报告。
