# 0087：工具审批是引擎的显式一步——不再是 `before_tool` 的一个处理器

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` exit 0；`smoke-approval` /
`smoke-approval-endpoint` / `smoke-approval-queue` / `smoke-approval-recovery` / `smoke-resume` /
`smoke-session` / `smoke-sessions` / `smoke-tools` / `smoke-tool-settings` / `smoke-modes` /
`smoke-replay` / `smoke-ledger-view` / `smoke-prompt-content` / `smoke-subscribe` / `smoke-settings` /
`smoke-skills` 全 exit 0；`smoke-projection` 一条与 `smoke-stream` 三条仍红，与改动前同色）

取代：[0041](0041-hooks-subpackage.md) 里「`before_tool` 就是审批闸门」的那半、[0072](0072-tool-chain-retired.md)
决定 2 / 3 的「裁决直接调 `this.decideBeforeTool`」，以及 [0086](0086-batch-approval-per-call-decisions.md)
决定 1 / 2 里「在 `prepareToolCall` 内就地调 `this.hooks.apply`」的**机制句**（0086 的批语义不变：
整批先校验、要问人的留作问题、其余照跑、逐调用裁决）。

没有被取代的：[0005](0005-stateless-session-architecture.md) §5 的结束重启与「审批是派生的、从不持有」、
[0070](0070-resume-run-start-and-live-approvals.md) 的「继续」语义、0086 的全部批规则、三条 hook 接缝
本身（`context` 与 `after_tool` 原样，`before_tool` 保留为「宿主只能拒绝」的缝）。

**2026-11-29 注**：那三条接缝已随 [0088](0088-hook-surface-retired.md) 整体退场。本文的审批决定
（引擎自己的 `toolCallIdsAwaitingApproval` 一步）不变；决定 3 / 4 里 `before_tool` 的半由此失效。

**2026-11-29 注（[0089](0089-tool-batch-into-tool-manager.md)）**：住的类变了——审批那一步迁进
`ToolManager.toolCallIdsAwaitingApproval`，因为它回答的是「这一批里哪些要问人」，而批已经归工具服务。引擎保留
它作为显式一步的两个事实：**有效审批映射由引擎现读**（`Agent.toolBatchOf`，一次一批）、**调用点固定**
（`executeToolCalls` 的第二段与恢复遍各一次，仍不经任何注册表）。决定 2 的三条规则与
`ReadonlySet<string>` 返回值不变。

**2026-11-29 注（[0090](0090-atomic-tool-batch.md)）**：决定 2 的两条规则与 `ReadonlySet<string>` 返回
值不变；答案表形参随 0090 删除，第三条规则（答案点名的调用不问）由恢复遍的否决 / 自动放行判定承担。
其中由恢复遍处置 deny 的那半——「拒绝只关闭它点名的那一个」——由 0090 取代：答案里任一条 `approved:
false` 即整批作废，已 grant 的也不执行。批停驻时整批不执行、一个结果都不写，`pendingApprovals` 只报
悬空里受闸的那些。

取代它的是：引擎里与 `prepareRequest` 同级的一次显式声明 `Agent.approveToolCalls`。

## 背景

审批此前是 `createSessionAgent` 经 `installDefaultHooks` 装上的一个 `before_tool` 处理器：它调
`Agent.authorize` 读本会话的审批映射，要问就返回 `{ suspend: true }`。

三个问题，都在「产品的核心行为住在一条可选扩展点上」这一件事下面：

1. **读代码要先知道工厂装了什么。** `createHooks()` 交回一张空表，审批却依赖一个默认处理器——引擎
   停不停、等不等人的回答，取决于一个不在调用点上的注册动作。
2. **`suspend` 成了公开协议的一部分。** 谁能注册 hook，谁就能让一趟运行停驻；`suspend` 与 `block`
   谁胜出只能靠注释约定（「suspend 胜出」）。任何宿主或测试随手加一个处理器，都能改掉审批的语义。
3. **一个接缝混了两件事。** 宿主的拒绝（策略层）与产品的审批（产品层）同住在一条链里，顺序被
   接口定死成「闸门先」，于是 0086 想要的「跑不了的调用从不被问」只能在调用点另守一遍。

## 决定

1. **审批是 `Agent.approveToolCalls`。** 它是 `executeToolCalls` 的第二段（准备 → 审批 → 执行），
   恢复遍也显式调它一次；形状与 `prepareRequest` 同级——一个私有方法、一个确定的调用位置、不经过
   任何注册表。
2. **它只回答一个问题**：这一批里哪些 `toolCallId` 要问人。返回 `ReadonlySet<string>`，不写回入参、
   不改动任何东西；三条规则在方法体里直接读得出来——跑不了的调用不问（`failure` 不进结果）、答案
   点名的调用不问（grant 即授权，deny 由恢复遍合成结果，根本不走这里）、其余按本会话的审批映射问。
   审批映射一次现读，整批共用。
3. **`before_tool` 收窄成「宿主只能拒绝」**：结果类型只剩 `{ block?: { reason } }`。`suspend` 从类型里
   删除（停驻是引擎的决定，不是扩展点能给的），`args` 也删除（引擎从来不施加它，留着是陷阱）。
4. **顺序固定为：解析 / 校验 → `before_tool`（拒绝）→ 审批 → 执行 → `after_tool`。** 被拒绝的调用
   不进入审批——被人拒掉的调用不该再去问人。
5. **默认处理器与 `Agent.authorize` 删除。** `createSessionAgent` 不再有「构造之后再装默认值」的第二
   步；`createHooks()` 交回的表是空的，三条接缝全部只属于宿主。

## 后果

- 「审批是产品行为」从约定变成结构事实：公开类型里没有 `suspend`，宿主注册多少处理器都撤不掉审批，
  也造不出一次停驻。
- 读引擎的人不需要知道工厂装了谁：工具批的三段（准备、审批、执行）在 `executeToolCalls` 里一眼到底，
  悬空集等于问题集这件事也仍然由结构保证（0086）。
- `Agent.authorize` 这个公开方法消失——它只为那个处理器存在。审批映射的读取点仍然只有一个
  （`Agent.approvalsOf`）。
- **代价一：宿主失去「用 hook 让运行停驻」的能力。** 测试曾用这条缝制造停驻（`smoke-approval-recovery`
  的探针），现在改用审批映射驱动——更真实，也不再需要一条能改语义的测试缝。
- **代价二：`block` 严格先于审批。** 以前两者并存时 suspend 胜出（先问人、批了再说被拒），现在被拒
  的调用从一开始就不是问题。语义更直白，但「既想拦又想让用户拍板」这种编排没有位置了——要么拦，
  要么问。
- 恢复遍的形状不变，只是「重新挂起」的判据从 hook 的答案换成审批那一步的返回值。

## 不可逆性与代价

`before_tool` 的结果类型收窄是公开类型的破坏性变更：宿主若曾依赖 `suspend`（或 `args` 改写），只能
改走审批映射（模式里的 `approval`）——那恰好是产品本来的表达方式。反过来说，这项变更把所有「能让运行
停住」的权力收进了引擎：想让某个工具要审批，改设置；想拦掉一个调用，加 `block` 的 hook。两者不再能
互相假装。
