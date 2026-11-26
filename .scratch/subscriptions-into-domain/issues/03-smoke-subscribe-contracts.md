# 03 - smoke-subscribe：把 baseline-first 的七条契约钉在帧面上

Type: task
Status: ready-for-agent
Blocked-by: 02

## 背景与指针

- Spec：`Z:/my-coding-agent/.scratch/subscriptions-into-domain/spec.md` 的 **Testing Decisions**
  全部，以及 User Stories 11、12、13、14、15。
- 前置：票 01（会话订阅 owner-first + baseline-first）与票 02（全局首部 + 连接只剩 socket）
  已完成。
- 唯一 seam：`scripts/smoke-subscribe.ts`。它已经自建 `Agent` + `MuxServer`、假 `SocketLike`、
  直接驱动 `muxServer.handle(connection, frame)`，并断言客户端收到的帧。**不新开测试面。**
- 装置入口：`openRig()` / `View` / `Rig`（文件 L77-190）。断言区只碰 `View` 的
  `frames` / `sequence` / `open` / `cancel` / `closeConnection` / `frameCount`。

## 原则

- 只断言「客户端收到哪些帧、按什么顺序、断线后还收不收」。**不读编排层的私有表、不断言实现里的
  键名。**
- 唯一的白盒例外是「没有泄漏」这类否定断言；若现有 `internalsOf` 已提供入口可以复用，否则不加
  新探针（`scripts/agent-internals.ts` 今天只有 `hasLiveHalf` 等，没有订阅表）。
- 既有断言**一条都不删**。新增断言只允许改 `openRig` 的装配（若必须），不改已有断言的含义。

## 装置的小改动

- `View` 增加 `connectionCount(): number`，返回 `muxServer.size`（测试读它，生产中无用；
  `MuxServer.size` 已是公开 getter）。若需要断言「归零」，用一个只连一条连接的独立 rig
  或在收尾前关闭全部 View；不要为了这条断言改生产代码。

## 新增/强化的断言（逐条）

### 1. 冷会话 open：第一帧是 baseline，之前的事件/状态排在其后、顺序不丢

现有 L237-254 已覆盖大部分。补一条**状态**：冷读期间触发的 `status` 帧（例如一次 prompt 让
会话进入 running）也必须排在 baseline 之后；断言 `frames(coldId)` 中第一个 `baseline` 的索引
小于任何 `status` 帧的索引，且 `baseline` 恰好一份。

### 2. 同一 open 两次：只多一份 baseline，不出现重复事件流

现有 L256-277 已覆盖「多一份 baseline、无 error/end、原流仍可用」。补：

- 第二次 `open` 之后、下一次变更之前，`baseline` 计数只比之前多 1；等够时间后不再增长。
- 两次 open 之间发一条 prompt：它产生的某个 `entry` 帧（按 `entryId` 认）在该流上**恰好出现一次**，
  不因第二次 open 而重复。用 `frames(coldId)` 里 `item.type === "entry"` 且 `entryId` 相同的
  帧数来断言。
- 若第二次 open 时冷读仍在途（可在 `open` 后立刻再 `open` 一次），不得出现第二份 baseline；
  等冷读落地后仍只有一份。这条与第 1 条共用一次冷会话即可。

### 3. cancel 之后该流静默；再 open 得到新 baseline；旧订阅的迟到交付不写进新流

新增一段：

1. 生一个冷会话（`born` 已等活半散场），`view.open(id)`，**同一拍** `view.cancel(id)`。
2. `await settle()`；断言该 streamId 上**零帧**（在途冷读被 `cancelled` 作废，baseline 不得写）。
3. `view.open(id)`；断言恰好一份 `baseline`，且没有来自旧订阅的重复 baseline。
4. 再发一条 prompt，断言新流照常收到事件（旧订阅没有把事件流带回来，也没有重复的监听者）。

### 4. 断线（forget）：该连接上的全部订阅被撤销，`MuxServer.size` 下降

现有 L409-420 已覆盖「断线之后不再造帧」。补：

- 断线前记 `viewD.connectionCount()`；`viewD.closeConnection()` 后断言 `connectionCount()`
  恰好少 1。
- 若装置允许，用一条只持有该连接的独立 rig 断言 `connectionCount() === 0`；否则在收尾处
  （`rig.close()` 之前关闭所有 View）断言归零。不要为它改生产代码。
- 断线后触发会话变化（prompt / 删除），`frameCount()` 不再增长（现有断言保留）。

### 5. 全局：`begin` 的 overview 先于任何行增量帧；断线后行变化不再产生帧

- 开场断言（现有 L205-209）保留：第一帧心跳、第二帧 `sessions`。
- 新增：在 `view.sequence()` 里，`sessions` 帧的索引小于任何 `session_row` 帧的索引。
- 新增：断线之后 `born("断线之后的另一条会话")`（它会 `refreshRow`），`await settle()`，
  断言 `viewD.frameCount()` 不变——全局订阅也随 `unsubscribeAll` 撤销。

### 6. 删除会话：先 `end` 后 `session_gone`（现有断言保留）

L316-331 不动。

### 7. 审批整批与 `failure` 帧行为不变（现有断言保留）

L352-407 不动。若本票的改动让 `status` 帧在 baseline 前被扣住，审批断言仍应原样通过；
若需要等待时机，只能加 `until`，不能改断言含义。

## 验证

```powershell
$env:NODE_OPTIONS="--experimental-strip-types"
node scripts/smoke-subscribe.ts
npm.cmd run check
```

回归（原样跑绿）：`smoke-mux.ts` / `smoke-stream.ts` / `smoke-approval.ts` /
`smoke-backpressure.ts`。

## 验收

1. 七条契约都有帧面断言；没有一条读编排层私有表或断言实现键名。
2. 既有断言一条不少。
3. `smoke-subscribe` 与 `npm run check` 全绿。

## 完成后

在文件底部追加 `## Answer`（新增了哪些断言、验证结果、发现并修掉的问题），`Status:` 改
`resolved`，向合并者报告。
