# 票 01：ModelPort 端口声明 + 工厂 + 装配

Status: resolved
Blocked-by: 无
Blocks: 02, 03
Spec: `.scratch/model-port-context/spec.md`（Implementation Decisions 1/2/3、User Story 11/12/13）

## 目标

立兄弟端口 `ModelPort`（方案 B，不挂在 `AgentRepository` 上），并把"调模型"接成机器检查的正路。本票**零行为变化**。

## 做什么

1. **domain 根新增端口归一文件** `packages/domain/src/agent/model-port.ts`（与 `agent-repository.ts` 并排、同级）：
   - `interface ModelPort { complete(request: ModelRequest): Promise<AssistantMessage> }`
   - 请求只收值：模型配置行 + `thinkingLevel` + `systemPrompt` + `prompt` + `maxTokens` + `signal?`。
     **不收** `Model` 对象、**不收** `ChatTransport`。
   - 返回 `AssistantMessage`（llm 包现成类型；端口文件从 llm 包 import 词汇半类型是允许的——llm 词汇属共享内核，参照 `agent-repository.ts` 的 import 纪律）。
   - 接口文档写明语义契约：一次性补全——不流式（内部收干事件流、只回终局消息）、无工具声明、无重试循环、`cacheRetention: "none"` 固定在实现内；取消经 signal，abort 照旧折成 `stopReason: "aborted"` 的消息。窄端口：未来的第二个消费者出现再扩，不预置 tools/stream。
2. **工厂** `modelPortOf(chatTransport)` 住 llm 包（实现半仍住 domain 的现状延续；llm 拆分落地后工厂随实现半搬 infra，端口面与消费者不动）。实现：收干事件流、只回终局 `AssistantMessage`；`cacheRetention: "none"`；无工具声明；无重试循环；signal 透传，abort 折成 `stopReason: "aborted"`。
3. **装配**：`CreateSessionAgentOptions.modelPort` 可选，缺席时缺省 `modelPortOf(chatTransport ?? anthropicMessages)`——与 chatTransport 的既有缺省同性质的 wart，本票不修，随 llm 拆分票清算。`HubOptions` 透传。注入进 `ContextManager` 构造（本票可以先只把值备好递到编排层可见处；ContextManager 真正收端口在票 02）。
4. **check-layering**：`scripts/check-layering.ts` 的 R2 合法住址清单加 `agent/model-port.ts` 一项——子包收这个根端口文件是机器检查的合法路径。

## 不做什么

- llm 两半拆分、`ChatTransport` 端口化、`?? anthropicMessages` 清算（另立 spec）。
- hooks、tool 等子包接模型。

## 验收

- `npm run check` 全绿（tsc + tokens + check-layering）。
- 子包里 import llm 仍被 check-layering 拒绝（守卫缝不变）；子包 import `agent/model-port.ts` 合法。
- smoke 全绿、无输出差异。
