// 不是 vendor 来的：这个文件是我们自己的。上游 pi-ai 没有能发送的 model 对象——它把一个
// `Model<Api>` record 交给一个按 `api` 分发的 `stream()` 函数。本构建保留 record 作为同样的字段
// （`Model` 仍然满足上游写过的每个签名），并给它每个调用方立刻都想要的那一个能力：请求本身。
import { anthropicMessages } from "./api/anthropic-messages.ts";
import type {
	AnthropicMessagesCompat,
	Api,
	ChatTransport,
	Context,
	KnownApi,
	ModelCost,
	ModelInputLimits,
	ModelPromptCache,
	ThinkingLevel,
	SimpleStreamOptions,
} from "./types.ts";
// 模型行的公开事实（`ModelConfig`）自 2026-11-22 类型归拢起住根 types.ts（被 case/infra 消费）；
// 本文件从内核取用——R2 下子包向上的相对 import 只许指到它。
import type { ModelConfig } from "../types.ts";
import type { AssistantMessageEventStream } from "./utils/event-stream.ts";

/** 本构建说的唯一协议，也是未指名 `api` 时的取值。 */
const DEFAULT_API: KnownApi = "anthropic-messages";

/** config 未说明时模型采用的输入：text，因为这是本应用发送的东西。 */
const DEFAULT_INPUT: ("text" | "image")[] = ["text"];

/** 无实测开销。费率按每百万 token 计；不指名费率的 config 即声明为零。 */
const ZERO_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * config 决定的每个字段，连同本构建能提供的默认值。
 *
 * 一次写出是因为默认值才是有意思的部分——不指名 `cost` 的 config 实测开销为零，而这是一条两份
 * 副本最终会不一致的规则。构造函数把这个对象逐字段拷到实例上，这让每个声明可以是普通的
 * `id: string` 而不是 `id!: string`：tsc 只相信它能在构造函数体内看见的赋值，这里加了字段却在
 * 那里漏掉的是编译错误，而不是无声的 `undefined`。
 */
function fieldsFrom<TApi extends Api>(config: ModelConfig<TApi>) {
	return {
		id: config.id,
		name: config.name,
		api: config.api ?? (DEFAULT_API as TApi),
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
}

/**
 * 一个模型：端点、到达它的 key、一次请求需要的事实——以及请求本身。
 *
 * 这里的每个字段都是上游 `Model<Api>` record 描述的那个，所以针对那个形状写的一切仍然原样接受
 * 其一。新东西是 {@link Model.stream}：请求*用*的对象现在也是*发出*请求的对象，这消除了「某个模型
 * 属于哪个传输」的问题——模型自带它的传输，`stream()` 是唯一的出口。
 *
 * 每个请求重建自己模型的 host，是字段可写而不是 readonly 的原因：模型*就是*一次请求的配置，每个
 * 请求现建一个，让修正过的 key 离需要它的请求只差两行。
 */
export class Model<TApi extends Api = Api> {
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
	 * 放在这里而不是模型旁边另传，所以「哪个端点」和「多用力想」是一个对象。缺席即「不要思考」，
	 * 与 `off` 是同一个请求。
	 */
	thinkingLevel?: ThinkingLevel;
	promptCache?: ModelPromptCache;
	contextWindow: number;
	maxTokens: number;
	samplingParams?: Record<string, unknown>;
	/** Anthropic Messages 兼容 API 的兼容性覆盖。 */
	compat?: AnthropicMessagesCompat;

	/**
	 * 这个模型如何被发送。
	 *
	 * 可设置而不是固定，因为装配 session 的 host 会安装自己的——重试策略和「这个模型背后没有行」的
	 * 回答都属于传输的周围，它们是 host 的，不是这个包的。其他一切把它当只读。
	 */
	chatTransport: ChatTransport;

	constructor(config: ModelConfig<TApi>, chatTransport: ChatTransport = anthropicMessages) {
		this.chatTransport = chatTransport;
		// 逐字段写出，因为这些是 tsc 必须能看见的赋值：这里的声明不带 `!`，所以这个清单里缺一个
		// 字段就是编译错误。
		const f = fieldsFrom(config);
		this.id = f.id;
		this.name = f.name;
		this.api = f.api;
		this.baseUrl = f.baseUrl;
		this.apiKey = f.apiKey;
		this.input = f.input;
		this.inputLimits = f.inputLimits;
		this.cost = f.cost;
		this.headers = f.headers;
		this.thinkingLevel = f.thinkingLevel;
		this.promptCache = f.promptCache;
		this.contextWindow = f.contextWindow;
		this.maxTokens = f.maxTokens;
		this.samplingParams = f.samplingParams;
		this.compat = f.compat;
	}

	/**
	 * 经这个模型自己的传输发送一次请求。
	 *
	 * 签名就是传输自己的，减去模型：模型已经在这里了。想要重试策略或脚本化答案的调用方替换
	 * {@link Model.chatTransport} 而不是包装这个方法，所以请求离开这个对象的方式恰好只有一种。
	 */
	stream(context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
		return this.chatTransport.stream(this, context, options);
	}
}
