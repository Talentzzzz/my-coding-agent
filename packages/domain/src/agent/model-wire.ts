// 模型请求的共享内核词汇（票 01：端口统一——参照 wire.ts 先例另立的根文件，check-layering 的 R2
// 合法住址清单收它）。住这里的是「模型一行成为的一切」与一次请求的协议面：`Model` 纯记录、
// `createModel` 与行 helpers、`Context`、事件协议（`AssistantMessageEvent`）、
// `AssistantMessageEventStream` 类型与工厂、`RetrySettings`、端口选项族，以及消息词汇的三个纯构造器
// （`createSystemMessage` / `getInitialSystemMessage` / `toToolDeclaration` / `getSystemMessageText`）。
// 它们被编排层、context 子包与 infra 的传输机械（票 02 起 llm 机械住 packages/infra/src/llm/）共同
// 消费——被多个包消费、没有单一属主的定义归根（ADR-0033 的内核规则）；`Model` 自此退化为纯记录：不持传输引用、没有 stream 方法，「怎么发送」
// 是注入的 `ModelPort`（根 model-port.ts）的契约，不是模型自己的能力。
import type {
	Api,
	AssistantMessage,
	CacheRetention,
	Message,
	ModelConfig,
	ModelCost,
	ModelInputLimits,
	ModelOption,
	ModelPromptCache,
	StopReason,
	SystemMessage,
	ThinkingLevel,
	Tool,
	ToolCall,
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
 * 一次请求所带的 context：对话消息、作为显式开头消息的 system prompt、以及请求携带的工具。
 * 传输读取每个工具的声明字段、不在它们上面调用任何东西；引擎传递同样的可执行形状。
 */
export interface Context {
	messages: Message[];
	system?: SystemMessage;
	/** 本次请求携带的工具。空数组合法；省略字段不合法。 */
	tools: Tool[];
}

/**
 * 为 prompt 构建开头的 system 消息。prompt 为空时返回 undefined，空会话记录保持为空。
 *
 * 以它造的东西命名，而不是以它运行的时刻命名：它在每次请求之前运行，而不是每个会话一次，因为
 * prompt 每次都整体重发。工具不经过这里——工具是请求参数，由 `Context.tools` 携带。
 */
export function createSystemMessage(systemPrompt: string | undefined): SystemMessage | undefined {
	if (systemPrompt === undefined || systemPrompt.length === 0) return undefined;
	return { role: "system", content: systemPrompt, timestamp: 0 };
}

/**
 * 开头的 system 消息，若会话记录以它开始——请求不带显式 `Context.system` 时传输读取的回落。
 *
 * 开头消息是 system 消息唯一可能在的地方：更晚的一条在到达传输之前就被丢弃，因为 prompt 每次
 * 请求都整体重建，而不是从对话中间打补丁。
 */
export function getInitialSystemMessage(messages: readonly Message[]): SystemMessage | undefined {
	const first = messages[0];
	return first?.role === "system" ? first : undefined;
}

/** 把 system message 渲染成它携带的 prompt 文本（原 `llm/utils/text.ts`——词汇半随票 02 归根）。 */
export function getSystemMessageText(message: SystemMessage): string {
	return contentText(message.content);
}

/** 在做会话记录比较或持久化之前，剥掉工具上的可执行字段和纯展示字段。 */
export function toToolDeclaration(tool: Tool): Tool {
	// 返回类型按 vendor 原样是 `Tool`——声明半的对象在运行时只带传输读的那一半，类型上继续以
	// `Tool` 旅行（原 `llm/utils/transcript.ts` 由 @ts-nocheck 掩盖的那一个谎言，搬家时保留原样，
	// 让消费方与 wire 上的形状零变化）。
	return {
		name: tool.name,
		description: tool.description,
		parameters: JSON.parse(JSON.stringify(tool.parameters)) as Tool["parameters"],
		...(tool.constrainedSampling === undefined ? {} : { constrainedSampling: tool.constrainedSampling }),
	} as unknown as Tool;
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
}

/**
 * 一个模型：端点、到达它的 key、一次请求需要的事实。
 *
 * 上游 pi-ai 把它当作按 `api` 分发的 `stream()` 函数所收的 record；本构建曾把它升级成自带传输的
 * class，随端口统一又退回**纯记录**——上游写过的每个签名仍然原样接受它，而「怎么发送」不再是
 * 模型的能力：编排层与摘要都对着注入的 {@link ModelPort} 发请求（根 model-port.ts），模型只是
 * 请求描述自己时用的那批值。字段与原 class 的实例字段一一对应；`Model` 构造时补上的 `api`、
 * `input`、`cost` 仍是本构建的常量而不是配置项，所以磁盘上的行里没有它们。
 */
export interface Model<TApi extends Api = Api> {
	id: string;
	name: string;
	api: TApi;
	apiKey?: string;
	baseUrl: string;
	input: ("text" | "image")[];
	inputLimits?: ModelInputLimits;
	cost: ModelCost;
	headers?: Record<string, string>;
	/**
	 * 请求这个模型时的 level。
	 *
	 * 放在模型上而不是 options 里，所以「哪个端点」和「多用力想」是一个对象。缺席即「不要思考」，
	 * 与 `off` 是同一个请求。
	 */
	thinkingLevel?: ThinkingLevel;
	promptCache?: ModelPromptCache;
	contextWindow: number;
	maxTokens: number;
	samplingParams?: Record<string, unknown>;
	/** Anthropic Messages 兼容 API 的兼容性覆盖。 */
	compat?: AnthropicMessagesCompat;
}

/** 本构建说的唯一协议，也是未指名 `api` 时的取值。 */
const DEFAULT_API: Api = "anthropic-messages";

/** config 未说明时模型采用的输入：text，因为这是本应用发送的东西。 */
const DEFAULT_INPUT: ("text" | "image")[] = ["text"];

/** 无实测开销。费率按每百万 token 计；不指名费率的 config 即声明为零。 */
const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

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
export function createModel(config: ModelConfig, thinkingLevel?: string): Model {
	const f = {
		id: config.id,
		name: config.name,
		api: config.api ?? DEFAULT_API,
		baseUrl: config.baseUrl,
		apiKey: config.apiKey,
		input: [...(config.input ?? DEFAULT_INPUT)],
		inputLimits: config.inputLimits,
		cost: { ...(config.cost ?? ZERO_COST) },
		headers: config.headers,
		thinkingLevel: config.thinkingLevel,
		promptCache: config.promptCache,
		contextWindow: config.contextWindow,
		maxTokens: config.maxTokens,
		samplingParams: config.samplingParams,
		compat: config.compat,
	};
	const model: Model = { ...f };
	if (thinkingLevel !== undefined) model.thinkingLevel = normalizeThinkingLevel(thinkingLevel);
	return model;
}

// ============================================================================
// 一行成为的一切（自 llm/model-manager.ts 归根——原 models.ts，2026-11-20 并入；票 01 随词汇半
// 进内核）
// ============================================================================

/**
 * 本安装所运行的模型，以人写下的 config 形式。
 *
 * 没有内置目录。pi-ai 自带一份，有意不用：哪些端点存在、各自多少钱、上下文多大，这些事付账单的人
 * 比编译进依赖的清单更清楚。一行*就是*「一个端点、一把密钥」，密钥直接从行走到请求。
 *
 * 一行*就是*一个 `ModelConfig`，这里不再为它保留第二种形状。一样东西留持有者而不是搬进内核：
 * 「什么才允许被存下来」的规则例外——{@link coerceModelConfig} 随行词汇住这里，因为来自窗口或
 * 文本编辑器的 config 还不是本应用愿意发送的 config。
 */

/** 新行起步的默认值，让表单永远不出现空的数字字段。 */
export const NEW_MODEL_DEFAULTS = {
	contextWindow: 200_000,
	maxTokens: 8_192,
};

/**
 * 没有更具体的指名时，会话打开所在的那一行。
 *
 * 有意硬编码。装配曾用「用户写的第一行」来回答这个问题，那是个只在第一行恰好是用户想要的那行时
 * 才显得像答案的猜测：被修复脚本或 smoke 重写的 `models.json` 会悄悄挪动默认值，而存储的偏好指向
 * 一行已被删除的模型时又会挪一次。在这里点名模型，意味着凡是没有被谁推翻的会话都打开在
 * `deepseek-flash` 上，无论文件是什么顺序。
 *
 * 这是*默认*，不是覆盖：`settings.model` 仍为新会话指名，输入框仍能在窗口里挪动会话。机器一行都
 * 没有时，客户端种下的也是这个名字——见 `packages/web/src/default-model.ts` 的 `DEFAULT_MODEL`，
 * 那边重述一遍字面量，因为那个模块为浏览器打包，而这个跑在 Node 上。
 */
export const DEFAULT_MODEL_NAME = "deepseek-flash";

/**
 * 占位模型的名字，有意避开所有用户行。
 *
 * 名字如今是一行的全部身份，所以靠它拦住用户自己的行被误认成「未配置」。{@link coerceModelConfig}
 * 直接拒绝它，因为另一种做法——悄悄换个名字存下来——意味着设置面板显示一个用户没敲过的名字。
 */
const UNCONFIGURED_NAME = "my-agent:unconfigured";
const UNCONFIGURED_MODEL_ID = "no-model";

/**
 * 占位模型作答所用的字段表，也是无名选择回落到的那一份。
 *
 * 端点有意指向无处：对它的请求从不发出，因为编排层的占位流（{@link unconfiguredStream}，住
 * agent.ts）会在任何东西发出之前替占位模型作答。窗口是一个真实数字，让 usage 读数有可对照的量。
 */
const PLACEHOLDER_CONFIG: ModelConfig = {
	id: UNCONFIGURED_MODEL_ID,
	name: UNCONFIGURED_NAME,
	baseUrl: "http://127.0.0.1:1/v1",
	contextWindow: NEW_MODEL_DEFAULTS.contextWindow,
	maxTokens: NEW_MODEL_DEFAULTS.maxTokens,
};

/** 一个名字是否属于占位模型，而不是用户可能输入的某一行。 */
function isReserved(name: string): boolean {
	return name === UNCONFIGURED_NAME;
}

/**
 * 把一行进来的数据变成可存储的一行，做不到时返回 undefined。
 *
 * 这里不给名字做唯一化：名字*就是*行的身份，悄悄给重复名加后缀会改变每份提及它的会话记录的
 * 含义。冲突如何裁决由调用方决定——设置面板拒绝整份列表并明说——这里只拒绝根本无法存储的：
 * 保留名、缺 model id、缺 base URL。
 *
 * `label` 作为名字读取，服务于名字成为身份之前写下的行，升级时保住的是用户选过的名字，而不是
 * 他们从未见过的 slug。代价是旧 ref——它们由那些 slug 构成：按旧 ref 记录的会话打开时没有模型，
 * 并提示选一个。这与重命名或删除结的是同一笔账，一次付清，好过永远留一块满是 slug 的面板。
 */
export function coerceModelConfig(input: unknown): ModelConfig | undefined {
	if (!isRecord(input)) return undefined;

	// `id` 是这个字段如今的名字。在 config 变成行之前写下的每个文件都把它记作 `modelId`，所以两个
	// 都读：升级保住已有的端点，而不是清空用户手工录入的模型列表。
	const id = stringOrUndefined(input.id) ?? stringOrUndefined(input.modelId);
	if (id === undefined) return undefined;

	// 用户还没想好叫什么时添加的 config，拿 wire id 当名字——反正那个字段他们横竖要填。
	const name = stringOrUndefined(input.name) ?? stringOrUndefined(input.label) ?? id;
	if (isReserved(name)) return undefined;

	const baseUrl = stringOrUndefined(input.baseUrl);
	if (baseUrl === undefined) return undefined;

	// 只复制人能有意义指名的字段。`api`、`input`、`cost` 是本构建的常量，不从可能另有所称的文件里
	// 读回——与提交的 config 无权挑选自己的传输层是同一个道理。
	return {
		id,
		name,
		baseUrl,
		apiKey: typeof input.apiKey === "string" ? input.apiKey : "",
		contextWindow: positiveInt(input.contextWindow, NEW_MODEL_DEFAULTS.contextWindow),
		maxTokens: positiveInt(input.maxTokens, NEW_MODEL_DEFAULTS.maxTokens),
	};
}

/**
 * 用户一行都没输入时，会话运行所用的模型。
 *
 * 会话横竖得用*某个*模型构建，否则窗口开不到能告诉别人缺了什么的地方：失败必须以会话记录里
 * 一条消息的形态抵达——在那里才能描述怎么修——而不是以一台拒绝服务会话的服务器的形态。所以这
 * 是一个真实存在但其行不存在的模型，替它作答的是编排层的占位流。它的名字是那个保留名，
 * {@link isUnconfigured} 测的就是它，任何存储行都不得占用。
 */
export function placeholderModel(): Model {
	return createModel(PLACEHOLDER_CONFIG);
}

/** 一个模型是否是占位模型，而不是用户输入的东西。 */
export function isUnconfigured(model: { name: string }): boolean {
	return model.name === UNCONFIGURED_NAME;
}

/**
 * 会话运行在什么之上：行的名字，以及被要求多用力。
 *
 * 这是会话模型状态的全部，有意别无其他。请求在此之外需要的一切——端点、密钥、窗口、compat 标志
 * ——属于名字指向的那一行，在构造模型的时刻从目录现读（{@link modelFor}），从不复制进来。副本
 * 是第二件要跟着文件编辑保持同步的东西；名字不是。
 *
 * 形状与输入框自己的（`ModelSelection`）相同，字段按其本相命名：wire 叫它 `model`，因为
 * 窗口是在从列表里挑一个名字，而包内的一切都按名字称呼行。
 */
export type ModelChoice = {
	/** 行的名字——面板显示、会话记录记录的身份。 */
	name?: string;
	/**
	 * 档位按到达时的原样保存。{@link modelFor} 会规范化它，所以应用叫不出名字的字符串在被问到的
	 * 时刻已落在 "off" 上。undefined 表示没有被要求过，wire 读作「不思考」。
	 */
	thinkingLevel?: string;
};

/** 选择所点名的行，没有行应答时为 undefined。 */
export function rowFor(choice: ModelChoice, catalog: readonly ModelConfig[]): ModelConfig | undefined {
	return catalog.find((candidate) => candidate.name === choice.name);
}

/**
 * 选择点名的行，没有行应答时以占位行的事实、按被选的名字作答。
 *
 * 从 `modelFor` 的查找半抽出，供组合的设置（编排层的 `resolveSettings`，`agent.ts`；ADR-0040）与它共用：没有行
 * 应答的名字不抛错——会话横竖要能构建，快照、usage 表、失败消息都需要一个良构的模型——占位行
 * 替它作答，而编排层自己的「这个模型背后没有行」检查（占位流）才是拒绝发送的
 * 东西。保留被选的名字而不是替换掉：窗口看着一个行被删掉的会话时，该说的是它失去了哪个模型，
 * 而不是它没有模型。
 */
export function rowOrPlaceholder(choice: ModelChoice, catalog: readonly ModelConfig[]): ModelConfig {
	const row = rowFor(choice, catalog);
	if (row !== undefined) return row;
	return choice.name === undefined ? { ...PLACEHOLDER_CONFIG } : { ...PLACEHOLDER_CONFIG, name: choice.name };
}

/**
 * 一个选择所点名的模型：在目录里现查、现建、只用于一次请求、用完即丢。
 *
 * 查找按名字——行的名字是它的身份——且在这里、每次构造时进行，而不是提前铺进选择里。这正是让
 * 一把修正的密钥、一个挪走的端点、一个改过的窗口无需任何失效步骤、无需任何同步就抵达下一次请求
 * 的原因：没有副本会变陈旧。档位在 `createModel` 里规范化，应用叫不出名字的字符串落在 "off"，
 * 而不是端点会拒绝的值上。
 */
export function modelFor(choice: ModelChoice, catalog: readonly ModelConfig[]): Model {
	return createModel(rowOrPlaceholder(choice, catalog), choice.thinkingLevel);
}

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
export function getSupportedThinkingLevels(): ThinkingLevel[] {
	return [...SUPPORTED_THINKING_LEVELS];
}

/** 各行收窄成客户端可见的样子。密钥本身永不离开服务器。 */
export function listModelOptions(models: readonly ModelConfig[]): ModelOption[] {
	return models.map((config) => {
		const model = createModel(config);
		return {
			id: config.id,
			name: config.name,
			api: model.api,
			baseUrl: config.baseUrl,
			contextWindow: config.contextWindow,
			maxTokens: config.maxTokens,
			// 档位随行一起走，让要挪模型的输入框在挪动抵达服务器之前就拿到列表。每一行都是同样四个；
			// 字段保留是因为无论行是存储的、种下的还是会话报告的，输入框读的都是同一个形状。
			thinkingLevels: [...getSupportedThinkingLevels()],
			hasApiKey: (config.apiKey ?? "").length > 0,
		};
	});
}

/**
 * 把被要求的档位变成本应用能记录的档位。
 *
 * 集合对每个模型都一样——effort 是 wire 携带的唯一强度——所以这是名字检查，不是钳制：应用叫不出
 * 名字的字符串，与什么都没要求的调用方，都落在 "off"。这是对「没有被要求」的诚实回答，并且在
 * wire 上把这一点说出来的是请求本身。
 */
export function normalizeThinkingLevel(level: string | undefined): ThinkingLevel {
	const allowed = getSupportedThinkingLevels();
	return allowed.includes(level as ThinkingLevel) ? (level as ThinkingLevel) : "off";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveInt(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}

// ============================================================================
// 端口选项族：domain 今天真正会设的字段（票 01，spec Implementation Decision 1）
// ============================================================================

/**
 * `ModelPort.request` 的窄选项族。
 *
 * 字段就是编排层与摘要今天真正会设的那几个：引擎路径设 `apiKey` / `signal`；摘要路径另设
 * `maxTokens` 与 `cacheRetention: "none"`（后者自端口的固定契约降为摘要调用方的实参）。pi-ai 的
 * 全量 `ProviderRequestOptions` 家族不再顶在端口签名上——其余字段的缺省由实现自行补全。
 */
export interface ModelPortRequestOptions {
	/** 本次请求用的密钥；缺席时实现读模型行上的（`resolveApiKey: options 优先、行回落`）。 */
	apiKey?: string;
	/** 取消点。abort 不抛出，由实现折成 `stopReason: "aborted"` 的终局消息。 */
	signal?: AbortSignal;
	/** 本次请求允许的最大输出 token 数；缺席时实现用模型行的上限。 */
	maxTokens?: number;
	/** prompt cache 保留偏好；缺席即实现的缺省（"short"）。摘要显式传 "none"。 */
	cacheRetention?: CacheRetention;
}
