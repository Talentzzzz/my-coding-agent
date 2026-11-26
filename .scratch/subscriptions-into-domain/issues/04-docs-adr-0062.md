# 04 - 文档：ADR-0062 + AGENTS.md 三条术语 + architecture.md 对应段落

Type: task
Status: resolved
Blocked-by: 02

## 背景与指针

- Spec：`Z:/my-coding-agent/.scratch/subscriptions-into-domain/spec.md` 的 **Implementation
  Decisions → 文档**与 User Stories 16、17、18、21。
- 前置：票 01、02 已把代码改成 owner-first + baseline-first，`MuxConnection` 只剩 `socket`，
  `MuxController` 只剩四个动词。
- 读这三篇再动笔：ADR-0047（订阅与 baseline 本来就在 `Agent`）、ADR-0061（今天的 controller +
  连接记录）、本 spec。三篇连读才知道为什么形状改了三回。
- 文档纪律（`docs/adr/README.md` 的「写法」）：正文中文；ADR 至少有**背景**、**决定**、
  **后果**、**不可逆性与代价**；改主意再写**被取代的是什么**与**没有被取代的**。只记已定的。

## 改动 A：新增 `docs/adr/0062-subscriptions-own-delivery-order.md`

标题形如：

```
# 0062：订阅所有权与交付顺序收进编排层——owner-first、baseline-first、连接只剩 socket
```

日期：2026-11-26。状态：已接受，**已落地**（`npm run check` 绿、`smoke-subscribe` 与相关 smoke
全绿，协议零变化——由实现票的验证结果填）。

必须写清的内容（不要只复述 spec，要有取舍与代价）：

### 背景

- 同一天第三次改这个形状：0058（controller + 连接记录）→ 0059（并回一个类）→ 0061（恢复
  controller + 连接记录）→ 0062。说明 0058/0059/0061 争的是「状态归谁」，而这一次把最后一块
  ——**交付顺序**——也归给订阅契约。
- 今天的两半：编排层有订阅表与 baseline 交付（ADR-0047），传输面有观看表、`pendingFrameList`、
  `pendingRowList`、`cancelGlobalSubscription`、`disposed`，负责「baseline 先于其后的帧」。
  同一条契约劈成两半的四个后果（spec Problem Statement 1–4，用自己的话重写，不照抄）。

### 决定

1. 订阅以 **owner**（不透明对象，`SubscriptionOwner = object`）键控；公开面
   `subscribe` / `unsubscribe` / `subscribeGlobal` / `unsubscribeGlobal` / `unsubscribeAll`；
   不再返回退订闭包。
2. **baseline-first**：每条订阅的 baseline 恰好一次，且先于它的任何 event / state / failure；
   活半同步、冷半异步，期间的交付按序扣在编排层的私有记录里（缓冲的是域事件 / 快照 / 行，
   不是线上帧）。
3. 幂等：同一 `(owner, sessionId)` 的第二次 `subscribe` 只重发 baseline；已欠着一份时不再要。
4. `branch_changed` 的重发由编排层完成（先事件、后 baseline）；同一流上不出现两份未交付 baseline。
5. 全局订阅同契约：`GlobalSubscription.baseline?(rows)` 交付首部，首部前的行增量扣住。
6. `MuxConnection` 只剩 `socket`；`MuxController` 只剩 `begin` / `open` / `cancel` / `dispose`
   与失败时的「先 refusal 后 end」；`MuxServer` 用连接集合判活，`disposed` 退场。
7. `snapshotFor` 从公开面退场。

### 被取代的是什么（逐条）

- **0061 决定 2**（`MuxConnection` 的五个字段）与 **「保留的不变量」第 2 条**（帧序归
  `MuxController`）、第 3 条（`baselineSink` 的 `wanted()`）——由 0062 取代。
- **0047 决定 1**（两张表的 `Set` 形状）、**决定 2** 的 `snapshotFor` 公开面、**决定 5** 的
  `GlobalSubscription` 形状（新增 `baseline`），以及 0047 后果里「`MuxConnection` 仍是唯一持有
  『连接 × 会话』事实的地方……baseline 前的扣帧队列」那半——由 0062 取代。
- 0059 已由 0061 取代，不在这里重复。

### 为什么 0059/0061 的「帧序归传输层」在这里被推翻一半

- 顺序归**订阅契约**：谁在订、订了什么、还没看到什么是编排层的事实；任何新订阅方（不只是 mux）
  都应自动得到 baseline-first。
- 帧的**措辞**仍归 `frames.ts`：`baseline` / `event` / `status` / `end` / `refusal` 长什么样、
  `baselineFailureText` 怎么说，一个字不动。
- 因此 0059/0061 的「传输层知道帧序」被推翻，而「`frames.ts` 是纯函数」没有被推翻。

### 后果

- 换来了什么：一个归属；`cancel` / 断线只需一次 `unsubscribeAll`；新订阅形态自动获得顺序；
  连接对象不再像业务对象。
- 背上了什么：编排层的订阅记录比 `Set` 多两个字段（`awaitingBaseline` / `pending`）；缓冲的是
  域事件与快照，domain 仍不认识帧（`check-layering` R1 继续绿）；`subscribeGlobal` 返回
  `Promise<void>`（首部完成信号，不是退订闭包）——记下这条对 spec 字面的补充。

### 不可逆性与代价

- 改回来要把「顺序」重新拆回传输面，并让每种订阅形态各自维护暂存；`snapshotFor` 已删除，
  重发只有两条内部入口。
- 协议、`/mux` 路径、帧形状、客户端零变化；端口与关停顺序零变化。

### 没有被取代的

- `frames.ts` 的函数与帧文案；`WebSocketConnection` 的协议机械与写侧有界队列；删除顺序
  （流先 `end`、行后 `session_gone`）；订阅不占持有；行的现算不落内存；`Agent` 的会话 / 引擎 /
  存储 / 设置半；审批的 `status` 全量模型（ADR-0060）。

## 改动 B：`docs/adr/README.md`

1. 清单末尾加 0062 行（格式照 0058–0061 行）：
   `| [0062](0062-subscriptions-own-delivery-order.md) | 订阅所有权与交付顺序收进编排层——owner-first、baseline-first、连接只剩 socket | 已接受，已落地（2026-11-26；…） |`
2. 在 **0061 行**末尾追加：`**交付契约与连接字段由 [0062](0062-subscriptions-own-delivery-order.md) 取代**（同日）`。
3. 可选：在 0047 行末尾追加一句「交付顺序半由 0062 补齐」，但不要改 0047 正文。

## 改动 C：`AGENTS.md` 的三条术语（以及直接相关的布局行）

- **transport**：把「两半保证的落点各在一侧……重发走 `snapshotFor`；帧序归 `MuxController`」
  改成：订阅以 owner 键控、baseline-first 与重发都在编排层、`snapshotFor` 退场；
  `MuxController` 只剩四个动词；失败措辞仍归 `frames.ts`。
- **mux**：`MuxConnection` 只剩 `socket`；`MuxWatcher` 与 `muxWatcherMap` / `pendingFrameList` /
  `pendingRowList` / `cancelGlobalSubscription` / `disposed` 全部退场；`MuxServer` 用连接集合判活；
  `MuxController` 四个动词。
- **frames**：「这条连接已经看到哪儿」不再归 `MuxConnection`，归编排层的私有订阅记录；
  `frames.ts` 仍只有纯函数、没有类型、没有状态、没有生命周期。
- 布局行：`packages/trigger` 那段里对 `controllers/mux.ts` 与 `mux.ts` 的描述同步
  （controller 四动词；连接只有 socket；不再有观看表/扣帧队列）。
- 顺手修正与本次直接相关的过时句（例如 `AgentState` 条里仍提 `SessionSink` 的句子，若确实已过时）；
  不要扩面改无关术语。

## 改动 D：`docs/architecture.md` 的对应段落

按实际文字改，至少覆盖：

1. **各 package 的职责 / trigger 段**（约 L32-34）：订阅表、baseline 交付、baseline-first 缓冲
   住编排层；`MuxConnection` 只有 `socket`；`MuxController` 四动词；`MuxServer` 集合判活。
2. **「谁拥有一个会话」的 no-gap 段**（约 L386-394）：把「编排层保证注册与快照原子；`MuxController`
   保证 baseline 帧先于 `pendingFrameList`」改成「订阅契约保证 baseline 先于其后的任何交付」；
   删掉 `snapshotFor` 的重发路径描述，改成「`subscribe`（已订过）与 `branch_changed` 内部重发」；
   缓冲的是域事件 / 快照，不是帧。
3. **wire 段**（约 L515-528）：帧序不再由 `MuxController` 维护 `pendingFrameList`；controller 只
   决定何时发，顺序由订阅契约给出。
4. **`MuxWatcher` 提及处**（约 L555）：删除或改写为编排层订阅记录；审批仍是 `status` 全量。
5. **请求流程**（约 L564-571）：第 4 步「controller + `MuxConnection` 记录」更新为新分工。
6. **目录布局**（约 L100-102）：`controllers/mux.ts` 与 `mux.ts` 的描述同步。

`docs/adr/` 里的旧 ADR 正文**不改**（只增不改）；要表达「被取代」只在新 ADR 与清单行里写。

## 验证

- 本票不改代码，但仍要跑：
  ```powershell
  $env:NODE_OPTIONS="--experimental-strip-types"
  npm.cmd run check
  ```
  确认文档改动没有碰到代码；`check-tokens` / `check-layering` 绿。
- 用 `Select-String` 自查：`AGENTS.md` 与 `docs/architecture.md` 里不再有
  `pendingFrameList` / `muxWatcherMap` / `cancelGlobalSubscription` / `snapshotFor` 的**现状陈述**
  （历史 ADR 里的引用可以保留）。

## 验收

1. ADR-0062 存在，六节齐全，明确写出同日第三次改形状的理由与被取代的条目。
2. 清单加 0062，0061 行有取代注记。
3. `AGENTS.md` 的 transport / mux / frames 三条与布局行反映新形状。
4. `architecture.md` 的六处对应段落与新形状一致，旧 ADR 正文未改。
5. 协议零变化的说法在文档里明确。

## 完成后

在文件底部追加 `## Answer`（改了哪些文件/段落、验证结果），`Status:` 改 `resolved`，向合并者报告。

## Answer

### 改了哪些文件 / 段落

- **新增 `docs/adr/0062-subscriptions-own-delivery-order.md`**：七节齐全——背景（同日第三次改形状
  0058 → 0059 → 0061 → 0062，以及契约劈两半的四个后果）、决定（8 条：owner-first、baseline-first、
  幂等、编排层重发、全局首部、连接只剩 socket、`snapshotFor` 退场、`frames.ts` 不动）、被取代的是
  什么（逐条对 0061 / 0047）、为什么「帧序归传输层」被推翻一半（顺序归订阅契约、帧的措辞仍归
  `frames.ts`）、后果（含 `pending` 三态联合与 `subscribeGlobal` 返回 `Promise<void>` 两处对 spec
  字面的补充）、不可逆性与代价、没有被取代的，末尾加「落地」一节记验证。
- **`docs/adr/README.md`**：清单加 0062 行；0061 行末尾追加「交付契约与连接字段由 0062 取代」；
  0047 行末尾追加「交付顺序半与订阅表形状由 0062 补齐」。旧 ADR 正文一字未改。
- **`AGENTS.md`**：布局的 `packages/trigger` 行；术语 `transport`（owner 键控、baseline-first 与
  重发住编排层、`snapshotFor` 退场、controller 四动词）、`mux`（`MuxConnection` 只剩 `socket`、
  `MuxWatcher` / 观看表 / 两个暂存 / 退订句柄 / 死亡栓全部退场、`MuxServer` 集合判活）、`frames`
  （「已经看到哪儿」归编排层私有订阅记录）；顺手修正 `AgentState` 条里已随 ADR-0047 退场的
  `SessionSink` 句。
- **`docs/architecture.md`**：trigger 职责段（L32）、mux 三个对象段（L34）、「谁拥有一个会话」的
  订阅表 / 订阅不拥有会话 / no-gap 三半（L387-395，含删掉 `snapshotFor` 重发路径与
  `pendingFrameList` 扣帧叙述）、分支移动的重发（L444）、wire 上线路径（L516）、`baseline` 保证
  （L529）、审批段的 `MuxWatcher` 提及（L556）、请求流程两行（L566 / L572）、目录布局的
  `controllers/mux.ts` / `mux.ts` / `frames.ts` 三行（L100-103）。

### 验证

- `npm.cmd run check`（`NODE_OPTIONS=--experimental-strip-types`）：**绿**——`tsc -p tsconfig.json`、
  `tsc -p packages/web/tsconfig.json`、`check-tokens`（137 defined / 111 referenced）、
  `check-layering`（`layering ok`）。
- `node scripts/smoke-subscribe.ts`：`subscribe ok`，EXIT=0（含活半 / 冷半 baseline、冷读在途幂等、
  重复 open、删除顺序、分支重发、审批整批、断线、全局首部顺序）。
- `smoke-mux` / `smoke-stream` / `smoke-approval` / `smoke-backpressure` / `smoke-boot`：全部 EXIT=0。
- `smoke-projection`：仍有一条既有红 `a new root is named from the message it started with`
  （ADR-0047 末尾与票 01/02 Answer 记录的同一处），与本票无关。
- `Select-String` 自查：`AGENTS.md` 与 `docs/architecture.md` 只剩「`snapshotFor` 已退场」这类
  **缺席陈述**；`pendingFrameList` / `muxWatcherMap` / `cancelGlobalSubscription` / `MuxWatcher` /
  `pendingRowList` / `pushBaseline` / `baselineSink` 已无现状陈述。ADR 索引链接与文件名一致。
- 未改生产代码、测试或 `frames.ts`。

### 判断 / 说明

- ADR 比「六节」多出「为什么 0059/0061 的『帧序归传输层』被推翻一半」与「落地」两节；前者是票明确
  要求的内容，后者是仓库里 0052/0061 等篇的既有写法。
- `smoke-session` 在本 worktree 复跑时出现时序 flake（3 次里 2 次红，失败断言如「5000 ms 内未到达
  provider」「批量调用未先全部宣告」，同一脚本在 integration tip 的 worktree 绿）；本票只改文档，
  不涉及这些断言。
- 本 worktree 初始没有 `node_modules`；为跑 `check` / smoke，按票 02 的做法在本地用 junction 链上
  主仓依赖并把 `@my-agent/*` 指到本 worktree 的 `packages/*`。这些是未跟踪的本地装配，不在提交里。
