# 0104：工具批去掉聚合袋、结果收尾摊开、懒加载策略回编排层

日期：2026-12-01 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；工具 / 审批 / 恢复 / 指示 /
会话系列十六条 smoke 全绿，既有红同色——逐条见「验证」）

编号说明：`0103` 是落笔时的最高号，本篇取 `0104`，与相邻编号无取代关系。

**2026-12-01 落地后的形状调整（决定 1 的空批判据、决定 6 的加载住址）**：引擎里那一批读成三步，
执行与懒加载拆成两个方法；同日再细分一步，把判定与副作用分家——

- `Agent.beforeExecuteToolCalls` 只判定：截断的批直接标成参数错误，其余交 `ToolManager.beforeExecuteToolCalls`
  做整批解析、校验与审批；交回一只 `BeforeToolCallResult`（`suspended` / `hasArgumentError`），不发事件、
  不写结果。判定段只读调用、不改它，所以调用点手里那批原样进执行段，不必随决定再传一次。
- `Agent.executeToolCalls` 按两个标志产生副作用：截断 → `failToolCalls`，参数有错 →
  `abortToolCallBatch`（整批作废、逐个写错误结果），否则 → `ToolManager.executeToolCalls` 整批全跑；
  中止则一条结果都不写。`turn_end` 与「要不要再要一个响应」仍归循环。
- `Agent.afterExecuteToolCall`（原 `loadNestedInstructionsForBatch` 整体并进来）在批之后加载项目
  指示，带自己的两道门（`length` 截断的批、空批）；停驻的批由循环挡在执行之前。
- `ToolManager` 的批入口从三个变成五个：`beforeExecuteToolCalls`（判定）/ `executeToolCalls`（执行）/
  `abortToolCallBatch`（作废）分家，`failToolCalls` / `recoverPendingToolCalls` 不动；
  `BeforeToolCallResult` 住 agent 根 `types.ts`，`PreparedToolCall` 仍留在 `manager.ts` 里不导出。

判定顺序与三条短路、时机（`turn_end` 之前）、触发口径（只看 tool call、不看成败）、策略住址（目录链 /
去重 / 候选文件名单在 `Agent`）一字未动。「`executeToolCalls` 与批是一个整体」那条理由按新形状撤回：
现在按环序读循环——判定、执行、懒加载各一行——比按方法名找「为什么挂起的批没有加载指示」更直接。

取代：

- [0089](0089-tool-batch-into-tool-manager.md) **决定 2**（一只 `ToolBatchContext` 是批与会话之间的全部
  接口）、**决定 3** 的 `Agent.toolBatchOf` 打包点、**决定 6** 里 `ToolBatchContext` 的类型与导出住址、
  **决定 7** 的探针形状（探针暴露 `handleEvent` 取代 `toolBatchOf`）。决定 1 的批住址、决定 4 的「审批
  映射每批现读一次」一字不动。
- [0102](0102-event-outlet-renamed.md) **决定 6**（「保留 `emitToolResult`」）。
- [0101](0101-nested-instructions-load-on-demand.md) **决定 4** 的策略住址（`instructionsBelow` /
  `collectBelow`）、**决定 6** 的账本标题口径（相对 `cwd` → 绝对路径）、以及决定 1 表里「一批工具执行
  完、`turn_end` 之后」的**时机**。

没有被取代的：

- [0083](0083-dispatch-event-only-outlet.md) 的**唯一出口**——事件仍只有 `Agent.handleEvent` 一处落账并
  扇出。本篇只改「它怎么被递进工具服务」：从一只捕获会话的闭包，改成直接递方法本身。
- [0090](0090-atomic-tool-batch.md) / [0094](0094-prompted-run-closes-dangling-calls.md) 的批与审批语义；
  三条短路、停驻位、恢复遍的配对续跑全部原样。
- [0101](0101-nested-instructions-load-on-demand.md) 的行种类、触发口径（只看 tool call、不看成败）、单份
  40,000 字符上限、投影形状（无消息 id 的 user 消息）、「已加载」是推导量。
- [0011](0011-tool-manager-instance-table.md) 的实例表与「生产代码唯一 `Tool.execute` 调用点」；
  [0096](0096-project-instructions-arrive-as-a-context-message.md) 的请求形状；[0035](0035-ledger-sinks-below-port.md)
  的「账本下沉、窗口是投影」。

## 背景

四刀各自独立，写在一篇是因为它们同一天落地、在同一条链上，而且互相咬合：出口直传要用到「`handleEvent`
可以是类字段箭头函数」，懒加载的新位置又要用到「`executeToolCalls` 有 early-return」。

1. **`runLoop` 的工具批段太长。** 流事件之后那一段同时做了六件事：判有没有调用、判要不要判失败、打包
   执行上下文、执行、置挂起位、把指示折进账本。读循环的人要跨过它才看得见「要不要再要一个响应」。
2. **`ToolBatchContext` 是全仓唯一的聚合袋。** 0089 当初选它是有理由的（「新增一项批级事实只改这只
   类型」），但它随后长成了八个方法的共同尾巴，而多数方法只读其中一样；`toolBatchOf` 还为此造了一只
   捕获会话状态与账本的闭包——正是 [0083](0083-dispatch-event-only-outlet.md) 那句「没有 sink 值在方法
   之间旅行」想避免的形状。仓库的既定口味是「不传聚合袋、谁用谁收参数」（`AGENTS.md`、`CONTEXT.md` 的
   `_Avoid_: 参数袋`），这一处是唯一的例外，而它现在已经不是最省的那条路。
3. **`emitToolResult` 把五处收尾藏在一次跳转之后。** 五处（作废、截断判失败、恢复遍、串行、合成的否决）
   的 `tool_execution_end` → `message_start` / `message_end` 只有一种形状，读的人却必须跳到另一个方法
   才看得到顺序。
4. **懒加载的策略横跨两个包。** 端口在 `cwd` 与「已加载」上做去重和排序，管理器再做一遍深度排序；
   「碰过哪个目录、按什么顺序读」其实是编排层的事实（只有它有 `cwd` 与账本），却被切成了两半。

## 决定

1. **批的执行段抽成 `Agent.executeToolCalls`。** 签名
   `(sessionState, session, toolCallList, truncated, context, signal) → Promise<ExecutedToolCallBatch>`。
   `turn_end` 与「要不要再要一个响应」留在循环（前者要 assistant 消息本身，后者的判据是
   `hasMoreToolCalls`），停驻位（`sessionState.suspended`）与项目指示的懒加载进方法。空批不打包执行
   上下文：调用点先判，空批直接 `{ messages: [] }`，`turn_end` 仍带着空结果落一次。
2. **撤掉 `ToolBatchContext`。** 三个入口与全部私有步骤收平铺实参，一样一个，谁读谁收：

   | 入口 | 实参 |
   |---|---|
   | `executeToolCalls` | `toolCallList`、`declaredTools`、`cwd`、`approval`、`signal`、`sessionState`、`session`、`handleEvent` |
   | `failToolCalls` | `toolCallList`、`sessionState`、`session`、`handleEvent` |
   | `recoverPendingToolCalls` | `dangling`、`recovery`、`declaredTools`、`cwd`、`approval`、`signal`、`sessionState`、`session`、`handleEvent` |

   其余私有步骤（`abortToolCallBatch`、`closeBatchAsUnanswered`、`executeToolCallsSequential`、
   `executeToolCallsParallel`、`executePreparedToolCall`、`synthesizeToolResult`）各收它真正往下用的
   那几样，不再整只袋子往下传。
3. **事件出口是 `Agent.handleEvent` 本身。** 它改成类字段上的箭头函数
   （`private readonly handleEvent = async (...) => {}`），`this` 在构造时绑定，所以调用点直接递
   `this.handleEvent`，不必再为它现造一只闭包。工具服务收的类型是文件内的
   `ToolEventOutlet = (sessionState, session, agentEvent) => Promise<void>`——名字说清它是「一只可以
   被交出去的事件处理器」，不是第二套出口。
4. **结果收尾摊开。** 五处各自写 `tool_execution_end` → `createToolResultMessage` →
   `message_start` / `message_end`，删掉 `emitToolResult`；`synthesizeToolResult`（合成的否决与「没等到
   结果」）保留，内部同样摊开。并行路径本来就不走 `emitToolResult`（它要把 end 与消息对拆开），这一条
   不动。
5. **懒加载的策略回编排层。** 端口 `collectBelow(cwd, absDirectory)` → `readInstruction(absPath)`（只读
   一份，不查清单、不走目录链、不判 `cwd` 边界）；管理器 `instructionsBelow(cwd, absPaths, loaded)` →
   `instructionAt(absPath)`（只读一份、套外框与 40k 截断）；目录链、去重、深度顺序、逐目录点名候选文件
   由 `Agent` 的 `instructionDirectoriesOf` / `instructionKeyOf` / `loadNestedInstructions` 做。
   `NestedInstruction` 类型随之删除——它的三个字段现在分散在三个地方，凑成一只类型只为了让端口交回它。
6. **懒加载的时机与标题。** 从 `turn_end` 之后挪到 `turn_end` 之前（在 `executeToolCalls` 里、停驻
   early-return 之后）：批的执行、它的挂起位与它的指示加载是同一件事，把它们放在一个方法里，循环才只剩
   循环。账本正文的 `###` 标题改成**绝对路径**（`instructionAt` 不认识 `cwd`，算不出相对路径，而正文里
   得有个能指回文件的标题）；`instruction_loaded.path` 仍是**相对 `cwd` 的显示路径**，规则由公开的
   `InstructionsManager.labelOf` 提供——窗口那行提示不该出现盘符。
7. **改名 `toolCalls` → `toolCallList`**（编排层、工具服务、`infra/src/llm/api/transform-messages.ts` 的
   局部变量）：`s` 结尾的复数是集合的旧写法，仓库现在用 `…List`。

## 被否决的选项

- **保留 `ToolBatchContext`，只在它上面加字段。** 那正是 0089 的理由（「新增一项批级事实只改这只类型」），
  而这一年里它没有加到一项新事实，却已经让八个方法各背着一只袋子。判据应该是「这个类读不读它」，
  而不是「省不省一次签名改动」。
- **只摊开三处串行收尾，保留 `emitToolResult` 给并行路径。** 并行路径本来就不走它；留着它只服务四处，
  而四处里两处（作废与截断判失败）的事件序列本来就一模一样，摊开之后各写一遍反而更接近读代码时的
  顺序。
- **让 `instructionAt(absPath, cwd)` 收 `cwd`，标题用相对路径。** 那就把 `cwd` 塞回管理器，而「谁碰过
  哪个目录」是编排层独占的事实；两处都要 `cwd` 只会让边界更糊。标签另有消费者（窗口），所以给它单独
  一个方法，而不是让正文标题兼职。
- **让 `instruction_loaded.path` 用绝对路径。** 一处真相的诱惑，代价是窗口那行提示变成
  `已加载 \`C:\…\CLAUDE.md\``；[0101](0101-nested-instructions-load-on-demand.md) 决定 6 的口径是对显示
  友好的，而编排层本来就有 `cwd`。
- **把懒加载留在 `runLoop`，只抽执行段。** 那 `executeToolCalls` 与「批」就不是一个整体：挂起位在方法
  里、加载在方法外，读者还得回循环里找「挂起的批为什么没有加载指示」。（2026-12-01 形状调整后走的正
  是这条，但加载落成自己的方法 `Agent.afterExecuteToolCall`、循环里只是顺序的两行——见文首注记。）
- **把 `ToolEventOutlet` 换成公开类型、住 `types.ts`。** 它只是本文件三个入口的签名缩写，没有第二个
  消费者；搬进类型之家会让「唯一类型之家」多一只没人导出的类型。

## 后果

换来的：

- **批的实参在调用点一眼看全。** 没有一只「要读它的类型才知道有什么」的袋子；`this.handleEvent` 递过去
  就是递那个方法，没有一层包装。
- **`runLoop` 只剩循环该做的事**：取走点、请求、`turn_end`、要不要再要一个响应。
- **端口的懒加载面只剩「读一份」。** `readInstruction` 不解释清单、不解释目录、不解释 `cwd`；边界留在
  有边界知识的那一层。
- **事件与结果收尾在同一个方法里读得完。** 五处的顺序不再需要一次跳转。

背上的（逐条是代价，不是附带说明）：

- **`ToolManager` 现在收 `SessionState` / `Session`。** 它一个字都不读，只为转交给出口——但 0089 的
  「不 import `SessionState` / `Session`」因此**字面失效**，边界从「不认识会话」退成「不读会话」。代价
  已经出现在测试上：`smoke-tools` 里那条无会话的批只能传 `undefined as never, undefined as never`。
- **三个入口 8 / 9 / 4 个位置参数。** 相邻实参的类型互不相同，所以顺序写错大多会被 `tsc` 挡住；但读
  调用点时仍要数位，而新增一项批级事实现在要改三个入口加四条私有步骤，不是改一只类型。
- **五处结果收尾是五份拷贝。** `emitToolResult` 存在时它们只有一种形状；现在改一句措辞要改五处。「每处
  显式」换来的是「每处都可能单独漂移」。
- **`Agent` 现在拥有懒加载的存储策略**（目录链、候选名单、跨平台大小写折叠）。端口那一侧的原话——
  「判定『严格在 `cwd` 之下』要路径算术与逐目录 stat，都是存储事实」（[0036](0036-agent-repository-one-interface.md)）
  ——在这一条上被推翻了；`instructionKeyOf` 也因此复刻了 infra 的 `absPathKey` 口径。
- **`instruction_loaded` 的帧序变了**：它现在排在 `turn_end` 之前。窗口只把它当一行 note、顺序不影响
  渲染，但订阅方若按「turn 结束才刷新」的假设写，会在 `turn_end` 之前先看到一行。今天没有这样的订阅方。
- **`Agent.handleEvent` 成了全仓唯一的类字段箭头方法。** 它不是原型方法，`this` 在构造时绑定；读代码的
  人要知道「它为什么可以裸递」。这也是它唯一的存在理由。

## 不可逆性与代价

四刀互相咬合（出口直传依赖箭头函数字段，懒加载的新位置依赖 `executeToolCalls` 的 early-return，结果收尾
的摊开依赖实参已经摊平），所以回滚只能整体反向：重造 `ToolBatchContext` 与 `toolBatchOf`、恢复
`emitToolResult`、把 `instructionsBelow` / `collectBelow` 放回端口与管理器。单独撤回其中一刀会让另外三刀
多出一次不必要的绕行。

**永久的部分**：`handleEvent` 的类字段形状、`ToolEventOutlet` 这个名字、以及「批的实参逐样递」这条口径
——以后往批里加一项事实，形状已经定了，不会再回去讨论要不要聚合袋。

## 验证

- `npm run check` 四步**全 exit 0**：两次 `tsc`、token 审计（`137 defined, 111 referenced`）、分层守卫
  （`ok`——它不拦「工具服务收会话」，因为那条禁令是 ADR 的、不是守卫的）。
- 本次实跑十六条 smoke，全部 exit 0：`smoke-instructions-nested`（懒加载的加载 / 去重 / 压缩 / 分支 /
  上限）、`smoke-tools`、`smoke-approval`、`smoke-approval-recovery`、`smoke-approval-queue`、
  `smoke-resume`、`smoke-replay`、`smoke-session`、`smoke-ledger-view`、`smoke-prompt-content`、
  `smoke-subscribe`、`smoke-frame`、`smoke-modes`、`smoke-settings`、`smoke-branch`、`smoke-skills`。
  都不需要供应商密钥。
- 既有的失败与 `HEAD` **逐条同色**：在改动前的树上用 `git stash` 复跑同样四条，失败行一模一样——
  `smoke-stream` 3 条（两条 `405` / `404` 与随之而起的 `TypeError`）、`smoke-boot` 2 条
  （`/api/sessions/current` 期望 404 实得 405，以及它早退后泄漏的句柄）、`smoke-projection` 1 条、
  `smoke-liveness` 1 条。都不是这一篇引入的。
- **没有新增缝。** 四刀里三刀是住址与形状变更（批次抽方法、去聚合袋、策略搬迁），可观测行为只变了
  两处：懒加载的帧序（上面「后果」里记了）与账本正文的标题（`smoke-instructions-nested` 的四处断言
  改成绝对路径）。显示路径那一处由同一条 smoke 的旧断言继续守着。
- 先例：[0082](0082-runinput-retired-two-arguments.md) / 0089 / [0102](0102-event-outlet-renamed.md) 那几刀都是
  纯重构，落地时只跑既有 smoke、不新增缝；本篇沿用同一口径。
