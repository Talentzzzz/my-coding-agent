// 不是 vendor 来的：ModelPort 的实现与缺省（spec：模型端口，Implementation Decision 3）。工厂贴着
// 编排层既有的一次性调用形状写——`Agent.compactFor` 的 Summarize 闭包是现役先例：同一套消息构造、
// 同一套 options（密钥在这里说出、预算、cacheRetention "none"、signal 条件展开），只是把「收干事件
// 流、只回终局消息」这半收进端口。无工具声明、无重试循环——重试策略归引擎，端口不养它。
//
// 实现半仍住 domain 的现状延续（R1 允许 infra→domain）；llm 拆分落地后本文件随实现半搬 infra，
// 端口面（根 model-port.ts）与消费者不动。
import type { ModelPort } from "../model-port.ts";
import type { Message } from "../types.ts";
import type { ChatTransport } from "./types.ts";
import { createModel } from "./model-manager.ts";
import { createSystemMessage } from "./utils/transcript.ts";

/**
 * 一条传输层 → 一个 {@link ModelPort}。
 *
 * 端口不持有模型：每次补全按请求里的配置行现造一个（「一行 → 一个模型」的 {@link createModel}
 * 纪律），密钥、端点、窗口与档位随这次请求的值走，没有需要失效的副本。`chatTransport` 是这个端口
 * 的发送方式——smoke 递脚本化的，生产递缺省的 Anthropic Messages。
 */
export function modelPortOf(chatTransport: ChatTransport): ModelPort {
	return {
		complete: (request) => {
			const model = createModel(request.model, request.thinkingLevel, chatTransport);
			const messages: Message[] = [
				{ role: "user", content: [{ type: "text", text: request.prompt }], timestamp: Date.now() },
			];
			return model
				.stream(
					{ messages, system: createSystemMessage(request.systemPrompt), tools: [] },
					{
						// 行的密钥，在这里说出而不是只由模型携带：这是唯一不经引擎的一次调用，而把密钥
						// 抄进 options 的正是引擎。
						apiKey: model.apiKey,
						maxTokens: request.maxTokens,
						// 一次性的补全不会再发第二次，为它付缓存的费用买不到任何东西——契约固定在
						// 实现内，调用方无从选择。
						cacheRetention: "none",
						...(request.signal === undefined ? {} : { signal: request.signal }),
					},
				)
				.result();
		},
	};
}
