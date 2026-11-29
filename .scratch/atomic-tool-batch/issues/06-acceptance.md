# 06 全量验收：十条 smoke + check，修跨票回归

Type: task
Status: done
Blocked by: 01, 02, 03, 04, 05

## 目标（一句话）

在 integration 分支上跑完 spec 的验收清单，把跨票回归（别处的 smoke 仍在假设旧语义）修掉，最后把
spec 的状态改成完成。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/atomic-tool-batch/spec.md` ——「测试」全文与「验收」清单、`docs/` 一节。
- 已合入的票：`.scratch/atomic-tool-batch/issues/01-*` 至 `05-*`（读它们的 `## 结果` 知道改了什么、
  哪些断言是预期的）。
- 可能回归的脚本（逐条跑，**不要并行**——并行负载会造成 mux 握手假超时）：
  `scripts/smoke-tools.ts`、`scripts/smoke-modes.ts`、`scripts/smoke-session.ts`、
  `scripts/smoke-resume.ts`、`scripts/smoke-replay.ts`、`scripts/smoke-approval-queue.ts`、
  `scripts/smoke-approval-endpoint.ts`、`scripts/smoke-tool-settings.ts`。
- 测试探针：`scripts/agent-internals.ts`（`toolManager` / `toolBatchOf`）、
  `scripts/fake-transport.ts`、`scripts/mount-session.ts`。

## 改动（逐条）

1. 按下表逐条跑，记录 exit code 与失败节名：

```bash
npm run check
node scripts/smoke-approval.ts
node scripts/smoke-approval-recovery.ts
node scripts/smoke-approval-queue.ts
node scripts/smoke-approval-endpoint.ts
node scripts/smoke-tools.ts
node scripts/smoke-modes.ts
node scripts/smoke-session.ts
node scripts/smoke-resume.ts
node scripts/smoke-replay.ts
```

2. 任何红都不是「改断言了事」：先判断是**实现漏了 spec**、还是**脚本仍按旧语义**。
   - 实现漏了 → 修实现，并补一条能钉住的断言；
   - 脚本按旧语义 → 按 spec 改断言，并在结果里引用 spec 的那一行。
3. 确认两条既有红与改动前同色（不算回归）：`node scripts/smoke-projection.ts` 一条、
   `node scripts/smoke-stream.ts` 三条。若条数或节名变了，当回归处理。
4. 顺手核对 spec 自己列的检查项都在：坏参数批不弹卡片、拒绝即作废、abort 不写结果、混批卡片只剩
   受闸、恢复遍的否决优先 / 自动放行 / 准备失败作废。
5. 顺手做一次交叉引用卫生：描述「作废 / 停驻 / 问题 = 悬空 ∩ 受闸」的源码注释若只引了被取代的
   ADR（0005 §5、0086、0087、0089）而没有引 `docs/adr/0090-atomic-tool-batch.md`，补上 0090 的
   链接（`packages/domain/src/agent/tool/manager.ts`、`packages/domain/src/agent/agent.ts`、
   `packages/domain/src/agent/types.ts`）。只加引用，不改语义。
6. 全部绿之后：把 `.scratch/atomic-tool-batch/spec.md` 的 `Status:` 改成 `done`（或本仓库收尾惯用
   值），并在文件末尾追加一节 `## 收尾`，写日期、验证证据（命令 + 结果）。

## 不要做

- 不弱化断言来换绿；不删 smoke 节；不改 spec 的行为决定（那是票 01–03 已定的）。
- 不顺手重构无关代码。

## 验收

- 上面十条命令 + `npm run check` 全部 exit 0（既有红两条按第 3 条同色）。
- 收尾：`Status: done`，`## 结果` 给出逐条命令的结果表与所有回归修复的清单。

## 结果

2026-11-29 · 分支 `ticket/06-acceptance` · 提交 `54792e9`（验收与收尾）、合并提交 `7d89387`（合入
`integration/atomic-tool-batch`，只带入票 07 的票面文件，无冲突）。

**逐条命令**（逐条跑、未并行；合入 integration 后每条重跑一次，结果相同）

| # | 命令 | exit | 备注 |
|---|---|---|---|
| 1 | `npm run check` | 0 | tsc（五模块 + web）、`tokens ok: 137 defined, 111 referenced`、`layering ok` |
| 2 | `node scripts/smoke-approval.ts` | 0 | 混批停驻、坏参数批不弹卡片、abort 不写结果、拒绝即作废 |
| 3 | `node scripts/smoke-approval-recovery.ts` | 0 | 否决优先、非受闸自动放行、半套答案、准备失败作废 |
| 4 | `node scripts/smoke-approval-queue.ts` | 0 | |
| 5 | `node scripts/smoke-approval-endpoint.ts` | 0 | |
| 6 | `node scripts/smoke-tools.ts` | 0 | |
| 7 | `node scripts/smoke-modes.ts` | 0 | |
| 8 | `node scripts/smoke-session.ts` | 0 | |
| 9 | `node scripts/smoke-resume.ts` | 0 | |
| 10 | `node scripts/smoke-replay.ts` | 0 | |

**既有红：同色**（不算回归）

- `node scripts/smoke-projection.ts` → exit 1，一条：`a new root is named from the message it started
  with the conversation starts here`。
- `node scripts/smoke-stream.ts` → exit 1，三条：`a cold read answers 405`、`an unknown session is a
  404 405`、`TypeError: Cannot read properties of undefined (reading 'messages')`。
- 同色判据：对票前基线 `b7c0e4f` 另起 worktree 逐条重跑，两条脚本的失败条数与节名逐条一致（1 条 / 3
  条，节名相同）；票 01–06 都没有改这两个脚本。改动前后（含合并后）三次运行输出一致。

**回归修复清单**：无。十条命令首轮即全绿，没有任何红需要按「实现漏了 spec / 脚本仍按旧语义」判断，
也没有改任何 smoke 的断言。

**改动文件**

- `packages/domain/src/agent/tool/manager.ts`：`executeToolCalls` 文档里「作废不弹卡片」那一条补
  `ADR-0090 决定 2` 引用（只加引用）。
- `packages/domain/src/agent/agent.ts`：`projectionOf` 的派生注释、`danglingApprovals`、
  `respondApprovals`、`danglingApprovalsOf` 四处「问题 = 悬空 ∩ 受闸」补 `ADR-0090`（决定 5）引用
  （只加引用）。
- `docs/adr/0090-atomic-tool-batch.md`：状态行改为「已接受，已落地（…06 号票全量验收…）」；两处把
  spec 的 E2 误写成「0086 E2」的地方（「没有被取代的」「没有变的」）改成「spec 的 E2」。
- `.scratch/atomic-tool-batch/spec.md`：`Status: done`，末尾追加 `## 收尾`（日期 + 逐条证据）。
- 本票文件：`Status: done` + 本节。

**偏离票的地方**

1. **环境事故与恢复（须报告）**：为核对「既有红同色」在 `ma-wt\00-base` 建了基线 worktree（`b7c0e4f`），
   清理时 PowerShell 5.1 的 `Remove-Item`/`git worktree remove` 顺着 junction 递归删穿了共享依赖——
   主仓 `node_modules` 下 `typescript` / `@types` / `undici-types` / `.bin` 与各 workspace 的
   `node_modules` 被清空，本工作树 `packages/*` 的受控文件也被删（135 个，随即 `git restore` 恢复、
   工作树回到干净）。
   恢复方式：`git restore .` 复原本树；用仓库自带 `scripts/install-deps.ts` 的临时副本从
   `.npm-tarball-cache` 重装（两处必要补丁：去掉本机 bsdtar 不认的 `--force-local`；优先选缓存里已有的
   版本，避免联网换版），跑完删除临时脚本。恢复后依赖版本与缓存一致（typescript 5.9.3、@types/node
   22.20.7、undici-types 6.21.0），`npm run check` 的 token 计数与分层守卫与原状逐字一致。事后收到
   停止安装动作的指示，未再运行任何安装命令；此后所有命令均未报缺包。
2. 交叉引用卫生严格按票办：只补 0090 链接，未改任何源码语义。`respondApprovals` 文档里「答案没有点名
   的悬空调用由恢复遍作为孤儿关闭」一句保留原样（票要求不改语义）；新规则「非受闸的悬空调用自动放行」
   写在 `recoverPendingToolCalls` 的文档里，两者并存时以前者描述的是半套答案路径、后者描述正常路径。
3. 「十条命令」按票面的表理解：第 1 条 `npm run check` 也在表内，无额外第 11 条。
