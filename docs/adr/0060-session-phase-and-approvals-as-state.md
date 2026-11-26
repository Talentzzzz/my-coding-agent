# 0060：会话状态收成一个 `SessionPhase`，审批随状态帧全量到达

日期：2026-11-26 · 状态：已接受，**已落地**（同日源码与文档；`tsc` 两次、`check-tokens`、
`check-layering` 与相关 smoke 全绿；两处与本次无关的既有失败见文末*落地*）

取代：[0057](0057-approvals-batch.md) **决定 1 的下行半**——`approval_request` /
`approval_settled` 两个差量帧、`MuxWatcher.pending` 与 `frames.ts` 的 `approvalDiff` 一族；
0057 的决定 2–4（整批端点、`respondApprovals`、一张卡片）原样保留。

## 背景

0057 把审批做成了**批**：一帧发整批问题、一请求答整批答案、窗口画一张卡片。但下行仍然是
**差量**——`approval_request { requests }` / `approval_settled { toolCallIds }`，由
`MuxConnection` 拿 `snapshot.pendingApprovals` 与「这条观看已经告诉过窗口什么」比较得出，那份
「已经告诉过」的影子表住 `MuxWatcher.pending`。

差量的前提是客户端保留一份可与服务器对齐的旧名单，而审批恰恰是**服务端派生**的状态：悬空调用
从账本里数出来，窗口没有账本，也分不清「正在等审批」与「一条被截断的旧分支」——后者同样有
`tool_use` 而没有 `tool_result`。让窗口自己推导，等于把同一条规则复制到没有事实的那一侧。更直接的
缺口在最后一刻：**最后一个审批被答完时，旧名单与新名单的差集只剩「消失」**，而一条只在「新增」时
推送的通道没有地方说出这件事，窗口于是可能一直挂着那张已经无人可答的卡片。

状态那一侧有同一个毛病。`SessionSnapshot` 暴露 `running: boolean` 与 `isRetrying: boolean`，
消费方（窗口、侧栏、脚本）各自把两个布尔拼成「空闲 / 在跑 / 退避 / 等审批」。组合是可表示的：
两个同时为真、有审批却报在跑、什么都没有却报在跑，都是能构造出来的值；而每个消费方都得重写一遍
同一个判断，漏掉一处就得到两种关于「它现在在干什么」的答案。

## 决定

1. **阶段是一个闭合联合，不是自由字符串。**

   ```ts
   export type SessionPhase = "idle" | "running" | "retrying" | "awaiting_approval";
   ```

   四个值互斥，由三件当前事实一次算出（`phaseOf(running, retrying, pendingApprovals.length)`）：

   - `idle`：没有在飞的运行，也没有人在等答案；
   - `running`：运行在飞，不在退避；
   - `retrying`：运行仍在飞，正等一次重试；
   - `awaiting_approval`：运行已停在审批闸门后结束，`pendingApprovals` 有内容。

   `retrying` 蕴含运行在飞；`awaiting_approval` 蕴含没有在飞——运行在闸门处结束了。选闭合联合而
   不是 `string`，因为它是**算出来的**，不是收进来的：新增一种阶段要同时改 `phaseOf` 与每一个
   `switch`，编译器会把漏改的地方点出来；自由字符串则会让一个拼错的值安静地上线。

2. **快照与行改用 `phase`。** `SessionSnapshot.running` / `.isRetrying` 换成 `.phase`，
   `SnapshotInput` 同步；`SessionRow.running` / `.pending` 换成 `.phase`。冷读只看得到两个值：
   `.json` 只记录已完成的事与闸门标记，所以冷读给 `idle` / `awaiting_approval`，热行由活半覆盖。

3. **审批是 `status` 的全量字段，不是两种帧。** `ServerMessage` 删除
   `approval_request` / `approval_settled`，`status` 携带
   `{ usage, phase, queued, retryAttempt, pendingApprovals }`。**每一次状态帧都带完整名单，
   空数组也带**——空数组就是「现在没人在等」，这正是最后一个审批被答完时窗口需要的信号。整份
   替换让帧幂等：重复或乱序到达都得到同一张表，客户端不必记住上一帧。

4. **不再有按观看的审批影子。** `MuxWatcher.pending` 删除；`frames.ts` 的 `pendingOf` /
   `approvalDiff` / `approvalRequests` / `approvalSettled` 删除；`mux.ts` 的
   `pushApprovalChanges` 删除，`state` 回调只推一帧 `status`。服务端仍从账本派生名单，只是不再
   为每条观看记「它看到哪儿」。

5. **窗口整份替换，并对齐卡片。** `state.ts` 的 `status` 分支整条换掉 `approvals`，新 `syncApprovals`
   做两件对账：新出现的建卡并标等待，从名单里消失的只摘掉等待标志。定案成了什么仍由随后那次关闭
   自己的执行事件说——grant 是恢复运行重发的执行，deny 是合成的结果。

6. **`isBusyPhase(phase)` 是唯一谓词。** 从 `@my-agent/domain` 导出，回答「有没有运行在飞」
   （`running` 或 `retrying`）。窗口的停止按钮、分支移动的拒绝、脚本对运行结束的等待都问它，不再
   各自拼 `running || retrying`。

## 后果

换来的：

- **一个词回答「它在干什么」。** 没有非法组合可表示，消费方不再各自拼状态；多一种阶段时编译器会
  指出每一处要动的地方。
- **最后一个审批答得掉。** 全量名单让「空」成为一条可发送的事实，窗口不必等下一次重载才发现
  卡片已经无人可答。
- **少一张按观看的影子表。** 服务端不必为每条连接记住「告诉过它哪些审批」，`status` 自己就是
  完整答案；帧也从两种审批消息回到一种状态消息。
- **客户端不做推导。** 没有账本的那一侧只负责替换与画卡，审批的派生仍只有一个家。

背上的：

- **状态帧变大。** 每次 `publishState` 都重复整份名单，包括每个调用的参数与摘要。审批一次至多
  几个、每个只是一次工具调用，这份重复换来了无状态；如果将来参数真的大到值得分层，应当新开一
  条显式设计，而不是悄悄退回差量。
- **阶段是派生字段。** 它不进账本，冷读只能给出粗粒度的两个值；需要更细的冷启动信息时，仍然要
  从账本重放，而不是往快照里再种一份缓存。
- **`approval_settled` 的「只说定案」职责并入 `status`。** 结果是执行事件说的这条不变，但读者
  不能再靠一条专用帧来判断「此刻还有没有人在等」——答案在状态里。

## 被取代的是什么

| 原结论 | 本次 |
|---|---|
| 0057 决定 1：`approval_request { requests }` / `approval_settled { toolCallIds }` 两个差量帧 | **取代**：审批成为 `status.pendingApprovals` 的全量字段，两个帧删除。 |
| `MuxWatcher.pending` 与 `frames.ts` 的 `approvalDiff` | **取代**：按观看的差量影子表与算法一起删除。 |
| `SessionSnapshot.running` / `.isRetrying`、`SessionRow.running` / `.pending` | **取代**：统一成 `SessionPhase`；`isBusyPhase` 收掉「在跑吗」这一问。 |
| 窗口「按审批分支逐帧维护名单」 | **取代**：`status` 到达时整份替换，`syncApprovals` 只对账卡片。 |

## 没有被取代的

- **结束重启与派生态**（[0005](0005-stateless-session-architecture.md) §5）：pending 仍是「运行已
  结束、result 还没落盘的调用」，不从内存持有。
- **0057 决定 2：整批端点。** `POST /api/sessions/{id}/approvals` 仍要求答案覆盖此刻全部待审批；
  本次没有改动上行。
- **0057 决定 3：`Agent.respondApprovals`。** 批入口与单项包装都不动。
- **0057 决定 4：一张卡片。** 窗口仍把整批画成一张卡，本次只是名单来源从差量变全量。
- **结果由执行事件说。** `approval_settled` 不携带裁决的理由仍然成立；`status` 只负责说「还有没有
  人在等」，不替结果作证。
- **答案不落盘。** 结果消息仍是它唯一的落点。

## 不可逆性与代价

- **改回去要动整条下行链**：`wire.ts` 的两个成员与 `status`、domain 的快照/行/投影、`frames.ts`、
  `mux.ts`、窗口的替换逻辑，以及十余个 smoke 的帧断言。这是一次跨模块的形状决定，不是一处修补。
- **没有上下文会让人困惑**：读 `status` 会问「为什么每次都要带一份可能很长的名单」，读
  `SessionPhase` 会问「为什么不用两个布尔」。答案是同一个：状态由服务端一次算清、整份交付，
  客户端只替换、不推导；差量与布尔组合都会把同一条规则复制到没有事实的那一侧。
- **是一次真实取舍**：用每次多传几个审批的字节，换掉按观看的影子表、两种审批帧与客户端记住上一帧
  的义务。0057 的整批意图保留，只是从「两个集合帧」升级为「一个状态字段」。

## 落地

- **domain**：`types.ts` 新增 `SessionPhase`，`SessionSnapshot` / `SnapshotInput` / `SessionRow` 换
  字段；`agent.ts` 的 `phaseOf`（私有）与 `isBusyPhase`（导出），`projectionOf` 先算名单再算阶段，
  `publishState` 的行增量只发 `{ id, phase }`、状态仍整份快照，`withLiveFields` 给冷行叠 `phase`；
  `sessionSnapshot` 与 `readSessionSnapshot` 走同一个映射；`wire.ts` 的 `status` 换字段、删两个审批帧；
  `session/session-manager.ts` 的 `buildSessionRow` 发 `phase`。
- **trigger**：`frames.ts` 的 `status()` 带 `phase` 与 `pendingApprovals`，删差量函数；`types.ts`
  的 `MuxWatcher` 去 `pending`；`mux.ts` 的 `writeBaseline` 不再换 pending 表，`state` 回调只推
  一帧。
- **web**：`state.ts` 新增 `syncApprovals`，`status` 分支整份替换，删两个审批分支；`main.ts` 的
  `runEnded` 读 phase；`rows.ts` 的 `isCompleteRow` 要求 `phase`；`render/sidebar.ts` 的 `busyOf`
  读 phase。
- **验证**：`tsc -p tsconfig.json`、`tsc -p packages/web/tsconfig.json`、`check-tokens`、
  `check-layering` 全过；`smoke-approval`、`smoke-approval-endpoint`、`smoke-approval-recovery`、
  `smoke-mux`、`smoke-mux-client`、`smoke-mux-live`、`smoke-subscribe`、`smoke-stream`、
  `smoke-session`、`smoke-sessions`、`smoke-replay`、`smoke-sidebar`、`smoke-tools` 全绿
  （本机 Node v22.14 下 `smoke-approval` 的 restart 子进程需要
  `NODE_OPTIONS=--experimental-strip-types`）。
- **两处与本次无关的既有失败**：`smoke-projection` 的
  「`a new root is named from the message it started with`」（标题跟随快照 `title` 与测试期望活跃
  分支标题的分歧，本次未碰标题逻辑）；`smoke-api` 的 fork 行 `parentId` 断言（`SessionRow` 自
  更早的决定起就没有 `parentId`，fork 也不记出身）。两者都未在本次修复。
