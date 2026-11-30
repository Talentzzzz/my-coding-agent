# 0098：用量在视图里折成一份汇总，不再携带明细数组

日期：2026-11-30 · 状态：已接受，已落地（同日；本票只跑 `node scripts/check-layering.ts` exit 0，
`npm run check` 与 smoke 的结论归同日票 05 的全量验收）

取代：[0035](0035-ledger-sinks-below-port.md) 里会话视图的「`usageRecords` 明细清单」那半——视图与袋
不再带 `Usage[]`，改带一份由 infra 在重放时折好的 `UsageSummary`。0035 的其余裁定（账本下沉 infra、
施加半只有一个家、记录动词返回视图、视图整体替换袋）不变；「usage 记账按整份文件、不按分支」的口径
原样保留。

## 背景

0035 把账本投影成会话视图时，`usageRecords` 是作为「整份文件的 usage 事实清单」进视图的：`projectView`
遍历整份文件，把每条 `jsonUsage`（assistant 消息身上的 `usage`、`compaction` 行、`usage` 行三处来源）
收进一个
`Usage[]`；`Session.usageRecords` 跟着视图走——`fillSession` / `adoptView` 整体替换，`adoptAppend` 在
追加 assistant 消息时自己 push 一份，`appendUsage` push 非消息行的一份，不落盘会话的压缩在
`ContextManager` 里也 push 一份。

这个数组只有一个消费者：`agent.ts` 的 `sessionUsage(session, contextWindow)`。它把数组求和成一份
`UsageTotals`，再从活跃分支最后一条 assistant 消息取 `contextTokens`。也就是说，每份视图都要携带一份
明细、每个追加点都要记得 push，换来的只是二十来行一次性求和——而真正发给窗口的只有那五个数。

## 决定

1. **视图与袋带 `UsageSummary`。** `SessionLedgerView.usage: UsageSummary`、`Session.usage: UsageSummary`，
   五个值：`totalTokens` / `cacheHitRate`（没有 prompt token 时缺席）/ `uncachedInput` / `cacheRead` /
   `output`。明细数组 `usageRecords` 从视图与袋一起退场。
2. **口径闭合，`cacheWrite` 折进未缓存输入。** 公式：

   ```
   prompt       = input + cacheWrite + cacheRead
   uncached     = input + cacheWrite          // 「未缓存输入」含写缓存的那部分
   totalTokens  = uncached + cacheRead + output
   cacheHitRate = cacheRead / (uncached + cacheRead)
   ```

   `totalTokens` 恰好是另外三个分量之和，命中率的分母也完整；代价是「写入缓存」不再单独可见。命中率
   存 0–1 的原始比值，格式化留在 `statusbar`。
3. **`cost` 不进汇总。** 模型行没有价格，它恒为 0，且没有读者；`Usage` 上的 `cost` / `cacheWrite`
   仍是消息按 provider 原样存的事实，只是不再汇总。
4. **`contextTokens` / `contextWindow` 留在 `UsageTotals`。** 前者是分支相对的当前占用、后者是模型
   设置，都不是「整份文件的花费」；domain 的 `sessionUsage` 在汇总上补这两个值，`branchContextTokens`
   仍从活跃分支最后一条带 usage 的 assistant 消息取。
5. **折在 infra、按整份文件。** `projectView` 在重放时扫整份文件、文件序，`addUsageSummary` 逐个折；
   被切走的分支、压缩之前、压缩摘要那次调用、`usage` 行都算。domain 不再遍历；`usage` 行仍支持
   （本构建没有写入方，读者与端口契约还在）。

## 被取代的是什么

- **0035 的视图形状里「usage 事实清单」那一半。** `SessionLedgerView.usageRecords: Usage[]` 与
  `Session.usageRecords` 一起退场，视图与袋改带一份 `usage: UsageSummary`——它不再是「每条 usage 的
  事实」，而是「整份文件折好的一笔」。
- **`sessionUsage` 的求和遍历。** `agent.ts` 里那个把 `usageRecords` 逐项求和、再从活跃分支最后一条
  assistant 消息补 `contextTokens` 的函数不再遍历明细：折算在 infra 的 `projectView` 重放时完成，
  domain 只在汇总上补 `contextTokens` / `contextWindow` 两个上下文值。
- **状态行的本地求和函数。** 窗口不再从明细数组自己求和，`usage` 字段直接可读；它在 `turn_end` 上
  增量折 assistant 消息、由 `status` 帧对齐的行为不变，变的是数字的来源（线上字段见「后果」）。

## 没有被取代的

- **账本下沉存储（0035 决定 1 / 2）。** 视图仍是重放的产物，记录动词仍返回重投影后的视图，infra 仍是
  唯一碰文件的一侧。
- **施加半只有一个家（0035 决定 3）。** 投影、截短 / 清空、压缩切口的施加仍全在 infra 的
  `projectView` 与记录动词里，domain 没有第二份投影。
- **视图整体替换袋（0035 决定 4、0013）。** `fillSession` / `adoptView` 仍整体替换，袋仍是每次操作
  现开的重放。
- **「usage 记账按整份文件、不按分支」的口径。** 被切走的分支、压缩之前、摘要那次调用与 `usage` 行
  都算——折成汇总时一个不漏。
- **盘上 `.jsonl` 的行格式与版本号。** `usageRecords` 是重放的产物，不是存下来的东西；`usage` 行种类、
  消息行上的 `usage` 原样保留，旧会话照常打开、重放时重新折一遍。
- **消息级 `Usage` 的字段。** `cost` / `cacheWrite` / `cacheWrite1h` / `reasoning` 仍按 provider 原样
  存，只是不再进汇总；`addUsageSummary` 读的就是它们。
- **`SessionRow` 仍然不带 token。** 侧栏行一个用量字段都没有，这次也没有加。
- **压缩触发仍用字符估算、不看 usage。** `shouldCompact` 的触发线与预算与 `UsageSummary` 无关。

## 后果

- **线协议换字段。** `SessionSnapshot.usage` 删掉 `input` / `cacheWrite` / `cost`，加上 `uncachedInput` /
  `totalTokens` / `cacheHitRate`（`output` / `contextTokens` / `contextWindow` 保留）；同一构建的客户端与
  服务端一起换。
- **状态行 tooltip 少一行。** 「written」那一行随 `cacheWrite` 退出汇总而消失；context 百分比、token
  总数、命中率不动。
- **命中率与总数可直接读。** 窗口不再自己求和，读字段即可；它在 `turn_end` 上增量折 assistant 消息、
  由 `status` 帧对齐的行为不变。
- **infra 多知道一件「怎么折」的事，domain 少二十来行机械代码**：每个追加点不再各自 push，折算只有
  一个家。
- **`usage` 行仍支持**：读者与端口契约照旧；删行种类要换版本号并删旧会话，这次不做。

## 不可逆性与代价

- **线上字段删了就回不去**：旧客户端读不到 `input` / `cacheWrite`；要恢复明细数组，得同时改端口契约、
  投影（`projectView`）、袋、`fillSession` / `adoptView` / `adoptAppend` / `appendUsage` 与压缩的内存
  分支——每一处都是这次删掉的东西。
- **分项不再与 provider 的原始报告逐项对应**：`input` 与 `cacheWrite` 合并成一个 `uncachedInput`，
  想知道「其中多少是写缓存」的读者没有字段可读。真要它回来，按 spec 文末的可选变体加第 6 个字段
  `cacheWrite`、把 `uncachedInput` 的语义改回 provider 的 `input`、命中率分母改回三项——两处加减，
  不必推翻汇总本身。
- **盘上格式不动**：`usageRecords` 是重放的产物，不是存下来的东西；旧会话照常打开，重放时重新折一遍。
