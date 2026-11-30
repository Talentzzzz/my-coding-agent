# 06 code-review 修复：共本体、ADR 两节、命名与夹具

Type: task
Status: done
Blocked by: 无（前沿只有这一张；基于 `integration/usage-summary` 的 `fd28eb4`）

## 目标（一句话）

把 code-review Standards 轴的三条硬违规与一条气味修掉，其余被判定为「不改」的逐条写下理由；`npm run check` 与
十条 smoke 的结论必须与合入前同色（唯一红是 `smoke-projection` 的票前既有那条）。

## 改动（逐条）

1. **`packages/infra/src/agent-repository.ts`（`projectView`，约 `:665-674`）**：`let usage = EMPTY_USAGE_SUMMARY;`
   共用常量本体，违反同 diff 在 `types.ts:122` 写下的「初始化一律用 `{ ...EMPTY_USAGE_SUMMARY }`，不共本体」
   （spec「容易踩的点」3 也是这么说的）。改成
   ```ts
   let usageSummary: UsageSummary = { ...EMPTY_USAGE_SUMMARY };
   for (const json of jsons) {
   	const usage = jsonUsage(json);
   	if (usage) usageSummary = addUsageSummary(usageSummary, usage);
   	…
   }
   ```
   返回对象里写 `usage: usageSummary`。这同时解决命名：`usage` 回到类型名小写（`Usage`），汇总累加器叫
   `usageSummary`（`UsageSummary`）。需要从 `@my-agent/domain` 的类型导入里加 `UsageSummary`。
   **不要**改 `jsonUsage` 本身与写侧。
2. **`docs/adr/0098-usage-folds-into-a-summary.md`**：`docs/adr/README.md` 的「写法」要求「为什么改主意」的 ADR
   再加两节，现在缺。补两节（放在「决定」之后、「后果」之前，或按该篇现有结构就近放）：
   - **被取代的是什么**：逐条对照 0035 的视图形状那一半——`SessionLedgerView.usageRecords: Usage[]` 与
     `Session.usageRecords` 的「usage 事实清单」被 `usage: UsageSummary` 取代；`sessionUsage` 的求和遍历被
     「infra 重放时折好 + domain 补两个上下文值」取代；状态行的本地求和函数被「读字段」取代。
   - **没有被取代的**：账本下沉 infra、施加半只有一个家、视图整体替换袋、盘上 `.jsonl` 行格式与版本号、
     `Usage`（消息级）的 `cost` / `cacheWrite` / `cacheWrite1h` / `reasoning`、`usage` 行种类、`SessionRow`
     不带 token、压缩触发用字符估算不看 usage。明确读者不必跟着重开这些。
   措辞与同仓 ADR（0095 / 0096 / 0097）一致，中文、tab 缩进不改其它段落。
3. **四份零值 wire 夹具改共用常量**（避免下一轮又四处齐改）：`scripts/smoke-backpressure.ts:113` 的 `ZERO_USAGE`、
   `scripts/smoke-mux-client.ts:126`、`scripts/smoke-replay.ts:18-25` 的 `USAGE`、`scripts/smoke-projection.ts:307`，
   都改成 `{ ...EMPTY_USAGE, contextWindow: <各自原值> }`（`smoke-backpressure` 与 `smoke-projection` 的
   `contextWindow` 是 0 / 100，`smoke-mux-client` 是 1000，`smoke-replay` 是 128_000——按原值保留）。
   `EMPTY_USAGE` 来自 `@my-agent/domain`（已出包门面）。若某个脚本当前没导入它，补一条普通值导入（不是 `import type`）。
   **不要**动消息级 `Usage` 夹具（`fake-transport.ts` / `fake-model-port.ts` / `smoke-ledger-view.ts` / `smoke-tools.ts`）。

## 不改，但要在结果里逐条写明理由

- **`packages/web/src/render/statusbar.ts` 的「会话累计」与 AGENTS.md「这一轮的缓存读回、会话均值放 tooltip」对不上**：
  这是**票前既有**的行为（旧实现也读累计），spec 步骤 7 明说「其余（context 百分比、token 总数）不动」，改成按轮需要
  在 `state.ts` 里新存一份「这一轮」的用量——那是新行为、没有对应断言。**本票只记录，不改**。
- **`addUsage` / `addUsageSummary` / `Session.usage` 的名字**：`UsageSummary` / `addUsageSummary` 是 spec 指定的名字，
  `usage` 字段名也是 spec 指定；这条气味是判断题，不是违规。
- **prompt 求和三处**（`types.ts` 的 `addUsageSummary` 内部、`agent.ts` 的 `addUsage`、`statusbar.ts` 的 `promptTokens`）：
  后两处各自是「这一请求」与「命中率分母」的定义，抽公共会让口径变晦涩；`agent.ts` 那处若用累加差分
  （`folded.totalTokens - usageTotals.totalTokens`）反而不直白。保留，理由写进结果。

## 不要做

- 不改任何**行为**：不动 `statusbar` 的席位口径、不动 `addUsageSummary` 的口径、不动 `Usage`、不动 `.jsonl`。
- 不动 `.scratch/usage-summary/spec.md` 与 01–05 票面（只写你自己的 06 票）。
- 不新开 ADR 号、不改 0098 之外的 ADR 决定段。

## 验收

```bash
npm run check                          # exit 0
node scripts/smoke-ledger-view.ts      # 0
node scripts/smoke-sessions.ts         # 0
node scripts/smoke-tools.ts            # 0
node scripts/smoke-mux.ts              # 0
node scripts/smoke-replay.ts           # 0
node scripts/smoke-subscribe.ts        # 0
node scripts/smoke-mux-client.ts       # 0
node scripts/smoke-projection.ts       # 1——唯一红仍是票前既有那条
node scripts/smoke-backpressure.ts     # 0
```

- 逐条串行跑，**不要并行跑 smoke**（并行负载会造成 mux 握手假超时）。
- 收尾：`Status: done`，文末 `## 结果` 逐条写：改动、命令与 exit code、上面「不改」三类的理由、偏差。

## 结果

状态：done（2026-11-30）。分支 `ticket/06-review`，工作树 `C:\Users\a1368\Desktop\dsh-wt\06-review`；
起跑 HEAD 是 `5445a81`（票 06 票面提交），工作区干净。

### 改动

1. **`packages/infra/src/agent-repository.ts`（`projectView`）**：汇总累加器从「共用 `EMPTY_USAGE_SUMMARY`
   本体」改成浅拷起步——`let usageSummary: UsageSummary = { ...EMPTY_USAGE_SUMMARY };`；循环内的局部改回
   类型名小写 `const usage = jsonUsage(json)`，返回对象写 `usage: usageSummary`；导入补 `type UsageSummary`。
   `jsonUsage` 与写侧未动。已确认 `projectView` 之外没有别处引用旧局部名（文件里其余 `usage` 命中都是
   消息级 `Usage` 的字段与记录动词的入参），返回的对象仍是 `usage: usageSummary`。
2. **`docs/adr/0098-usage-folds-into-a-summary.md`**：在「决定」与「后果」之间补两节——
   **「被取代的是什么」**（三条：0035 视图形状里 `usageRecords` 那份明细清单、`sessionUsage` 的求和遍历、
   状态行的本地求和函数）与 **「没有被取代的」**（八条：账本下沉 infra、施加半只有一个家、视图整体替换袋、
   「按整份文件、不按分支」的口径、盘上 `.jsonl` 行格式与版本号、消息级 `Usage` 的 `cost` /
   `cacheWrite` / `cacheWrite1h` / `reasoning`、`SessionRow` 不带 token、压缩触发仍用字符估算）。
   其余段落（含状态行）一字未动。
3. **四份 wire 夹具共用 `EMPTY_USAGE`**：`scripts/smoke-backpressure.ts` 的 `ZERO_USAGE`、
   `scripts/smoke-mux-client.ts` 的 `snapshot().usage`、`scripts/smoke-replay.ts` 的 `USAGE`、
   `scripts/smoke-projection.ts` 的 `serverMessage.usage` 统一改成 `{ ...EMPTY_USAGE, contextWindow: <原值> }`
   （0 / 1000 / 128_000 / 100）；四个脚本各补一条普通值导入（不是 `import type`）。
   消息级 `Usage` 夹具（`fake-transport.ts` / `fake-model-port.ts` / `smoke-ledger-view.ts` /
   `smoke-tools.ts`）一处未动。

### 命令与 exit code（逐条串行，没有并行跑 smoke）

| # | 命令 | exit | 备注 |
| --- | --- | --- | --- |
| 1 | `npm run check` | 0 | 根 tsc + web tsc + `tokens ok: 137 defined, 111 referenced` + `layering ok` |
| 2 | `node scripts/smoke-ledger-view.ts` | 0 | |
| 3 | `node scripts/smoke-sessions.ts` | 0 | 首跑 1（一条删除竞态假红，见「偏差」），重跑两次均 0 |
| 4 | `node scripts/smoke-tools.ts` | 0 | |
| 5 | `node scripts/smoke-mux.ts` | 0 | |
| 6 | `node scripts/smoke-replay.ts` | 0 | |
| 7 | `node scripts/smoke-subscribe.ts` | 0 | |
| 8 | `node scripts/smoke-mux-client.ts` | 0 | |
| 9 | `node scripts/smoke-projection.ts` | 1 | 唯一失败：`FAIL a new root is named from the message it started with the conversation starts here`（票前既有） |
| 10 | `node scripts/smoke-backpressure.ts` | 0 | |

改前基线：`npm run check` exit 0、`smoke-ledger-view` exit 0；改后逐条与票面判定一致。

### 三类「不改」的理由

1. **`statusbar` 的「会话累计」与 AGENTS.md「这一轮的缓存读回、会话均值放 tooltip」对不上**：这是票前既有的
   行为（旧实现也读累计），spec 步骤 7 明写「其余（context 百分比、token 总数）不动」；改成按轮需要在
   `state.ts` 里新存一份「这一轮」的用量——那是新行为、没有对应断言。只记录，不改。
2. **`addUsage` / `addUsageSummary` / `Session.usage` 的名字**：`UsageSummary` / `addUsageSummary` 是 spec
   指定的名字，`usage` 字段名也是 spec 指定；这是判断题，不是违规。
3. **prompt 求和三处**（`types.ts` 的 `addUsageSummary` 内部、`agent.ts` 的 `addUsage`、`statusbar.ts` 的
   `promptTokens`）：后两处各自是「这一请求」与「命中率分母」的定义，抽公共会让口径变晦涩；`agent.ts` 那处
   若用累加差分（`folded.totalTokens - usageTotals.totalTokens`）反而不直白。保留。

### 偏差

- **`smoke-sessions` 首跑一条假红**：第一次运行时在「a rename stores a name and a delete removes the
  session」一组里报 `FAIL a second delete is a 404 too status=202`，stderr 是
  `会话 <id> 的删除失败：Unknown session: <id>`；同一命令随后重跑两次均 exit 0、无 FAIL。本票 diff 只动
  `projectView` 的用量折叠与四份 wire 夹具，不触及删除路径（`remove` / hold 闸），判定为一次性的删除竞态
  假红，不是回归；按「任何其它红都是回归」的要求把原文记在这里。
- **`smoke-projection.ts` 夹具归零**：它原来的 `usage` 带 `totalTokens: 2 / uncachedInput: 1 / output: 1 /
  contextTokens: 2`（票 01 留下的示意值），按票面模板 `{ ...EMPTY_USAGE, contextWindow: <原值> }` 一并归零，
  只保留 `contextWindow: 100`。该对象只用于信封类型的形状断言（没有任何取值断言），行为不变。
- **收尾 merge**：`git merge integration/usage-summary` → `Already up to date.`（exit 0）。
- 提交两个：第一个是上面的实现与 ADR 改动（`票 06：code-review 修复——汇总从常量浅拷起步、ADR-0098 补两节、夹具共用 EMPTY_USAGE`），
  第二个只改本票文件的 `Status` 与本节。

