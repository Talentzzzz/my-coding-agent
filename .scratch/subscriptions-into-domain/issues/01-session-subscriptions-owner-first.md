# 01 - domain + trigger：会话订阅改 owner-first，baseline-first 契约住编排层

Type: task
Status: resolved
Blocked-by: （无——这是图的根）

## 背景与指针

- Spec：`Z:/my-coding-agent/.scratch/subscriptions-into-domain/spec.md`。本票覆盖
  **Implementation Decisions → 模块与接口**的前三条、**交付契约**里除「全局首部」外的全部、
  **数据形状**的会话半，以及 User Stories 1–6、8–10、13–14、17–20。
- 现状代码（行号以 baseline 提交 `2e491d5` 为准）：
  - `packages/domain/src/agent/agent.ts`：订阅表 L194-206；`emitEvent` L307-318；
    `publishState` L378-385；`subscribe` / `snapshotFor` L387-446；`deliverBaseline` L448-482；
    `subscribeGlobal` L484-490；`publishFailure` L492-504；`endSession` / `forgetRow` L506-520；
    `closeAll` L2288-2296。
  - `packages/domain/src/agent/types.ts`：`SessionSubscription` / `GlobalSubscription` /
    `SubscriptionSink` L1002-1043。
  - `packages/trigger/src/controllers/mux.ts`：整个文件（本票把它从十个私有步骤砍到四个动词）。
  - `packages/trigger/src/types.ts`：`MuxConnection` / `MuxWatcher` L37-93。
  - `packages/trigger/src/mux.ts`：`createMuxConnection` L16-30、`handle` L100-109、
    `forget` L111-116、`muxUpgrade` L164-204。
  - ADR：[0047](../../../docs/adr/0047-subscriptions-into-agent.md)（订阅表与 baseline 本就在
    `Agent`）、[0061](../../../docs/adr/0061-ws-controller-restored.md)（今天的 controller + 连接记录）。
- 本票**不做**全局订阅的 owner 化（那是票 02），也不改 `frames.ts` 的任何函数。

## 改动 A：domain 的会话订阅面

### A1. 公开形状

在 `agent/types.ts` 新增（并随 `packages/domain/src/index.ts` 出包）：

```ts
/**
 * 订阅的地址：不透明对象，编排层只拿它当键。
 * 编排层不 import 传输面的任何类型（check-layering 的 R1 继续绿）。
 */
export type SubscriptionOwner = object;
```

`Agent` 的公开面改成（`SessionSubscription` 的公共形状不变）：

```ts
subscribe(owner: SubscriptionOwner, sessionId: string, sub: SessionSubscription): void
unsubscribe(owner: SubscriptionOwner, sessionId: string): void
unsubscribeAll(owner: SubscriptionOwner): void
```

- **不再返回退订闭包**。地址是 owner，撤销走 `unsubscribe` / `unsubscribeAll`。
- `subscribeGlobal` / 全局表本票**保持今天的形状不动**；`unsubscribeAll` 本票只覆盖会话半，
  票 02 再补全局半（票 02 会在同一方法里加一段，不会改签名）。

### A2. 表与私有记录

```ts
// agent.ts 内的非导出类型（class / 非导出类型不搬 types.ts）
interface SessionSubscriptionRecord {
	sub: SessionSubscription;
	awaitingBaseline: boolean;
	pending: PendingDelivery[];
	cancelled: boolean;
}

type PendingDelivery =
	| { kind: "event"; event: AgentSessionEvent }
	| { kind: "state"; snapshot: SessionSnapshot }
	| { kind: "failure"; message: string };
```

表：`private readonly sessionSubscriberMap = new Map<string, Map<SubscriptionOwner, SessionSubscriptionRecord>>()`。

注意：spec 的数据形状写的是 `pending: AgentSessionEvent[]`，但交付契约要求 baseline 先于
**event / state / failure** 三者，所以缓冲必须是上面这个三态联合，而不是只有事件。这是对 spec
字面的必要收窄，写进代码注释。

### A3. `subscribe` 的契约（逐条落 JSDoc）

1. **注册与快照原子（活半）**：第一次订阅时把记录放进表；若 `sub.baseline !== undefined`，
   立即在**同一同步块内**走 `deliverBaseline`。活半的 `deliverBaseline` 同步回调，所以
   `subscribe` 返回前 `sub.baseline(snapshot)` 已经发生、baseline 帧已经写出。
2. **冷半**：`deliverBaseline` 异步读盘；期间到达的事件/状态/失败按发生顺序进 `pending`。
   读盘完成后，先 `sub.baseline`（或 `sub.baselineFailed`），再按序 flush `pending`。
3. **幂等**：`(owner, sessionId)` 已有记录时**不新增记录、不新增事件流**：
   - 若 `awaitingBaseline` 为真（冷读在途），直接返回——不再要第二份 baseline；
   - 否则重新开始一次 baseline 交付（`awaitingBaseline = true; pending = []`），后续事件继续扣住；
   - 重发使用**已注册的那条记录的 `sub`**，不使用本次调用传入的新 `sub`（同一个连接的两个
     `open` 回调等价；不替换已注册的监听者）。若已注册的 `sub` 没有 `baseline` 方法，则什么也不发。
4. **无 baseline 声明**：`sub.baseline === undefined` 时照旧只注册，事件直接流，不读盘。
5. **失败**：`baselineFailed` 恰好一次；此后该记录从表里移除（`cancelled = true`），迟到的
   flush 不得发生。这与 `SessionSubscription.baselineFailed` 现有 JSDoc 的「此后不再有任何交付」
   一致，也是「error 帧之后不得再有该流帧」的机制保证。
6. **`gone`**：仍由 `endSession` 触发，**不**进缓冲；触发时把该记录标 `cancelled`、调
   `sub.gone?.()`、从表里移除（会话 map 空了就连 sessionId 条目一起删）。`closeAll` 同理。

### A4. `emitEvent` / `publishState` / `publishFailure` 的投递

- `emitEvent` 仍先 `onRowEvent`（全局行通道不受影响），再对该会话的每条记录投递。
- `publishState` 对每条记录投递 `{ kind: "state", snapshot }`。
- `publishFailure` 对每条记录投递 `{ kind: "failure", message }`。
- 统一投递函数：`cancelled` → 丢；`awaitingBaseline` → `pending.push`；否则直接调对应回调。
- **`branch_changed`**：对每条记录，先投递该事件，再（仅当它此前没有欠着 baseline 且声明了
  `baseline`）`startBaseline`。即「先发事件、再发 baseline」；若已经欠着一份 baseline，只把事件
  排进 `pending`，不再要第二份。事件顺序与今天一致。
- `entry_appended` 的 `frame.entry` 派生仍在 trigger（见 B）；domain 只投递域事件。

### A5. 撤销与收尾

- `unsubscribe(owner, sessionId)`：标 `cancelled`、从会话 map 删除；空 map 删 sessionId 条目。
  在途冷交付由 `cancelled` 作废（沿用今天 `cancelled` 闸的思想）。
- `unsubscribeAll(owner)`：遍历 `sessionSubscriberMap` 的每个会话 map，删掉该 owner 的记录并标
  `cancelled`；顺手清理空 map。（票 02 在此方法末尾追加 `unsubscribeGlobal(owner)`。）
- `snapshotFor`：**删除**。它唯一的消费者是 trigger 的重发路径；重发已由 `subscribe`（已订过）
  与 `branch_changed` 在内部触发。`SubscriptionSink` 类型保留（`deliverBaseline` 的内部形状），
  是否继续从 index 导出按最小改动处理。
- `closeAll`：先对每条会话订阅 `gone?.()`（快照一份再遍历，回调里可能退订），再清两张表
  （全局表本票不动）；两类缓冲随记录一起丢弃。

## 改动 B：trigger 的会话侧

### B1. `MuxConnection` 只剩 `socket` 之外的三个旧字段

本票删除 `muxWatcherMap` 与 `MuxWatcher` 类型（连同 `packages/trigger/src/index.ts` 的
`MuxWatcher` 导出）。`pendingRowList` / `cancelGlobalSubscription` / `disposed` 留给票 02。
`createMuxConnection` 同步删字段。

### B2. `MuxController` 只剩四个动词

`begin` 本票不动（全局仍是旧形状）。`open` / `cancel` / `dispose` 改成：

```ts
open(connection: MuxConnection, sessionId: string): void {
	this.agent.subscribe(connection, sessionId, {
		baseline: (snapshot) => connection.socket.send(frame.baseline(sessionId, snapshot)),
		baselineFailed: (error) => {
			connection.socket.send(frame.refusal(sessionId, frame.baselineFailureText(sessionId, error)));
			connection.socket.send(frame.end(sessionId));
		},
		event: (change) => {
			connection.socket.send(frame.event(sessionId, change));
			if (change.type === "entry_appended") {
				connection.socket.send(frame.entry(sessionId, change.entryId, change.at));
			}
		},
		state: (snapshot) => connection.socket.send(frame.status(sessionId, snapshot)),
		gone: () => connection.socket.send(frame.end(sessionId)),
		failure: (text) => connection.socket.send(frame.failure(sessionId, text)),
	});
}

cancel(connection: MuxConnection, sessionId: string): void {
	this.agent.unsubscribe(connection, sessionId);
}

dispose(connection: MuxConnection): void {
	if (connection.disposed) return;
	connection.disposed = true;
	connection.cancelGlobalSubscription?.();
	connection.cancelGlobalSubscription = undefined;
	this.agent.unsubscribeAll(connection);
}
```

- `push` / `writeBaseline` / `pushBaseline` / `baselineSink` / `failBaseline` / `failStream` /
  `unwatch` / `endStream` **全部删除**。失败时的「先 refusal 后 end」内联在 `baselineFailed`。
- 第二个 `open` 的幂等由 domain 的 `subscribe` 负责；controller 不再查任何本地表。
- `gone` 直接写 `end`；`end` 之后该流再无帧，因为 domain 已把记录移出表。
- `MuxServer.handle` / `forget` / `accept` 本票不改（`disposed` 仍在）。

### B3. 注释

`controllers/mux.ts` 的类头注释、`open` 的 JSDoc 改成新分工：
**顺序归订阅契约（domain），帧的措辞归 `frames.ts`，controller 只决定何时发**。
`frames.ts` 的函数一个字不改；若其文件头注释因本票变得事实错误，只允许改注释（不改函数、
不改帧文案）。

## 改动 C：机械迁移（只为让 `check` 绿，断言一字不改）

- `scripts/smoke-session.ts` 的 `onSessionEvent`：每次调用造一个**新的** owner（`{}`），
  保持「每次订阅是独立监听者」的旧语义；返回类型改 `void`（现有调用点都不接返回值）。
- `scripts/smoke-projection.ts` L235-247：`const watchOwner = {};` → `agent.subscribe(watchOwner, afterStop, …)`，
  退订改 `agent.unsubscribe(watchOwner, afterStop)`。
- `scripts/smoke-tools.ts` L1053、L1174：各传一个 `{}` owner；这些订阅没有退订调用。
- 其他 `.subscribe(` 消费者只有 `packages/trigger`；`packages/web` 不碰 `Agent`。
- 迁移时**不得改任何断言**。

## 测试（TDD）

按 `tdd` skill：先写/强化能红的最小断言，再实现。本票的 seam 仍是
`scripts/smoke-subscribe.ts`（票 03 才补齐完整用例集），本票至少要让它与下列 smoke 全绿：

- `scripts/smoke-subscribe.ts`（既有断言原样通过；它会覆盖活半同步、冷半恰一次、
  重复 open、删除顺序、审批整批）
- `scripts/smoke-session.ts`、`scripts/smoke-projection.ts`、`scripts/smoke-tools.ts`（机械迁移后原样通过）
- `scripts/smoke-mux.ts`、`scripts/smoke-stream.ts`、`scripts/smoke-approval.ts`、
  `scripts/smoke-backpressure.ts`（原样通过）
- `npm run check` 绿（含 `check-layering`：domain 不得 import trigger）。

环境（本机 Node 22.14 低于项目要求的 22.19）：

```powershell
$env:NODE_OPTIONS="--experimental-strip-types"
npm.cmd run check
node scripts/smoke-subscribe.ts
```

## 验收

1. `Agent` 公开面只有 `subscribe(owner, sessionId, sub)` / `unsubscribe(owner, sessionId)` /
   `unsubscribeAll(owner)`；`snapshotFor` 不再可达。
2. 同一 `(owner, sessionId)` 第二次 `subscribe` 只多一份 baseline，不重复注册、不重复事件流；
   冷读在途时不再要第二份。
3. 冷会话 baseline 之前到达的事件/状态按序扣住，baseline 之后按序放；失败时 `baselineFailed`
   恰一次且记录出表。
4. `branch_changed` 由 domain 重发 baseline，顺序是先 event 后 baseline，同一流上没有两份未交付 baseline。
5. `MuxConnection` 不再有 `muxWatcherMap`，`MuxWatcher` 类型从 trigger 出口消失；
   `MuxController` 只剩 `begin` / `open` / `cancel` / `dispose` 四个公开动词（无私有步骤）。
6. 协议、帧形状、`/mux` 路径、`frames.ts` 的函数零变化。

## 完成后

按 issue tracker 的关闭方式：在文件底部追加 `## Answer`（做了什么、验证命令与结果、偏离 spec 的地方），
把 `Status:` 改成 `resolved`，然后向合并者报告。

## Answer

### 做了什么

- **domain（`packages/domain/src/agent/`）**：
  - 新增 `SubscriptionOwner = object`（`types.ts`，随 `index.ts` 出包）。
  - 订阅表改为 `Map<sessionId, Map<SubscriptionOwner, SessionSubscriptionRecord>>`；记录是
    `{ sub, awaitingBaseline, pending, cancelled }`。
  - 公开面改为 `subscribe(owner, sessionId, sub)` / `unsubscribe(owner, sessionId)` /
    `unsubscribeAll(owner)`，不再返回退订闭包；`snapshotFor` 删除。
  - baseline-first 落在记录上：活半同步交付；冷半读盘期间的事件 / 状态 / 失败进 `pending`，
    交付后按序 flush。同一 `(owner, sessionId)` 第二次 `subscribe` 不新增记录、不新增事件流；
    冷读在途时直接返回，否则用已注册的 `sub` 重发。
  - `branch_changed` 由 `emitEvent` 自己「先发事件、再发 baseline」；已欠着 baseline 时只把事件
    排进 `pending`。
  - 失败时 `baselineFailed` 恰好一次，记录标 `cancelled` 并出表；`unsubscribe` /
    `unsubscribeAll` / `endSession` / `closeAll` 都按「标 cancelled → 通知 → 出表」收尾。
  - `pending` 是 `event | state | failure` 三态联合（票里 A2 已说明这是对 spec 字面
    `AgentSessionEvent[]` 的必要收窄，代码注释里也写了）。
- **trigger（`packages/trigger/src/`）**：
  - `MuxConnection` 删除 `muxWatcherMap`；`MuxWatcher` 类型与 `index.ts` 的导出删除；
    `pendingRowList` / `cancelGlobalSubscription` / `disposed` 按票留给票 02。
  - `MuxController` 从十个私有步骤砍成 `begin` / `open` / `cancel` / `dispose` 四个动词：
    `open` 直接 `agent.subscribe(connection, …)`，`cancel` 走 `agent.unsubscribe`，`dispose`
    走 `agent.unsubscribeAll`；失败时的「先 `refusal` 后 `end`」内联在 `baselineFailed`。
  - `frames.ts` 零改动；协议、`/mux` 路径、帧形状不变。
- **机械迁移（断言未改）**：`smoke-session` 的 `onSessionEvent` 每次传新 owner 并返回 `void`；
  `smoke-projection` 用一个 `watchOwner` 并在结尾 `unsubscribe`；`smoke-tools` 两处各传 `{}`。
  `smoke-subscribe` 只**新增**一条幂等断言（冷读在途时第二次 `open` 不产生第二份 baseline），
  既有断言一字未改。

### 验证（Node 22.14，均带 `NODE_OPTIONS=--experimental-strip-types`）

- `npm.cmd run check`：绿（两个 tsc 工程 + tokens + layering）。
- `node scripts/smoke-subscribe.ts`：`subscribe ok`，EXIT=0。
- `node scripts/smoke-session.ts`：`session ok`，EXIT=0。
- `node scripts/smoke-projection.ts`：**1 failure**，`a new root is named from the message it started
  with`。已在 integration tip（`0fc342b`，stash 掉本票改动后）复跑，同一条红、同一措辞——
  这是 ADR-0047 末尾记录的既有失败，与本票无关。
- `node scripts/smoke-tools.ts`：`all tool checks passed`，EXIT=0。
- `node scripts/smoke-mux.ts`：`mux ok`，EXIT=0。
- `node scripts/smoke-stream.ts`：`stream ok`，EXIT=0。
- `node scripts/smoke-approval.ts`：`approval ok`，EXIT=0。
- `node scripts/smoke-backpressure.ts`：`backpressure ok`，EXIT=0。

### 偏离 / 说明

- **没有行为级红灯可写**：本票的目标是「把交付顺序从传输面搬进编排层」，线上行为按 spec 要求
  零变化。TDD 的红来自新公开签名（`subscribe(owner, …)` 编译不过）；帧级断言在改动前后应当
  一样绿。为此在 `smoke-subscribe` 补了一条冷读在途幂等断言作为回归守卫，它是绿的（旧实现由
  trigger 的 `pendingFrameList` 去重，新实现由 domain 的 `awaitingBaseline` 去重）。
- `SubscriptionSink` 仍从 domain 门面导出（票允许按最小改动处理）；它现在只是
  `deliverBaseline` 的内部形状。
- 未改 `AGENTS.md` / `docs/architecture.md` / ADR 索引，也未写 ADR-0062——按票属于 04。
- 全局订阅（`subscribeGlobal` / `globalSubscribers` / `MuxConnection` 的另外三个字段）保持旧形状，
  `unsubscribeAll` 目前只覆盖会话半；票 02 在同一方法末尾补全局半。
