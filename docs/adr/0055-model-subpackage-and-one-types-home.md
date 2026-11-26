# 0055：model 子包（原 llm）与 agent 包唯一的类型之家

日期：2026-11-24 · 状态：已接受，**已落地**（`npm run check` 绿——tsc 两份工程、check-tokens、
check-layering 全过；smoke-boot / smoke-tools / smoke-sessions / smoke-skills / smoke-stream /
smoke-model-manager 全绿，产品行为零变化）

调整：[0054](0054-llm-subpackage-model-cluster.md)（子包名 `llm` → `model`，编成与职责不动）；
**取代** [0043](0043-type-homes-in-owning-subpackage.md) 的「单主子包的类型住该包自己的 types.ts」
（那七份文件已删除，形状并入根 `types.ts`）；收窄 [0033](0033-per-package-types.md) 在 domain 的
措辞——`agent/types.ts` 不再只是「共享内核」，而是 agent 包唯一的类型住址。
不取代：0053 的端口统一与流式契约、0054 的「模型簇管理住子包、发请求零知识」、
[0036](0036-agent-repository-one-interface.md) 的端口归一、R2 的「子包互不 import」。

## 背景

0033 立「每包一个 `src/types.ts`」，0043 把它推进一步：在 domain 内部，**单主子包**的类型住该子包
自己的 types.ts（会话行/分支族在 session、hooks 契约在 hooks、diff 报告在 tool、`Skill` 在 skill、
`ProjectInstructionFile` 在 instructions、`SystemPromptInput` 在 systemprompt、`ContextRequest` 一族
在 context）。理由是「定义归定义属主」：谁的语言谁保管，编排层与上层从属主导入。

落地两年（十个月）后读包的成本换了形状：R2 已经规定**子包只准 import 根**，所以这些「自己的
types.ts」从来不是隔离墙——它们只是根之外的第二处住址。结果是同一个形状在三个方向上被引用时
（子包 ← 编排层 ← 根门面），读者要在 7 份小文件与 1 份大文件之间来回跳；`tool/types.ts` 甚至要
反向 import `./manager.ts` 的 `BashSettings` 才能说清 `ToolRunContext` 的邻域。而「该住哪个包」成为
每次新增类型都要重开一次的小辩论——形状的归属往往横跨两三个包（`SessionRow` 被 session、infra、
wire 三方消费，`FileDiff` 被 tool、编排层、web 三方消费）。

同时 0054 回归的 `agent/llm/` 与 infra 的 `llm/`（pi-ai 裁剪副本的网络半）同名异义：一个是「模型
列表与配置的管理」，一个是「wire 机械」。读 `AGENTS.md` 的人要在两处 `llm/` 之间靠上下文分辨。

## 决定

1. **`agent/llm/` 改名 `agent/model/`**：`model-manager.ts`（`ModelManager`）、`rows.ts`（行与目录
   管理词汇）、`index.ts` 三个文件原样搬家，编成与职责不动（0054 原样有效）。子包清单仍是**八个**；
   check-layering 的 R2 子包清单同步改名。根 `model-wire.ts`（wire 半）与 `model-port.ts`（端口）
   不受影响——它们的名字本来就在说「模型」，与子包名一致，不是巧合。
2. **七个子包的 types.ts 并入根 `agent/types.ts`，文件删除**：context / hooks / instructions /
   session / skill / systemprompt / tool。每一节在根文件里带自己的标题与「原住址」注记，JSDoc 原样
   保留（只改「住址」那类元注释）。根 `types.ts` 自此是 **agent 包的限界上下文**：共享内核 +
   引擎与 hook 契约 + 编排层与设置组合 + 八子包的全部形状。
3. **子包的 import 一律指根 `../types.ts`**：R2 的合法住址清单从「根 `types.ts`、根
   `agent-repository.ts`、根 `model-port.ts`、根 `model-wire.ts` + 自己的 types.ts」收成前面**四处**。
   check-layering 的判定逻辑不变（它认的是「落点是不是合法住址或自己包内」），只是那份清单里少了
   「自己包的 types.ts」这个隐含项——文件已经不存在。
4. **运行期 helper 随形状同住**：`tool/types.ts` 里的 `textResult` / `throwIfAborted` 并入根的 tool
   节。先例是 `contentText` / `describeToolCall` / `uuidv7` / `clearedToolResultText`——它们也住在
   根 `types.ts` 而形状之外还带行为。根 `types.ts` 仍是运行期叶子：指向子包的边全是 `import type`，
   编译期即抹掉。
5. **对外零改形**：`@my-agent/domain` 门面的出口名一个不动，来源改指根 `types.ts`；trigger / infra /
   web / scripts 的 import 一行不改（它们走包名）。

## 决策记录

- **为什么不是「留 types.ts 只做 re-export」**：那等于把每份文件变成一行转发加一段注释——形状的
  **事实源**仍只有一处，却多出七个必须维护的中转站；而且 R2 会继续把它们当住址，「住哪个包」的
  辩论照旧。删掉比转发诚实。
- **为什么「定义归属主」在这里不成立**：属主纪律管的是**权威**——谁的规则谁定（session 管账本、
  tool 管工具、context 管预算）。类型不是规则，是词汇；而 R2 已经规定子包只读根，词汇的实际消费
  方式早就是「所有人对着同一份读」。把词汇摊在七处只增加了寻址成本，没有增加任何隔离。
- **为什么名字是 model 而不是 models**：它装的是一个簇的管理面（一只持有者 + 行的词汇），单数；
  与兄弟子包 `session` / `skill` / `tool` 的命名法一致。
- **为什么 `model-wire.ts` 不一起搬进 `model/`**：session 子包要经 R2 取 `Model` / `ModelChoice`，
  落进 `model/` 就断（子包互不 import）；且 wire 半是端口契约的一半（`request` 的参数类型），属
  请求的协议面、不属目录管理面——0053 / 0054 的结论原样有效。

## 后果与代价

- 形状只有一个家；新增类型的第一个问题从「住哪个包」变成「放哪一节」。
- 三处一致：`agent/types.ts` 的节标题、门面 `index.ts` 的出口注释、check-layering 的 R2 说明。
- 代价两条：根 `types.ts` 从 1671 行长到约 2400 行（靠节标题分章，靠 JSDoc 保留原住址）；类型与
  实现文件的物理距离变大——读 `context/manager.ts` 时要跳到根文件看 `ContextRequest`。
- 改回来要动：七份 types.ts 的重建、根 `types.ts` 的七节删除、八个子包内的 import、门面
  `index.ts`、`agent-repository.ts`、`wire.ts`、`agent.ts`、check-layering 的注释、本篇与
  0033 / 0043 / 0054 的注记、AGENTS.md / architecture.md / GLOSSARY.md。

## 被放弃的选项

- **只删「单主」的那四个（session / hooks / tool / skill），保留 context / instructions /
  systemprompt 的 types.ts**：留下的是同样的问题，只是少跳四次——半途的方案会让下一个读者以为
  那条界线有含义。
- **把根 `types.ts` 也拆成 `types/` 目录（每节一个文件）**：等于把刚删掉的七份文件换个位置重建，
  而且 R2 要把整棵目录列为合法住址——形状分散与守卫放宽同时发生，是这份 ADR 要避免的那笔交易。
- **`model/` 之外再留一个 `llm/` 别名目录**：两个名字指一个东西，比改名本身更需要解释。
