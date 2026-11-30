// 不是 vendor 来的：ModelPort 的实现与缺省（票 02：机械半搬 infra——实现与 AgentFileStore 同构，
// 谁想发就注入）。「从 api 机械造端口」的接线薄得不能再薄：Anthropic Messages 的 `stream` 本来就是
// `request(model, context, options)` 的形状，端口只是把根 model-port.ts（@my-agent/domain）的契约
// 对到它上面。窄选项族（`ModelPortRequestOptions`）是机械选项族（`SimpleStreamOptions`）的结构
// 子集，原样转发——引擎路径今天设 `apiKey` / `signal`，摘要路径另设 `maxTokens` 与
// `cacheRetention: "none"`，其余字段的缺省由机械自行补全（`buildBaseOptions`）。
//
// 2026-11-29 起 createModelPort 住在 llm/ 子包内（infra 的公开面只剩 agent-repository.ts 与
// `./llm` 两个入口）：机械与它的接线不再分居两个目录。
import { anthropicMessages } from "./api/anthropic-messages.ts";
import type { ModelPort } from "@my-agent/domain";

/**
 * 造一个说 Anthropic Messages 的 {@link ModelPort}。
 *
 * 端口不持有模型：每次请求对着递入的 `Model` 纯记录作答——密钥、端点、窗口与档位随这次请求的值走，
 * 没有需要失效的副本（「一行 → 一个模型」的 `createModel` 纪律在调用方）。缺省推导已随端口统一
 * 消亡：组合根构造后注入——这是组合根自己的选择，不是 domain 级缺省。
 */
export function createModelPort(): ModelPort {
	return {
		request: (model, context, options) => anthropicMessages.stream(model, context, options),
	};
}
