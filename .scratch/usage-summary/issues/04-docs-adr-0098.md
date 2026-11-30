# 04 文档：架构两段改写与 ADR-0098

Type: task
Status: done
Blocked by: 无（与 01 并行）

## 目标（一句话）

把「视图带明细数组、domain 求和」的叙述换成「infra 重放时折成 `UsageSummary`、domain 只补两个上下文值」，
并新落一份 ADR-0098 记下这个决定与它的不可逆性。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/usage-summary/spec.md` —— 「现在的形状」「目标形状」（口径与两段代码）、步骤 10、末尾「可选变体」。
- `docs/architecture.md`
  - 会话视图那句（「整份文件的 `usageRecords`」）：约 `:333`（长段里的一个分句）。
  - 「**用量是按文件记的账，不是按分支。**」整段：约 `:356`。
- `docs/adr/README.md`：表格尾行是 0097（`:121`）；「写法」一节的四条要求（`:123-127`）。
- 新 ADR 的范本（同类收敛，写法照着来）：`docs/adr/0097-message-carries-its-entry-id.md`。
- `docs/adr/0035-ledger-sinks-below-port.md` 头部：`取代者：` 段落 `:11-13`（追加注记的位置与写法）。
- 事实来源（**读代码确认，不要凭 spec 转述**）：`packages/domain/src/agent/types.ts` 的 `UsageSummary` /
  `UsageTotals` / `SessionLedgerView` / `Session`，`packages/infra/src/agent-repository.ts` 的 `projectView`，
  `packages/domain/src/agent/agent.ts` 的 `sessionUsage` / `addUsage` / `branchContextTokens`。

## 改动（逐条）

1. `docs/architecture.md`
   - `:333` 那个分句：「整份文件的 `usageRecords`」→「整份文件的用量汇总 `usage`」（视图字段名是 `usage`）。
   - `:356` 整段重写：总数由 **infra 在重放时折成 `UsageSummary`**（`projectView` 扫整份文件、文件序，
     `addUsageSummary` 逐个折），domain 只补 `contextTokens` / `contextWindow`；写明口径：
     `prompt = input + cacheWrite + cacheRead`、`uncachedInput = input + cacheWrite`、
     `totalTokens = uncachedInput + cacheRead + output`、`cacheHitRate = cacheRead / (uncachedInput + cacheRead)`；
     写明 `cacheWrite` 折进未缓存输入、`cost` 不汇总（模型行没有价格，且没有读者）、上下文占用仍取活跃分支最后
     一条带 usage 的 assistant 消息。保留原段里「被切走的分支 / 压缩之前 / 压缩摘要那次调用 / `usage` 行都算」
     与「窗口在 `turn_end` 上增量折、由 `status` 帧对齐」这两个事实——措辞按新形状重述。
2. 新建 `docs/adr/0098-usage-folds-into-a-summary.md`（**动笔前先 `ls docs/adr/` 确认 0098 没被并发占用**；
   若被占用，停下来报给 lead，不要顺延号码自作主张）。正文用中文，四件必备：
   - **背景**：数组只被求和一次（唯一消费者是 `sessionUsage`），却要每份视图携带、每处追加自己 push；
     0035 的视图形状里它作为「usage 事实清单」存在。
   - **决定**：五个值 + 闭合口径（把 spec 的四行公式抄进来）+ `contextTokens` / `contextWindow` 留在
     `UsageTotals`（前者是分支相对的当前占用、后者是模型设置，都不是「整份文件的花费」）。
   - **后果**：线协议 `SessionSnapshot.usage` 的字段换了（删 `input` / `cacheWrite` / `cost`，加
     `uncachedInput` / `totalTokens` / `cacheHitRate`）；状态行 tooltip 少了「written」一行；`cost` 不再汇总；
     `usage` 行仍支持（本构建没有写入方，读者与端口契约还在）；infra 多知道一件「怎么折」的事，domain 少二十来行
     机械代码。
   - **不可逆性与代价**：旧客户端读不到 `input` / `cacheWrite`；要恢复明细数组得同时改端口契约、投影、袋、
     `fillSession` / `adoptView` / `adoptAppend` / `appendUsage` 与压缩的内存分支。
   - 若写「可选变体：保留 cacheWrite」，只在「不可逆性与代价」里点一句它能怎么回来（spec 文末给了两处加减），
     不要把没做的方案写成决定。
3. `docs/adr/README.md`：表格末尾加一行 0098，`已接受，已落地（日期；`npm run check` 与 smoke 的实际结果）`，
   并写清它部分取代 0035 的哪半（视图形状的「`usageRecords` 清单」半；账本下沉、施加半一个家、视图整体替换不变）。
4. `docs/adr/0035-ledger-sinks-below-port.md`：在头部 `取代者：` 段落追加一条注记指向 0098（**与 0097 在 0035 里
   的既有注记同一写法**：日期 + 被取代的是哪半 + 哪半不变）。
5. `CONTEXT.md` / `AGENTS.md`：grep 一下 `usageRecords`——当前没有（若有，改掉）。

## 不要做

- 不改任何 `packages/**` / `scripts/**` 代码（票 01 / 02 / 03 的地盘）。文档里引用代码时按票 01 落地后的形状写。
- 不新开 ADR 号、不改其它 ADR 的既有决定。
- 不把 0098 写成「实施记录」：它记决定与后果，不记每一步改了哪个文件。

## 验收

```bash
node scripts/check-layering.ts     # 文档不参与，但确认没被顺手改坏
```

- 人工核对（本票没有可跑的测试）：新 ADR 四件齐、口径四行公式与 spec 一致、`docs/adr/README.md` 的链接能点开、
  0035 的注记指明了「哪半被取代 / 哪半不变」。
- grep 确认全仓文档里不再有「整份文件的 `usageRecords`」这种旧说法（`docs/adr/0035` 的历史叙述与 0098 里引用旧
  形状除外——那是在记历史）。
- 收尾：`Status: done`，`## 结果` 记改了哪几段、ADR 号确认结果、命令与 exit code、偏差。

## 结果

- `docs/architecture.md`：`:333` 分句「整份文件的 `usageRecords`」→「整份文件的用量汇总 `usage`」；
  「用量是按文件记的账，不是按分支」整段重写——总数由 infra 的 `projectView` 在重放时按整份文件、文件序
  经 `addUsageSummary` 折成 `UsageSummary`，domain 的 `sessionUsage` 只补 `contextTokens` /
  `contextWindow`；写入四行口径公式，写明 `cacheWrite` 折进未缓存输入、`cost` 不汇总、`contextTokens`
  仍取活跃分支最后一条带 usage 的 assistant 消息；保留「被切走的分支 / 压缩之前 / 压缩摘要那次调用 /
  `usage` 行都算」与窗口 `turn_end` 增量折、`status` 帧对齐。
- 新建 `docs/adr/0098-usage-folds-into-a-summary.md`：背景（数组只被 `sessionUsage` 求和一次，却要每份
  视图携带、每处追加自己 push）、决定（五个值 + 闭合公式 + `contextTokens` / `contextWindow` 留在
  `UsageTotals` + infra 按整份文件折）、后果（线协议换字段、tooltip 少 `written`、`cost` 不汇总、
  `usage` 行仍支持、domain 少二十来行机械代码）、不可逆性与代价（旧客户端读不到 `input` / `cacheWrite`；
  恢复明细数组要同时改六处；一行点可选变体怎么回来）。
- `docs/adr/README.md`：表格末尾加 0098 一行，状态「已接受，已落地（本票只跑 check-layering exit 0，
  其余归同日票 05 全量验收）」，写明部分取代 0035 的「`usageRecords` 清单」半。
- `docs/adr/0035-ledger-sinks-below-port.md`：头部「取代者：」段之后追加 2026-11-30 注记（与 0097 的注记
  同一写法）——用量形状由 0098 取代，账本下沉 / 施加半一个家 / 视图整体替换不变。
- `CONTEXT.md` / `AGENTS.md`：grep `usageRecords` 无命中，未改。

ADR 号码确认：`docs/adr/` 只有 0090–0097，无 0098；按票面用 0098，未顺延。

跑过的命令：

- `node scripts/check-layering.ts` → `layering ok：依赖方向与成员禁令无违例`，exit 0。
- `git merge integration/usage-summary` → `Already up to date.`，exit 0。

偏差：动笔时票 01 的代码尚未进入本工作树（`integration/usage-summary` 仍停在 spec 提交 0486048，各票分支
同点），所以文档形状按 spec「目标形状」写，未声称验证过代码行为；`npm run check` 与 smoke 按约定留给同日
票 05 全量验收，ADR 与 README 也只写实际跑过的 check-layering。未改任何 `packages/**` / `scripts/**`。
