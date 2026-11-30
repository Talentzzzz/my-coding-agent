# 03 夹具：非 tsc 收录的 wire 夹具与全仓 grep 收尾

Type: task
Status: done
Blocked by: 01

## 目标（一句话）

把 `scripts/` 里剩下的 wire `UsageTotals` 夹具换成新字段，并全仓 grep 一遍旧名字，逐个判断（改或写明为什么
不改），确保没有一处还在读 `usage.input` / `usage.cacheWrite` / `usage.cost` / `usageRecords`。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/usage-summary/spec.md` —— 步骤 9 全文、「容易踩的点」4–7、「验证」命令清单。
- `scripts/smoke-replay.ts`：`USAGE` 夹具 `:18-26`（`import type { UsageTotals }` 在 `:9`）。
- `scripts/smoke-mux-client.ts`：`snapshot()` 里的 usage `:126`。
- **不要改**的两类消息级 `Usage` 夹具（它们是 provider 原样事实，spec「不做什么」）：
  `scripts/fake-transport.ts`、`scripts/fake-model-port.ts`、以及 `smoke-ledger-view.ts` / `smoke-tools.ts`
  里 `usage: { input, output, cacheRead, cacheWrite, totalTokens, cost }` 那几处。
- 已经由票 01 改过的：`scripts/smoke-projection.ts` `:307`、`scripts/smoke-backpressure.ts` `:113`
  （它们在 `tsc -p tsconfig.json` 的 include 里，所以跟着票 01 走）。本票只做「复查 + 不改」。
- **编译单元**：`smoke-replay` / `smoke-mux-client` 在 `packages/web/tsconfig.json` 的 `include` 里
  （`../../scripts/smoke-mux-client.ts` / `../../scripts/smoke-replay.ts`），所以它们是**编译红**，不是运行时红——
  票 01 合入后 web 工程就红在这两处（另加票 02 的 `statusbar.ts`）。

## 改动（逐条）

1. `smoke-replay.ts` 的 `USAGE`：换成 `{ totalTokens: 0, uncachedInput: 0, cacheRead: 0, output: 0, contextTokens: 0,
   contextWindow: 128_000 }`（零值夹具，口径换算后全是 0；`cacheHitRate` 缺席）。
2. `smoke-mux-client.ts` `:126` 同样换成新字段（`contextWindow: 1000`，其余 0）。
3. 全仓 grep 这五个模式，逐个判断，把「改了的 / 判断为不用改的（及理由）」写进结果：
   `usageRecords`、`usage\.cost\b`、`usage\.input\b`、`usage\.cacheWrite\b`、`\.cost\b`。
   - 预期：`packages/domain/**`、`packages/infra/**`、`packages/web/src/render/**` 由票 01 / 02 清干净；
     `packages/infra/src/llm/**`、`packages/domain/src/agent/overflow.ts`、`scripts/fake-*.ts` 是**消息级**
     `Usage` 的读法，**不改**。
   - `scripts/smoke-sessions.ts` 的 `fromLog` 字段表里的 `"usage"` **不用改**（冷读与活读走同一个汇总）。
4. 跑一遍受影响的 smoke，确认运行时夹具不再丢字段（见「验收」）。

## 不要做

- 不改 `packages/**`（票 01 / 02 的地盘）。若 grep 在 `packages/**` 里还找到旧读法，**不要自己修**——在结果里
  点名文件和行号，交回 lead。
- 不动消息级 `Usage` 的任何夹具，不改 `.jsonl` 行格式。
- 不动 `smoke-api.ts`（需要 8080 上有服务，属于票 05 的判断）。

## 验收

```bash
npx tsc -p packages/web/tsconfig.json   # 见「编译单元」：本票的地盘必须零错
npm run check                           # 同上，会停在 web 工程这一棒
node scripts/smoke-replay.ts
node scripts/smoke-mux-client.ts
node scripts/smoke-sessions.ts
node scripts/smoke-backpressure.ts
node scripts/smoke-projection.ts        # 只应有票前既有那一条红
```

- 判定标准是**自己地盘零错**：两个脚本的报错一条不剩；若 `packages/web/src/render/statusbar.ts` 还红，那是票 02
  的地盘（它并行在走），记进结果、不要修。全绿由 02、03 都合入后的那次合并确认。

- 逐条跑，不要并行跑 smoke（并行负载会造成 mux 握手假超时）。
- `smoke-projection` 的那一条票前既有红是「a new root is named from the message it started with」，不是回归。
- 收尾：`Status: done`，`## 结果` 记改动、grep 的逐条判断、命令与 exit code、偏差。

## 结果

### 改动

- `scripts/smoke-replay.ts:18-25`：`USAGE` 从 `{ input, output, cacheRead, cacheWrite, cost, contextTokens,
  contextWindow }` 换成 `{ totalTokens: 0, uncachedInput: 0, cacheRead: 0, output: 0, contextTokens: 0,
  contextWindow: 128_000 }`——零值夹具，换算后各分量全 0，`cacheHitRate` 缺席。
- `scripts/smoke-mux-client.ts:126`：`snapshot()` 的 `usage` 同样换成新字段，`contextWindow: 1000`，其余 0。
- 没有其它改动：`packages/**`、`docs/**`、消息级 `Usage` 夹具、`smoke-api.ts` 均未碰。

### 全仓 grep 逐条判定（五个模式，以最终树为准）

1. `usageRecords`——10 处，全在 `docs/adr/**`，**不改**：0035 是历史叙述（顶部已有指向 0098 的注记），
   0098 与其 README 行本身就是在描述「该明细数组已退场」。无代码命中。
2. `usage\.cost\b`——0 处。`Usage.cost` 只剩定义与构造，没有任何读取。
3. `usage\.input\b`——14 处，**全部判定不改**：
   - 消息级 `Usage` 读法：`packages/domain/src/agent/agent.ts:3429`（`addUsage`，spec 步骤 5 原文）与
     `:3514`（`branchContextTokens`，spec 明写保留）；`packages/domain/src/agent/overflow.ts:147,157`
     （`assistantMessage.usage.input`）；`packages/infra/src/llm/utils/estimate.ts:24`（消息级总量估算）；
     `packages/infra/src/llm/api/anthropic-messages.ts:494,501,632,659`（wire 解析与消息级汇总）。
   - `packages/web/src/state.ts:882`：`usageTotal(usage: MessageUsage)`——`MessageUsage` 是每条回答的小标签，
     spec 步骤 8 与「不做什么」明写不动。
   - `packages/domain/src/agent/types.ts:127`：`addUsageSummary` 本体，读的就是消息级 `Usage`。
   - `packages/domain/src/agent/overflow.ts:28,82,106`：注释里的 provider 字段名，不是代码读法。
4. `usage\.cacheWrite\b`——9 处，是模式 3 去掉纯注释后的同一集合，**全部判定不改**。
5. `\.cost\b`——0 处。没有任何地方读 `.cost`（`cost: {…}` 的构造不算属性读法）。

结论：`packages/domain/**`、`packages/infra/**`（除消息级 wire / 估算）、`packages/web/src/**` 里没有残留的
汇总级旧读法。`packages/web/src/render/statusbar.ts` 的旧读法由票 02 清掉，本票未碰、无需点名。消息级
`Usage` 夹具（`fake-transport.ts`、`fake-model-port.ts`、`smoke-ledger-view.ts`、`smoke-tools.ts`）按 spec
保留；`smoke-sessions.ts` 的 `fromLog` 字段表未改。

### 命令与 exit code

| 命令 | exit | 备注 |
| --- | --- | --- |
| `npx tsc -p packages/web/tsconfig.json`（改动前） | 2 | 红基线：`smoke-replay.ts:19`、`smoke-mux-client.ts:126` 两条 TS2353，加 `statusbar.ts`（票 02） |
| `npx tsc -p packages/web/tsconfig.json`（只改两夹具后） | 2 | 两条 TS2353 消失，只剩 `statusbar.ts` |
| `npx tsc -p tsconfig.json` | 0 | 根工程 |
| `node scripts/check-tokens.ts packages/web/src/tokens.css packages/web/src/style.css` | 0 | `tokens ok: 137 defined, 111 referenced` |
| `node scripts/check-layering.ts` | 0 | `layering ok` |
| `npm run check`（收尾合并前） | 2 | 停在 web 这一棒，红只在 `statusbar.ts` |
| `node scripts/smoke-replay.ts` | 0 | |
| `node scripts/smoke-mux-client.ts` | 0 | |
| `node scripts/smoke-sessions.ts` | 0 | 见「偏差」 |
| `node scripts/smoke-backpressure.ts` | 0 | |
| `node scripts/smoke-projection.ts` | 1 | 唯一失败是票前既有的「a new root is named from the message it started with」 |
| `npx tsc -p packages/web/tsconfig.json`（收尾合并后） | 0 | 票 02 已合入，全绿 |
| `npm run check`（收尾合并后） | 0 | 五棒全绿 |

### 偏差

- `node scripts/smoke-sessions.ts` 的**第一次**运行在「POST /api/sessions」一组之后被 Windows 以
  `0xC0000409`（shell 报 `exit -1073740791`）中止，输出截断、无 stderr；随后三次运行（重定向与管道两种）
  均 exit 0。未复现，判定为环境性一次性故障，与本票改动无关（本票没有触及该脚本用的路径）。
- 收尾按指示先 `git merge integration/usage-summary`（fast-forward 到 `453a5e2`，带入票 02），再提交夹具；
  因此 `statusbar.ts` 的红在收尾合并后自然消失，`npm run check` 最终全绿。

