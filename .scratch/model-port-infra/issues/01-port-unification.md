# 票 01：端口统一 —— ModelPort 吸收 ChatTransport（domain 内手术）

Status: resolved
Blocked-by: 无
Blocks: 02, 03
Spec: `.scratch/model-port-infra/spec.md`（Solution 1、Implementation Decisions 1/2/5/6）

## 目标

`ModelPort` 成为唯一的模型请求正路：`request(model, context, options?): AssistantMessageEventStream`。
`ChatTransport` 接口与 `modelPortOf(chatTransport)` 工厂在 domain 内消亡。**本票仍在 domain 内完成**
（机械尚不搬 infra，llm 包内的 api 机械原地保留、由新的端口实现路径直连）。产品行为零变化。

## 做什么

1. **端口契约改写**（`packages/domain/src/agent/model-port.ts`）：单方法
   `request(model: Model, context: Context, options?: RequestOptionShape): AssistantMessageEventStream`；
   契约文档改写为"唯一正路、流式返回、事件协议随机械"；旧"一次性补全/不流式"契约消亡（取代注记
   由票 03 落 ADR）。options 收窄为 domain 实际传递的字段（先 grep prepareRequest 与摘要调用今天
   真正会设什么：signal / cacheRetention / maxTokens / toolChoice / samplingParams…），不把
   ProviderRequestOptions 全家族顶在签名上。
2. **词汇半归根共享内核**：`Context`、事件协议类型（AssistantMessageEvent 族）、
   `AssistantMessageEventStream` 类型**与工厂**、`Model` 纯记录 + `createModel` + rowFor /
   rowOrPlaceholder / normalizeThinkingLevel / DEFAULT_MODEL_NAME / ModelChoice、`RetrySettings`、
   端口选项族住址由实施者按内核惯例定（根 types.ts 或参照 wire.ts 先例另立根文件）；R2 合法住址
   清单同步。Model 从"持传输引用的对象"退化为纯记录（stream 方法消亡）。
3. **编排层**（agent.ts）：`pumpAttempts` 改调 `this.modelPort.request(...)`；per-run chatTransport
   包装对象（约 1162 行）退场；重试泵、catalog 检查（unconfiguredStream）、ContextOverflow 拦截、
   abort 折叠原地不动。`Agent` 构造从 `AgentConfig` 收 `modelPort`（必填，替代 chatTransport 字段）。
4. **ContextManager**：构造仍收 ModelPort；摘要调用改 `port.request(model, summaryContext, {...})`
   + `await stream.result()` 收干；`cacheRetention: "none"` 降为摘要调用方实参；三段 prompt 文本、
   预算、失败判别逐字节不变。
5. **llm 包内**：ChatTransport 接口、modelPort.ts 工厂消亡；api 机械原地保留并由一个 domain 内的
   临时端口实现接线（实施者可放 llm 包内一个非导出实现，票 02 随机械搬走）；types.ts 只剩词汇转发
   或清空。
6. **smoke 最小改形**：fake-transport.ts 的 ChatTransport 形状改为实现新 ModelPort（request 返回
   canned 事件流）；调用点实参 `chatTransport:` → `modelPort:`；断言零改形。

## 验收

- `npm run check` 全绿；smoke-stream / smoke-session / smoke-tools / smoke-ledger-view /
  smoke-sessions 全绿且输出与票前逐字节一致（smoke-projection 维持票前失败）。
- grep 证据：domain 内无 `ChatTransport` 残留；`modelPortOf` 无残留。
