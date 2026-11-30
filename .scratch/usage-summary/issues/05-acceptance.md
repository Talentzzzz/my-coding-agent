# 05 全量验收：十条命令、数字闭合与手工核对的分工

Type: task
Status: ready
Blocked by: 01, 02, 03, 04

## 目标（一句话）

在 integration 分支上把 spec「验证」那十条命令逐条跑一遍、把数字闭合自检变成一次可重复的核对，并把需要活进程/密钥
才能做的手工核对单独列出（能做的做，不能做的点名交回）。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/usage-summary/spec.md` —— 「验证」整节（十条命令 + 四条手工核对 + 数字闭合自检）、
  「不做做什么」。
- `README.md` 的「验证一次构建」：确认哪些 smoke 需要 `127.0.0.1:8080` 上有服务、哪些不需要密钥。
- 本目录其余四张票的 `## 结果`：它们是「已经跑过什么」的事实来源，本票不重复它们的逐条记录，只做**全量**与
  **回归判定**。

## 改动 / 动作（逐条）

1. 起跑前：`git log --oneline -1`，确认工作区干净、HEAD 是 integration 的最新合并点；`npm run check` 先跑一次。
2. 十条命令逐条跑（**不要并行**，并行负载会造成 mux 握手假超时）：

   ```bash
   npm run check
   node scripts/smoke-ledger-view.ts
   node scripts/smoke-sessions.ts
   node scripts/smoke-tools.ts
   node scripts/smoke-mux.ts
   node scripts/smoke-replay.ts
   node scripts/smoke-subscribe.ts
   node scripts/smoke-mux-client.ts
   node scripts/smoke-projection.ts
   node scripts/smoke-backpressure.ts
   ```

   逐条记 exit code。预期唯一红：`smoke-projection` 的票前既有失败「a new root is named from the message it
   started with」。任何**其它**红都是回归——把它当阻塞处理：能定位就定位，定位不了就在结果里点名文件与断言原文，
   不要自己改别的票的地盘。
3. `smoke-api.ts`：需要 `127.0.0.1:8080` 上有服务。按 README 的验证清单判断——能起就起（`npm run start` 或 `npm run dev`
   由你判断，用后台任务、跑完收掉），不能就写明「未跑及原因」。**不要为了它改代码。**
4. 数字闭合自检：用一次真实的落账走到视图（不需要模型、不需要密钥）——一段临时 Node 脚本或既有 smoke 的探针都行，
   喂一份 `input: 100, cacheWrite: 50, cacheRead: 900, output: 20` 的 assistant 消息，断言
   `uncachedInput === 150`、`cacheRead === 900`、`output === 20`、`totalTokens === 1070`、`cacheHitRate ≈ 900/1050`，
   同时断言 `sessionUsage(...)` 的 `contextTokens` 只取最后一条 assistant 的占用、`contextWindow` 来自入参。
   跑完删掉临时脚本（**不进提交**）；若票 01 已把这条断言放进 `smoke-ledger-view.ts`，直接引用它并说明。
5. 手工核对四条（spec「手工核对一次」）：需要活进程 + 供应商密钥 + 窗口，本环境大概率做不了。
   - 能做的（冷读那条可以造：落账 → 重新 `fillSession` → 比对 `sessionUsage` 与重放后重算的汇总）就做，把结果写下来。
   - 做不了的（起会话问一句、看状态行数字、压缩/移分支后不回退）在结果里逐条点名「未跑 + 原因（需要密钥/窗口）」，
     交回 lead 决定要不要人工补。
6. 收尾：本票 `Status: done`；`## 结果` 写十行命令表（命令 → exit code）、唯一红的确认、`smoke-api` 的去向、
   闭合自检的数字、手工核对的四条各自去向。

## 不要做

- 不改 `packages/**`、`scripts/**`、`docs/**` 里任何实现或文档——发现回归就点名，交回 lead 派票。
- 不把票前既有红算进回归，也不因为它而放宽断言。
- 不动 `.scratch/usage-summary/spec.md`。

## 验收

- 「验收」本身就是验收：十条命令的 exit code 表齐全、唯一红的判定有依据、闭合自检的数字写出来了、手工核对四条各有
  明确去向（做了/未跑 + 原因）。

## 结果

