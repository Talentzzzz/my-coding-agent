# 05 - review 修复：过期注释、死公开面、ADR 取代注记、smoke 契约补钉

Type: task
Status: resolved
Blocked-by: 04（代码与文档票都已合入）

## 背景与指针

- Spec：`Z:/my-coding-agent/.scratch/subscriptions-into-domain/spec.md`。
- 两轴 code review 的结论（Standards / Spec）落在本票；只修 review 指出的问题，
  **不扩大范围**、不改协议、不改帧形状、不重构通过 review 的行为代码。
- 已合入的票：01–04（`git log --oneline 2e491d5..HEAD`）。
- 唯一的既有红与本票无关，**不要动**：`smoke-api` 的
  `the fork lists parentId=…`（生产没有 `parentId`，AGENTS 的 fork 条明说「没有出身字段」；
  脚本的这条断言早已过时），以及 `smoke-projection` 的
  `a new root is named from the message it started with`（ADR-0047 文末记录）。

## 修复清单

### 1. `packages/domain/src/agent/types.ts` 的过期注释（硬）

- `SessionSubscription` 的文档（约 L1008-1017）：
  - 「两者同住一个 `Set`」→ 订阅表已是 `Map<sessionId, Map<SubscriptionOwner, 私有记录>>`；
    窗口与侧栏是同一会话 map 里的两条 owner 记录，不再共用一个 Set。
  - 「按 id 分发；『有几条连接、哪条断线了』仍只有传输面知道」→ owner 就是那条连接，编排层按
    owner 键控、能回答「这个 owner 订了什么」；订阅的撤销走 owner。
  - 保留「它是 `Agent` 的公开词汇」「没有实现的成员就是没有兴趣」这些仍然成立的话。
- `GlobalSubscription` 的文档（约 L1031）：`这台机器上的列表：无键…` → 按 owner（连接）键控；
  `baseline` 的「顺序住编排层（ADR-0047）」→ 引 ADR-0062。
- `SubscriptionSink`（约 L1046-1057）：**从 types.ts 与公开面移除**（见下一条）。

### 2. 退役死公开面 `SubscriptionSink`（硬）

- 它的唯一消费者是 `agent.ts` 的私有 `deliverBaseline`；`snapshotFor` 已退场，
  `controllers/mux.ts` 也不再 import 它。公开面留着它是一个死名字。
- 做法：把该 interface 移进 `packages/domain/src/agent/agent.ts` 作为**非导出**类型
  （class / 非导出类型不搬 `types.ts`，AGENTS.md 的约定），从 `agent.ts` 的类型 import 列表里
  删掉它，从 `types.ts` 删除该 interface，从 `packages/domain/src/index.ts` 的导出列表删除
  `SubscriptionSink`。
- 先全树确认没有其他消费者（`SubscriptionSink` 只应出现在上述三处）。

### 3. `scripts/smoke-session.ts` 的英文 docblock（硬）

- `onSessionEvent`（约 L273-282）的 docblock 是英文，且票 01 的机械迁移还扩展了它。
  AGENTS.md `## 约定`：源码注释用中文，全树统一。
- 翻成中文，意思不变（订阅表住编排层、`Agent.subscribe` 收 owner 与 sub、用一个新 owner 保持
  「每次调用是独立监听者」的旧语义）。代码不改。

### 4. trigger 的过期注释（硬）

- `packages/trigger/src/controllers/mux.ts` 类头（约 L5-20）：
  - 「连接的全部状态住 `MuxConnection` 那份记录里……『一条连接现在在看什么』只有一个答案」→
    订阅状态住编排层的订阅契约（owner 就是这条连接），`MuxConnection` 只有 `socket`；
    controller 每进程一份、方法收连接与帧参数、自己不留连接级字段。
  - 「它懂会话语义（会话 id、baseline 时机……）」→ 它懂会话 id 与哪些帧归哪条流；
    baseline 的时机与顺序归编排层。
  - 保留「帧的措辞归 frames.ts」「只决定何时发」里仍成立的部分。
- `packages/trigger/src/types.ts` 的 `MuxConnection` 文档（约 L36-48）：
  「写它的动词住 `MuxController`」→ 它没有可写状态；controller 只读它的 `socket`，
  会话订阅的写动词在编排层。
- `packages/trigger/src/mux.ts` 的 `MuxServer` 类头（约 L35-36）：
  「连接集合只用于存活探测与关停——它不参与任何分发」→ 连接集合是存活的唯一来源：
  `handle` 先查成员资格，`pingAll` / `heartbeatAll` / 关停遍历它；它不参与帧的分发。
- **不要改 `frames.ts`**（spec 的 Out of Scope；它的函数与文件头都不动）。

### 5. ADR 取代注记（硬，只增不改）

review 指出 `docs/adr/README.md` 的 0062 行写着「注记见各篇」，但 0061/0047 正文没有指向
0062 的注记；ADR README 的编号规则要求被取代的那条指向取代者。**只加一行、不改正文**：

- `docs/adr/0061-ws-controller-restored.md` 顶部（`取代：` 行之后）加：
  `取代者：[0062](0062-subscriptions-own-delivery-order.md)——决定 2 与「保留的不变量」第 2、3 条（交付契约与连接字段）自此归订阅契约。`
- `docs/adr/0047-subscriptions-into-agent.md` 顶部状态段加一句：
  `交付顺序半由 [0062](0062-subscriptions-own-delivery-order.md) 补齐：订阅表形状、GlobalSubscription.baseline 与 snapshotFor 退场。`
- 如果 0062 的 README 行没有「注记见各篇」这几个字，就不用加；若加了注记，确认那句仍为真。

### 6. ADR-0062 补齐 0047 的承诺（硬）

Spec 要求 ADR 说明「0047 的承诺（baseline 交付住 `Agent`）由此补齐」。在 `背景` 或 `后果` 里
明确写一句：0047 把 baseline 的交付放进了 `Agent`，本篇把**交付顺序**也放进去，承诺由此补齐
（不只「取代了什么」，而是「补完了什么」）。不要重写整篇。

### 7. `scripts/smoke-subscribe.ts` 的两处 spec 偏差（硬）

1. **删掉直接驱动 domain 全局回调的守卫块**（约 L239-272：`globalOwner` / `deliveries` /
   `deliveredTable` / `subscribeGlobal` 直接断言）。Spec 的 Testing Decisions 要求
   「只断言客户端收到的帧与顺序」；票 02 的最小守卫已被票 03 的帧面断言覆盖，留着违反了 seam
   纪律。删掉后若 `SessionRow` 类型 import 变成未使用，一并删除。
   **保留**帧面的全局断言：`sessions` 先于任何 `session_row`、断线后行变化不再产帧。
2. **补钉 `branch_changed` 的顺序**：现有 branch 测试只检查最后一份 baseline 的 `leafId`，
   交换 event/baseline 或发两份 baseline 仍会通过。加两条帧面断言：
   - 该流上 `item.type === "event" && event.type === "branch_changed"` 的帧索引
     **小于**这次重发的新 baseline 索引（先事件、后 baseline）；
   - baseline 总数恰好是 `branchBaselinesBefore + 1`（没有第二份未交付的 baseline）。
   用 `view.frames(branchId)` 读，不碰编排层私有表。

### 8. 明确不修（judgement calls，写进 Answer）

- session / global 两半的 `Pending*` 记录与投递/撤销小方法形状相似——接受；两半的交付种类与
  生命周期（promise 兑现、行 vs 快照）不同，抽一层共享抽象会让两种语义混在一起。
- `removeSessionRecord` 按记录身份扫描 owner map（没有 back-pointer）——失败路径，规模是单个
  会话的 owner 数，不值得给私有记录加字段。
- `GlobalSubscriptionRecord.finish` 与局部 `settle` 的命名不对称——局部变量名，读起来不歧义。
- `smoke-subscribe` 里 `itemTypeOf` 只用在新增的几处、旧行仍有内联三元——纯测试风格，
  机械替换会让 diff 变大而无行为收益。
- `smoke-api` / `smoke-projection` 的两条既有红——与本 spec 无关，见上文。
- `frames.ts` 文件头仍描述旧归属——spec 明说本次不动 `frames.ts`；留给以后。

## 验证

```powershell
$env:NODE_OPTIONS="--experimental-strip-types"
npm.cmd run check
node scripts/smoke-subscribe.ts
node scripts/smoke-session.ts
node scripts/smoke-mux.ts
node scripts/smoke-stream.ts
```

- `npm run check` 必须绿（移除 `SubscriptionSink` 导出后 tsc 会指出漏网消费者）。
- `smoke-subscribe` 必须绿，且新增的 branch 顺序断言在**交换 event/baseline** 的最小突变下会红
  （可临时改一行验证后还原）。
- `smoke-session` / `smoke-mux` / `smoke-stream` 原样绿。
- `smoke-projection` 的既有红照旧，不追。

## 完成后

`Status: resolved` + `## Answer`（逐条修了什么、验证结果、明确不修的四条与理由），提交并合并
`integration/subscriptions-into-domain` 的最新 tip，向合并者报告。

## Answer

- **过期注释**：`SessionSubscription` 的文档改为「窗口与侧栏是同一会话 map 里的两条 owner 记录」，
  分发按 owner 键控、撤销也走 owner；`GlobalSubscription` 改为按 owner（连接）键控，baseline 顺序引
  ADR-0062。trigger 三处（`controllers/mux.ts` 类头、`types.ts` 的 `MuxConnection`、`mux.ts` 的
  `MuxServer`）同步为「`MuxConnection` 只有 `socket`、订阅状态与顺序归编排层、连接集合是存活的唯一来源
  但不参与帧分发」。
- **`SubscriptionSink` 退役**：全树消费者只有 `agent.ts` 的私有 `deliverBaseline`；该 interface 移成
  `agent.ts` 内的非导出类型，`types.ts` 与 `index.ts` 的导出删除。`npm run check` 绿证明没有漏网消费者。
- **`smoke-session.ts` 英文 docblock**：`onSessionEvent` 的注释翻成中文，语义不变（订阅表住编排层、
  `Agent.subscribe` 收 owner 与 sub、每次调用用新 owner 保持独立监听者语义）。
- **ADR 注记（只增不改）**：0061 顶部加「取代者：0062」一行；0047 状态段追加「交付顺序半由 0062 补齐：
  订阅表形状、`GlobalSubscription.baseline` 与 `snapshotFor` 退场」；0062 背景末尾补一句「0047 把
  baseline 的交付放进 `Agent`，本篇把交付顺序也放进去，承诺由此补齐」。README 的 0062 行原本已有
  「注记见各篇」，加注后仍为真。
- **`smoke-subscribe.ts`**：删掉直接驱动 domain `subscribeGlobal` 的守卫块（连同不再使用的 `SessionRow`
  import），保留帧面的 overview 先于行增量断言；分支移动处新增两条帧面断言——`branch_changed` 事件索引
  小于本次重发的 baseline 索引，且 `settle` 之后 baseline 总数恰好是 `branchBaselinesBefore + 1`。
- **红证**：临时交换 `emitEvent` 里 event / baseline 的交付顺序，`smoke-subscribe` 在
  「branch_changed 事件先于这次重发的 baseline」处红（`event@2 newBaseline@1`，exit 1）；还原后绿。
- **验证**：`npm run check` exit 0；`smoke-subscribe` exit 0；`smoke-session` exit 0；
  `smoke-mux` exit 0；`smoke-stream` exit 0。本机 `smoke-session` 出现过与本票无关的时序抖动
  （并行运行时 before_tool / compaction 断言失败），单独重跑通过。
- **明确不修（judgement calls）**：session / global 两半的 `Pending*` 记录与投递 / 撤销小方法不抽共享层；
  `removeSessionRecord` 保持按记录身份扫描 owner map；`GlobalSubscriptionRecord.finish` 与局部 `settle`
  的命名不动；`smoke-subscribe` 旧行的内联三元不做机械替换；`frames.ts` 的函数与文件头不动；
  `smoke-api` 的 `parentId` 与 `smoke-projection` 的根名两条既有红不追。

