// 模型请求的共享内核词汇（票 01：端口统一——参照 wire.ts 先例另立的根文件，check-layering 的 R2
// 合法住址清单收它）。住这里的是一次请求的协议面：`Model` 纯记录与 `createModel`、`Context`、
// 事件协议（`AssistantMessageEvent`）、`AssistantMessageEventStream` 类型与工厂、`RetrySettings`、
// 会话的模型选择（`ModelChoice`）、档位表与端口选项族，以及消息词汇的三个纯构造器
// （`createSystemMessage` / `getInitialSystemMessage` / `toToolDefinition` / `getSystemMessageText`）。
// 它们被编排层、context 子包与 infra 的传输机械（票 02 起 llm 机械住 packages/infra/src/llm/）共同
// 消费——被多个包消费、没有单一属主的定义归根（ADR-0033 的内核规则）。行与目录的管理词汇
// （行 helpers、目录规则、占位行、客户端视图）住 model 子包的 rows.ts（ADR-0054）；`Model` 自此退化为纯记录：不持传输引用、没有 stream 方法，「怎么发送」
// 是注入的 `ModelPort`（根 model-port.ts）的契约，不是模型自己的能力。
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	Message,
	ModelConfig,
	ModelInputLimits,
	ModelOption,
	StopReason,
	SystemMessage,
	ThinkingLevel,
	Tool,
	ToolCall,
	ToolDefinition,
} from "./types.ts";
import { contentText } from "./types.ts";

// ============================================================================
// 事件协议与流（自 llm/utils/event-stream.ts 归根——domain 的 outer 流、unconfigured 占位流、
// scripts 假件与 infra 的实现共用的同一契约）
// ============================================================================

/**
 * AssistantMessageEventStream 的事件协议。
 *
 * 成功的流先发 `start` 再发部分更新，并以 `done` 终止。请求装配在生成开始之前失败时，流可以直接以
 * `error` 终止；`start` 之后，失败同样以 `error` 终止。直接调用 `stream()` 在请求缺认证时同步抛出。
 * 更新和 `done` 绝不出现在 `start` 之前。
 *
 * `partial` 是共享的「目前为止的响应」活助手，不是事件时刻的快照。text 和 thinking block 在各自的
 * `*_start` 事件发出时为空，只随对应的 `*_delta` 事件增长，直到权威的 `*_end`。被涂黑的 thinking
 * 可能在开始时就完整，不发任何 delta。`toolcall_start` 时的 tool call 参数因 provider 而异；
 * `toolcall_delta` 携带后续的 JSON 更新。
 */
export type AssistantMessageEvent =
	| { type: "start"; partial: AssistantMessage }
	| { type: "text_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "text_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "text_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "thinking_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "thinking_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "thinking_end"; contentIndex: number; content: string; partial: AssistantMessage }
	| { type: "toolcall_start"; contentIndex: number; partial: AssistantMessage }
	| { type: "toolcall_delta"; contentIndex: number; delta: string; partial: AssistantMessage }
	| { type: "toolcall_end"; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
	| {
			type: "done";
			reason: Extract<StopReason, "stop" | "length" | "toolUse">;
			message: AssistantMessage;
	  }
	| { type: "error"; reason: Extract<StopReason, "aborted" | "error">; error: AssistantMessage };

class FifoQueue<T> {
	private incoming: T[] = [];
	private outgoing: T[] = [];

	get length(): number {
		return this.incoming.length + this.outgoing.length;
	}

	enqueue(value: T): void {
		this.incoming.push(value);
	}

	dequeue(): T | undefined {
		if (this.outgoing.length === 0) {
			while (this.incoming.length > 0) {
				this.outgoing.push(this.incoming.pop()!);
			}
		}
		return this.outgoing.pop();
	}
}

export class EventStream<T, R = T> implements AsyncIterable<T> {
	private queue = new FifoQueue<T>();
	private waiting = new FifoQueue<(value: IteratorResult<T>) => void>();
	private done = false;
	private finalResultPromise: Promise<R>;
	private resolveFinalResult!: (result: R) => void;
	private isComplete: (event: T) => boolean;
	private extractResult: (event: T) => R;

	constructor(isComplete: (event: T) => boolean, extractResult: (event: T) => R) {
		this.isComplete = isComplete;
		this.extractResult = extractResult;
		this.finalResultPromise = new Promise((resolve) => {
			this.resolveFinalResult = resolve;
		});
	}

	push(event: T): void {
		if (this.done) return;

		if (this.isComplete(event)) {
			this.done = true;
			this.resolveFinalResult(this.extractResult(event));
		}

		const waiter = this.waiting.dequeue();
		if (waiter) {
			waiter({ value: event, done: false });
		} else {
			this.queue.enqueue(event);
		}
	}

	end(result?: R): void {
		this.done = true;
		if (result !== undefined) {
			this.resolveFinalResult(result);
		}
		while (this.waiting.length > 0) {
			const waiter = this.waiting.dequeue()!;
			waiter({ value: undefined as unknown as T, done: true });
		}
	}

	async *[Symbol.asyncIterator](): AsyncIterator<T> {
		while (true) {
			if (this.queue.length > 0) {
				yield this.queue.dequeue()!;
			} else if (this.done) {
				return;
			} else {
				const result = await new Promise<IteratorResult<T>>((resolve) => this.waiting.enqueue(resolve));
				if (result.done) return;
				yield result.value;
			}
		}
	}

	result(): Promise<R> {
		return this.finalResultPromise;
	}
}

export class AssistantMessageEventStream extends EventStream<AssistantMessageEvent, AssistantMessage> {
	constructor() {
		super(
			(event) => event.type === "done" || event.type === "error",
			(event) => {
				if (event.type === "done") {
					return event.message;
				} else if (event.type === "error") {
					return event.error;
				}
				throw new Error("Unexpected event type for final result");
			},
		);
	}
}

/** AssistantMessageEventStream 的工厂函数（供扩展使用）。 */
export function createAssistantMessageEventStream(): AssistantMessageEventStream {
	return new AssistantMessageEventStream();
}

// ============================================================================
// 一次请求所带的 context 与消息词汇的三个纯构造器（自 llm/utils/transcript.ts 归根）
// ============================================================================

/**
 * 一次请求所带的 context：对话消息与请求携带的工具定义。
 *
 * 只有两个字段（ADR-0108）。system prompt 是 `messages` 的第一个元素——一条 `SystemMessage`，从
 * 账本第一行读出（会话第一次运行时写进去），不再作为独立字段、也不每次从代码里重建；对话中段的
 * system 消息原样留在数组里，支不支持那个位置归 infra 判断。
 *
 * `toolDefinitions` 里只有 name / description / parameters：模型需要看到的东西。执行一个调用不再
 * 靠随请求携带的实例，而是按名字回 `ToolManager`（ADR-0108）。
 *
 * 运行期间同一只容器就是**运行窗口**（ADR-0081、ADR-0107）：`messages` 在运行开头由账本投影折一次，
 * 之后只被就地改（`push` / `splice`），每一处改动同时落一行账；发出去的请求是从它拼出的另一只数组，
 * 所以请求负载自发出之后不可变。
 */
export interface Context {
	messages: Message[];
	/** 本次请求携带的工具定义。空数组合法；省略字段不合法。 */
	toolDefinitions: ToolDefinition[];
}

/**
 * 为 prompt 构建开头的 system 消息。prompt 为空时返回 undefined，空会话记录保持为空。
 *
 * 以它造的东西命名，而不是以它运行的时刻命名：它只在会话的第一次运行里运行一次（ADR-0108：拼出来
 * 之后就作为账本第一行存着，此后从账本读），因为 prompt 跨运行保持同一份才让缓存命中。工具不经过
 * 这里——工具是请求参数，由 `Context.toolDefinitions` 携带。
 */
export function createSystemMessage(systemPrompt: string | undefined): SystemMessage | undefined {
	if (systemPrompt === undefined || systemPrompt.length === 0) return undefined;
	return { role: "system", content: systemPrompt, timestamp: 0 };
}

/**
 * 开头的 system 消息，若运行窗口以它开始——请求不带显式 system 字段时传输读取的那一条（`Context`
 * 自 ADR-0108 起就只剩这一处）。
 */
export function getInitialSystemMessage(messages: readonly Message[]): SystemMessage | undefined {
	const first = messages[0];
	return first?.role === "system" ? first : undefined;
}

/** 把 system message 渲染成它携带的 prompt 文本（原 `llm/utils/text.ts`——词汇半随票 02 归根）。 */
export function getSystemMessageText(systemMessage: SystemMessage): string {
	return contentText(systemMessage.content);
}

/**
 * 一个工具的声明半：请求携带的就是它（ADR-0108）。
 *
 * 三个字段都是模型需要看到的，`parameters` 深拷贝一份让请求与表上的实例不共享可变对象；实例上
 * 其余字段（`execute`、`label`、`executionMode`……）是进程内的事，不进请求。
 */
export function toToolDefinition(tool: Tool): ToolDefinition {
	return {
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters)) as Tool["parameters"],
	};
}

// ============================================================================
// RetrySettings（自 llm/types.ts 归根——词汇半随模型簇进内核，消费方零改形）
// ============================================================================

/**
 * 供应商调用失败时的重试策略。
 *
 * 所有权随模型簇归 `ModelManager`（ADR-0028 修正）——`models.json` 的 `retry` 键，持有者自己的
 * 规范化器（`retryOr`）住在 model-manager.ts。根 types.ts 的设置形状（GlobalSettings /
 * SettingsPatch）按需 type-only 导入。
 */
export interface RetrySettings {
	enabled: boolean;
	maxRetries: number;
	/** 每次尝试的延迟为 `baseDelayMs * 2^(attempt-1)`。 */
	baseDelayMs: number;
	/** 单次计算出的延迟的上限。 */
	maxAgentDelayMs: number;
}

// ============================================================================
// Model：一个纯记录（自 llm/model.ts 归根——stream 方法与传输引用随端口统一消亡）
// ============================================================================

/** Anthropic Messages 兼容 API 的兼容性设置。 */
export interface AnthropicMessagesCompat {
	/**
	 * provider 是否接受 per-tool 的 `eager_input_streaming`。
	 * 为 false 时，Anthropic provider 省略 `tools[].eager_input_streaming`，对启用工具的请求发送
	 * 旧版 `fine-grained-tool-streaming-2025-05-14` beta header。
	 * 默认：true。
	 */
	supportsEagerToolInputStreaming?: boolean;
	/** provider 是否支持 Anthropic 的长缓存保留（`cache_control.ttl: "1h"`）。默认：true。 */
	supportsLongCacheRetention?: boolean;
	/**
	 * provider 是否支持工具定义上的 Anthropic 风格 `cache_control` 标记。为 false 时，
	 * `cache_control` 从工具参数中省略。一些 Anthropic 兼容 provider（如 Fireworks）不支持工具上的
	 * 这个字段，可能拒绝或忽略它。
	 * 默认：true。
	 */
	supportsCacheControlOnTools?: boolean;
	/** 是否把空的 thinking 签名按 `signature: ""` 重放，而不是把 thinking 转成文本。默认：false。 */
	allowEmptySignature?: boolean;
	/** provider 是否支持 Anthropic 的严格工具 schema。默认：false；生成的 Anthropic 模型显式启用。 */
	supportsStrictTools?: boolean;
	/**
	 * provider 是否接受对话中段的 system 消息（`messages[].role: "system"`）。默认：false——此时
	 * wire 把那些消息的正文并按进请求开头那条 system，对话里不再出现它们。支持这个扩展的端点把
	 * system 消息原样发在它在数组里的位置上。判定归 infra（ADR-0108）。
	 */
	supportsSystemMessages?: boolean;
}

/**
 * 一个模型：端点、到达它的 key、一次请求需要的事实。
 *
 * 上游 pi-ai 把它当作按 `api` 分发的 `stream()` 函数所收的 record；本构建曾把它升级成自带传输的
 * class，随端口统一又退回**纯记录**——上游写过的每个签名仍然原样接受它，而「怎么发送」不再是
 * 模型的能力：编排层与摘要都对着注入的 {@link ModelPort} 发请求（根 model-port.ts），模型只是
 * 请求描述自己时用的那批值。字段与原 class 的实例字段一一对应；`Model` 构造时补上的 `api`、
 * `input` 仍是本构建的常量而不是配置项，所以磁盘上的行里没有它们。
 */
export interface Model<TApi extends Api = Api> {
	id: string;
	name: string;
	api: TApi;
	apiKey?: string;
	baseUrl: string;
	input: ("text" | "image")[];
	inputLimits?: ModelInputLimits;
	/**
	 * 请求这个模型时的 level。
	 *
	 * 放在模型上而不是 options 里，所以「哪个端点」和「多用力想」是一个对象。缺席即「不要思考」，
	 * 与 `off` 是同一个请求。
	 */
	thinkingLevel?: ThinkingLevel;
	contextWindow: number;
	maxTokens: number;
	/** Anthropic Messages 兼容 API 的兼容性覆盖。 */
	compat?: AnthropicMessagesCompat;
}

/** 本构建说的唯一协议，也是未指名 `api` 时的取值。 */
const DEFAULT_API: Api = "anthropic-messages";

/** config 未说明时模型采用的输入：text，因为这是本应用发送的东西。 */
const DEFAULT_INPUT: ("text" | "image")[] = ["text"];

/**
 * 一份 config 成为发起请求所用的模型。
 *
 * 档位是同一想法的另一半：它骑在模型上，「哪个端点」与「多用力」是发起请求的同一个对象，强度再
 * 无别处可来。在这里规范化，应用叫不出名字的字符串落到 "off"，而不是落到端点会拒绝的值上。省略
 * 则让模型完全没有档位，wire 读作「不思考」——这正是为自己的差事造模型的调用方想要的。
 *
 * 每个请求重建自己模型的事实，是字段可写而不是 readonly 的原因：模型*就是*一次请求的配置，每个
 * 请求现建一个，让修正过的 key 离需要它的请求只差两行。
 */
export function createModel(modelConfig: ModelConfig, thinkingLevel?: string): Model {
	const f = {
		id: modelConfig.id,
		name: modelConfig.name,
		api: modelConfig.api ?? DEFAULT_API,
		baseUrl: modelConfig.baseUrl,
		apiKey: modelConfig.apiKey,
		input: [...(modelConfig.input ?? DEFAULT_INPUT)],
		inputLimits: modelConfig.inputLimits,
		thinkingLevel: modelConfig.thinkingLevel,
		contextWindow: modelConfig.contextWindow,
		maxTokens: modelConfig.maxTokens,
		compat: modelConfig.compat,
	};
	const model: Model = { ...f };
	if (thinkingLevel !== undefined) model.thinkingLevel = normalizeThinkingLevel(thinkingLevel);
	return model;
}

// ============================================================================
// 会话的模型选择（wire 半）：会话模型状态的全部，有意别无其他。行与目录的管理词汇
// （行 helpers、目录规则、占位行、客户端视图）住 model 子包的 rows.ts（ADR-0054）。
// ============================================================================

/**
 * 会话运行在什么之上：行的名字，以及被要求多用力。
 *
 * 这是会话模型状态的全部，有意别无其他。请求在此之外需要的一切——端点、密钥、窗口、compat 标志
 * ——属于名字指向的那一行，在构造模型的时刻从目录现读（model 子包的 {@link modelFor}，ADR-0054），
 * 从不复制进来。副本是第二件要跟着文件编辑保持同步的东西；名字不是。
 *
 * 形状与输入框自己的（`ModelSelection`）相近——后者还会带上名字对应的 wire id，这里只认名字。字段按
 * 其本相命名：wire 叫它 `model`，因为窗口是在从列表里挑一个名字，而包内的一切都按名字称呼行。
 */
export type ModelChoice = {
	/** 行的名字——面板显示、会话记录记录的身份。 */
	name?: string;
	/**
	 * 档位按到达时的原样保存。构造模型时会规范化它，所以应用叫不出名字的字符串在被问到的
	 * 时刻已落在 "off" 上。undefined 表示没有被要求过，wire 读作「不思考」。
	 */
	thinkingLevel?: string;
};

/**
 * 本安装运行的模型行被请求的 level，从低到高。
 *
 * 这个列表是常量，因为答案不依赖模型：effort 是这条 wire 携带的唯一强度，每个 Anthropic-Messages
 * 端点都接受这三档，不能思考的模型就停在 `off`。它就是 `ThinkingLevel` 指名的那个列表，也是
 * composer 渲染的那个。曾独自占着传输层的 `llm/models.ts`——上游是 provider 注册表，裁剪后整个
 * 文件只剩这一件事——搬进持有者归位，随词汇半进内核。
 */
const SUPPORTED_THINKING_LEVELS: ThinkingLevel[] = ["off", "low", "high", "max"];

/** session 可以处于的所有 thinking level，从低到高。 */
export function getSupportedThinkingLevelList(): ThinkingLevel[] {
	return [...SUPPORTED_THINKING_LEVELS];
}

/**
 * 把被要求的档位变成本应用能记录的档位。
 *
 * 集合对每个模型都一样——effort 是 wire 携带的唯一强度——所以这是名字检查，不是钳制：应用叫不出
 * 名字的字符串，与什么都没要求的调用方，都落在 "off"。这是对「没有被要求」的诚实回答，并且在
 * wire 上把这一点说出来的是请求本身。
 */
export function normalizeThinkingLevel(level: string | undefined): ThinkingLevel {
	const allowed = getSupportedThinkingLevelList();
	return allowed.includes(level as ThinkingLevel) ? (level as ThinkingLevel) : "off";
}

// ============================================================================
// 端口选项族：domain 今天真正会设的字段（票 01，spec Implementation Decision 1）
// ============================================================================

/**
 * `ModelPort.request` 的窄选项族。
 *
 * 字段就是编排层与摘要今天真正会设的那几个：引擎路径设 `apiKey` / `signal`；摘要路径另设
 * `maxTokens`；`cacheRetention` 两边都不传——省略即实现的缺省。pi-ai 的
 * 全量 `ProviderRequestOptions` 家族不再顶在端口签名上——其余字段的缺省由实现自行补全。
 */
export interface ModelPortRequestOptions {
	/** 本次请求用的密钥；缺席时实现读模型行上的（`resolveApiKey: options 优先、行回落`）。 */
	apiKey?: string;
	/** 取消点。abort 不抛出，由实现折成 `stopReason: "aborted"` 的终局消息。 */
	signal?: AbortSignal;
	/** 本次请求允许的最大输出 token 数；缺席时实现用模型行的上限。 */
	maxTokens?: number;
	/** prompt cache 保留偏好；省略即实现的缺省（"short"）。 */
	cacheRetention?: CacheRetention;
}
