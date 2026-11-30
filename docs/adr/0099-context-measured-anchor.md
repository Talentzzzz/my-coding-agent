# 0099：上下文计量以 provider usage 为锚，本地尺子只量增量

日期：2026-11-30 · 状态：已接受，已落地（同日；`npm run check` 与 `smoke-tools` / `smoke-session` /
`smoke-ledger-view` / `smoke-replay` 全绿）

取代：[0051](0051-compaction-measures-whole-request.md) 的**计量公式**——触发线不再比较
`estimateTokens(messages) + overheadTokens`，`shouldCompact` 改收一个量好的数（锚 + 锚后增量）。
0051 的其余裁定原样保留：`overheadTokens` 必填、`prepareRequest` 先量非消息部分、33k 保留量、
「报告出去的 `tokensBefore` / `contextTokens` 仍是消息自己的估算」。
不取代：[0037](0037-context-split-from-session.md) 的拆包与「阈值从窗口现算」、[0035](0035-ledger-sinks-below-port.md)
的施加半下沉、[0081](0081-context-is-the-run-window.md) 的窗口与投影同源。

## 背景

0051 之后触发线的形状是「每次请求把整段会话的字符数重算一遍」。它量得没错，只是量错了对象：

1. **provider 已经在每次响应后报过精确的 usage**，状态栏读的就是它（`branchContextTokens` 取
   `input + cacheRead + cacheWrite + output`）。同一份会话于是有两把尺子：用户看到 62%，触发线
   自己算出来 18%。
2. **中文被系统性低估 2.5–4 倍。** 一汉字约 0.6–1.5 token，`/4` 算 0.25。33k 保留量是绝对值，
   200k 窗口的触发线在 167k——中文会话要估到 167k 需要约 67 万字符，**窗口先溢出，压缩还没触发**。
   0051 写「33k 兜住中文低估」，对一个比例误差用固定大数去兜，只在小会话里成立。
3. **一次请求最坏扫 9 遍全体消息**（触发 1 + 截短 3 + 清空 3 + 摘要 2），每遍对每条 toolCall 的
   参数重新 `JSON.stringify`。真正的问题不是那几毫秒，而是「为了一个已经有人量过的数，把整段历史
   再读一遍」。

同目录的调研（[`research.md`](../../.scratch/context-token-accounting/research.md)，10 个开源仓库 +
Claude Code 文档）里，pi / opencode / codex 三家独立收敛到同一个形状：**provider 报的 input token
当锚 + 锚之后新增消息的本地估算**；只用 usage 的 crush / zed 允许滞后一步，靠阈值余量吸收；真
tokenizer 的 goose / continue / aider 是另一条路，代价是每次全量编码。

## 决定

1. **`estimateContextTokens(messages, overheadTokens, model)`**：找最近一条可用锚，返回
   `锚报的占用量 + 锚之后消息的估算`；没有锚时返回 `estimateTokens(messages) + overheadTokens`。
   锚报的量是 `input + cacheRead + cacheWrite + output`——输入三段加它自己的输出，与状态栏同一个
   公式。
2. **有锚时不再加 `overheadTokens`。** 锚量的是上一次真正发出的请求：system prompt、工具声明、
   项目指示都在里面。没有锚时那一段才由调用方量好递进来。两笔不能同时记。
3. **锚的四个条件**（`lastMeasuredAnchor`）：成功响应（不是 `error` / `aborted`）、usage 非零、
   `api` 与 `model.id` 与本次请求相同、**它之前没有比它更新的消息**。最后一条靠前缀最大时间戳：
   压缩检查点的戳比它替换掉的消息新，所以检查点之前的旧响应不再冒充锚——否则压缩刚结束就会被
   自己留下来的旧 usage 再触发一次（pi 在 `agent-session.ts` 里写明了同一个坑）。
4. **`shouldCompact(contextTokens, threshold)` 收一个数。** 阈值仍归决策半、从窗口现算
   （ADR-0037）；量法归 `estimateContextTokens`。
5. **一步改写过账本内容，锚就作废。** 阶梯里截短 / 清空返回新视图之后，`ContextManager.prepare`
   退回 `estimateTokens + overhead`：锚量的是改写之前那一版。
6. **尺子按字符类型加权。** ASCII 仍是四字符一 token；非 ASCII 一字符一 token（CJK、全角标点、
   emoji 的每个代理项）。`estimateTokens` 与 `estimateTextTokens` 同一把尺子。
7. **报告出去的数字不变。** `tokensBefore` / `contextTokens` 仍是消息估算（0051 决定 6）——
   事件、账本、窗口的契约零改形；状态栏继续读 provider usage。触发线与状态栏的差距从「两把尺子」
   缩成「尾部增量 + 33k 保留量」。

## 后果

- **中文会话终于会压缩了。** 触发线按 provider 数的真实占用走；33k 保留量不再承担「兜中文低估」
  的职责，只兜「即将生成的回复 + 尾部估算误差」。
- **每请求的正文读取从「最坏 9 遍全量」降到「一次轻量遍历 + 锚后增量」。** 找锚仍要走过消息数组，
  但不碰正文、不 `stringify` 参数；量大头的工具结果不再被反复数。
- **触发点更早也更贴真实。** 英文会话里锚与全量估算基本同量级（假 transport 的夹具就是按请求面
  算 usage 的），压缩点几乎不动；中文会话从「永不触发」变成按真实占比触发。
- **锚来自上一次请求，所以天然滞后一步。** 滞后那一步由「锚后消息估算 + 33k」覆盖；这正是
  opencode 的 `measured + estimated` 结构。换模型、压缩、改写账本都会让锚退回全量估算，代价是那
  一次请求重新走老路。
- **测试要会造 usage。** `scripts/fake-transport.ts` 的 `fakeAssistantMessage` 现在接受自带的
  `usage`；`smoke-session` 的 measured trigger 场景让回答自报 96k，证明触发确实由 provider 的数
  推过去、而 `tokensBefore` 仍不到一千。预构建的剧本回答带着构建时刻的时间戳，会被「锚之前有新
  消息」那条规则拒掉——需要锚的夹具要用工厂在请求到达时落戳。
- **历史 `compaction` entry 那天前后不是一个单位。** 中文会话里 2026-11-30 之前记的
  `tokensBefore` 比之后小 2.5–4 倍；跨天比较没有意义。账本保留原文，读法按日期分段。

## 被放弃的选项

- **只把 33k 调大。** 4 倍的低估要靠 3 倍窗口的余量去兜，英文会话白留、中文会话仍可能不够；
  且状态栏与触发线依旧是两把尺子。
- **只用 provider usage、不估增量（crush / zed 的路）。** 我们的阶梯在**请求之前**跑，新一版
  prompt 里的工具结果与用户输入还没被 provider 数过；不估增量就会对「这一步新增的大块内容」视而
  不见，恰好是溢出最常见的来源。
- **换成真 tokenizer（goose / continue 的路）。** 要加依赖，而且 tokenizer 不是 provider 真正用的
  那一把；锚已经把「整段历史」这件事交给 provider 自己回答了。
- **有锚时把 `overheadTokens` 再加一遍。** 它和 usage 里的 system prompt / 工具声明是同一批 token，
  加了就是重复记。
- **把状态栏也换成估算，或把触发线换成状态栏那个数。** 前者放弃唯一一个 provider 数的真值；后者
  让「这次请求要不要压」看不见锚后的新增。Claude Code 官方文档明说这两者不同源，我们不合并，只把
  差距缩小到一个尾部增量。

## 不可逆性与代价

改回来要动：`compaction.ts` 的 `estimateContextTokens` / `lastMeasuredAnchor` / `shouldCompact`
与 `textCharacters`、`manager.ts` 的 `prepare` 与 `anchorValid`、根门面一个导出、两份 smoke 夹具，
以及本 ADR 与 0051 的注记。计量口径换过一次之后，任何按老尺子写的断言都要重新标定。
