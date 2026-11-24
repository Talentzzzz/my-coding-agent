# 0050：阶梯只收窗口与预算——`Model` 与取消点退出 `ContextRequest`

日期：2026-11-23 · 状态：已接受，**已落地**（`npm run check` 绿——四模块 R1、八子包 R2、tokens 与两处
tsc；`smoke-session` / `smoke-tools` 全绿，含「摘要失败被播报」那条）
部分取代：[0037](0037-context-split-from-session.md) 里「模型由调用方构造好传入」那半句——模型仍由
调用方构造，但**不再整个递给 context 包**；阶梯只收它用得上的两个数字。
不取代：0037 的拆包与决策/编排两半、[0036](0036-agent-repository-one-interface.md) 的端口、
[0037](0037-context-split-from-session.md) 的「阈值从窗口现算」。

**取代者注记（2026-11-24，[0052](0052-model-port-and-context-convergence.md)）**：
`ContextRequest` 重新收模型值与 signal——对本文的**字面反转**。当年移出 `Model` 与 `signal` 的
理由是「回调闭包拿着」（见下文决定 3）；`Summarize` 接缝退场后闭包没有了，值必须旅行。
「只收值」的精神保留：现在收的是配置行与档位（外加一份量好的非消息开销，ADR-0051），不收
`Model` 对象、不收 `ChatTransport`；abort 与失败的判别仍住编排层（本文决定 4 不动）。
正文按落地时的原文保留，未改写。

## 背景

`ContextRequest` 原来带 `model: Model` 与 `signal?: AbortSignal`。实际用法是：

- `prepare` 从 `model` 里只读 `contextWindow`（算触发线），然后把它整个传给 `compact`；
- `compact` 从 `model` 里只读 `maxTokens`（算摘要预算）；
- `signal` 从调用方递进 `prepare`，再递给 `compact`，`compact` 再塞进 `summarize({... signal})`
  ——而 `summarize` 是调用方自己闭包出来的，它本来就能拿到同一条运行 signal。

于是两处别扭：

1. **一个带端点、密钥、名字的传输对象穿过了策略包。** context 包从不碰 `apiKey`、`baseUrl`、
   `name`，但它握着整个 `Model`；下一个人要在包里做点什么，最顺手的写法就是多读一个字段——「只
   需要两个数字」这件事没有任何东西守着。
2. **取消点有两条通道。** 回调闭包里有一条，请求字段里还有一条；两条指的是同一次运行的同一个
   abort，读代码的人要判断哪条生效。
3. **abort 与失败的区分住在错误的层。** `prepare` 用 `request.signal?.aborted` 决定「这不是压缩
   失败」，可 signal 是编排层的东西；context 包只能靠一个转手进来的字段猜运行是否正在结束。

## 决定

1. **`ContextRequest` 只收值**：

   ```ts
   { view, absJsonl?, contextWindow: number, maxTokens: number, now: number, summarize }
   ```

   `model` 与 `signal` 都退场。窗口算触发线，预算算摘要上限，两者由调用方从同一只模型上取
   ——一行之隔，不可能对不上。
2. **`compact(messages, messageIds, maxTokens, summarize)`**：决策半不再认识 `Model`，也不再收
   取消点。它在 `SummarizeRequest` 里只递 prompt 与预算。
3. **取消点是回调自己的事**：`SummarizeRequest.signal` 删除；编排层的 `summarize` 闭包里就拿着
   运行的那条 signal，直接交给 `model.stream(..., { signal })`。
4. **abort 与失败的区分搬回编排层**：`compactFor` 拿着 signal，所以在发事件那一行判断
   ——`failure` 只在 `signal?.aborted !== true` 时翻译成 `compaction_failed`。context 包只报告
   「摘要没造出来」，不再猜运行是不是正在结束。

## 后果

- **context 包不再 import `Model` / `Api`**：它认识消息、id、窗口、预算、时间与一个回调，仅此
  而已。「ContextManager 的活是修改视图使它装得下」这句描述，现在在类型上也是真的。
- **行为零变化**：触发线仍是 `window − 33k`、摘要预算仍是 `min(0.8 × 16384, maxTokens)`、
  abort 仍不会播报成 `compaction_failed`（判断换了个位置，语义没换）。`smoke-session` 的「失败被
  播报、且没有写检查点」与 `smoke-tools` 的折叠断言都原样通过。（注：触发线自
  [0051](0051-compaction-measures-whole-request.md) 起量整份请求——本句的「零变化」说的是那一次
  重构，不是此后也不再变。）
- **`SummarizeRequest` 少一个字段**：取消只有一条路——回调自己的闭包。
- **代价**：`prepare` 不能再自己判断 abort，失败与取消的区分依赖调用方记得在发事件前看 signal。
  这一条写在了 `compactFor` 的注释里，也是唯一一处需要记得的地方。

## 不可逆性与代价

改回来要动：`context/types.ts` 两个形状、`compaction.ts` 的 `compact` 与预算函数、`manager.ts` 的
`prepare`、`agent.ts` 的 `compactFor`，以及四份文档（AGENTS.md / CONTEXT.md / architecture.md /
本 ADR 与 0037 的注记）。

代价两条：

1. **两个数字要跟着模型走**：`contextWindow` 与 `maxTokens` 由调用方从同一只模型取，取错了没有
   类型拦着。换来的是策略包不再能碰到端点与密钥——这笔账与 ADR-0049「端口只递写入」同向。
2. **失败/取消的判别外移**：原来在 `prepare` 里一处判断，现在在 `compactFor` 发事件那一处。少
   一层转手，多一条「谁记得」——但它与 signal 在同一个对象上，位置反而更自然。

## 被放弃的选项

- **保留 `model`，只在注释里写「只读两个字段」**：无人守着的约定会腐烂；包一旦拿到 `Model`，
  下一个改动就会顺手多读一个字段。
- **保留 `signal`，用它来区分 abort 与失败**：取消点是编排层的事实，转手进策略包只会多一条通道；
  失败与取消的区分属于「要不要播报」，那是事件契约，归编排层（ADR-0016）。
- **传时钟函数而不是 `now`**：只为一次缓存过期判断引入一个函数型依赖；`now` 是既有形状，演练也
  靠它固定时间。
- **让 `summarize` 不收 `maxTokens`**：预算是压缩算法的一部分（`min(0.8 × 16384, 模型上限)`），
  把它推给回调等于把策略挪回编排层。
