# 01 投影：`pendingApprovals` 只报受闸调用

Type: task
Status: done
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

## 结果

- 状态：done（2026-11-29）。提交：`9abd3de`（实现）、`2d2e8ae`（合入 integration）、收尾提交见分支尾。
- 改动（只改 `packages/domain/src/agent/agent.ts`，+32/−13）：
  - `danglingApprovalsOf(messages, gatedToolNames)`（约 `:2987`）：新增第二形参，只把 `toolName` 在集合里的
    悬空调用放进结果；文档改为「悬空 = 链尾 assistant 里没被回答的全部调用；问题 = 悬空 ∩ 受闸」，并
    写清恢复遍仍读 `danglingToolCallsOf`（它要关闭全部悬空调用）。
  - `Agent.danglingApprovals(session)`（约 `:2568`）：构造 `new Set(approvalToolsOf(this.approvalsOf(session)))`
    传给上面；文档补「非受闸的悬空兄弟不是问题，端点不会接受对它们的答案」。
  - `projectionOf` 的 `pendingApprovals` 派生（约 `:333-340`）：改走 `this.danglingApprovals(session)`，与
    `pendingApprovals(id)` 同源；`suspended && activeRun === undefined` 前置条件原样保留，上方注释续成
    「悬空集仍是全部，问题集 = 悬空 ∩ 受闸」的新口径。
  - `respondApprovals` 文档（约 `:2614`）：补一句「非受闸的悬空兄弟不在 `pending` 里，答案里这些 id 在此
    静默丢弃（端点先以 409 拒绝多发 id）」；行为不变。
  - 未动 `danglingToolCallsOf` / `resumableOf` / trigger 端点 / `ToolManager`；无新字段、无缓存。
- TDD 先红：临时探针（`scripts/tmp-01-probe.ts`，未提交、跑完即删）挂一个审批表 `{read: true}` 的会话，
  账本里一条 assistant 带 `read`（受闸）+ `glob`（非受闸）两条无结果调用。改动前 `pendingApprovals` 报两条
  （红），改动后只报 `read` 一条、全不受闸时报 0 条（绿）；`resumable` 两侧都仍为 true。本票不落正式
  smoke 断言的原因：票 02 之前未受闸的兄弟仍有结果，名单改动在 `smoke-approval.ts` §7 不可观察；spec
  「测试」把该节改写与混批卡片断言分给票 02，跨票回归由票 06 兜底。
- 命令与结果（逐条、非并行）：
  - `npm run check` → exit 0（tokens ok、layering ok）
  - `node scripts/smoke-approval-endpoint.ts` → exit 0
  - `node scripts/smoke-approval-queue.ts` → exit 0
  - `node scripts/smoke-approval.ts` → exit 0（含 §7 的旧断言，如票面预期）
  - `node scripts/smoke-session.ts` → exit 0
  - `git merge integration/atomic-tool-batch` → 合并提交 `2d2e8ae`，无冲突（带入票 05 的卡片文案与 02/03/05
    的票面更新）；合入后上面五条全部重跑，仍全部 exit 0。
- 审计/偏差：只改票点名的 `agent.ts` 与票面；探针不进提交。`projectionOf` 与 `danglingApprovals` 各自经
  `resolveSettings` 现读一次设置，两次读在同一同步帧内，值与同一份投影一致——没有新增缓存或簿记。

