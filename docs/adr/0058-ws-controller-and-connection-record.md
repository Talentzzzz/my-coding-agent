# 0058：ws 面也有 controller——`MuxController` 每进程一份，`MuxConnection` 退成值

日期：2026-11-26 · 状态：已接受，**已落地**（同日 `npm run check` 与 mux 系 smoke 全绿）；
**决定 1–4 与「`wire` 一个字不动」已由 [0059](0059-two-object-connection.md) 取代**（同日落地：
`MuxController` 与 `Wire` 都并回两条连接对象）

取代：[0025](0025-mux-is-the-connection-controller.md) 的**决定 2**（「`MuxConnection` 是连接级
controller 实例」）与它那张分层表的 `mux` 行；0025 的决定 1、3、4 与全部不变量原样保留。

## 背景

[ADR-0025](0025-mux-is-the-connection-controller.md) 把 `SessionStream` 并回 `MuxConnection`，
理由是"与 REST 侧不同形"与"一个连接的状态有两个答案"。它换到了那两件事：一处状态、少一层间接。

但它把**两个不同的问题焊在同一个对象上**：

1. 一条连接的状态——观看表、扣帧队列、已上报了哪些审批；
2. 一条上行帧该调 `Agent` 的哪个动词——`handle` 里的 `open` / `cancel`。

焊在一起的代价在"加一个动作"时结算。REST 侧加一个端点 = `routes.ts` 加一行 + controller 加一个
方法；WS 侧加一条帧 = 改 `MuxConnection.handle` 里的 `if`，再在同一个 500 行文件的私有方法之间加
一个动词。0025 的卖点是"两条入口同形"，而这一维恰恰不同形。

反向的差别来自一个事实：REST controller 能每进程一份，是因为它的状态**每个请求从零开始**——读
参数、读盘、返回。WS 连接的状态不能重建：订阅、撤销栈、backlog 都是活的。所以"WS 也有 controller"
只有在**状态不作字段、而作参数**时才成立。这与本仓库对服务的纪律是同一条
（[ADR-0006](0006-services-drop-instance-state.md)）：状态在调用的那一行现取，服务本身无属性。

## 决定

1. **`MuxController` 是 ws 面的 controller**，住 `packages/trigger/src/controllers/mux.ts`，与
   `SessionController` / `SystemController` 平级。每进程一份，构造只收 `agent`；公开面三个动词：
   `begin(connection)` / `handle(connection, text)` / `dispose(connection)`。帧 → Agent 动词的翻译、
   baseline 的时机、审批差量、失败措辞全在这里。REST 的"请求自己"是 `(params, request, response)`，
   WS 的是那条 `connection`——**它是一级参数，不是一只袋**。
2. **`MuxConnection` 退成一份值**，住 `types.ts`：`{ wire, watching, overviewBacklog, stopped,
   disposed }`。每个观看的 `pending` / `backlog` / `undo` 归 `MuxWatcher`，同一条类型。它由
   `createMuxConnection(wire)` 一处造出，由 `MuxServer.accept` 持有，作为参数递给 controller。
3. **`MuxServer` 不再知道 `agent`**：构造从 `(agent, options)` 改成 `(controller, options)`，只剩
   连接集合、两个定时器与关停。组合根按 REST 的同一形状造它：
   `createMuxServer(new MuxController(agent), options.mux)`（REST 侧是
   `createRoutes({ systemController: new SystemController(agent, …), … })`）。
4. **`wire` 与 `frames` 一个字不动。**

### 现在的分层表

| 层 | 知道 | 不知道 |
|---|---|---|
| `wire` | 帧、字节数、队列、stalled、ping、应用心跳、关闭 | 会话、事件、审批、目录 |
| `frames` | 一种会话语义在线上长什么样、审批差量怎么算、失败怎么说 | 连接、订阅、backlog、socket、谁在看 |
| `mux`（`MuxServer`） | socket、存活定时器、连接集合 | 会话、baseline、审批、Agent |
| `MuxController` | 会话 id、baseline 时机、审批差量、每个观看看到哪儿 | socket、队列、字节数、存活 |
| `MuxConnection` | 无——它是数据 | 一切（没有方法） |

## 不变量（全部沿用 0024 / 0025）

1. **帧序**：一条连接上的所有帧只经同一个 wire 队列写出。
2. **两半保证**：编排层保证「注册与快照原子」，controller 保证「baseline 帧先于本观看 backlog 的
   任何帧」；缝仍是 `subscribe` 的返回拍。
3. **恰好一次**：`baselineSink` 的 `wanted()` 守卫原样搬进 controller——它读到的是
   `!connection.disposed && connection.watching.get(sessionId) === watcher`，与 0025 是同一个判断。
4. **删除顺序**：流先 `end`，行后 `gone`。
5. **订阅不占持有。** 观看不让会话运行，也不阻止它关闭（[ADR-0023](0023-holds-into-session-manager-veto-delete.md)）。
6. **依赖方向**：`mux.ts → controllers/mux.ts`（仅类型）、`controllers/mux.ts → types / frames / domain`，
   没有回边。`MuxServer` 只在构造与三个委派点提到 controller。

## 后果

换来的：

- **两条入口真的同形**：加一个 REST 端点与加一条 WS 命令都改 controller，且 controller 的
  "请求"都在参数里。
- **一条连接的状态仍然只有一个答案**：`MuxConnection` 是那份答案，且它比 0025 时更清楚——它没有
  方法，读它不需要同时理解行为。
- **`MuxServer` 少一个依赖**：它从"知道 agent 才能造连接"退成"知道 controller 才能造连接"，而
  controller 是它唯一的业务面。

背上的：

- **`MuxConnection` 的封装变松**。0025 里 `watching` 是 `private`；现在它必须是记录上的公开字段，
  因为写它的人住在另一个类里。这是 TS 的事实（`private` 是类作用域），也是这次取舍的核心：
  用"数据是明面的"换"动词有归属"。
- **一次 `open` 的阅读路径跨两个文件**：`controllers/mux.ts` 的动词 → `types.ts` 的记录。0025 那句
  "一处状态、一处代码"只剩前一半。
- **新 ADR 的必要性**：不写这一份，读 0025 的人会以为这是回退。两者的区别是具体的——0025 反对的是
  "状态藏在一个由工厂造出来的**第二个对象**里，要问两跳"；这里状态是连接自己身上的字段、被显式
  传参，没有隐藏指针，也没有第二个持有者。

## 被取代的是什么

| 原结论 | 本次 |
|---|---|
| 0025 决定 2「`MuxConnection` 是连接级 controller 实例……动词只有三个」 | **取代**。三个动词搬进 `MuxController`，`MuxConnection` 只剩字段。 |
| 0025 分层表的 `mux`（controller）行「知道这条连接在看的每个会话、baseline 时机、审批读者计数」 | **拆成两行**：`MuxServer`（socket / 定时器 / 集合）与 `MuxController`（会话语义），见上表。 |
| 0025 后果里「`mux.ts` 同时回答两个层次的问题」 | **撤销**。socket 存活归 `mux.ts`，"这个窗口该收到哪些帧"归 `controllers/mux.ts`。 |
| 0025 那句「`MuxServer` 注入三只服务（hub / projection / 答案表）」 | **早已随 ADR-0047 / 0046 退场**；现在是注入一只 controller。 |

## 没有被取代的

- **0024 决定 1**：`wire` 只发帧，不认识 sessionId、baseline、审批、目录。
- **0025 决定 3**：`frames.ts` 仍是纯函数、没有类型、没有状态、没有生命周期。
- **0025 决定 4**：`wire` 一个字不动。
- **协议与帧格式**：`ServerFrame` / `ClientFrame` 与前端零改动。
- **no-gap 的两半、删除顺序、订阅不占持有、行现算**（ADR-0009 / 0027）。

## 不可逆性与代价

- **改回去要动四处**：把十个私有动词搬回 `MuxConnection`、恢复它的构造收 `agent`、把 `MuxServer`
  的构造换回 `(agent, options)`、改 `start` 与四个 smoke 的构造点。
- **没有上下文会让人困惑**：读 `types.ts` 会看到 `MuxConnection` 带一个 `wire` 字段却没有任何方法，
  第一反应是"为什么不是类"。答案在本 ADR：它是值，行为在 controller。
- **是一次真实取舍**：0025 用"一处代码"换可检查性；这里用可检查性换同形与动词归属。两条都成立，
  先后选了不同的那一半。

## 落地

- 代码：新增 `packages/trigger/src/controllers/mux.ts`（`MuxController`，十个私有动词自 `mux.ts`
  原样搬入并改为收 `connection` 参数）；`mux.ts` 只剩 `createMuxConnection` / `MuxServer` /
  `muxUpgrade`，`MuxServer` 构造收 controller；`types.ts` 新增 `MuxWatcher` 与 `MuxConnection`
  （值），删掉 `MuxConnection` 那个未被使用的 `isClosed` getter；`index.ts` 转发
  `MuxServer` / `MuxController` 与两个类型（连接的工厂留在 `mux.ts`，唯一调用者是
  `MuxServer.accept`）；`app/src/start.ts` 造 controller 并递进 `createMuxServer`。
- smoke：`smoke-subscribe` / `smoke-mux` / `smoke-stream` / `smoke-approval` 的构造点改为
  `createMuxServer(new MuxController(agent), …)`；断言一条没动——协议零变化。
- 验证：`npm run check` 绿（含 `check-layering` 的 R1/R1b）；`smoke-mux` / `smoke-subscribe` /
  `smoke-stream` / `smoke-liveness` / `smoke-approval` / `smoke-boot` 全绿。
