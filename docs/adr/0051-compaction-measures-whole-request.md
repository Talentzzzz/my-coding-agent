# 0051：压缩的触发线量整个请求——prompt 与工具声明作为 `overheadTokens` 进来

日期：2026-11-24 · 状态：已接受，**已落地**（`npm run check` 绿——四模块 R1、八子包 R2、tokens 与
两处 tsc；`smoke-tools` 与 `smoke-session` 全绿，含新增的三条断言）
部分取代：[0050](0050-context-request-window-and-budget.md) 的「阶梯只借窗口与预算两个数字」那半句
——数字仍由调用方取，但**多了一个量好的非消息开销**；0050 的其余决定（取消点归回调、abort 与失败
的判别住编排层）不动。（取代者注记，2026-11-24：0050 的「取消点归回调」那一半由
[0052](0052-model-port-and-context-convergence.md) 反转——Summarize 回调退场，取消点随
`ContextRequest` 的 `signal?` 值旅行；「abort 与失败的判别住编排层」不动。本文的 `overheadTokens`
计量与「值进、对象不进」纪律全部成立。）
不取代：[0037](0037-context-split-from-session.md) 的拆包与「阈值从窗口现算」、
[0035](0035-ledger-sinks-below-port.md) 的施加半下沉、[0036](0036-agent-repository-one-interface.md)
的端口。

（取代者注记，2026-11-30：计量公式由 [0099](0099-context-measured-anchor.md) 取代——触发线改收
`estimateContextTokens` 量好的数（最近一次成功响应的 usage 作锚 + 锚后增量），`shouldCompact` 不再
收消息与 `overheadTokens`，本文决定 1 的比较式退场。决定 2–6 全部成立：`estimateTextTokens` 仍用
同一把尺子（0099 起非 ASCII 一字符一 token）、`overheadTokens` 仍是必填值且由 `prepareRequest`
先量、33k 保留量不动、报告出去的 `tokensBefore` / `contextTokens` 仍是消息估算。）

## 背景

触发线原来只量对话：`shouldCompact(messages, window − 33_000)`。那个 33k 是一个刻意的**代理**，
`compaction.ts` 的注释与 architecture 都写明了它替谁站岗——打头的系统提示词、工具声明、以及即将
生成的那条回复，provider 三者一起计费，而 `estimateTokens` 只看得见消息。

代理的代价是对这件事一无所知：一个工作目录里躺着 32k 字符 AGENTS.md 的会话（约定清单的预算上限，
约 8k token），与一个空目录的会话，在同一个窗口上被同样对待。工具面也一样，切一个模式多开三个工具，
那几百上千 token 的声明从来没进过任何一笔账。反过来量得太晚的后果只有一种形态：请求发出去、provider
答一个溢出，`isContextOverflow` 接住它，那一轮直接结束——溢出不是可重试的东西。

而两处非消息文本在 `prepareRequest` 里本来就有，只是拼在压缩**之后**。那个顺序没有理由：prompt 与
工具面都不依赖消息，也不被压缩改动（压缩只搬消息）。判定要看见整个请求，请求本身不必先存在。

## 决定

1. **`shouldCompact(messages, threshold, overheadTokens = 0)`** 比较
   `estimateTokens(messages) + overheadTokens > threshold`。阶梯每一步之后的再计量用同一个数——变的
   只有消息。
2. **`compaction.ts` 加 `estimateTextTokens(text)`**：与 `estimateTokens` 同一把尺子（四个字符一个
   token），prompt 与工具声明各量一次。两笔账记在同一种单位上，是这条线能相加的前提。
3. **`ContextRequest` 加 `overheadTokens: number`**：调用方量好递进来，必填。context 包仍然不拼
   prompt、不认识 `Tool`、不认识工作目录——它只多收一个数（与 0050 同一条纪律：值进、对象不进）。
4. **`prepareRequest` 把 prompt 与工具面的拼装提到压缩之前**，`requestOverheadTokens(prompt,
   declared)` 量一次，经 `compactFor` 递进 `prepare`。声明先过 `toToolDeclaration`，量的就是真正发
   出去的那个形状（不是带着 `execute` 的实例）。
5. **33k 保留量不动**。它现在只兜住量不到的两件——即将生成的那条回复、以及「四字符一 token」对
   中文这类「一字符约一 token」文本的低估。重叠的那部分是安全余量，不是重复收费。
6. **报告出去的数字不变**：`tokensBefore` / `contextTokens` 仍是消息自己的估算。事件契约、盘上
   `compaction` entry 的字段含义与 UI 读法全部零变化。
7. **`Agent.maybeCompact` 按 0 计**（不装配请求），并在注释里说明这条路演练的是阶梯本身。（2026-11-24：公开门面收窄，该动词迁到 `scripts/agent-internals.ts` 的 `maybeCompact()`，仍经 `Agent.compact` 的 `0` 口径——决定本身不变，只是唯一消费者是冒烟。）

## 后果

- **触发点按整份请求算**：128k 窗口、prompt + 工具约 5k 的会话，从「消息 95k」变成「消息约 90k」。
  方向保守——只会更早压缩，不会更晚。
- **大 prompt 终于被算进去**：8k token 的 AGENTS.md 以前完全隐形，现在它和消息一起过线。
- **小窗口的边界变窄**：窗口刚刚超过 33k 时，触发线本来就只剩几百 token（`33_500` 的窗口 → 500），
  现在那几百里还要装下 prompt 与工具。真实目录的默认窗口是 200k / 1M，这条路走不到，但它是一条
  写下来的代价，不是被忽略的。
- **代码面**：`shouldCompact` 多一个可选参数、`ContextRequest` 多一个必填字段、`estimateTextTokens`
  一个导出、`prepareRequest` 里两段拼装的位置对调、`compactFor` 多一个参数。
- **smoke 的两份压缩夹具重建**：它们原来靠「贴着 33k 的窗口 + 35 token 的余量」制造确定性——那点
  余量现在装不下 1k 的 prompt 与工具，于是每一问都越线。题目改成两千 token 一级，让对话自己长过
  线；同时把断言翻成正面的：「消息本身还在线下，越线的是整份请求」。

## 不可逆性与代价

改回来要动：`context/types.ts` 一个形状、`compaction.ts` 的两个函数、`manager.ts` 的 `prepare`、
`agent.ts` 的 `prepareRequest` / `compactFor` / `compact` 与那个量测函数、域门面的导出，以及四份
文档（AGENTS.md / architecture.md / 本 ADR 与 0050 的注记）。

代价三条：

1. **触发线从常数变成一次数值**：它现在依赖这次请求的 prompt 与工具面——改 AGENTS.md、切一个模式、
   技能清单变长，都会挪动压缩点。以前那条线不随任何东西变，这正是当年选代理的理由。换来的是它终于
   知道自己在量什么。
2. **`maybeCompact` 与真实运行不同口径**（0 vs 实测）。演练仍覆盖阶梯本身，但「某次请求压不压」只能
   在运行路径上验——所以那条断言搬进了 `smoke-session` 的压缩场景。
3. **测量要花一次 `JSON.stringify`**：每次请求序列化一遍声明的 schema。相对一次请求的代价可以忽略，
   但它是新的每请求开销，写在这里免得下次有人惊讶。

## 被放弃的选项

- **把 `compactFor` 挪到 `Context` 拼好之后**：压缩的产物是一条账本 `compaction` entry，`firstKeptEntryId`
  是 entry id，不是数组下标；拼好的 `Context` 里前面多了一条合成的 system、`filter(role !== "system")`
  丢过东西、`pairLateToolResults` 还可能动过顺序，下标已不与账本对齐。更糟的是 hook：`rewriteContext`
  改的是**这次请求**，压缩一旦排在它后面，被改过的消息会被摘要进检查点、写进盘上的历史——一次请求级
  的视图变换变成持久事实。
- **把 33k 直接缩成 `maxTokens`**：那是两步并一步。先量准（本 ADR），再谈余量收窄；直接改会造成一次
  不可回退的跳跃——真实会话的压缩点整体后移，而估算误差对中文的低估没有任何东西兜着。
- **让 context 包自己拼 prompt**：它不认识 `Tool`、不认识工作目录、也不该认识（0050 的同一理由）。
  它收一个数就够。
- **把阈值算在编排层传进来**：阈值是策略，归决策半（0037）；调用方只递**测量**，不递**判断**。
