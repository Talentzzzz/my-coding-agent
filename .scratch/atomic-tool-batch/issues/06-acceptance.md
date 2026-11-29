# 06 全量验收：十条 smoke + check，修跨票回归

Type: task
Status: ready-for-agent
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
