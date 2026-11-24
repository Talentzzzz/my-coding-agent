// smoke 驱动的 canned 模型端口（spec：模型端口，Testing Decisions——假件的先例：fake-transport.ts
// 与 removeGate）：一个从队列里作答而不是从网络作答的 `ModelPort`。它记录收到的请求面
// （systemPrompt / prompt / maxTokens）、可编程 stopReason（stop / length / error / aborted）与
// 正文（空、toolCall 妄图），因此摘要的请求字节、失败出口与 abort 折算能在没有 provider key 的
// 前提下断言。各 smoke 使用：node scripts/smoke-tools.ts / smoke-ledger-view.ts。
import type { AssistantMessage, ModelPort, ModelRequest } from "@my-agent/domain";

/** 一次 canned 补全的剧本步骤：stopReason 与正文都可编程。 */
export interface CannedResponse {
	stopReason: AssistantMessage["stopReason"];
	/** 正文文本；缺省即空正文——摘要器必须以「空摘要」拒绝它。 */
	text?: string;
	/** true 即正文是一个 toolCall 妄图——一次性补全不会有工具声明，摘要器必须拒绝它。 */
	toolCall?: boolean;
	/** stopReason 为 error 时的错误信息，与 {@link AssistantMessage.errorMessage} 同形。 */
	errorMessage?: string;
}

export interface FakeModelPort {
	/** 交给 `ContextManager` 构造的端口半。 */
	port: ModelPort;
	/** 收到的请求面，按调用顺序——断言「摘要请求的文本与预算」对这里作答。 */
	requests: ModelRequest[];
	/** 换一批剧本：每次补全 shift 一步，空队列以错误作答而不是挂起（与 fake-transport 同纪律）。 */
	program(responses: CannedResponse[]): void;
}

const CANNED_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function createFakeModelPort(): FakeModelPort {
	const requests: ModelRequest[] = [];
	let pendingResponses: CannedResponse[] = [];
	return {
		requests,
		port: {
			complete: async (request) => {
				requests.push(request);
				const step = pendingResponses.shift();
				if (!step) throw new Error("No more canned responses queued");
				const message: AssistantMessage = {
					role: "assistant",
					content: step.toolCall
						? [{ type: "toolCall", id: "canned-call", name: "read", arguments: {} }]
						: step.text === undefined
							? []
							: [{ type: "text", text: step.text }],
					api: "canned",
					model: "canned",
					usage: CANNED_USAGE,
					stopReason: step.stopReason,
					...(step.errorMessage === undefined ? {} : { errorMessage: step.errorMessage }),
					timestamp: Date.now(),
				};
				return message;
			},
		},
		program(responses: CannedResponse[]) {
			pendingResponses = [...responses];
		},
	};
}
