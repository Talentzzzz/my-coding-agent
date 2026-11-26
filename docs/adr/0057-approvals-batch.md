# 0057：审批成批——一帧发整批、一请求答整批

日期：2026-11-26 · 状态：已接受，**已落地**（同日，`npm run check` 与
`smoke-approval` / `smoke-approval-endpoint` / `smoke-approval-recovery` /
`smoke-approval-queue` / `smoke-subscribe` / `smoke-mux` 全绿）；
**决定 1 的下行半（两个差量帧、`MuxWatcher.pending`、`approvalDiff`）已由
[0060](0060-session-phase-and-approvals-as-state.md) 取代**（同日：审批改为状态帧里的全量名单，
`status` 另带 `phase`；决定 2–4 原样保留）

## 背景

结束重启（[0005](0005-stateless-session-architecture.md) §5）把一次审批变成「运行在门口结束、调用在
账本里悬空、答案到达后启动恢复运行」。这个模型从一次响应只发一个工具调用出发，所以答案的单位也是
一个调用：帧是 `approval_request { request }` / `approval_settled { toolCallId }`，端点是
`POST /api/sessions/{id}/approvals/{toolCallId}`，窗口是每个待审批一张卡片。

模型一次响应可以发多个工具调用。它们都要过闸时，引擎在**第一个**被闸的调用处 suspend，它之后的调用
根本没被准备，于是同一个 assistant 消息里的所有调用都留在账本里悬空——`pendingApprovals` 一次就有
三个。旧路径在这里裂成两半：

1. **下行**是三条 `approval_request` 帧。它们在同一拍发出、按序到达，但每个窗口要自己把三帧拼成
   「同一批问题」，而协议里没有任何东西说它们是一批。
2. **上行**是三个独立的 `/approvals/{toolCallId}` 请求。恢复运行只认本次答案点名过的调用，没被点名
   的由恢复遍作为孤儿合成错误结果关闭。所以窗口回答第一个调用，启动的恢复运行会把另外两个当作
   「没人回答」拒绝掉——用户看到的三个「允许」里只有一个兑现了，另外两个甚至没有报错，只是模型
   收到两句 `left unanswered`。

这不是三个快捷键的问题，而是**一次响应留下的问题集必须由同一次恢复遍回答**。批是引擎已有的单位
（`RunStart.answers` 本来就是一张按 `toolCallId` 键控的表），只是传输层把它拆成了单项。

## 决定

1. **下行一帧整批。** `ServerMessage` 的两个成员改成集合形状：
   `{ type: "approval_request"; requests: PendingApproval[] }` 与
   `{ type: "approval_settled"; toolCallIds: string[] }`。`MuxConnection` 的差量仍按
   `snapshot.pendingApprovals` 与「本观看已告诉过窗口的东西」计算（`frames.ts` 的
   `approvalDiff`），但每一侧只发**一帧**——同一拍出现的三个审批是同一个问题集，不是三帧。

2. **上行一请求整批。** 端点收成 `POST /api/sessions/{id}/approvals`，请求体
   `{ answers: ApprovalAnswer[] }`，`ApprovalAnswer` 是 `{ toolCallId, approved, reason? }`。
   答案必须覆盖此刻**全部**待审批：未知 id 是 `409`，重复或缺项是 `400`，空表是 `400`。
   controller 在启动任何东西之前用一次 `Agent.pendingApprovals(id)` 核对整批，被拒的请求不在会话上
   留痕，也不在流上生成帧。

3. **域里补批的入口。** `Agent.respondApprovals(id, answers)` 收一整张表，过滤掉不在悬空集合里的
   id，然后一次 `run` 带着整张表恢复。`respondApproval(id, toolCallId, approved)` 保留为单项包装——
   smoke 与单步调试仍可以只驱动一个调用，但它不再是一条独立的传输路径。

4. **窗口一张卡片。** 整批审批画成一张卡片：每项单独「允许 / 拒绝」（默认允许），底部「提交」把
   整批决定放进同一个请求；「全部拒绝」与 Escape 是反向的整批手势，Enter 按当前选择提交。提交请求
   在飞期间不接受第二次提交；卡片由随后的 settled 帧摘除。

## 后果

换来的：

- **不再有「按了一个、另外两个变孤儿」**：一批答案同一次到达，恢复遍为每个调用找到自己的裁决。
- **一次往返**：三个答案一个请求；下行也是三条问题一帧，窗口不必再把三帧拼成一组。
- **协议与域同形**：`RunStart.answers` 本来就是批，wire 与端点现在说的是同一件事。

背上的：

- **端点不再接受单项答案。** 一个只想答其中一个的客户端必须把整批一起答——这是刻意的：留一个
  不答就意味着它会以孤儿身份关闭，与其让客户端静默制造这种结果，不如让请求失败。
- **窗口多了一层本地选择状态。** 每项的默认与翻转只活在卡片里；审批数组一变，卡片重建，未提交的
  选择丢失。运行停驻期间不会有新的审批批次，所以这条在实际时序上不会发生。
- **`approval_settled` 的负载从 id 变成 id 数组。** 所有读这一帧的地方（窗口、smoke、文档）都要
  按集合读。

## 被取代的是什么

| 原结论 | 本次 |
|---|---|
| `POST /api/sessions/{id}/approvals/{toolCallId}` + `{ approved }`（[0025](0025-mux-is-the-connection-controller.md) 时代的端点形状，`AGENTS.md` 的 approval 条） | **取代**：整批端点 `{ answers: ApprovalAnswer[] }`，单项路径删除。 |
| `approval_request { request }` / `approval_settled { toolCallId }` | **取代**：`requests` / `toolCallIds` 两个数组。 |
| `Agent.respondApproval` 是唯一的应答入口 | **部分取代**：批入口是 `respondApprovals`；单项方法保留为包装，不再是传输路径。 |

## 没有被取代的

- **结束重启与派生态**：pending 仍是「运行已结束、result 还没落盘的调用」，不从内存持有。
- **`approval_settled` 不带裁决**：结果由那次关闭自己的执行事件说，settled 只收场。
- **答案不落盘**：结果消息就是它唯一的落点。
- **一批答案由同一次恢复遍消费**：本次只是把这个事实从域原样带到 wire 与 REST。

## 不可逆性与代价

- **难逆转**：改回去要同时动 wire 的两个成员、mux 的差量发送、REST 路由与 controller、窗口的
  卡片与请求、以及四个 smoke 的帧/端点断言。
- **没有上下文会让人困惑**：读 `mux.ts` 会问「为什么三个审批挤在一帧里」，读 controller 会问
  「为什么少答一个就 400 而不是让它变成孤儿」。答案是同一个：一次响应留下的问题集由同一次恢复遍
  回答，不是三次。
- **是一次真实取舍**：换来「整批原子」，放弃「任意子集」。如果将来真有只答一部分的需求，应当新开
  一个显式的 partial 模式并写清未答者的命运，而不是悄悄退回逐项端点。
