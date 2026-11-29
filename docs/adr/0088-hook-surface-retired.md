# 0088：hook 面整体退场——等下一次大迭代有真实消费者再设计

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0；`smoke-session` 与 `smoke-tools`
全绿；`smoke-approval-recovery` 的注释同步）

取代：[0041](0041-hooks-subpackage.md) 全部（hooks 子包、`createHooks` 注册表、`HookMap` 族、
R2 的第八个扫描面）；[0087](0087-approval-is-an-explicit-step.md) 决定 3 / 4 里「`before_tool` 收窄成
宿主拒绝」与「顺序里过 `before_tool`」两半；[0016](0016-loop-is-orchestration.md) 第 122 行的
「hooks 三动词回调」措辞；[0049](0049-spill-decision-into-context-manager.md) 的
`archiveToolResult`（hook 侧的显式归档入口）随之删除。

没有被取代的：0087 的全部审批决定（`toolCallIdsAwaitingApproval` 仍是引擎的显式一步）、0005 §5、0070 的
「继续」语义；写边界的 `spillIfOversized` / `boundToolContent` / `spillPathFor`；0006 的「审批不靠
扩展点」现在字面成立。

## 背景

`context` / `before_tool` / `after_tool` 三条接缝自 2026-11-22 起是 `agent/hooks/` 子包（ADR-0041）。
2026-11-29 的 0087 把审批从 `before_tool` 里拿走之后，那条接缝只剩 `{ block?: { reason } }`——`args` /
`terminate` / `suspend` 都删了，一个四字段的 patch 对象塌成单字段。

但整个仓库里**没有生产者**：`createHooks()` 交回一张空表，`createSessionAgent` 不装任何默认处理器，
唯一注册过它的是 `scripts/smoke-session.ts` 的两个练习。与此同时，形状开始被当成真问题讨论：
`{ block?: { reason } }` 被读成「不清晰」——决定名藏在一个可选对象里，理由再嵌一层。对 13 家同类
agent 的调研（[`.scratch/hooks-api/research/other-agent-hooks.md`](../../.scratch/hooks-api/research/other-agent-hooks.md)）
显示：拦截型 hook 的业界形状是「决定字段 + 理由」的显式枚举（`permissionDecision: "deny"` +
`permissionDecisionReason`、`{ deny: "理由" }`、`{ action: "reject-and-continue", message }`），且审批
普遍单列一个事件——这恰好是我们已经有的切法。

结论是：**接口形状是给想象中的宿主设计的**。没有真实消费者时，形状定不下来，维护成本却是持续的
（类型、三处施加点、一条架构小节、R2 的第八个扫描面、两个 smoke 练习）。

## 决定

1. **删除 hook 面**：`HookMap` / `HookName` / `HookEvent` / `HookResult` / `Hooks`、`createHooks`，以及
   `packages/domain/src/agent/hooks/` 整个子包。
2. **删除三处施加点**：`prepareRequest` 的 `context` 改写、`prepareToolCall` 的 `before_tool`、
   `finalizeExecutedToolCall`（整段删除，三个调用点直接用执行结果）。
3. **删除它的接线**：`AgentConfig.hooks` 字段、`agent-internals` 的 `hooks` 探针、
   `scripts/smoke-session.ts` 的两个 hook 练习。
4. **`archiveToolResult` 一并删除**：它唯一的用途是 `after_tool` 处理器把超大结果归档并把路径放进改写；
   接缝没了，这个入口没有别的调用方。`spillPathFor` 保留（`ContextManager` 与 smoke 用它核对布局），
   写边界的 `spillIfOversized` / `boundToolContent` 不动。
5. **把「hook 面」写进 `AGENTS.md` 的「第一版不做」清单**：下一次要加，先改那条规则与架构文档，再动
   代码——与委派（子代理）、插件、MCP 同一条门槛。

## 被放弃的选项

- **留着不动，只修返回值形状**（`{ deny: string }` 等）：改动最小，但留下一个没人用、会误导人的公开
  类型；`createHooks()` 的空表让读代码的人以为存在扩展点，而这一轮的「返回值不清晰」正是这么来的。
- **只保留 `context`**：它同样没有消费者；留一条空缝只是把同一个问题缩小。
- **先定形状、等宿主来**：上一轮就是这么做的，而没有消费者时形状只能靠猜。
- **用抛异常当拒绝**：`prepareToolCall` 的 `catch` 曾把处理器抛出的异常变成错误结果（OpenCode v1 的
  协议），绕过注册表、后面的处理器不跑。随接缝一起消失，不是需要保留的兼容面。

## 后果

- `agent/types.ts` 少一节；`agent/agent.ts` 少一个字段、三处施加点、一个方法、一个 try/catch 分支；
  `index.ts` 的公开面少七个符号（五个 `Hook*`、`createHooks`、`archiveToolResult`）。
- R2 的扫描面回到七个子包；`AGENTS.md` / `CONTEXT.md` / `docs/architecture.md` 的布局、词汇与「扩展点」
  一节同步。
- 宿主失去三条能力：改写请求上下文、否决一次工具调用、改写工具结果。本仓库里没有这样的宿主；下一次
  大迭代若还要它们，形状由真实需求决定，调研报告是起点。
- **覆盖损失如实记下**：`smoke-session` 的 `after_tool` 练习顺带断言过「会话文件只有六种 v5 entry」。
  删掉后这条断言没有等价替代——接口行为不再需要它，但确实少了一条端到端覆盖。

## 不可逆性与代价

机械可逆：`git revert` 即回到 0041 + 0087 的形状。没有 wire、盘上格式或对模型/客户端的行为变化——
被删的三条接缝在仓库内本来就是空操作（空表、无默认处理器），smoke 之外没有任何注册。真正的代价是
「宿主扩展点」这个能力暂时不存在，以及 `smoke-session` 少约 150 行测试。
