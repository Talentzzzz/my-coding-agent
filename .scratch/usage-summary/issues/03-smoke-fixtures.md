# 03 夹具：非 tsc 收录的 wire 夹具与全仓 grep 收尾

Type: task
Status: ready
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

