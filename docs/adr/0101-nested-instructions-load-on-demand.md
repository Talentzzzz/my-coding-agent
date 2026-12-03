# 0101：cwd 之下的项目指示按需进对话——懒加载走账本行，不进 system prompt

日期：2026-11-30 · 状态：已接受（已落地：01 / 02 / 03 三张实现票都已合入集成分支，
`npm run check` 与 `smoke-instructions-nested` / `smoke-ledger-view` 是它绿着的证据。本篇只记理由与
两条通路的分界，端口动词、事件负载、行种类与上限数字以代码与票面为准）
延伸：[0096](0096-project-instructions-arrive-as-a-context-message.md)（懒加载沿用它的外框与标签规则，
启动集那一半一字不动）。
不取代任何 ADR 的决定：0035 的「账本下沉、窗口是投影」、0037 的阶梯、0048 的收取时机、0051 的
「压缩量的是整份请求」、0081 的「窗口就是账本投影」、0082 的入参、0090 的批语义、0096 的请求形状
全部原样成立。

**2026-12-01 并入 master 时的两条注记**（本篇与 [0100](0100-compaction-reuses-the-request-prefix.md) 分头
落地，合流时才撞上）：

1. **「启动集 = `cwd` + 每一层祖先」这个前提已被 0100 取代。** 本篇从更早的基线拉出，把祖先收集当成
   不变前提；0100 那一刀把启动集收窄成**只有 `cwd` 这一层**（理由：规则来源可预测、请求开头那条检查点
   的位置因此恒定）。合流后以 0100 为准——本篇的**懒加载半边一字不动**，只是它的邻居从「`cwd` + 祖先」
   变成了「`cwd` 一层」。两条通路的界线（`cwd` 自己 vs `cwd` 之下）不变，互补性反而更干净。
2. **切点不能落在懒加载行上。** 本篇的行投影成一条**没有消息 id**、按形状是 user 的上下文消息；而
   0100 / [0097](0097-message-carries-its-entry-id.md) 的压缩要找「最新 turn 起点」并读它的行地址。
   拿懒加载行当切点就取不到行地址，整次压缩静默放弃——所以 `findCutPoint` 现在跳过它（与「检查点按
   形状是 user、按说话者不是」同一条判据，住 `context/compaction.ts`）。本篇「行没有消息 id」的决定
   不变，改的是读它的那一处。

**2026-12-01 口径变更（触发不看成败）**：决定 3 的「只认 `isError === false` 的结果」改为「只看
tool call 本身」——`read` / `write` / `edit` **不论执行成功与否**都触发：模型指名碰过那个目录，就已经
进入了那里；读不到、写被拒也一样算。不变的三条：`grep` / `glob` / `bash` 不触发；挂起（审批）的批不
触发（它在批之后那一步之前就结束了运行）；`stopReason === "length"` 的批不触发（参数按定义是截断的，
不能当路径用）。代码侧是 `Agent.loadNestedInstructions(session, absPaths)`——调用点在 `runLoop` 里把
tool call 解析成绝对路径，成功集合不再参与。

**2026-12-01 口径变更之二（[0104](0104-flat-batch-args-and-loader-policy.md)）**：决定 4 的策略住址、
决定 6 的账本标题口径与决定 1 表里的**时机**由 0104 取代——端口 `collectBelow(cwd, absDirectory)` 换成
`readInstruction(absPath)`（只读一份，不查清单、不走目录链、不判 `cwd` 边界），管理器
`instructionsBelow(cwd, absPaths, loaded)` 换成 `instructionAt(absPath)`（只读一份、套外框与 40k 截断），
目录链 / 去重 / 深度顺序 / 候选文件名单回编排层（`Agent.loadNestedInstructions` 与它的两个文件级
helper）；`NestedInstruction` 删除；懒加载从 `turn_end` **之后**挪到**之前**（在
`Agent.executeToolCalls` 之后、`turn_end` 之前；2026-12-01 形状调整后这一步住
`Agent.afterExecuteToolCall`，见 0104 文首注记）；账本正文的 `###` 标题改成**绝对路径**（折段那一侧
不认识 `cwd`）。`instruction_loaded.path` 仍是相对 `cwd` 的显示路径——决定 6 的那半不变，规则由公开的
`InstructionsManager.labelOf` 提供。行种类、触发口径（只看 tool call、不看成败）、40,000 字符上限、投影
形状与「已加载是推导量」全部不变。

## 背景

项目指示今天只有一条通路：会话的 `cwd` 加上它的每一层祖先，按 `PROJECT_INSTRUCTION_FILES`
（`AGENTS.md` / `CLAUDE.md` / `GEMINI.md` / `.cursorrules` / `.github/copilot-instructions.md`）各取一份，
折成 32k 预算的一段，由 `prepareRequest` 前置成请求开头那条 `<system-reminder>` user 消息
（[0038](0038-prompt-split-systemprompt-instructions.md)、[0048](0048-instructions-manager.md)、
[0096](0096-project-instructions-arrive-as-a-context-message.md)）。它是**运行级**的：进入循环之前收一次、
每个请求都重新前置、不进账本。

于是 monorepo 里只有两种写法：把每个包的规矩都堆进根目录那一份（预算 32k，很快撑满），或者让
`packages/web/CLAUDE.md` 这种就近的指示**永远不生效**——连把会话启动在 `packages/web` 里都只是把
这一份变成启动集，`packages/web/src/CLAUDE.md` 依旧读不到。用户要的是 Claude Code 那种效果：
根目录的规矩一直在，**碰哪个目录才读哪个目录的规矩**。README 与架构文档里那句「项目指示是工作目录的
事实」在这个尺度上不成立了：真正的事实是「这个会话碰过哪些目录」。

一个直觉的替代方案是**每请求重放**：每次装配请求时，把「这个会话已经进过的懒加载文件」重新读一遍盘、
拼进消息数组。它被放弃，理由是本篇第一条决定要回答的那件事——见下。

## 两条通路的分界

| | 启动集（不变） | 懒加载（新增） |
|---|---|---|
| 覆盖哪些路径 | `cwd` 自己 + 它的每一层祖先 | 严格在 `cwd` 之下：从被碰文件的目录向上走到 `cwd`（**不含** `cwd`） |
| 什么时候收 | 进入运行循环之前一次，每次运行重收 | 一批工具执行完、`turn_end` 之后（工具结果已落账）、取走点之前 |
| 落在哪 | 请求开头那条 user 消息，**不进账本** | 账本里的一种行，投影成**窗口里**的一条 user 消息 |
| 生命周期 | 运行级：每个请求都重新前置，压缩动不到它 | 会话级：跟着工具结果留在账本里，压缩切口一并把它折走 |
| 预算 | 32k 字符一段（ADR-0048） | 单份 40,000 字符，超了只送开头加一句指路 |

两条通路共用同一个 `<system-reminder>` 外框与同一份标签规则：标签都是相对 `cwd` 的正斜杠路径
（`labelOf`），框里那两行英文也一字不差——`As you answer the user's questions, you can use the
following context:` 与 `The user's project ships these instructions. Follow them.`。它们共用的只是
这几行文本，**生命周期不同**（运行级 vs 会话级），这正是两条通路必须分开、而不是合成一条的原因。

路径上两条通路不相交——懒加载严格在 `cwd` 之下、启动集覆盖 `cwd` 自己与祖先——所以不需要互相排除，
也不存在「同一份文件被收两次」。

## 决定

1. **懒加载的行是账本的一员，不是每请求重放的侧写状态。** 账本里多一种非消息行
   `InstructionJson { type: "instruction"; absPath: string; text: string }`（infra 的第七种行，与
   `leaf`、`compaction` 一族并排），`text` 是**已经带好外框的正文**——外框由 domain 的
   `instructions` 子包拼好，infra 不认识那个标签，只把 `text` 变成一条消息。投影是：`role: "user"`、
   单个 text block、**不带消息 id** 的消息（与压缩摘要行同一先例：它是状态的投影，不是一条消息行；
   [0097](0097-message-carries-its-entry-id.md) 的「投影给消息行挂行地址」在这里不适用，行是
   instruction 行自己）。位置就是行在链上的位置，因此天然落在触发它的工具结果之后；wire 上相邻 user
   会被 `mergeAdjacentUserMessages` 折成一个 turn，模型看到的就是「tool result + reminder」同一个
   user turn。

   **被放弃的替代方案：每请求重放。** 让 `prepareRequest` 每次把「进过的懒加载文件」重读、重拼，表面
   上少一种行、少一次写。它输在两点。其一，窗口是账本投影
   （[0035](0035-ledger-sinks-below-port.md)、[0081](0081-context-is-the-run-window.md)），重放要逐字
   可复原；每请求重放造出的是一份**不来自账本**的消息，重放出来的上下文取决于「现在的盘上是什么」而
   不是「当时发生了什么」。其二，它必须另造一份「什么进过上下文」的侧写状态，而那份状态要跟着分支
   变短、压缩切口、fork、resume 各自维护——四处各修一遍，且每一处都可能与账本不一致。行把这些问题
   一次性交给账本已有的机制：`parentId` 决定它在不在活跃链上、`firstKeptEntryId` 决定压缩之后它在
   不在视图里、fork 整体复制日志、resume 重放即恢复。
2. **「已加载」是推导量，不是持久字段。** 视图多一个
   `SessionLedgerView.loadedInstructions: string[]`：活跃链上、压缩切口之后、按链序排列的 `absPath`。
   `Session.loadedInstructions` 跟着装它（`adoptView` 的一个字段），`SessionState` 不缓存它、盘上也没有
   对应的键。去重的唯一来源就是这一份（加上启动集覆盖的那一层，而它本来就不在这条链上），于是四件事
   都不需要各自的账：分支切走，列表自然变短，那个目录重新算「没加载」；压缩把行折进摘要，列表清空，
   下次碰到重读、读到的是新版本；fork 复制日志，列表跟着继承；resume 重放，不会重复注入。
3. **触发口径：三个文件工具、只认成功结果。** 工具面是 `read` / `write` / `edit`；`grep` / `glob` /
   `bash` 不触发——Claude Code 里 bash 的「算作读」清单要按平台分 sh/cmd，第一版不做，宁可口径只有
   三个名字、行为可预期。只认 `isError === false` 的结果：`stopReason === "length"` 的整批失败路径不
   触发，挂起（suspended）的批更不触发——那一批一个结果都没写。路径取原始调用的 `arguments.path`，
   用 `resolveToolPath(cwd, path)` 解析（绝对路径原样、相对按 `cwd`），与工具本身同一口径。一次调用
   把整条目录链上没加载过的指示一起带进来，顺序**由远及近**（`cwd` 下面最浅的一层在前，最后一份最
   具体，与启动集「根先、最近的后」同向）；去重键是绝对路径，同一批里指向同一目录的多个调用、同一
   目录命中的多份文件都只各进一次。`cwd` 自己那一层与 `cwd` 之外（`..` 走出来或绝对指向别处）一律
   不加载。
4. **策略住 domain，读盘住 infra。** 策略是 `InstructionsManager.instructionsBelow(cwd, absPaths, loaded)`：
   只收路径与已加载集合、只做去重与排序、套外框、按上限截断，交回一组「可直接落账」的条目；折段与
   标签复用既有实现（`section` 的同形、`labelOf`），不新写第二份。端口
   `AgentRepository` 加两个动词，各自沿用既有形状（返回重投影后的视图、不抛业务错）：
   `collectBelow(cwd, absDirectory)` 回答「`cwd` 之下、该目录及以上那几层命中的文件」（`cwd` 之外或正好
   是 `cwd` 时回答空表，单文件大小上限与 `collect` 同源），`recordInstructionLoaded(absJsonl, { absPath, text })`
   写一行懒加载记录。domain 仍然零触盘（R3、[0036](0036-agent-repository-one-interface.md)）。
5. **单文件上限 40,000 字符，不设单轮总量上限。** 一份超上限的指示只送开头 40k，接一句英文指路（带该
   文件的绝对路径，让模型用 `read` 取余下正文）——无声截断不行。**不设单轮总量**是刻意的取舍：压缩是
   阀门，[0037](0037-context-split-from-session.md) 的阶梯本来就在量整个请求
   （[0051](0051-compaction-measures-whole-request.md)），再叠一层「本轮懒加载总量」会造出第二个触发线，
   两个线互相不知道，且第二个线永远说不清「超了以后丢哪一份」。代价写在*不可逆性与代价*里：一次碰进
   一个满是指示的目录树，可能一轮就推到压缩线上——那是压缩该做决定的地方，不是加载该做决定的地方。
6. **事件与快照：协议只多一个事件，快照一条都不多。** 新事件
   `{ type: "instruction_loaded"; path: string }`，`path` 是显示用相对路径（相对 `cwd`、正斜杠，与启动集
   标签同一口径）。客户端渲染一行轻量提示（复用现有 note token，不进消息列表），不渲染也不影响行
   为。**不借用** `entry_appended`：它的 `kind` 字面量今天只认 `"message"`，而这条行不是消息行。快照
   构造时按 `nestedInstructionOf` 把这条消息滤掉，于是 `SessionSnapshot.messages` 里看不到它，标题派生
   也不受影响（它走不到 `appendMessage` 的标题规则），打开旧会话看到的消息树与以前一致。

## 后果

- **根目录的规矩不必吞下所有包的规矩。** 第一次碰到 `packages/web` 下的文件时
  `packages/web/CLAUDE.md` 自动进来；碰到更深一层时 `packages/web/src/CLAUDE.md` 跟着进来，一次调用
  把没加载过的逐层带进来。窗口不再被无关子系统的规矩占满：`grep` / `glob` / `bash` 扫过的目录不
  加载，失败的工具调用（不存在的文件、越权失败）也不加载。
- **一份指示在一个会话（一条分支）里只进一次。** 重复读同一个文件不重复占上下文；分支回到不含该行
  的位置，那个目录重新算未加载；压缩把它折进摘要之后，下次碰到会重读盘——那一次读到的才是新版本。
  会话中途对**子目录**那份文件的编辑不会追溯改写已经进入上下文的内容：账本重放出来的就是当时那份。
- **请求的固定开销不变。** 启动集仍走 `requestOverheadTokens`；懒加载行在账本里，`estimateTokens`
  自己看得见，所以压缩量的仍是整份请求，没有第二套口径。
- **写完之后窗口要重新指向袋里的数组。** 逐条 `recordInstructionLoaded` 经 `adoptView` 整体替换了
  `session.messages` 那只数组；引擎在批之后写完行，必须把 `context.messages` 重新指回袋里的数组，
  否则下一次请求发出的还是旧数组（[0081](0081-context-is-the-run-window.md) 的同一只数组纪律）。这是
  这次改动唯一一处要求引擎记住的时序，也是「行即窗口」在写入路径上的对账点。
- **启动集原样。** `collect(cwd)` 的语义、`PROJECT_INSTRUCTION_FILES` 清单、32k 预算与收取时机
  （ADR-0048）一字不改；`cwd` 自己那一层的文件仍只由启动集负责，不会因为「刚读过它」多出一条懒加载
  行。请求形状仍是 `[system, 启动集那条, …窗口]`，懒加载行是窗口的一部分，不额外前置。

## 不可逆性与代价

改回来要动：infra 的 `types.ts`（`InstructionJson` 加进 `SessionJson` 联合、行谓词与投影）与 domain 的
`types.ts`（`NestedInstruction`、`NESTED_INSTRUCTIONS_TITLE` / `nestedInstructionOf`、`loadedInstructions`
两处、`AgentSessionEvent` 的成员）、`agent-repository.ts` 的两侧（端口两个动词 +
`projectView` 的字段与 `collectBelow`）、`instructions/manager.ts` 的 `instructionsBelow`、
`session/` 的视图字段与记录方法、`agent.ts` 的批后一处与快照过滤、`web/src/state.ts` 的一个 `case`，
以及新增的 `smoke-instructions-nested` 与四处文档（本 ADR、`architecture.md`、`CONTEXT.md`、
`docs/adr/README.md` 的清单行）与 `smoke-ledger-view` 的一条断言。

代价四条：

1. **账本多一种行，投影多一条谓词。** 「这条 user 消息是应用注入的」从此靠标签识别
   （`nestedInstructionOf`：无 `id`、正文以 `<system-reminder>` 开头、含
   `\n# Loaded project instructions\n`），与压缩摘要同一手法。读侧靠标签、不靠 `role`，是为了不与真正
   的用户消息混淆；代价是那两句话与标题成为协议的一部分，改措辞就要改谓词。
2. **去重依赖活跃链。** 分支一变、压缩一切，同一份文件会被重新读盘。这是特性（改过的内容能生效），
   代价是同一段文本可能在不同分支上各进一次上下文。
3. **上限是单文件，不是本轮总量。** 一次碰进一棵满是指示的目录树，可能一轮就推到压缩线上；压缩会在
   下一次请求前把窗口收回来，但那一轮确实多花了 token。
4. **`write` / `edit` 也触发。** 新建某个目录下的第一个文件，会把该目录以上的指示带进来——这符合
   「碰过那个目录」的直觉，但也意味着一次批量写会把整棵子树的规矩一次拉进上下文。

## 没有被取代的

- **0096 的请求形状与身份**：请求仍是 `[system, 启动集那条, …窗口]`；懒加载行是窗口的一部分，不
  额外前置、也不进 system prompt。两条通路共用外框与标签规则，但生命周期不同。
- **0038 的拆包、0048 的收取时机与 32k 预算、`collect(cwd)` 的语义与文件清单**：启动集一字未动。
- **0035 / 0081 的窗口纪律**：窗口仍是账本投影、落账即入窗；懒加载行只是让「落账」多一种来源。
- **0082 的入参、0090 的批语义、0094 的悬空收尾**：懒加载排在批之后、挂起之后，因此挂起的批、被
  提示的运行补上的「没等到结果」都不会触发它。
- **0037 / 0051 的阶梯口径**：压缩、截短、清空照旧量整份请求；懒加载行跟着压缩切口一起离开视图，
  不需要新策略。
- **客户端除那一行提示之外的一切**：快照、标题、消息树、输入框、`entry_appended` 的字面量都不动。
