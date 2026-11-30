# 05 全量验收：十条命令、数字闭合与手工核对的分工

Type: task
Status: done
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

状态：done（2026-11-30）。分支 `ticket/05-acceptance`，工作树 `C:\Users\a1368\Desktop\dsh-wt\05-acceptance`。

### 起跑状态

- `git merge integration/usage-summary` fast-forward `0486048..193f3c4`，HEAD `193f3c4`，工作区干净。
- 跑前 `npm run check` exit 0（集成分支「check 为绿」这一句成立）。

### 十条命令（逐条串行，绝不并行）

| # | 命令 | exit |
| --- | --- | --- |
| 1 | `npm run check` | 0 |
| 2 | `node scripts/smoke-ledger-view.ts` | 0 |
| 3 | `node scripts/smoke-sessions.ts` | 0（一次过，未出现票 03 记的 Windows 中止） |
| 4 | `node scripts/smoke-tools.ts` | 0 |
| 5 | `node scripts/smoke-mux.ts` | 0 |
| 6 | `node scripts/smoke-replay.ts` | 0 |
| 7 | `node scripts/smoke-subscribe.ts` | 0 |
| 8 | `node scripts/smoke-mux-client.ts` | 0 |
| 9 | `node scripts/smoke-projection.ts` | 1（唯一红，票前既有） |
| 10 | `node scripts/smoke-backpressure.ts` | 0 |
| 追加 | `node scripts/smoke-api.ts`（需 `127.0.0.1:8080`） | 1（两处票前既有，见下） |

### 唯一红的确认

原文：`FAIL a new root is named from the message it started with the conversation starts here`（断言真值
`reopened?.title === "a different opening"`，实际是 `"the conversation starts here"`）。

- 该断言自 2026-10-13（`64520297`）起未动（`git blame`），本集成对 `scripts/smoke-projection.ts` 只改了
  `serverMessage.usage` 一行夹具（`git diff 0486048` 一行 insertion / 一行 deletion）。
- 票 01、02、03 的结果里都记过同一条，判定**票前既有、不是回归**。其余九条命令全绿，无第二条红。

### `smoke-api` 的去向

**跑了，跑不绿，两处都是票前既有，不是本次回归。**

- 起服务：`MY_AGENT_HOME=<临时目录> node packages/app/scripts/serve.ts --workDir . --port 8080`（后台任务；
  跑完收掉，端口已释放、临时 home 已删，未改任何代码）。
- 第一次按 README「验证一次构建」的配方（`mktemp -d` 的空 home）→ exit `-1073740791`（0xC0000409）：
  `smoke-api.ts:84` 抛 `the target server has no model row to birth on`（`GET /api/models` 是 0 行），
  收尾时带一处 libuv Windows 中止。原因：空临时 home 没有模型行，而第 665 行的出生靠外部服务器的第一行。
- 第二次按脚本自己的 `seedModelRow` 形状给临时 home 种一行（`name=scripted`、`id=scripted-model`、
  `baseUrl=http://127.0.0.1:1/v1`）再跑 → exit 1，唯一 FAIL：
  `the fork lists parentId=undefined, expected <treeId>`。`SessionRow` 刻意没有出身字段
  （`packages/domain/src/agent/types.ts:1748`：「fork 出来的会话与普通会话没有区别——没有出身字段」），
  该断言自 2026-10-12（`5b25ba7`）未动，`scripts/smoke-api.ts` 本集成零改动 → **票前既有**。
- 结论：`smoke-api` 本环境不绿 = README 配方缺模型行 + fork `parentId` 断言过期；要修另开票（不在本票「不要做」
  允许的范围里）。

### 数字闭合自检

- `scripts/smoke-ledger-view.ts` 里票 01 已放的断言「usage 汇总按 spec 口径闭合」本次 exit 0：喂
  `input=100 / cacheWrite=50 / cacheRead=900 / output=20` → `uncachedInput=150`、`cacheRead=900`、`output=20`、
  `totalTokens=1070`、`cacheHitRate=900/1050≈0.857142857`（1e-9 比较）。
- 补一条一次性临时脚本（`.tmp-05-closure.ts`，跑完已删、**未进提交**，21 条断言全绿），补 smoke 没覆盖的两件：
  - `sessionUsage(...)` 的 `contextTokens=1070`（100+900+50+20）、`contextWindow` 取入参 200000；再追加一条
    `input=10 / cacheWrite=0 / cacheRead=0 / output=5` 的 assistant 后 `totalTokens=1085` 而
    `contextTokens=15`（只取最后一条，不是累加），换入参 12345 立刻跟。
  - 冷读：落账后 `fillSession` 重新读出，`usage` / `UsageTotals` 与活半逐字段一致。

### 手工核对四条的去向

1. **起会话问一句、记状态行数字**：未跑。需要供应商密钥（本 worktree 不读机器 agent home，临时 home 无
   `models.json`）+ 活窗口的状态行/tooltip；交回 lead 决定是否人工补。
2. **再问一句、确认只增不减与命中率累计口径**：未跑，原因同上（累计值只在状态行可见）。
3. **冷读一致性**：做了（自动化）。临时脚本的 `fillSession` 比对通过；`smoke-ledger-view` 的「袋的 usage
   合计与视图一致」同证。
4. **压缩一次或移一次分支、总数不回退**：账本层做了——移分支、压缩后 `totalTokens` 都停在 1085，且压缩后
   冷读与活半一致；状态行上的窗口数字未跑（原因同 1）。

### 偏差 / 需要拍板

1. `smoke-api` 的两处票前既有（README 配方缺模型行、fork `parentId` 断言与「fork 没有出身字段」冲突）不在
   票面「预期唯一红」清单里——要不要开票修，交回 lead。
2. 十条清单之外只多跑了 `smoke-api`；`smoke-session.ts` 等清单外 smoke 未跑。`ContextManager` 的**不落盘会话**
   压缩分支（spec「容易踩的点」第 2 条）未在本票脚本单独覆盖（十条清单未列对应 smoke），如需可另跑
   `smoke-session.ts`。
3. 本票零代码改动：`packages/**`、`scripts/**`、`docs/**`、`spec.md` 均未动；两个提交只含本文件。

