// smoke 驱动的 canned 模型端口（spec：模型端口，Testing Decisions——假件的先例：fake-transport.ts
// 与 removeGate）：一个从队列里作答而不是从网络作答的 `ModelPort`。它记录收到的请求面
// （systemPrompt / messages / tools / maxTokens / cacheRetention）、可编程 stopReason（stop /
// length / error / aborted）与正文（空、toolCall 妄图），因此摘要的请求字节、失败出口与 abort
// 折算能在没有 provider key 的前提下断言。各 smoke 使用：node scripts/smoke-tools.ts /
// smoke-ledger-view.ts。
//
// 票 01（端口统一）之后端口契约是流式的：`request(model, context, options)` 返回事件流，canned
// 回答以 error / done 事件推完、`end()` 收口。记录面从 `(model, context, options)` 折算成请求值。
// 摘要请求不再是「一条序列化对话」：它和引擎请求同形——system 是消息数组开头那条、工具定义原样随
// 请求——所以记录面记完整 messages、请求携带的工具定义与 cacheRetention（ADR-0100：压缩请求复用本
// 请求前缀）。system prompt 从 `getInitialSystemMessage(context.messages)` 折出：`Context` 自
// ADR-0108 起只有 messages 与 toolDefinitions 两个字段。
import {
	createAssistantMessageEventStream,
	getInitialSystemMessage,
	getSystemMessageText,
	type AssistantMessage,
	type CacheRetention,
	type Context,
	type Message,
	type Model,
	type ModelPort,
	type ModelPortRequestOptions,
	type ToolDefinition,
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
	/** system prompt 正文：从消息数组开头那条 system 消息折出（与引擎请求同一个位置）。 */
	systemPrompt: string | undefined;
	/** 完整消息数组的克隆：摘要请求的前缀断言逐条看它。 */
	messages: Message[];
	/** 请求携带的工具定义，原样——`JSON.stringify` 与普通请求可比。 */
	toolDefinitions: ToolDefinition[];
	/** 本次请求允许的最大输出 token 数（`options.maxTokens`）。 */
	maxTokens: number | undefined;
	/** prompt cache 保留偏好（`options.cacheRetention`）；`undefined` 即实现的缺省。 */
	cacheRetention: CacheRetention | undefined;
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

/**
 * 构造假端口的选项。
 *
 * `observe` 是给 smoke 的观察缝（ADR-0107 的「窗口 == 重放投影」不变量）：每个请求交给端口之前调一次，
 * 拿到的就是端口将要收到的那一份。它不改请求、不写文件，所以断言与生产路径零耦合。
 */
export interface FakeModelPortOptions {
	observe?: (context: Context, options: ModelPortRequestOptions | undefined) => void;
}

const CANNED_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function createFakeModelPort(options: FakeModelPortOptions = {}): FakeModelPort {
	const recordedRequestList: RecordedRequest[] = [];
	let pendingCannedResponseList: CannedResponse[] = [];
	return {
		requests: recordedRequestList,
		port: {
			request: (model: Model, context: Context, modelPortRequestOptions?: ModelPortRequestOptions) => {
				const assistantMessageEventStream = createAssistantMessageEventStream();
				// 观察缝在记录之前：smoke 断言的是「端口将收到的那一份」。
				options.observe?.(context, modelPortRequestOptions);
				// system 消息只能是开头那条（两条请求路都把它排在 messages[0]）：折出来的就是
				// wire 会放进去的 prompt 文本。
				const initialSystemMessage = getInitialSystemMessage(context.messages);
				recordedRequestList.push({
					model,
					thinkingLevel: model.thinkingLevel,
					systemPrompt:
						initialSystemMessage === undefined ? undefined : getSystemMessageText(initialSystemMessage),
					messages: structuredClone(context.messages),
					toolDefinitions: structuredClone(context.toolDefinitions),
					maxTokens: modelPortRequestOptions?.maxTokens,
					cacheRetention: modelPortRequestOptions?.cacheRetention,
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
