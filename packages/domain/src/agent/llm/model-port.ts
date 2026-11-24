// 不是 vendor 来的：ModelPort 的实现与缺省（票 01：端口统一——本文件随机械半搬 infra，票 02）。
// 「从 api 机械造端口」的接线薄得不能再薄：Anthropic Messages 的 `stream` 本来就是
// `request(model, context, options)` 的形状，端口只是把根 model-port.ts 的契约对到它上面。窄选项族
// （`ModelPortRequestOptions`）是机械选项族（`SimpleStreamOptions`）的结构子集，原样转发——引擎
// 路径今天设 `apiKey` / `signal`，摘要路径另设 `maxTokens` 与 `cacheRetention: "none"`，其余字段的
// 缺省由机械自行补全（`buildBaseOptions`）。
//
// 本实现是 llm 包内的临时接线（非导出实现 + 导出工厂）：domain 不能 import 机械之外的东西，编排层
// 与 ContextManager 都只认根端口声明；票 02 把 api 机械与这个工厂一起搬 `packages/infra/src/llm/`
// ——端口的消费者不动，app 组合根的 import 改指 infra。
import { anthropicMessages } from "./api/anthropic-messages.ts";
import type { ModelPort } from "../model-port.ts";

/**
 * 造一个说 Anthropic Messages 的 {@link ModelPort}。
 *
 * 端口不持有模型：每次请求对着递入的 {@link Model} 纯记录作答——密钥、端点、窗口与档位随这次
 * 请求的值走，没有需要失效的副本（「一行 → 一个模型」的 `createModel` 纪律在调用方）。缺省推导
 * 已随端口统一消亡（`createSessionAgent` 的 `?? anthropicMessages` 是 ADR-0052 明文挂账的 wart）：
 * 组合根构造后注入——谁想发就注入，这是唯一可查的接线点。
 */
export function createModelPort(): ModelPort {
	return {
		request: (model, context, options) => anthropicMessages.stream(model, context, options),
	};
}
