# 01 投影：`pendingApprovals` 只报受闸调用

Type: task
Status: ready-for-agent
Blocked by: 无（可与 04、05 并行）

## 目标（一句话）

停驻的批里未受闸的兄弟调用也悬空，但它们不是问题：`pendingApprovals` / `snapshot` / `phase` 的派生
改成「悬空 = 全部调用，问题 = 悬空 ∩ 受闸」，派生仍是账本 + 快照设置，不新增簿记字段。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/atomic-tool-batch/spec.md` —— 读「决定」1/3/5 与「实现」§3 全文。
- `packages/domain/src/agent/agent.ts`
  - `danglingApprovalsOf(messages)`：约 `:2987-3001`（模块级函数，唯一调用点是 `projectionOf`）。
  - `danglingToolCallsOf(messages)`：约 `:2966-2975`（**不动**——恢复遍要全部悬空调用）。
  - `Agent.danglingApprovals(session)`：约 `:2568-2570`。
  - `projectionOf` 的 `pendingApprovals` 派生：约 `:337`。
  - `approvalsOf(session)`：约 `:292`；`approvalToolsOf(approval)`：约 `:3243`（返回「表里带 true
    的名字」数组）。
  - `pendingApprovals` / `hasPendingApproval` / `respondApprovals` / `phaseOf`：约 `:2579` / `:2592`
    / `:2612` / `:3004`——**代码不动**，语义随派生自动变。
- 同族 ADR：`docs/adr/0005-stateless-session-architecture.md` §5、`docs/adr/0086-...`、
  `docs/adr/0089-tool-batch-into-tool-manager.md`。
- 受影响的测试形状：`scripts/smoke-approval-endpoint.ts`、`scripts/smoke-approval-queue.ts`（本票不
  改它们，但要知道它们对着同一份派生）。

## 改动（逐条）

1. `danglingApprovalsOf(messages, gatedToolNames: ReadonlySet<string>)`：增加第二形参，只把
   `toolName` 在该集合里的悬空调用放进结果。函数文档改成「悬空 = 链尾 assistant 里没被回答的全部
   调用；问题 = 其中受闸的那些」，并写清为什么恢复遍仍读 `danglingToolCallsOf`（它要全部）。
2. `Agent.danglingApprovals(session)`：构造受闸名集合
   `new Set(approvalToolsOf(this.approvalsOf(session)))`，传给 `danglingApprovalsOf`。文档补一句：
   非受闸的悬空兄弟不是问题，端点不会接受对它们的答案。
3. `projectionOf` 的 `pendingApprovals` 派生改走 `this.danglingApprovals(session)`（与
   `pendingApprovals(id)` 同源），保留 `sessionState.suspended && sessionState.activeRun === undefined`
   这个前置条件。顺手把该行上方那段「一条等待中的审批*就是*账本里悬空的调用」的注释续成新口径：
   悬空集仍是全部，问题集是悬空 ∩ 受闸。
4. `respondApprovals` 的文档补一句事实：非受闸的悬空兄弟不在 `pending` 里，答案里的这些 id 会被
   静默丢弃（端点会先以 409 拒绝多发的 id）。**行为不改**。

## 不要做

- 不改 `danglingToolCallsOf`、不改 `resumableOf`、不改 trigger 端点的覆盖校验。
- 不新增 `SessionState` / 快照字段；不缓存「问题集」。
- 不动 `ToolManager`（同批执行语义是票 02 的事）。

## 验收

```bash
npm run check
node scripts/smoke-approval-endpoint.ts
node scripts/smoke-approval-queue.ts
node scripts/smoke-approval.ts
node scripts/smoke-session.ts
```

- 全绿。注意 `smoke-approval.ts` 第 7 节此刻仍断言旧的「未受闸调用已跑完」，它**应该**仍然绿
  （本票没改执行语义，只改了名单：三个调用都悬空，所以只报受闸那一条；旧断言里 glob 有结果仍然
  成立）。若它变红，说明名单改动越界了，停下来查。
- 逐条跑，别并行跑 smoke（并行负载会造成 mux 握手假超时）。
- 收尾：`Status: done`，在文件底部 `## 结果` 写下改了哪些行、跑了哪些命令、结果如何。
