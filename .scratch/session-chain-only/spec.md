# 计划：`Session` 只持叶子链，`Context` 持投影

Status: ready-for-agent

## 这一版要解决的问题

`Session`（袋）现在持有**整份 `.jsonl` 的全部行**，每次读视图现算投影。所有者要的是更窄的一条：
**袋只持叶子（leaf）那条链上的行**——它是「这段对话」，不是「这个文件」；文件里被放弃了的分支仍然
在盘上，谁要问树就问端口。

一句话形状：

```
Session {
  …身份 / settings…
  entries: SessionEntry[]   // 根 → 叶子那条链，含链上的状态行；不是全量 jsonl
  leafId: string | null     // = 链尾（null 即空链）；保留是因为读者多，但它是推导量
  usage: UsageSummary       // 整份文件、文件序的用量汇总（唯一一只非链字段，链上折不出来）
}
```

`Context.messages` 仍然是「某一刻的投影」，由 `prepareRequest` 每个请求开头重取一次、上下文阶梯之后
再指向阶梯交回的那一份。循环的接口（`Context`）一行不改。

> 2026-12-02 注记：上面这一句已被 [`context-as-window`](../context-as-window/spec.md) 取代（ADR-0107）
> ——运行中的窗口就是事实，只在运行开头折一次，之后就地改；`prepareRequest` 不再重取，`Context` 的
> 形状（`messages` / `system` / `tools`）仍不变。

## 起点：工作区现在的状态（执行前先确认）

- 工作区 = **「袋持全部行」那一版**（从 `stash@{1}` 恢复，未提交）：`Session.entries` 是全量行，
  `sessionViewOf(entries, leafId)` 走 `chainOf`，端口说行的语言（`load` / `readEntries` /
  `appendEntry` / `createSessionPair`）。
- 文档编号有一半是临时的：行回 domain 那篇 ADR 文件已改名为
  `docs/adr/0106-session-entries-back-into-domain.md`，但**正文仍写着 0105**；`docs/adr/0105-record-verbs-return-receipts.md`
  （记录动词交回收据那一刀）还在，且 README 索引行标签还是 `[0105]`。
- 备份：`stash@{0}` = 收据那一版（已失败的方向），`stash@{1}` = 本计划起点。

就这么起步，不要重做已完成的部分。

## 决定（照做，别再讨论）

1. **袋只持链。** `fillSession` 读全量行 → `recordedLeafOf(全量)` 定位叶子 → `chainOf(...)` 取链 →
   袋只收链 + `leafId`（= 链尾）+ `usage`。
2. **`usage` 上袋。** 它是全文件事实（被放弃分支上烧的 token 也是钱），链上折不出来，而每个快照都要。
   这是**唯一**允许留在袋上的非链事实；要写进注释与 ADR 的「不得重开」，别让它变成第二只、第三只。
3. **`sessionViewOf` 不再走树。** 签名从 `(entries, leafId)` 变成 `(chain, usage)`：直接沿链施加切口 /
   截短 / 清空，`indexSessionEntries` / `chainOf` 从热路径消失（纯函数仍保留，树操作要用）。
4. **`branched` 归端口收据。** 链上算不出「叶子在文件里已有孩子」，而这个判据本来就要在闸内重读索引
   才有意义。`SessionEntryReceipt` 加 `branched: boolean`，`appendMessage` 用它填 `SessionAppendResult`
   （`branched` 仍在追加收据上，形状不变）。
5. **树/历史/fork 走 `readEntries`。** `branch` / `getBranchTip` / `getBranchGraph` /
   `getHistoryPage` / `forkFrom` 全部改成「`readEntries` → domain 的纯函数」，不再读袋。
6. **分支图按叶子缓存一份。** 快照是**每个事件**都要出的，每帧读一次盘不可接受。做法：袋上放一只
   `graphCache?: { leafId: string | null; graph: BranchGraph }`，`getBranchGraph` 命中即 O(1)，未命中
   （`adoptEntry` / `branch` / `resetLeaf` 之后）读一次盘重建。
7. **`leafId` 保留但注明是推导量**：`leafId === (entries.at(-1)?.id ?? null)`。不动它的读者（快照、
   `appendMessage` 的 `parentId`、恢复遍），只在文档里写明并加一条不变量断言。

## 不做

- 不动盘上格式、版本、wire 帧、客户端。
- 不动 `Message.id`（行地址骑在消息上）、`UsageSummary`、一条消息一个时间戳这三条既有形状。
- 不新增端口动词（`appendEntry` 的收据加 `branched` 是唯一改动）。
- 不给袋加别的派生字段（`messages` / `firstUserText` / `lastStamp` / `loadedInstructions` /
  `checkpointRowId` 一概不进袋，仍然由 `sessionViewOf` 现算）。
- 不动 `session/apply.ts` 那一族（不存在于本形状；本形状的施加在 `session/ledger.ts`）。

## 步骤

### 01 端口收据加 `branched`

- `packages/domain/src/agent/agent-repository.ts`：`SessionEntryReceipt` 加 `branched: boolean`，注释
  说明判据是「父行在文件里已有孩子（含 leaf 行）」、为什么归端口。
- `packages/infra/src/agent-repository.ts`：`appendEntry` 在闸内按索引算 `branched`（`childCounts` 已
  有）；其余种类（状态行）同样按父行孩子数回答。
- `session-manager.ts`：`appendMessage` 删掉袋内 `indexSessionEntries(...).childCounts` 那行，改用收据。
- 验收：`smoke-ledger-view` / `smoke-sessions` 里 `branched` 相关断言原样通过（含「追加到已有孩子的
  叶子会报分叉」那条）。

### 02 抽出 `usageOf(rows)`

- `packages/domain/src/agent/session/ledger.ts`：把 `sessionViewOf` 里「整份文件、文件序折 usage」的
  循环抽成 `export function usageOf(entries: readonly SessionEntry[]): UsageSummary`（用
  `entryUsageOf` + `addUsageSummary`，一个字节不改语义）。
- `sessionViewOf` 改成收 `usage` 参数，不再自己折。
- 验收：`smoke-ledger-view` 的 usage 断言全绿。

### 03 `fillSession` 只收链

- `session-manager.ts` 的 `fillSession`：
  ```
  const { record, entries: allRows } = repo.load(absPath);
  const leafId = recordedLeafOf(allRows);
  const chain = chainOf(indexSessionEntries(allRows), leafId);
  bag = { …, entries: chain, leafId, usage: usageOf(allRows) };
  ```
  注释写清：`allRows` 只在这一次重放里活一瞬，不落袋。
- `newSession` / `createSession` / `inMemorySession`：`entries: []`、`leafId: null`、`usage: EMPTY_USAGE_SUMMARY`
  （与 `sessionViewOf` 的初值一致）。
- `packages/domain/src/agent/types.ts`：`Session` 的文档整段改写（「链，不是文件；`usage` 是唯一例外」），
  加 `usage` 字段。
- 验收：新建会话、打开旧会话、`persist: false` 会话三条路径的现有 smoke 全绿。

### 04 `sessionViewOf` 去掉树

- `ledger.ts`：`sessionViewOf(chain, usage)` —— `projectedEntries(chain)` 直接施加，删 `indexSessionEntries` /
  `chainOf` 调用；`lastStamp` 改成「**链上**消息的最大时间」（口径变化写进注释：它只是 `nextStamp` 的
  下限，链上的最大值已经够用，因为所有时间戳都 ≤ 现在）。
- `session-manager.ts` 的 `viewOf` 跟着改签名。
- 验收：`smoke-ledger-view` 全部断言（截短 / 清空 / 切口 / 指示 / 用量的逐字段一致）通过。

### 05 树操作改走 `readEntries`

- `session-manager.ts`：
  - `branch(session, entryId, descend)`：`readEntries` → `indexSessionEntries` → `subtreeTipOf`（descend）→
    `chainOf` → 位置真的变了就 `appendEntry` 一条 `leaf` 行（父 = 当前链尾），然后**把袋的链换成新链**
    （`session.entries.length = 0; push(...chain); leafId = tip; graphCache = undefined`）。
  - `resetLeaf`：同上，目标 null（链为空）时也写一条 `leaf` 行。
  - `getBranchTip`：`readEntries` → `subtreeTipOf`。
  - `getBranchGraph`：命中 `graphCache` 就用，否则 `readEntries` → `branchGraphOf` → 写缓存。
  - `getHistoryPage`：`readEntries` → `sessionHistoryPageOf`。
  - `forkFrom`：已经用 `readEntries`，只把 `chainOf` 的调用点对齐新形状即可。
- 未知 id 的报错口径不变（`Entry <id> not found`；`forkFrom` 的回落也原样保留——它是 ADR 里
  「尚未决定」的那一条，别顺手统一）。
- 验收：`smoke-branch`、`smoke-ledger-view`（移叶 / fork / 历史分页 / 分支图各段）、`smoke-sessions` 全绿。

### 06 不变量与 smoke

- 在 `session-manager.ts` 的 `adoptEntry` 后加一条**测试可见**的不变量断言（或交给 smoke）：
  `leafId === (entries.at(-1)?.id ?? null)`。
- `scripts/smoke-ledger-view.ts`：
  - 把「`viewOf(袋)` 与 `viewOf(重放袋)` 逐字段比较」改成「袋的链 == 文件里叶子的链」+「`usage` 相等」；
  - 新增一条：**袋里不持有非链行**（造一个分叉，断言另一支的行不在袋里）；
  - 新增一条：移叶到另一支之后，袋的链跟着换、`graphCache` 重建后与 `branchGraphOf(readEntries)` 相等。
- 验收：`npm run check` 四步 + 九条 smoke 全绿。

### 07 文档与 ADR

- `docs/adr/0106-session-entries-back-into-domain.md`：
  - 标题编号改 `0106`、日期 `2026-12-02`、编号说明改写；
  - 「决定 3（袋回到行）」改成「袋回到**叶子链**」：写清 `usage` 是唯一非链字段、`branched` 归端口收据、
    树与历史读 `readEntries`、分支图按叶子缓存；
  - 「不得重开」加一条：袋不持全量行、不再长第二只非链字段；
  - 「验证」改成实际跑过的结果。
- `docs/adr/0105-record-verbs-return-receipts.md`：状态改「已撤回（2026-12-02，被 0106 取代）」，
  顶部一行说明撤回原因（README 索引同步）。
- `docs/adr/README.md`：`[0105]` 行改成「已撤回」并指向 0106；`[0106]` 行改标签与摘要。
- `CONTEXT.md` / `docs/architecture.md`：把「袋 = 全部行」的措辞改成「袋 = 叶子链 + 整份文件的 usage」，
  端口表补 `branched` 在收据上。
- 全仓 grep `0105` 与「全量」「整份账本」等措辞，确认没有第二处仍在说袋持全量行。

### 08 收尾

- `npm run check`（四步）与九条 smoke 各跑一次，结果写进 ADR 的「验证」。
- 提交前 `git diff --stat` 自查：不接受「盘上格式 / wire / web」出现改动。

## 验证清单（都不需要供应商密钥）

```bash
npm run check
node scripts/smoke-ledger-view.ts
node scripts/smoke-tools.ts
node scripts/smoke-session.ts
node scripts/smoke-sessions.ts
node scripts/smoke-branch.ts
node scripts/smoke-approval.ts
node scripts/smoke-resume.ts
node scripts/smoke-replay.ts
node scripts/smoke-instructions-nested.ts
```

## 风险与已知取舍

- **每次 `open` 仍是 O(文件)**（要找到叶子才知道取哪条链）；省下的是**读之后**的每次投影与内存。
- **移叶 / 历史 / fork / 分支图各付一次全文件读**——都是冷路径；分支图靠 `graphCache` 摊销。
- **`lastStamp` 的口径从「全文件」变成「链上」**：只影响 `nextStamp` 的下限，且所有时间戳 ≤ 现在，
  没有行为变化；但要在注释里写清，免得下一个人以为是 bug。
- **`generateId` 只对链上的 id 去重**：撞到链外 id 由端口在闸内改发（收据为准），行为不变，注释说明。
- **`usage` 上袋是一个例外**：如果哪天有人想再塞一只派生字段，先读 ADR 的「不得重开」。
