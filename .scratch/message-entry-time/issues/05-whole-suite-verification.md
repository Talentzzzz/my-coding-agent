# 05 全套验证

Type: task
Status: resolved
Blocked by: 01, 03, 04

## Question

在 integration 分支的 tip 上（四张票都已并入）跑一次完整验证：确认 spec 的每条 Testing Decisions 都
落在既有的三条缝里、没有残留的 `stamps`、旧会话不用迁移就照常打开，并把结果如实列出来。不需要供应商
密钥。

要跑：

- `& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1`（四步与 `npm run check` 一一对应；
  这台机器的 `node_modules/.bin` 垫片缺失，`npm run check` 找不到 `tsc`）
- 三条 seam（spec Testing Decisions）：`smoke-ledger-view` / `smoke-tools` / `smoke-instructions-nested`
- 同一刀会经过的：`smoke-session` / `smoke-replay` / `smoke-sessions` / `smoke-prompt-content` /
  `smoke-resume` / `smoke-mux` / `smoke-api` / `smoke-subscribe`

要断言：

1. `git grep -n stamps` 在 `packages/` 与 `scripts/` 下为零；`docs/` 下只剩历史 ADR 正文与取代注记。
2. 旧文件不需要迁移：手写一行「行时间 ≠ 消息体时间」的 `.jsonl`，`load` 交回的消息时间读消息体
   （若票 03 已经写了这一例，指出来并复核）。
3. 盘上不再出现「一行两个时间」：新追加的消息行，行 `timestamp` 与消息体 `timestamp` 相等。
4. 没有迁移代码、没有版本号变化（`CURRENT_SESSION_VERSION` 不动）。

## 边界

本票只验证与收尾：发现残留（漏改的注释、某个 smoke 还在读旧字段、夹具还在按行写时间）就地修掉；
发现需要改设计的问题不动手，写进 Answer 并停下来报告。

## Answer

验证在集成分支 `integration/message-entry-time` 上完成。收尾提交 `76d92ac`（`ticket/05-verify`）以
`--no-ff` 并入，形成 merge commit `b36e507`；下表全部在集成 worktree 根目录实跑（2026-12-01）。

| 命令 | exit |
|---|---|
| `check.ps1`（两次 tsc + token 审计 `137 defined, 111 referenced` + 分层守卫 `ok`） | 0 |
| `node scripts/smoke-ledger-view.ts` | 0 |
| `node scripts/smoke-tools.ts` | 0 |
| `node scripts/smoke-instructions-nested.ts` | 0 |
| `node scripts/smoke-session.ts` | 0 |
| `node scripts/smoke-replay.ts` | 0 |
| `node scripts/smoke-sessions.ts` | 0 |
| `node scripts/smoke-prompt-content.ts` | 0 |
| `node scripts/smoke-resume.ts` | 0 |
| `node scripts/smoke-mux.ts` | 0 |
| `node scripts/smoke-api.ts` | 0 |
| `node scripts/smoke-subscribe.ts` | 0 |

`smoke-api` 的前半连一台外部服务器（脚本自己的约定：`MY_AGENT_URL`，缺省 `http://127.0.0.1:8080`）。
本次把 `MY_AGENT_HOME` 指向临时目录、从集成 worktree 起服务器（`node packages/app/scripts/serve.ts`），
让外部那半也跑在集成代码上；后半的确定性删除用例本来就是进程内起真服务器。不需要供应商密钥。

四项断言：

1. **`stamps` 清零**：`git grep -n stamps -- packages scripts` 无匹配（exit 1）。`docs/` 下只剩历史
   ADR 正文（0035 的旧形态与袋字段表、0081 的两处）及其取代/注记（0035 的 2026-12-01 注记、0081 的
   注记、0097 的取代行）、新 ADR 0103 与 README 的 0103 行——没有在说当前形状的地方。
2. **旧文件不用迁移**：`smoke-ledger-view` 的「旧文件」一节手写一行「行时间 2000、消息体 1000」，
   `load` 交回 1000，且打开前后文件字节逐字不变（票 03 已写这一例，此处复核通过）。
3. **盘上一行一个时间**：`smoke-ledger-view` 的 `checkRowTimeFollowsMessage` 覆盖诞生、追加、tool call、
   tool result、第二条 user 五个追加点，行的 `timestamp` 与消息体 `timestamp` 逐毫秒相等（夹具用手写的
   小时间戳，断言不依赖真实时钟）。
4. **没有迁移代码、没有版本变化**：全仓没有迁移/重写逻辑；`CURRENT_SESSION_VERSION` 仍是 6，与
   `master` 无差异。

就地修掉的两处 `smoke-api` 陈旧断言（+10/−8，提交 `76d92ac`）：

- 删掉「列表给 fork 一个 `parentId`」：`SessionRow` 没有出身字段，fork 出来的会话就是普通行；改成断言
  列表指名了这一行、且不带任何 `parentId`。
- 「删除后历史游标 404」挪到「列表不再指名它」之后：删除的否决式语义是 202 先应答、删在闸内后台跑，
  紧跟 202 去读会撞上「文件还在」的半删窗口，历史游标在那时答 400（未知 entry）而不是 404。

评审修复（`ticket/06-review-fixes`，`60754b4`）并入后（tip `9949830`）在集成 worktree 重跑全套：
`check.ps1` 与上表十一条 smoke 全部 exit 0。评审另补的三处盘上「行时间 = 消息时间」断言（压缩后追加、
`branched=true` 追加、懒加载会话追加）随 `smoke-ledger-view` 一起通过。

随后整条集成分支并入 `master`（merge `15cc37b`），特性分支与 worktree 已删；在 `master` 上复跑
`npm run check` 与十一条 smoke，全部 exit 0。

