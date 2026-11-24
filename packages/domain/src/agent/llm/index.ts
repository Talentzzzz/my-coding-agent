export type { Static, TSchema } from "typebox";
export { Type } from "typebox";

// 一个传输层，仅此而已。这个包是 pi-ai 的裁剪副本，本应用只用一种方式驱动它：每个请求都走
// Anthropic Messages，用用户存下的 API key。其余的 API 实现、曾在它们之间分发的惰性模块加载、
// 凭据 store、OAuth 机制、以及在这一切之间路由的 provider 注册表，都是被删除而不是仅仅不可达
// ——见 docs/architecture.md。pi-ai 仍被保留下来的部分是模型已知之后的一切：组装请求、流式接收
// 回答、把一次失败归类为可重试。
//
// 词汇半（Context / 事件协议 / 事件流与工厂 / Model 纯记录 / RetrySettings / 端口选项族）随票 01
// 归根共享内核（../model-wire.ts，经 ./types.ts 的转发块继续可达）；`ChatTransport` 接口与
// `modelPortOf(chatTransport)` 工厂随端口统一消亡——唯一正路是根 model-port.ts 的
// `ModelPort.request`，实现是本包的 `createModelPort()`（临时出口经根 index 转出，票 02 随机械
// 搬 infra）。
export { anthropicMessages } from "./api/anthropic-messages.ts";
export type { AnthropicEffort, AnthropicOptions, AnthropicThinkingDisplay } from "./api/anthropic-messages.ts";
export * from "./types.ts";
export * from "./utils/assistant-message-frame.ts";
export * from "./utils/json-parse.ts";
export * from "./utils/overflow.ts";
export * from "./utils/retry.ts";
export { getSystemMessageText } from "./utils/text.ts";
export * from "./utils/typebox-helpers.ts";
export * from "./utils/validation.ts";
