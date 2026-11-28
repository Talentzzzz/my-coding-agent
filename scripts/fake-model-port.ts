// smoke 驱动的 canned 模型端口（spec：模型端口，Testing Decisions——假件的先例：fake-transport.ts
// 与 removeGate）：一个从队列里作答而不是从网络作答的 `ModelPort`。它记录收到的请求面
// （systemPrompt / prompt / maxTokens）、可编程 stopReason（stop / length / error / aborted）与
// 正文（空、toolCall 妄图），因此摘要的请求字节、失败出口与 abort 折算能在没有 provider key 的
// 前提下断言。各 smoke 使用：node scripts/smoke-tools.ts / smoke-ledger-view.ts。
//
// 票 01（端口统一）之后端口契约是流式的：`request(model, context, options)` 返回事件流，canned
// 回答以 error / done 事件推完、`end()` 收口。记录面从 `(model, context, options)` 折算成请求值的
// 同名字段——`ModelRequest` 形状随一次性契约消亡，但 smoke 断言的字段（systemPrompt / prompt /
// maxTokens）零改形：system prompt 从 `Context.system`、prompt 从第一条 user 消息、预算从
// `options.maxTokens` 来，与旧实现从同一请求面读到的字节一致。
import {
	createAssistantMessageEventStream,
	contentText,
	type AssistantMessage,
	type Context,
	type Message,
	type Model,
	type ModelPort,
	type ModelPortRequestOptions,
} from "@my-agent/domain";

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

/** 记录下来的请求面：端口收到的 `(model, context, options)` 折算成请求值。 */
export interface RecordedRequest {
	/** 请求所用的模型纯记录（密钥、端点、窗口随值走）。 */
	model: Model;
	/** 请求被要求的思考强度（骑在模型上）。 */
	thinkingLevel: Model["thinkingLevel"];
	/** system prompt 正文（`Context.system` 的文本）。 */
	systemPrompt: string | undefined;
	/** user prompt 正文：这一次请求唯一的一条消息。 */
	prompt: string;
	/** 本次请求允许的最大输出 token 数（`options.maxTokens`）。 */
	maxTokens: number | undefined;
	/** 取消点（`options.signal`）。 */
	signal: AbortSignal | undefined;
}

export interface FakeModelPort {
	/** 交给 `ContextManager` 构造的端口半。 */
	port: ModelPort;
	/** 收到的请求面，按调用顺序——断言「摘要请求的文本与预算」对这里作答。 */
	requests: RecordedRequest[];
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

/** 一条 user 文本消息：摘要请求的唯一一条消息。 */
function userTextMessage(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

export function createFakeModelPort(): FakeModelPort {
	const recordedRequestList: RecordedRequest[] = [];
	let pendingCannedResponseList: CannedResponse[] = [];
	return {
		requests: recordedRequestList,
		port: {
			request: (model: Model, context: Context, modelPortRequestOptions?: ModelPortRequestOptions) => {
				const assistantMessageEventStream = createAssistantMessageEventStream();
				recordedRequestList.push({
					model,
					thinkingLevel: model.thinkingLevel,
					// system 消息的正文就是 prompt（`createSystemMessage` 的产物；文本消息的 content
					// 是 string，折成文本统一回答）。
					systemPrompt: context.system === undefined ? undefined : contentText(context.system.content),
					prompt: (context.messages[0]?.content[0] as { text?: string } | undefined)?.text ?? "",
					maxTokens: modelPortRequestOptions?.maxTokens,
					signal: modelPortRequestOptions?.signal,
				});
				const step = pendingCannedResponseList.shift();
				queueMicrotask(() => {
					if (!step) {
						const message: AssistantMessage = {
							role: "assistant",
							content: [],
							api: "canned",
							model: "canned",
							usage: CANNED_USAGE,
							stopReason: "error",
							errorMessage: "No more canned responses queued",
							timestamp: Date.now(),
						};
						assistantMessageEventStream.push({ type: "error", reason: "error", error: message });
						assistantMessageEventStream.end(message);
						return;
					}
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
					assistantMessageEventStream.push(
						step.stopReason === "error" || step.stopReason === "aborted"
							? { type: "error", reason: step.stopReason, error: message }
							// 剧本只收 stop / length / toolUse（done 侧）；"pending" 不是终局，不进剧本。
							: { type: "done", reason: step.stopReason as "stop" | "length" | "toolUse", message },
					);
					assistantMessageEventStream.end(message);
				});
				return assistantMessageEventStream;
			},
		},
		program(responses: CannedResponse[]) {
			pendingCannedResponseList = [...responses];
		},
	};
}
