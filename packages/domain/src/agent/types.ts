// agent 包的限界上下文（分层重构 §2.3、ADR-0033）：本模块是 agent 包**唯一**的类型之家——消息与
// tool result 的词汇、`Tool`、模型事实族、无自然属主的政策常量
// （`ARG_TRIM_TOOLS` 一族、压缩检查点标签 `COMPACTION_SUMMARY_*`）、引擎契约、编排层与设置组合，
// 以及（2026-11-24 起）子包原先各自 types.ts 里的全部形状——context 的服务输入产物、
// instructions / skill / systemprompt 的形状、session 的行/分支族与袋、tool 的 diff 报告
// 与工具自用类型。子包不再有自己的 types.ts（ADR-0043 的「单主子包类型的家」被这一条取代），一律
// `import ... from "../types.ts"`。
//
// 子包只准 import 本模块、根 agent-repository.ts、根 model-port.ts、根 model-wire.ts（票 01 的
// 词汇半：事件协议、`Context`、`Model` 纯记录、`RetrySettings`——参照 wire.ts 先例的根文件，R2
// 清单收它）、node 内建与外部依赖，互不 import（守卫 R2）；根允许保留对子包的 type-only 边
// （`BashSettings` / `ModeSettings` 自 tool、`ContextManager` 自 context、`SessionManager` 自
// session、`ModelManager` 自 model）。
//
// 引擎的契约也住在这里：一次运行发布什么，以及恢复遍以什么形状作答。这些类型曾住在 `packages/loop`；
// 引擎随 ADR-0016 并回编排层，而运行递给会话自己的订阅者的形状就住这里，归拢成一个模块。
// wire 信封住本包的 `wire.ts`（ADR-0046；它曾住会话应用层 `@my-agent/case/protocol`，那层退场后
// 回到 domain——传输面与客户端都直接对着本包说话，信封不再需要网关）；
// `QueueMode` 是共享的，wire 面直接引用本模块这份定义，而不是再声明一份。
//
// 设置的形状与默认值也住在这里（文末一节，原是独立的 `config.ts`）。这对加载方向是件好事：本模块
// 对外递类型与少量政策常量（`APPROVAL_TOOLS` 一类，业务模块零依赖），运行期是一个不依赖任何业务
// 模块的叶子——各持有者从它回落常量，编排层装配各持有者，箭头仍然只朝一个方向流。
// 编排层、子包词汇的“类型之家”收入（2026-11-22 类型归拢）：agent 根八个文件的导出类型、被
// case/infra/web 消费的子包词汇，全部搬进本模块。新增 import 一律 `import type`——运行期本模块
// 仍是不依赖任何业务模块的叶子（见文件头承诺），下面的类型边在编译期即抹掉。
import type { AgentRepository } from "./agent-repository.ts";
import type { ContextManager } from "./context/manager.ts";
import type { ModelPort } from "./model-port.ts";
// 词汇半随票 01 归根共享内核：事件协议、`Context`、`Model` 纯记录与兼容性设置住 `model-wire.ts`
// （R2 清单收它，参照 wire.ts 先例）。
import type { AnthropicMessagesCompat, AssistantMessageEvent, Context, Model } from "./model-wire.ts";
import type { RetrySettings } from "./model-wire.ts";
import type { ModelManager } from "./model/model-manager.ts";
import type { PendingMessageQueue } from "./queues.ts";
import type { SessionManager } from "./session/session-manager.ts";
import type { BashSettings, ModeSettings, ToolManager } from "./tool/manager.ts";
import type { Static, TSchema } from "typebox";

// session 子包引用在飞的模型类型（`SessionState.model`、快照的已解析模型）：`model-wire.ts` 已进 check-layering
// 的 R2 合法住址清单，session 直接 import 它即可——这里经根 types.ts 的转发保留无害，让既有消费者
// 少一条 import 路径；定义独占在 `model-wire.ts`（`Model` 已是纯记录）。
export type { Model };

// ============================================================================
// 消息与内容块词汇（自 llm/types.ts 收编——被 session / context / tool 消费，§2.3）
// ============================================================================

export interface TextContent {
	type: "text";
	text: string;
}

export interface ThinkingContent {
	type: "thinking";
	thinking: string;
	thinkingSignature?: string; // provider 专属的不透明或序列化的推理回放数据
	/** 为 true 时，thinking 内容被安全过滤器涂黑。不透明的
	 *  加密 payload 存在 `thinkingSignature` 里，以便回传给 API 实现多轮连续性。 */
	redacted?: boolean;
}

export interface ImageContent {
	type: "image";
	data: string; // base64 编码的图片数据
	mimeType: string; // 例如 "image/jpeg"、"image/png"
}

export interface ToolCall {
	type: "toolCall";
	id: string;
	name: string;
	arguments: JsonObject;
	thoughtSignature?: string; // Google 专属：复用 thought context 的不透明签名
}

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	/** `cacheWrite` 中以 1h 保留写入的部分。只有 Anthropic 报告这个拆分。 */
	cacheWrite1h?: number;
	/**
	 * 推理/thinking token，当 provider 报告它们时。这是 `output` 的子集：
	 * `output` 已经包含这些 token。暴露推理拆分的 provider 会设为数字（可能为 0）；
	 * 不暴露的 provider 留为 undefined。
	 */
	reasoning?: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
}

export type StopReason = "pending" | "stop" | "length" | "toolUse" | "error" | "aborted";

/**
 * 一份账本（整份文件、文件序）的用量汇总，重放时算好（ADR-0098）。
 *
 * 五个值闭合：`totalTokens` 恰好等于三个分量之和，命中率的分母也是完整的 prompt（未缓存输入 + 缓存
 * 读取）。`cacheWrite` 折进 `uncachedInput`，不再单独出现；`cost` 不进汇总——模型行没有价格，它恒为
 * 0，且没有读者。消息级 {@link Usage} 上的 `cost` / `cacheWrite` 原样保留，那是 provider 的事实。
 */
export interface UsageSummary {
	/** 总用量：uncachedInput + cacheRead + output。 */
	totalTokens: number;
	/** cacheRead / (uncachedInput + cacheRead)；没有 prompt token 时缺席（0–1，不是百分数）。 */
	cacheHitRate?: number;
	/** 未命中缓存的输入：provider 的 input_tokens + cache_creation_input_tokens。 */
	uncachedInput: number;
	/** 从供应商缓存读回的输入。 */
	cacheRead: number;
	/** 生成的输出。 */
	output: number;
}

/** 空汇总：还没花过任何 token。共享常量，初始化一律用 `{ ...EMPTY_USAGE_SUMMARY }`，不共本体。 */
export const EMPTY_USAGE_SUMMARY: UsageSummary = { totalTokens: 0, uncachedInput: 0, cacheRead: 0, output: 0 };

/** 把一条消息级 usage 折进汇总；口径见 {@link UsageSummary}。 */
export function addUsageSummary(usageSummary: UsageSummary, usage: Usage): UsageSummary {
	const uncachedInput = usageSummary.uncachedInput + usage.input + usage.cacheWrite;
	const cacheRead = usageSummary.cacheRead + usage.cacheRead;
	const output = usageSummary.output + usage.output;
	const promptTokens = uncachedInput + cacheRead;
	return {
		uncachedInput,
		cacheRead,
		output,
		totalTokens: promptTokens + output,
		...(promptTokens === 0 ? {} : { cacheHitRate: cacheRead / promptTokens }),
	};
}

export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

type IsAny<T> = 0 extends 1 & T ? true : false;
type IsExactlyJsonValue<T> = [T] extends [JsonValue] ? ([JsonValue] extends [T] ? true : false) : false;
type IsJsonProperty<T> = IsAny<T> extends true
	? false
	: unknown extends T
		? false
		: [Exclude<T, undefined>] extends [never]
			? true
			: IsJsonCompatible<Exclude<T, undefined>>;
type InvalidJsonKeys<T extends object> = {
	[TKey in keyof T]-?: TKey extends string | number ? (IsJsonProperty<T[TKey]> extends true ? never : TKey) : TKey;
}[keyof T];
type IsJsonCompatible<T> = IsAny<T> extends true
	? false
	: unknown extends T
		? false
		: IsExactlyJsonValue<T> extends true
			? true
			: T extends null | boolean | number | string
				? true
				: T extends undefined
					? false
					: T extends readonly (infer TItem)[]
						? IsJsonCompatible<TItem>
						: T extends (...args: never[]) => unknown
							? false
							: T extends object
								? [InvalidJsonKeys<T>] extends [never]
									? true
									: false
								: false;

/** 一个类型化内存值的 JSON 表示。可选的对象属性仍为可选。 */
export type JsonRepresentation<T> = IsAny<T> extends true
	? JsonValue
	: unknown extends T
		? JsonValue
		: [T] extends [JsonValue]
			? T
			: T extends readonly unknown[]
				? { [TKey in keyof T]: JsonRepresentation<Exclude<T[TKey], undefined>> }
				: T extends object
					? { [TKey in keyof T]: JsonRepresentation<Exclude<T[TKey], undefined>> }
					: never;

/**
 * system prompt，由请求的开头消息携带。
 *
 * 每个请求一条且始终在最前：本构建没有任何东西会把 system 消息追加到对话中间，传输会丢弃递给它的
 * 任何多余 system 消息。工具不是它的一部分——工具走请求（`Context.tools`），不装在消息里。
 */
export interface SystemMessage {
	role: "system";
	/** system prompt 从不落账，所以总是缺席——字段只为四种消息共用一个访问形状。 */
	id?: string;
	/** prompt 文本。 */
	content: string | TextContent[];
	timestamp: number; // Unix 时间戳，毫秒
}

/**
 * 用户输入的内容：一段文本，或文本与图片块组成的序列。
 *
 * 这是 `UserMessage.content` 的载荷词汇，也是运行入口（`createAndPrompt` / `prompt`）收的东西——
 * 输入在账本里长什么样由编排层决定（`role` 恒为 user，`timestamp` 由它盖），调用方只递它说的那段
 * 话与随身的图。
 */
export type UserContent = string | (TextContent | ImageContent)[];

export interface UserMessage {
	role: "user";
	/**
	 * 这一条在账本里的行 id：分支、fork、截短、清空都按它指名。还没落账时缺席；压缩行投影出的
	 * 摘要消息也没有自己的消息行，同样缺席（那一条行的地址是会话视图的 `checkpointRowId`）。
	 */
	id?: string;
	content: UserContent;
	timestamp: number; // Unix 时间戳，毫秒
}

export interface AssistantMessage {
	role: "assistant";
	/** 账本行的地址；还没落账时为缺席（见 {@link UserMessage.id}）。 */
	id?: string;
	content: (TextContent | ThinkingContent | ToolCall)[];
	api: Api;
	model: string;
	responseModel?: string; // provider 报告的具体模型，与请求的 `model` 不同时
	responseId?: string; // 上游 API 暴露时的 provider 专属响应/消息标识
	/** agent loop 为这条响应请求的 Pi thinking level。loop 之外和遗留响应时缺席。 */
	thinkingLevel?: ThinkingLevel;
	usage: Usage;
	stopReason: StopReason;
	errorMessage?: string;
	rawStopReason?: string;
	/**
	 * provider 对模型是否显式结束了 turn 的说明。
	 * 保留用于调试，目前不影响 agent 控制流。
	 */
	endTurn?: boolean;
	timestamp: number; // Unix 时间戳，毫秒
}

/** 一个工具在运行期间发出的另一个 tool call，例如来自 codemode 脚本。 */
export interface NestedToolCallRecord {
	id: string;
	name: string;
	/** 超出大小限制时省略；`argumentsBytes` 随即给出其大小。 */
	arguments?: JsonObject;
	/** 参数以 JSON 计的 UTF-8 大小，省略 `arguments` 时设置。 */
	argumentsBytes?: number;
	/** `unfinished`：调用它的工具结束时这个 call 还在运行。 */
	status: "ok" | "error" | "unfinished";
	durationMs?: number;
	/** 错误文本，已截断。 */
	error?: string;
}

/** 一个工具发出的嵌套 call 的有界记录。不记录 result。 */
export interface NestedToolCalls {
	calls: NestedToolCallRecord[];
	/** 有 call 被丢弃、参数被省略或 call 未结束时为 false。 */
	complete: boolean;
}

export type ToolResultMessage<TDetails = JsonValue> = IsJsonCompatible<TDetails> extends true
	? {
			role: "toolResult";
			/** 账本行的地址；还没落账时为缺席（见 {@link UserMessage.id}）。 */
			id?: string;
			toolCallId: string;
			toolName: string;
			content: (TextContent | ImageContent)[];
			details?: JsonRepresentation<TDetails>;
			/** 工具执行自身的 usage，若可用。不计入主 LLM context 账目。 */
			usage?: Usage;
			/** 这个工具对其他工具发起的 call。为 session 记录保留；不发给模型。 */
			nestedCalls?: NestedToolCalls;
			isError: boolean;
			timestamp: number; // Unix 时间戳，毫秒
		}
	: never;

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

// ============================================================================
// 模型事实族（自 llm/types.ts 收编——模型行的公开事实，§2.3）
// ============================================================================

/**
 * 本构建说的唯一 chat 传输的 API 名。
 *
 * 上游 pi-ai 把它能驱动的每个 API 都列在它的类型里。这份副本只驱动 Anthropic Messages，所以列表只剩
 * 它——而 `Api` 仍然接受任何字符串，因为模型带着一个 `api` 字段，其余的泛型都是对着这个开放形状写的。
 */
export type KnownApi = "anthropic-messages";

export type Api = KnownApi | (string & {});

/**
 * 一次请求可以要求的强度。
 *
 * 四档，后三档是这条 wire 携带的 effort：以 `high` 被请求的模型想得更用力，请求里没有任何东西说明
 * 那值多少 token。用不同拼法表达 effort 的端点不是本应用建模的东西——level 按它自己的名字发送。
 *
 * `off` 是四档之一，而不是 level 的缺席：它是「什么都没要」的调用方的意思，它产生的请求说的是
 * 「不要思考」，而不是省略这个开关。
 */
export type ThinkingLevel = "off" | "low" | "high" | "max";

export type CacheRetention = "none" | "short" | "long";

export interface ModelImageResizeOptions {
	maxWidth?: number;
	maxHeight?: number;
	/** 最大 base64 编码 payload 大小（字节）。 */
	maxBytes?: number;
	jpegQuality?: number;
}

export interface ModelImageInputLimits {
	/** 新图片进入对话历史之前应用的缓存安全缩放配置。 */
	resize?: ModelImageResizeOptions;
	/** 一条 provider 消息接受的最大图片数。 */
	maxPerMessage?: number;
	/** 一次 provider 请求接受的最大图片数。 */
	maxPerRequest?: number;
}

export interface ModelInputLimits {
	/** 序列化后的 provider 请求最大大小（字节）。 */
	maxRequestBytes?: number;
	images?: ModelImageInputLimits;
}

/**
 * 一个模型，作为一个值：端点、到达它的 key、以及一次请求需要的事实（自 `llm/model.ts` 收编——
 * 模型行的公开事实，被 case/protocol 与 infra 消费）。
 *
 * 这是模型被写下的唯一形状。`models.json` 的一行是它，设置面板编辑的是它，{@link Model} 也是从它
 * 构建的——不存在第二种「存储形态」需要某个翻译步骤转换成它。因此一个 config 在唯一重要的意义上
 * 是完整的：由它构建的模型恰好发出一种请求。
 *
 * config 很少指名的字段——`api`、`input`、`inputLimits` 和下面的其余——带默认值而不是必填，因为对本构建
 * 它们只能意味着一件事，让用户在每一行上输入 `"anthropic-messages"` 是让他们抄写一个常量。什么
 * 都不指名的 config 仍然意味着「一个接受 text 的 Anthropic-Messages 端点」，这正是
 * 本应用能驱动的那个东西的诚实描述。
 */
export interface ModelConfig<TApi extends Api = Api> {
	/** 端点认识这个模型的 wire id。 */
	id: string;
	/** 这一行的身份兼标签：会话记录记录的、配置补丁指名的东西。 */
	name: string;
	baseUrl: string;
	apiKey?: string;
	contextWindow: number;
	maxTokens: number;
	/** 默认为本构建驱动的唯一协议。 */
	api?: TApi;
	input?: ("text" | "image")[];
	inputLimits?: ModelInputLimits;
	thinkingLevel?: ThinkingLevel;
	compat?: AnthropicMessagesCompat;
}

/**
 * 用户输入的一个模型，以客户端看到的样子（自 `llm/model-manager.ts` 收编——被 case/protocol 转发
 * 给 web）。
 *
 * API 密钥有意缺席——客户端可以添加或替换一把，但永远不会被回发一把，所以密钥无法经由仅仅渲染
 * 列表的页面泄露。表单显示的是 `hasApiKey`，让「存了密钥」与「这一行没有密钥」保持可区分。
 *
 * `name` 是行的身份，所以既是面板显示的，也是客户端指名这一行时回发的。`api` 是为会话记录而
 * 报告的，且永远是同一个值：本应用只说一种传输层，所以它是关于构建的事实，不是表单编辑的字段。
 */
export interface ModelOption {
	/** wire id，也是提交 config 时指名该模型所用的字段。 */
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	contextWindow: number;
	maxTokens: number;
	/**
	 * 该行上的会话可能处于的每个档位，从低到高。
	 *
	 * 每行都是同样四个——effort 是 wire 携带的唯一强度——但报告出来而不是假定出来，这样无论行是
	 * 存储的、本地种下的还是会话快照描述的，输入框读的都是同一个形状。
	 */
	thinkingLevels: string[];
	hasApiKey: boolean;
}

/**
 * 一行被客户端提交时的样子（自 `llm/model-manager.ts` 收编——被 case/protocol 转发给 web）。
 *
 * 每个字段都可选，这正是它与 {@link ModelConfig} 的全部差别：省略的字段让已存的值原地不动，这才让
 * 「补丁」（这一行的密钥是新的）成为可表达的东西——整份 config 得把行里已有的每条事实重述一遍。
 * 形状是派生的而不是重述的，所以加进 config 的字段客户端就能发，不在这份列表里的（`api`、`input`、
 * `cost`）就不能。
 */
export type ModelInput = Partial<
	Pick<ModelConfig, "id" | "name" | "baseUrl" | "apiKey" | "contextWindow" | "maxTokens">
>;

/**
 * 哪个模型回答一条消息，以及被要求多用力地思考（自 `llm/model-manager.ts` 收编——被 case、trigger
 * 与 web 消费）。
 *
 * 它随消息一起走，而不是作为会话自己的命令，因为两半在被请求真正使用之前都不为真：从未被用过的
 * 选择不是发生过的事，所以它不是会话记录的条目，也不是配置变更。缺失的字段让那一半保持会话
 * 已有的样子。
 *
 * 宿主只转发消息里的 `model` / `modelId` / `thinkingLevel`。`prompt` 用 `selectionFrom` 折成这份
 * 形状；`createAndPrompt` 直接收它，同样把「全都缺席」读作整份缺席。
 */
export interface ModelSelection {
	/** 行的名字——设置面板显示、会话记录记录的身份。 */
	model?: string;
	/** 该行的 wire id；随名字一起到达时直接落到快照上，缺席则由名字现查目录。 */
	modelId?: string;
	thinkingLevel?: string;
}

// ============================================================================
// 工具（自 llm/types.ts 收编——传输读它的一半声明，引擎用另一半执行，ADR-0010）
// ============================================================================

/**
 * 一个工具可选的 provider 侧受限采样配置。
 *
 * `json_schema` 值大致对应于 API 中 `strict` 的概念，后者由各 API 以 json-schema 受限采样实现。
 */
export interface ConstrainedSamplingConfig {
	type: "json_schema";
	strict: "prefer" | "require";
}

/**
 * 一个 run 可以怎样执行一条 assistant 消息的 tool call。
 *
 * - "sequential"：每个 tool call 先准备、执行、收尾，然后才开始下一个。
 * - "parallel"：tool call 依次准备，然后允许的工具并发执行。每个工具收尾后按完成顺序发出
 *   `tool_execution_end`，而 tool-result 消息的产物稍后按 assistant 源顺序发出。
 */
export type ToolExecutionMode = "sequential" | "parallel";

/**
 * 唯一的工具类型。
 *
 * 传输读取的声明——name、description、parameters 和可选的受限采样配置——与引擎调用的可执行对应物
 * ——label、参数垫片、输出 schema、`execute`、重放策略、执行模式——是同一个形状，所以一次请求和
 * 一次 run 不可能在「工具是什么」上漂移。传输读声明字段、从不调用 `execute`；引擎调用 `execute`、
 * 从不从 wire 读声明。
 */
export interface Tool<TParameters extends TSchema = TSchema, TDetails = unknown, TConfig = unknown> {
	name: string;
	description: string;
	parameters: TParameters;
	constrainedSampling?: false | ConstrainedSamplingConfig;
	/** 供 UI 展示的人类可读标签。 */
	label: string;
	/**
	 * 本工具要一份自己的配置（`execute` 的第四个实参）。工具名就是设置块的名字，属主
	 * {@link ToolManager} 每次调用现读、现切；没有可配置项的工具不声明，于是它连设置文件都不会被读。
	 */
	needsConfig?: boolean;
	/**
	 * 成功 result 中 `structuredContent` 的 JSON Schema。声明了它的工具应当始终设置
	 * `structuredContent`。
	 */
	outputSchema?: TSchema;
	/**
	 * 执行这个 tool call。失败时抛异常，或返回 `isError: true` 的 result；不要只在 `content` 里
	 * 描述失败。
	 *
	 * 工具不绑定目录：`cwd` 是这次运行所在的会话事实（相对路径解析的基准、命令启动的地方，没有
	 * 围栏），随调用到达而不是被实例闭包，所以一个实例服务所有会话和所有目录（ADR-0011）。
	 * `cwd` 与 `config` 都刻意必填：后者是本工具自己的配置（由属主在工具声明了 {@link needsConfig}
	 * 时现读、现切）。忘了传 `cwd` 的调用方会无声地落到进程自己的工作目录；忘了传 `config` 则等于
	 * 悄悄用一个不受设置控制的默认值。每个调用点都说明自己属于哪次运行、用哪份配置。
	 */
	execute: (
		toolCallId: string,
		params: Static<TParameters>,
		cwd: string,
		config: TConfig,
		signal?: AbortSignal,
	) => Promise<ToolResult<TDetails>>;
	/** 持久意图已存在但结果未知的动作的重放策略。 */
	replay?: "never" | "safe";
	/**
	 * 单工具的执行模式覆盖。
	 * - "sequential"：本工具必须与其他 tool call 逐个执行。
	 * - "parallel"：本工具可以与其他 tool call 并发执行。
	 *
	 * 省略时适用默认执行模式。
	 */
	executionMode?: ToolExecutionMode;
}

/** 工具产出的最终或部分 result。 */
export interface ToolResult<T = JsonValue | undefined> {
	/** 返回给模型的文本或图片内容。 */
	content: (TextContent | ImageContent)[];
	/** 供日志或 UI 渲染使用的任意结构化细节。 */
	details: T;
	/**
	 * 匹配工具 `outputSchema` 的机器可读 result，供程序化调用方使用。不发给模型；
	 * `content` 仍是面向模型的 result。
	 */
	structuredContent?: JsonValue;
	/** 最后一次工具执行自身的 usage，若可用。不用于主 LLM context 账目。 */
	usage?: Usage;
	/**
	 * 不抛异常地报告失败。模型看到的 `content` 是一个错误 result，如同抛出的错误，但 `details` 和
	 * `structuredContent` 为 UI 和程序化调用方保留。
	 *
	 * 引擎自己合成的错误结果（未知工具、闸门拦截、中止、截断、抛出）也置位它，所以消费方看到置位时
	 * 不能假定它出自某个工具的作者。
	 */
	isError?: boolean;
}

/**
 * 一次调用校验的结果：通过了没有，没通过的话给模型的那条错误结果是什么。
 *
 * 校验（名字在不在本轮的名单里、参数合不合工具的 schema）不通过时不是一个异常，而是这个类型——
 * 那条结果就是模型读到的东西，与工具自己抛出后落成的那条同形。通过的调用不携带参数：校验不改写
 * 参数，交给工具的就是这条调用自己的 `arguments`。
 */
export interface ValidatedResult {
	/** 校验是否通过。 */
	ok: boolean;
	/** 没通过时给模型的错误结果：通过时为 undefined。 */
	failure?: ToolResult<unknown>;
}

/** 工具结果如何携带内容：按顺序排列的文本与图片块（随共享内核入住）。 */
export type ToolResultContent = ToolResult<unknown>["content"];

// 工具改动的 diff 报告（`DiffLine` / `FileDiff`）与工具的其余自用形状同住本模块文末的 tool 节
// （2026-11-24 自 tool 子包的 types.ts 并入）：定义属主是 tool 的 diff 算法，case/protocol 转发给
// web；本模块就是它们唯一的家。

/** 从消息 content 提取并拼接文本（自 llm/utils/text.ts 收编——context 与 llm 两处消费）。 */
export function contentText(content: string | readonly (TextContent | ImageContent | ThinkingContent | ToolCall)[], separator = "\n"): string {
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join(separator);
}

/**
 * 把每条迟到的工具结果挪回它所回答的调用旁边。
 *
 * 账本只增不改，所以一个结果可能站在它的调用从未见过的消息之后：一次编排层在运行的恢复遍关闭调用
 * 之前写下的 prompt，或闸门已让调用悬空之后运行在末尾 flush 的一条消息。在磁盘上那个顺序是诚实的
 * ——prompt 确实先于答案——但携带它的供应商请求并不合法：wire 要求每个工具结果待在紧随其自身
 * assistant 消息的 user 轮次里，两轮之后才被回答的调用读起来就像从未被回答。
 *
 * 修补是请求的、绝不是文件的：结果迟到，当它的调用被发出、隔着一条非结果消息未获回答、事后才被
 * 回答；每条迟到结果被提升到携带其调用的 assistant 消息之后，按调用发出的顺序。其余一切留在账本
 * 放它的地方。
 *
 * 与 {@link contentText} 同一层：纯消息变换，引擎与 context 的摘要请求两处消费（ADR-0100：压缩请求
 * 复用本请求前缀——摘要请求和普通请求走同一条装配路）。
 */
export function pairLateToolResults(messages: readonly Message[]): Message[] {
	// 哪些结果迟到：一条非结果消息到达时仍开着的调用，被其后任何东西回答都太晚，因为 wire 已经
	// 往前走了。
	const lateIds = new Set<string>();
	{
		const open = new Set<string>();
		for (const message of messages) {
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") open.add(block.id);
				}
			} else if (message.role === "toolResult") {
				open.delete(message.toolCallId);
			} else if (open.size > 0) {
				for (const id of open) lateIds.add(id);
			}
		}
	}
	if (lateIds.size === 0) return messages as Message[];

	// 迟到的结果，按调用 id 分组，保持账本给出的顺序。
	const late = new Map<string, Message[]>();
	for (const message of messages) {
		if (message.role === "toolResult" && lateIds.has(message.toolCallId)) {
			const grouped = late.get(message.toolCallId) ?? [];
			grouped.push(message);
			late.set(message.toolCallId, grouped);
		}
	}

	const messageList: Message[] = [];
	for (const message of messages) {
		if (message.role === "toolResult" && lateIds.has(message.toolCallId)) continue;
		messageList.push(message);
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const grouped = late.get(block.id);
				if (grouped !== undefined) messageList.push(...grouped);
			}
		}
	}
	return messageList;
}

/**
 * 一次请求的完整消息数组：骨架在前，账本视图（去掉 system）经 {@link pairLateToolResults} 在后。
 *
 * 引擎与摘要请求走同一条装配路（ADR-0100）：两处各写一遍的话，压缩请求的前缀与普通请求就可能各
 * 自成一份。与 `pairLateToolResults` 同一层——纯消息变换，不认识会话。
 *
 * 视图里的 system 消息被丢弃：开头的 system 消息是本次请求唯一的那条，其余 system 消息描述的是一个
 * 已经不存在状态——prompt 每次请求整体重建，不是从对话中间打补丁。
 */
export function requestMessagesOf(header: readonly Message[], messages: readonly Message[]): Message[] {
	return [...header, ...pairLateToolResults(messages.filter((message) => message.role !== "system"))];
}

// ============================================================================
// 政策词汇（根自定义——无自然属主、被多个子包消费，§2.3）
// ============================================================================

/**
 * 记录参数庞大、事后无人再读的那些工具。
 *
 * `write` 和 `edit` 携带变更的完整正文——`content` 里是整个文件，`old_string` / `new_string` 里是
 * 整个区域。call 一旦跑过，那份正文就被存了两遍：一遍在参数里，一遍在盘上的文件里。参数是每次
 * 请求都发给模型的东西，模型可能想从中找回的——路径、变更的形状——截短后依然存活；正文本身归
 * 文件保管。工具必须在这里指名：默认没有任何东西可截短。
 */
export const ARG_TRIM_TOOLS: ReadonlySet<string> = new Set(["write", "edit"]);

/** 超过这个长度的字符串参数是正文而不是引用，是截短的候选。 */
export const ARG_TRIM_THRESHOLD_CHARS = 2_000;

/** 被截短的参数在开头保留多少：足以说明写了什么、写到哪。（施加半住 infra，ADR-0035。） */
export const ARG_KEEP_CHARS = 200;

/** 被截短的参数以什么结尾，让切断可见而不是无声。（施加半住 infra，ADR-0035。） */
export const ARG_TRIM_MARKER = "... [truncated] ...";

/**
 * 被清空的 result 用来替代工具输出的内容。
 *
 * 刻意简短：一次清空批量清掉 result，一条长篇大论自我解释的通知会花掉它刚腾出来的一大块。但它仍
 * 得说明*为什么*文字没了，因为读到一条没有解释的空 result 的模型会重跑工具去弄清发生了什么。
 */
export function clearedToolResultText(toolName: string): string {
	return `[cleared after an hour idle — run ${toolName} again if you need this]`;
}

/**
 * 压缩检查点的标签。压缩在账本里是一条自己的行——投影把摘要变成它所代表的 user turn，包上这对
 * 标签。写侧（infra 的投影）与读侧（`compactionSummaryOf`）共用这一份定义，不会漂移；context 包
 * 的切口选择与 session 包的标题派生也读它，所以它住在根共享内核而不是某一个子包（ADR-0037）。
 */
export const COMPACTION_SUMMARY_PREFIX = `The conversation history before this point was compacted into the following summary:

<summary>
`;

export const COMPACTION_SUMMARY_SUFFIX = `
</summary>`;

/**
 * user 消息所代表的摘要，普通消息时为 undefined。
 *
 * 压缩检查点在投影后就是一条 user 消息，所以必须区别对待它的调用方——标题派生、切口选择、窗口的
 * 通知渲染——靠标签而不是靠独立的 role 来识别它。
 */
export function compactionSummaryOf(message: Message): string | undefined {
	if (message.role !== "user") return undefined;
	const first = Array.isArray(message.content) ? message.content[0] : undefined;
	if (first?.type !== "text") return undefined;
	const text = first.text;
	if (!text.startsWith(COMPACTION_SUMMARY_PREFIX) || !text.endsWith(COMPACTION_SUMMARY_SUFFIX)) return undefined;
	return text.slice(COMPACTION_SUMMARY_PREFIX.length, text.length - COMPACTION_SUMMARY_SUFFIX.length);
}

/**
 * 懒加载的项目指示块的标题。`cwd` 之下的指示文件被工具碰过之后，按需落成一条账本行（第七种），
 * 投影成一条 user 消息——它与启动集那条 `<system-reminder>` 共用外框与标签规则（ADR-0096），但标题
 * 不同：读侧靠标题分辨这两种注入的正文。
 *
 * 写侧住 `instructions/manager.ts`（`instructionsBelow` 逐份套外框），读侧是
 * {@link nestedInstructionOf}——与 `COMPACTION_SUMMARY_PREFIX` / `compactionSummaryOf` 同址同形的
 * 一对，所以它住在共享内核而不是某一个子包（重放、快照过滤、标题派生都要认它）。
 */
export const NESTED_INSTRUCTIONS_TITLE = "# Loaded project instructions";

/**
 * 一条懒加载记录投影出的 user 消息是不是「已加载的项目指示」。
 *
 * 判据是标签而不是 role：投影出来的东西按形状是 user turn，按说话者不是——应用注入的上下文。
 * 四个条件缺一不可：`role === "user"`、没有行 id（它是状态的投影，不是一条消息行，与压缩摘要同一
 * 先例）、正文以 `<system-reminder>` 开头、含换行包住的 {@link NESTED_INSTRUCTIONS_TITLE}。
 * 与压缩摘要消息必须互斥：两者的标题不同，`compactionSummaryOf` 认的那一条在这里回答 false。
 *
 * 写侧（infra 的投影与 domain 的折段）与读侧（快照过滤、标题派生）共用这一份定义，不会漂移。
 */
export function nestedInstructionOf(message: Message): boolean {
	if (message.role !== "user") return false;
	if (message.id !== undefined) return false;
	const first = Array.isArray(message.content) ? message.content[0] : undefined;
	if (first?.type !== "text") return false;
	return first.text.startsWith("<system-reminder>") && first.text.includes(`\n${NESTED_INSTRUCTIONS_TITLE}\n`);
}

/** tool call 的简短人类可读摘要，供审批 prompt 和会话记录用。 */
export function describeToolCall(name: string, args: unknown): string {
	const record = isRecord(args) ? args : {};
	switch (name) {
		case "read":
		case "write":
		case "edit":
		case "glob":
		case "grep":
			return `${name} ${stringField(record, "path") ?? stringField(record, "pattern") ?? ""}`.trim();
		case "bash": {
			const command = stringField(record, "command") ?? "";
			return command.length > 160 ? `${command.slice(0, 157)}...` : command;
		}
		default:
			return name;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" ? value : undefined;
}

const MAX_UUID_V7_TIMESTAMP = 0xffffffffffff;
const MAX_SEQUENCE = (1n << 41n) - 1n;

let lastOrdinaryTimestamp = -1;
let sequence: bigint | undefined;

/** 生成按时间排序的 UUIDv7（自 llm/utils/uuid.ts 收编——session 的条目 id 经它出生，R2 下子包只准读本模块）。调用方提供的时间戳被保留，用于 follower id。 */
export function uuidv7(timestampMs?: number): string {
	const requestedTimestamp = timestampMs ?? Date.now();
	if (!Number.isInteger(requestedTimestamp) || requestedTimestamp < 0 || requestedTimestamp > MAX_UUID_V7_TIMESTAMP) {
		throw new RangeError(`UUIDv7 timestamp must be an integer between 0 and ${MAX_UUID_V7_TIMESTAMP}`);
	}

	const effectiveTimestamp =
		timestampMs === undefined ? Math.max(requestedTimestamp, lastOrdinaryTimestamp) : timestampMs;
	if (timestampMs === undefined) lastOrdinaryTimestamp = effectiveTimestamp;

	const bytes = new Uint8Array(16);
	globalThis.crypto.getRandomValues(bytes);
	if (sequence === undefined) {
		sequence =
			(BigInt(bytes[1]!) << 32n) |
			(BigInt(bytes[2]!) << 24n) |
			(BigInt(bytes[3]!) << 16n) |
			(BigInt(bytes[4]!) << 8n) |
			BigInt(bytes[5]!);
	} else {
		if (sequence === MAX_SEQUENCE) throw new RangeError("UUIDv7 generator sequence exhausted");
		sequence++;
	}

	const timestamp = BigInt(effectiveTimestamp);
	for (let index = 5; index >= 0; index--) {
		bytes[index] = Number(timestamp >> BigInt((5 - index) * 8)) & 0xff;
	}
	bytes[6] = 0x70 | Number((sequence >> 37n) & 0x0fn);
	bytes[7] = Number((sequence >> 29n) & 0xffn);
	bytes[8] = 0x80 | Number((sequence >> 23n) & 0x3fn);
	bytes[9] = Number((sequence >> 15n) & 0xffn);
	bytes[10] = Number((sequence >> 7n) & 0xffn);
	bytes[11] = Number((sequence & 0x7fn) << 1n) | (bytes[11]! & 0x01);

	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
	return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

// 会话视图与收据（端口的会话语言，ADR-0035/0036）：domain 在边界上见到的数据形状——端口声明
// （agent-repository.ts）只声明动词，这些形状是动词交出去的东西。`SessionLedgerView` 在共享节里
// （context 子包也消费它，ContextManager 的进件）；会话行/分支族（SessionRecord / BranchGraph /
// SessionRow 一族与收据）随 2026-11-24 的合并住本模块文末的 session 节——两者同属一份限界上下文，
// 不再分家。

/**
 * 一次 `load` 交给 domain 的全部事实（ADR-0035）：活跃链投影后的消息、叶子位置、整份文件的 usage
 * 事实、标题回落与时间戳下限。domain 的袋就是这个形状——记录动词返回同一份视图，袋的数组整体替换，
 * 无镜像、无漂移。
 *
 * 每条消息带着自己的 `timestamp`：消息行的时间就是消息体自己的时间，投影原样交出（状态行没有消息体
 * 可依，取那一行的时间）。所以视图上没有与 `messages` 对齐的第二条时间数组。
 *
 * 行地址骑在消息自己身上（`Message.id`）：压缩检查点投影出的摘要消息没有消息行，所以它的 `id`
 * 缺席；那一条行的地址由 {@link SessionLedgerView.checkpointRowId} 单独持有。
 */
export interface SessionLedgerView {
	/** 活跃链投影后的消息：压缩切口、截短与清空都已应用，就是发给模型的那份；每条带自己的时间。 */
	readonly messages: Message[];
	/**
	 * 活跃链上最新压缩检查点行的 id；视图里没有切口时缺席。摘要消息自己没有 `id`，这个字段是它
	 * 背后的真实行地址——历史分页的游标兜底（见 `Session.checkpointRowId`）。
	 */
	readonly checkpointRowId?: string;
	/** 对话此刻所在的位置：一个行 id，null 即「第一条之前」。 */
	readonly leafId: string | null;
	/** 整份文件、文件序的用量汇总：assistant 消息、压缩记录与 usage 行三处来源，重放时由 infra 折好。 */
	readonly usage: UsageSummary;
	/** 活跃链第一条「`shortenTitle` 后非空」的 user 消息原文；没有则为 undefined。标题回落。 */
	readonly firstUserText?: string;
	/** 整份文件最大的消息时间戳（ms）：`nextStamp` 的下限，防同一毫秒的 echo 撞戳。 */
	readonly lastStamp: number;
	/**
	 * 已经加载过的懒加载项目指示：活跃链上、压缩切口之后、按链序排列的 `absPath`。
	 *
	 * 它是**推导量**，不是持久字段：账本里那些 instruction 行投影成没有 id 的 user 消息，这一个读
	 * 列表从同一批行折出来。分支切走时它自然变短（那个目录重新算「没加载」），压缩把行折进切口之后
	 * 它同样变短，fork 随日志整体继承，resume 重放即恢复——四处不需要各自的账。
	 */
	readonly loadedInstructions: string[];
}
// ============================================================================
// 引擎的契约
// ============================================================================

/**
 * 控制运行到达队列取走点时注入多少条排队的用户消息。
 *
 * - "all"：在该点取走并注入所有排队消息。
 * - "one-at-a-time"：只取走并注入最旧的一条，其余留在队列里等之后的取走点。
 */
export type QueueMode = "all" | "one-at-a-time";

/**
 * 一个被恢复的工具调用续跑时所用的答案。
 *
 * 它是审批流在调用悬空期间记录下的东西：grant 让调用走运行的正常路径重跑（包括闸门），deny 用
 * `reason` 关闭调用——答案没带 reason 时，用「用户拒绝了它」那句话。
 */
export interface ToolCallAnswer {
	approved: boolean;
	/** deny 时：合成出的工具结果所携带的那句话。 */
	reason?: string;
}

/**
 * 一次运行如何处置上一次运行留下的未答工具调用。
 *
 * 每次运行在第一个请求之前扫描上下文里的悬空调用（没有工具结果消息回答的 `toolCall` 块），因为
 * 携带悬空调用的供应商请求是非法的。三个变体与 {@link RunStart} 一一对应，各有一个去向：
 *
 * - **被提示**（{@link RunRecoveryOptions.prompted}）：用户敲了一条新消息，那次没跑完的调用不为它
 *   重跑——整批用「没等到结果」的合成错误结果补上，模型在新消息之后看到调用已关闭（ADR-0094）。
 * - **带答案**（{@link RunRecoveryOptions.answers}）：答案点名的调用用它自己关闭（grant 重跑、
 *   deny 合成理由），半套答案整批按「未答」关闭，好让第一个请求对供应商合法。
 * - **「继续」**（{@link RunRecoveryOptions.resume}）：不写任何消息，悬空调用按正常闸门重新执行
 *   （ADR-0070）；受闸的再次挂起，非受闸的自动放行。
 *
 * 三样是备选、不是可同时设置的字段：调用方按本次运行的起点造**一个**变体，所以「这次运行为什么
 * 开始」不需要在工具服务里被重新推断。
 */
export type RunRecoveryOptions =
	| { prompted: true; answers?: undefined; resume?: undefined }
	| { prompted?: undefined; answers: Record<string, ToolCallAnswer>; resume?: undefined }
	| { prompted?: undefined; answers?: undefined; resume: true };

/**
 * 一次运行为 UI 更新发出的事件。
 *
 * `agent_end` 是一次运行发出的最后一个事件，但在会话为响应它所做的一切——落盘、fanout——落定
 * 之前，运行不算空闲。会话在那之后才空闲。
 */
export type AgentEvent =
	| { type: "agent_start" }
	| { type: "agent_end" }
	// 轮次生命周期——一轮是一次 assistant 响应加上随之的工具调用/结果
	| { type: "turn_start" }
	| { type: "turn_end"; message: Message; toolResults: ToolResultMessage[] }
	// 消息生命周期——system、user、assistant、toolResult 消息都会发出
	| { type: "message_start"; message: Message }
	// 只在流式期间为 assistant 消息发出
	| { type: "message_update"; message: Message; assistantMessageEvent: AssistantMessageEvent }
	| { type: "message_end"; message: Message }
	// 工具卡片的两次事件：开跑时带调用与参数，收尾时带最终 result。工具执行中途不报进度——
	// 卡片在 `end` 那一刻才第一次拿到输出（ADR-0091）。
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; result: any; isError: boolean };

// ============================================================================
// 编排的类型之家（2026-11-22 类型归拢：agent 根八个文件的导出类型随 JSDoc 搬进本节）
//
// 一次运行的生命周期（队列、live 半、事件面）与编排层的装配契约（AgentConfig、
// 两个 options 与工厂 options）、投影（快照族）与设置组合。定义原属主文件只留运行期值——
// 构造器、投影函数——类型的唯一事实源从这一节起算。
// ============================================================================

/**
 * 一条已被接受但尚未取走的用户消息，以 wire 携带的样子（自 queues.ts 收编）。
 *
 * 队列只活在运行会话的进程里，没有任何持久形态，所以这个轻量视图——按发送原样的文本——就是窗口能
 * 被告知的全部。它搭快照、`status` 帧与 `queue_update` 事件走，那是队列变更抵达客户端的三条路。
 *
 * 没有时间戳：排队中的东西还不是一条消息，它的时刻要等取走点盖章（ADR-0092），而那之前窗口能画的
 * 也只有文本——一行点个名，不复述它。
 */
export interface QueuedPrompt {
	/** 消息文本，按发送者写下的原样。 */
	text: string;
}

/** agent 流式期间发送的消息对运行做什么（自 queues.ts 收编）。 */
export type PromptBehavior = "steer" | "followUp";

/**
 * 一次进行中的 run：调用方用来停止它的句柄，以及 run 留下的 run 本地句柄（自 session-state.ts 收编）。
 *
 * abort controller 是各层 abort 的落脚点——session 的、hub 的、进程关停的。promise/resolve 对是
 * 这条 run 的 context 句柄："等待这条 run 落定"由 promise 兑现，而触发 resolve 的正是结束这条 run
 * 的引擎，所以这一对跟着 run 走，不寄存在任何更长寿的地方。
 *
 * 它只是句柄，不是数据袋：运行级的读数（partial、model、retrying）住在 {@link SessionState} 上，
 * 因为读它们的是投影与 `settle`，而那些读者手上只有会话状态（ADR-0076）。
 */
export interface ActiveRun {
	abortController: AbortController;
	/** run 本身以及所有 await 它的 listener 都落定后兑现。 */
	promise: Promise<void>;
	/** 内部用：完成 {@link ActiveRun.promise}，引擎自己留着收尾。 */
	resolve: () => void;
}

/**
 * 一个 session 在进程里活着的那一半（自 session-state.ts 收编；ADR-0075、ADR-0076、ADR-0077）。
 *
 * 持久的那一半刻意不在这里（ADR-0013）：会话记录是一对文件，每个需要它的操作都现开现放——run 在
 * 开头开一份并持有到结束，命令开一份只持有一个调用的长度。这里剩下的正是文件回答不了的：排了什么队、
 * 在跑什么、还没落盘的是什么。运行的那只账本也不在这里（ADR-0084）：它是这次运行的写目标，从入口
 * 作为实参进引擎，所以空闲的会话状态仍然准确回答「这个会话此刻没在做什么」。
 *
 * 它不携带会话 id（ADR-0075）：表以 id 为键持有它（`Agent.sessionStateMap`），而键在取出之后就不跟着
 * 走了——需要 id 的方法显式收一个字符串，需要内容的方法收这一只。
 *
 * **它什么时候出生**（ADR-0077）：第一次**写入**要它的时候——出生、开始一次运行、恢复、交审批答案，
 * 以及显式激活（`openAgent` / mount）。**观察不创建**：`snapshotOf`、侧栏行、订阅都走一次性的临时
 * 值（`sessionStateOf`），用完即弃；一个只被看着的会话在表里没有条目，于是「表里有它」继续等于
 * 「它有文件回答不了的东西」（驻留判据、删除否决、`isRunning` 都读这一条）。空闲且没有排队消息时它
 * 随运行的结束路径出表。
 *
 * 两个队列装的是 run 中途接收、还没被 run 取走的内容（`UserContent`，还不是消息）——取走的内容在
 * 取走点变成消息、落盘，所以没消费的只存在这里。`activeRun` 是在飞的 run；`partial` 是它正在写的
 * assistant 消息，run 中途接上的窗口需要这些字符；`model` 是 run 的流式来源，run 中途的快照要从 run
 * 回答而不是重新查一遍——run 在飞时用这里，空闲时从会话记录现查。`retrying` / `retryAttempt` 是重试
 * 策略对外的一面（`settle` 在运行槽清空之后仍读它）；`suspended` 标记 run 停在审批闸门处。
 *
 * 进程重启刻意丢弃全部：排队的消息丢了，订阅者重新挂，session 文件不会丢——这正是丢弃可承受的原因。
 */
export interface SessionState {
	/** 引到正在跑的 turn 里的消息，每个 turn 结束时取走。 */
	steeringQueue: PendingMessageQueue;
	/** 等 run 结束的消息，在 run 本该停下的地方取走。 */
	followUpQueue: PendingMessageQueue;
	/** 在飞的 run，session 空闲时没有。 */
	activeRun?: ActiveRun;
	/** run 正在写的 assistant 消息，空闲时没有。 */
	partial: Message | undefined;
	/** 在飞的 run 的流式来源模型，空闲时没有。 */
	model?: Model;
	/** 在飞的 run 的两次尝试之间正在退避时为 true。 */
	retrying: boolean;
	/** 在飞的 run 是第几次尝试，第一次重试之后才有意义。 */
	retryAttempt: number;
	/** 在飞的 run 停在审批闸门处时为 true。 */
	suspended: boolean;
}

/** 读者能看见的任何东西发生变动时，带着 session 状态被调用（自 events.ts 收编）。 */
export type SessionListener = (sessionSnapshot: SessionSnapshot) => void;

/**
 * session 发布的一条 `message_update`：刚到达的字符，而不是整条消息（自 events.ts 收编）。
 *
 * 引擎自己的事件同时带着完整的 partial 消息和 provider 的 delta，session 曾经两个都转发——于是
 * 长答案末尾的一个 token 要付一帧整个答案大小的代价，在这里序列化一遍、在窗口里解析一遍，窗口还要
 * 重读全文才能找出变化。两帧之间真正移动的只是一个 delta，所以发的就是 delta。完整消息仍在
 * `message_start` 和 `message_end` 上传递，run 中途接上的窗口还会在 baseline 的 `partial` 里再
 * 拿到一次。
 *
 * 消息用 `timestamp` 而不是条目 id 标识：消息结束之前条目还不存在，而时间戳本来就是会话记录
 * 给条目建 key 的字段。
 */
export interface MessageDelta {
	timestamp: number;
	/** 两段在跑的文本里动的是哪一段；tool call 有自己的事件，不算 delta。 */
	kind: "text" | "thinking";
	/** block 在消息里的位置，第二个 block 才能像完整消息那样接上。 */
	contentIndex: number;
	/** 到达的字符。 */
	text: string;
}

/**
 * 一个 session 发布的全部事件：引擎的事件原样到达，加上引擎没有词表达的事实——队列深度、一次压缩、
 * 一条条目落进 store、一次设置变更（自 events.ts 收编）。
 *
 * union 是扁平的而不是嵌套的，这样消费方只需要一个对事件类型的 `switch`。之所以安全，是因为没有
 * 任何 `AgentEvent` 的类型名和这里新增的名字冲突：所以新的 session 事件绝不能复用引擎的名字。
 * `message_update` 是唯一一个刻意*替换*而非并列新增的成员：session 把引擎的完整消息形状留给自己
 * （run 中途的 baseline 需要它），只转发 delta。
 */
export type AgentSessionEvent =
	| Exclude<AgentEvent, { type: "message_update" }>
	| { type: "message_update"; delta: MessageDelta }
	| { type: "queue_update"; queued: QueuedPrompt[] }
	| {
			type: "compaction";
			/** 现在代表 `firstKeptEntryId` 之前全部内容的摘要。 */
			summary: string;
			firstKeptEntryId: string;
			/** 折进摘要里的消息数。 */
			summarized: number;
			/** 压缩执行前的预估 prompt 大小。 */
			tokensBefore: number;
			/** 下一个请求将携带的预估 prompt 大小。 */
			contextTokens: number;
	  }
	/**
	 * 一次尝试了压缩但没能产出摘要的压缩；会话记录未变。
	 */
	| { type: "compaction_failed"; message: string }
	| {
			type: "tool_results_cleared";
			/**
			 * tool result 被清出了会话记录，并记录为一条 `clear_tool_result` 条目。
			 *
			 * 单独报告是因为它别处不可见：条目指名的消息在文件里原位不动，只对比消息的读者会看到
			 * 通知凭空出现、没有任何解释。
			 */
			/** 被清空的 tool result 数。 */
			cleared: number;
			/** 清空前的预估 prompt 大小。 */
			tokensBefore: number;
			/** 下一个请求将携带的预估 prompt 大小。 */
			contextTokens: number;
	  }
	| {
			type: "tool_call_args_trimmed";
			/**
			 * 记录在案的 tool call 参数被缩短了，并记录为一条 `trim_tool_call_arg` 条目。
			 *
			 * 报告的理由和 `tool_results_cleared` 相同：文件里保留完整参数，视图里截掉了正文，只
			 * 对比消息的读者会看到被截断而没有任何解释。
			 */
			/** 被缩短了记录参数的条目数。 */
			trimmed: number;
			/** 截短前的预估 prompt 大小。 */
			tokensBefore: number;
			/** 下一个请求将携带的预估 prompt 大小。 */
			contextTokens: number;
	  }
	| {
			type: "entry_appended";
			entryId: string;
			/**
			 * 落账的行种类。今天只有消息行发这个事件（ADR-0035 之后字面量收窄为 `"message"`）——
			 * 快照（会话状态）与状态事实都走快照或自己的事件，wire 形状不变。
			 */
			kind: "message";
			/**
			 * 消息写入的时间，按会话记录排序的次序：消息自己的时间戳，回退用条目的时间戳。
			 *
			 * 放在事件上而不是让读者回头读，是因为它的读者——按活跃度排序的侧栏行、把条目和
			 * 时间配对的 frame——每追加一条消息都要跑一次，向会话记录问一次时间戳就要重放
			 * 一次（ADR-0013）。不带消息的条目没有这个字段。
			 */
			at?: number;
			/** 消息的 role，供只对某一种 role 重新推导什么的读者用。 */
			role?: Message["role"];
			/**
			 * 这次追加之后生效的标题，且仅当追加的是 user 消息时才有：派生标题只从 user 消息读，
			 * 所以也只有它可能重命名会话。
			 */
			title?: string;
	  }
	| {
			type: "branch_changed";
			/**
			 * 分支结构变了：叶子移动了，或者消息追加到了已有后继的消息后面——从另一侧看是同一件事。
			 *
			 * 用事件发出而不是只在发起请求的那次应答里回答，是因为这不只是请求方一个客户端的事。
			 * 这个 session 上的每个窗口都持有来自快照的分支点，可能正在展示一条已不再是活跃分支的
			 * 链，所以每个流收到这个事件都会重读快照，而不是相信自己先前画的。
			 */
			leafId: string;
	  }
	| {
			type: "config_changed";
			model?: string;
			thinkingLevel?: string;
			/** 会话所在的模式座位变了：新座位的名字；`null` 即内置「默认」。 */
			mode?: string | null;
	  }
	/**
	 * 一次被归类为可重试的 provider 瞬时失败，处于退避睡眠之前。
	 */
	| { type: "retry_scheduled"; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
	/**
	 * 退避结束，重试的 provider 调用开始。
	 */
	| { type: "retry_start"; attempt: number; maxAttempts: number }
	/**
	 * 重试循环结束，无论以哪种方式结束。每次排定的重试发一次。
	 */
	| { type: "retry_end"; success: boolean; attempt: number; finalError?: string }
	/**
	 * 一条懒加载的项目指示进了账本：`read` / `write` / `edit` 碰过 `cwd` 之下的某个目录之后（不论
	 * 执行成败），那个目录链上还没加载过的指示文件被折进对话（ADR-0101）。
	 *
	 * 客户端看不到那条消息（它不是消息行，快照里没有它），所以这个事件是「上下文刚刚变了」的唯一
	 * 提示。`path` 是显示用路径（相对 `cwd`，与启动集标签同一口径）——不是绝对路径，窗口不必做路径
	 * 算术。它不借用 `entry_appended`：那条事件的 `kind` 只认消息行。
	 */
	| { type: "instruction_loaded"; path: string };

/** session 发布的每个事件都按发生顺序交给它（自 events.ts 收编）。 */
export type SessionEventListener = (agentSessionEvent: AgentSessionEvent) => void;

/**
 * 订阅的地址：不透明对象，编排层只拿它当键。
 * 编排层不 import 传输面的任何类型（check-layering 的 R1 继续绿）。
 */
export type SubscriptionOwner = object;

/**
 * 一个会话的一个订阅者：要什么由实现了哪几个可选方法说，不要由某个标志位说（ADR-0047）。
 *
 * 一张按会话的表装下了此前两张表（观看者与分发表）的同一批消费者——窗口要 baseline、事件、
 * 状态与告别，侧栏只要事件与状态；它们不再是同一个 `Set` 里的两个元素，而是同一会话 map 里的
 * 两条 owner 记录（ADR-0062）。没有实现的成员就是没有兴趣：没有 `baseline` 就不读盘、不交初始状态。
 *
 * 它是 `Agent` 的公开词汇，因为订阅表住在编排层上（hub 退场后，ADR-0046/0047）：编排层发布事件、
 * 折算行、按 owner 键控分发——owner 就是那条连接，所以「这个 owner 订了什么」由编排层作答，
 * 撤销也走 owner（ADR-0062），它只是把自己的元素挂上来。
 */
export interface SessionSubscription {
	event?(agentSessionEvent: AgentSessionEvent): void;
	state?(sessionSnapshot: SessionSnapshot): void;
	/** 声明它 = 要初始状态。没有这个方法就不读盘、不交 baseline。 */
	baseline?(sessionSnapshot: SessionSnapshot): void;
	/** baseline 的失败半，与 baseline 成对：要初始状态的人必然也要它的失败。 */
	baselineFailed?(error: unknown): void;
	/** 会话被删除 / 进程收摊。 */
	gone?(): void;
	/** 一次运行没能收场时编排层自己推到流上的那句失败（它连落盘都失败了，只剩这一条不落盘的路）。 */
	failure?(message: string): void;
}

/** 这台机器上的列表：按 owner（连接）键控，不是按会话的订阅。 */
export interface GlobalSubscription {
	/**
	 * 这条订阅只收这个目录的行——绝对路径，建行时已 `resolvePath` 过。
	 *
	 * 客户端在请求里指名它（`/mux?cwd=`）；`MuxController` 把服器默认目录填进来。首部按它过滤，
	 * 之后的行增量也按它过滤：不属于这里的会话从不进入这条流。
	 */
	cwd: string;
	/**
	 * 首部（整表）：这个目录此刻的所有行，恰好一次、先于该订阅此后的任何 `rows` / `gone`。
	 *
	 * 它是**必填**的，与 `SessionSubscription.baseline` 的可选不同：行增量只带变化的字段（缺席
	 * 读作「没动」），所以「这一行属不属于本订阅」只能由首部建立的名单回答。没有首部就没有名单，
	 * 增量无从归因——与其让一条没有地名的订阅静默收不到行，不如让类型拒绝它。
	 *
	 * 首部扫盘期间到达的行变化由编排层扣住，交付后按原序放——顺序是订阅契约的一半，所以它住编排层，
	 * 不住传输面（ADR-0062）。
	 */
	baseline(rows: SessionRow[]): void;
	/** 一行变了：整行与增量同一个形状（`SessionRow`），缺席字段读作「没动」；完整行出现在出生与存储型改名上。 */
	rows?(sessionRow: SessionRow): void;
	gone?(sessionId: string): void;
}

/**
 * 一次运行的起点：打开它的那条消息，或恢复用来关闭悬空调用的答案（自 agent.ts 收编）。
 *
 * 三者是备选、不是可同时设置的字段：被提示的运行带来一条新消息，账本尾部的悬空调用不为它重跑——
 * 整批补上「没等到结果」的结果（ADR-0094）；带答案的恢复带来一批答案、没有新消息；「继续」两者都
 * 没有——它的第一个动作是对上一次运行留下的尾部继续跑，尾部有悬空调用就按正常闸门执行，没有就从
 * 当前上下文再发一次请求（ADR-0070）。
 *
 * 它是**入口**的类型，不进引擎（ADR-0079）：`startRun` 把其中的 prompt 原样写进账本（点名只在
 * system prompt 里加一句强指令，不改写这条消息），也在循环之前把三个变体折成
 * {@link RunRecoveryOptions} 交给恢复遍——起点整个由它消费，循环完全不认识起点，它只认识队列与
 * 请求（ADR-0080、ADR-0093）。
 */
export type RunStart =
	| { prompt: Message; answers?: undefined; resume?: undefined }
	| { prompt?: undefined; answers: Record<string, ToolCallAnswer>; resume?: undefined }
	| { prompt?: undefined; answers?: undefined; resume: true };

/** 一次请求的工具面：活跃名单与同一派生查表所得的声明数组，一次派生（ADR-0011，自 agent.ts 收编）。 */
export interface ActiveTools {
	/** 本次请求活跃的名字：整条执行链判活的唯一依据。 */
	names: readonly string[];
	/** 同一派生按名字查表的声明数组：元素是表自己的实例（ADR-0011）。 */
	declared: readonly Tool<any>[];
}

/**
 * 一个编排层所协调的服务，由调用方先行构建（自 agent.ts 收编）。
 *
 * 会话从不加载设置、创建工作目录、读 AGENTS.md 或挑模型：每个方法按 id 点名会话，在需要它的那一
 * 行、从拥有它的服务现取所需——会话记录 来自 session manager 的缓存，live 半来自会话自己的状态，
 * 模型来自账本与实时的行。这正是让这个类无状态的（ADR-0006）：除状态表本身外这里没有任何
 * per-session 字段，所以测试把自己的编排层打开一个会话来驱动它（`openAgent`），拥有服务的宿主把
 * 每份 会话记录 打开到它保有的那一个上。装配的解析规则（`assemble`）与冷读（`readSessionSnapshot`）
 * 住在 agent.ts 尾部同一节——「每个会话由什么形状描述」只写一次，激活半（seed 半）就是
 * {@link Agent.assembleSessionState}。
 *
 * 这些字段没有一个是会话*状态*。本类协调的服务——账本、各设置簇的持有者（模型目录、UI 视图、
 * 工具表、prompt builder、传输层）——各自持有自己的纯数据状态
 * （ADR-0005 §1–2）；曾经是 `Agent` 私有会话字段的东西已不在：运行期瞬态是运行自己的局部变量
 * （ADR-0005 §5），审批从账本派生，时间戳从文件派生，装配则骑在 open 收进本类所持那张表的状态上
 * （ADR-0013）。
 */
export interface AgentConfig {
	/**
	 * 每次 会话记录 读写都要经过的无状态会话服务。
	 *
	 * 拥有一份的宿主——hub，让进程的所有会话共享同一个服务及其唯一的存储知识——递入自己的。服务不
	 * 持有自己的袋：被持有会话的袋是本类那张表应答的那只，冷会话的是 `open(id)`，一次由调用方丢弃的
	 * 重放。
	 */
	sessionManager: SessionManager;
	/**
	 * 一次请求之前的上下文阶梯（ADR-0037）：触发计算、截短、清空、折叠与它们的记录动词。
	 *
	 * 与 `sessionManager` 分开持有，是因为它说的是两件不同的事：会话服务管账本的语言（追加、快照、
	 * 树导航），上下文服务管「这一次请求装什么」。两者都只认同一个注入的端口（ADR-0036），压缩的
	 * entry 由 context 服务直接写、视图由编排层收进袋（`SessionManager.adoptView`）。
	 */
	contextManager: ContextManager;
	/**
	 * 模型簇（`models.json` 的行、默认 ref 与种下标记）的持有者。
	 *
	 * 递进来而不是复制，因为目录是会话打开期间最可能变动的东西：manager 什么都不持有，每次读取都是
	 * 对其背后文件的一次新读——面板里修正的密钥、切换的默认行、编辑器里加的行——每一件都是下一个请求
	 * 给出的答案。按请求的填充从它在这里的目录重新派生会话的模型，所以密钥、端点、窗口、wire id
	 * 都和行一样新鲜。
	 */
	modelManager: ModelManager;
	/**
	 * 本构建认识的工具，加上调用方在它上面注册的任何东西——测试的自定义工具。
	 * 只有结构：选择不在这里。
	 *
	 * 活跃集与审批映射从会话记录的选择——`.json` 快照的当前值——在每次读取时派生（全局默认的实时
	 * 视图作底），所以选择变动时没有任何东西被改写。表装的是行为、不是目录：请求声明它的名字解析到
	 * 的实例，那些实例执行所用的按请求值经 `execute` 的 `run` 抵达（ADR-0011）。
	 */
	toolManager: ToolManager;
	/**
	 * domain 对存储的唯一端口（ADR-0036）：会话文件对、home JSON 文件族、tool-results 归档与项目
	 * 指示收集住在同一个接口上。
	 *
	 * 端口全必填——domain 造不出 infra，把 home 事实翻译成实现是组合根的差事；编排层持有这一只
	 * （构造注入），归档的每次 spill 与装配的每次走读经参数递进 context 的 spill.ts 与
	 * `Agent.prepareRequest`（ADR-0038、ADR-0039），文件族与账本经 SessionManager / ModelManager / ToolManager
	 * 各取自己用到的那几行。
	 */
	agentRepository: AgentRepository;
	/**
	 * 请求真正离开的地方：模型端口（根 model-port.ts，票 01——`ChatTransport` 随端口统一消亡）。
	 *
	 * 引擎与摘要对着同一条端口发请求；重试泵骑在 `request` 返回的事件流上。端口必填——domain 造不出
	 * 实现（票 02 起 infra 提供），组合根注入、smoke 递假端口，谁想发就注入。
	 */
	modelPort: ModelPort;
}

/** 调用方构建一个会话必须提供的东西。其余都在这里查明（自 agent.ts 收编）。 */
export interface OpenAgentOptions {
	/**
	 * domain 对存储的唯一端口（ADR-0036）：会话文件对、home JSON 文件族、tool-results 归档与项目
	 * 指示收集。冷读按被递入的会话点名自己的袋，读它的是新造的 manager——服务不持有自己的袋
	 * （ADR-0006 §2），调用方自己的实现只改变这次走读用的是*哪*一份存储。编排层不收它：
	 * `openAgent`（agent.ts）把端口、tools 与 transport 接缝转发给工厂，把账本留给它
	 * 构建的 agent，后者拥有自己的那一份。
	 */
	agentRepository: AgentRepository;
	/**
	 * 本会话将要读写的 会话记录，即每次调用点名的那只袋。
	 *
	 * 由调用方构建而不是在这里构建，因为决定打开*哪个*会话——新的、最新的、按 id 点名的——是宿主
	 * 的差事，测试则改开内存里的。
	 */
	session: Session;
	/**
	 * 本会话发请求用的模型端口（根 model-port.ts，票 01）。smoke 传假端口，让运行可以在没有供应商
	 * 密钥的情况下被驱动。只有编排层的构造读它——装配从不发送任何东西，这正是它不在
	 * {@link AssembleSessionStateOptions} 里的原因。
	 */
	modelPort: ModelPort;
	/**
	 * 本次装配用来解析工具的表。
	 *
	 * 省略表示装配自己的一张表，装着六个内置——打开一个会话的 smoke 要的就是这个。宿主递入自己的：
	 * hub 为进程保一张表，所以它运行的会话与它只读快照的会话应答同样的工具名、持有同样的实例
	 * （ADR-0011）。测试在注册了自己的工具之后递入一张。
	 */
	toolManager?: ToolManager;
}

/**
 * {@link Agent.assembleSessionState} 需要什么：会话记录，仅此而已（自 agent.ts 收编）。
 *
 * 有意比 {@link OpenAgentOptions} 窄。差别是权威性：这扇门属于编排层，所以服务是*它自己的*
 * ——调用方无法递给它第二只 `ModelManager` 或自己的工具表，这正是 `adopt` 曾允许而无人检查的
 * 失配。留在这里的是编排层无法知道的那部分：**哪个** 会话记录（宿主的决定，session manager 的
 * 重放）——会话记录 在 `settings.cwd` 上自带工作目录。
 *
 * 模型字段不是宿主控制默认值的把手。面向宿主的动词（`createAndPrompt`、`snapshotOf`）
 * 都不收它：会话的模型是一个设置事实，装配在每次打开时从磁盘现读；出生时的选择由
 * `createAndPrompt` 在装配之前落到会话记录自己的快照上。
 */
export interface AssembleSessionStateOptions {
	/** 要装配并放进表里的 会话记录；它自带工作目录。 */
	session: Session;
}

/**
 * 调用方为构建一个进程唯一的编排层所提供的东西（自 agent.ts 收编）。
 *
 * 这里的一切都是进程级的：存储端口（一只 AgentRepository，ADR-0036——会话文件对、home JSON 文件
 * 族、tool-results 归档、项目指示收集住在同一个接口上）**必填**——domain 造不出 infra，「缺省真实
 * home」不再是 domain 的知识（分层重构 spec §5.2）；把 home 路径翻译成实现是组合根（`@my-agent/app`）的
 * 差事。几只 Manager 本身不在
 * 清单上——工厂自己造它们，正是这一点让「表里的每个状态都是在该编排层自己的服务之上装配的」成为
 * 构造的事实，而不是调用方必须遵守的约定。两个接缝只为测试存在：工具表接缝让 smoke 在自己的表上
 * 注册自己的工具，让它注册的东西到不了测试之外的会话；sink 让宿主接住分发。生产代码两样都不设。
 */
export interface CreateSessionAgentOptions {
	/**
	 * domain 对存储的唯一端口（ADR-0036）：会话文件对（`.json` 快照 + `.jsonl` 账本）、home JSON
	 * 文件族（`sessions.json` / `models.json` / `tools.json` 及迁移源）、tool-results 归档（只写）
	 * 与项目指示收集。
	 */
	agentRepository: AgentRepository;
	/**
	 * 该编排层的每个请求走的模型端口（根 model-port.ts，票 01）——必填：domain 造不出实现，缺省
	 * 推导（`modelPortOf(chatTransport ?? anthropicMessages)`，ADR-0052 明文挂账的 wart）随端口统一
	 * 整体消亡。组合根构造实现注入（与存储端口同一性质）；smoke 要注入假端口时递它。
	 */
	modelPort: ModelPort;
	/** 仅测试的接缝：调用方自己的工具表，取代六个内置工具。 */
	toolManager?: ToolManager;
}

/**
 * 快照上的用量：账本汇总 + 上下文表要的两个值（ADR-0098）。
 *
 * 汇总半由 infra 在重放时折好（口径见 {@link UsageSummary}）；domain 只补 `contextTokens` /
 * `contextWindow`——前者是活跃分支最后一次请求的占用，不是累计值。
 */
export interface UsageTotals extends UsageSummary {
	/** 活跃分支最后一次请求的上下文占用（不是累计值）。 */
	contextTokens: number;
	contextWindow: number;
}

export interface PendingApproval {
	toolCallId: string;
	toolName: string;
	args: unknown;
	summary: string;
}

/**
 * 会话此刻处在哪个阶段。
 *
 * 四个值互斥，且每一个都能从当前事实直接算出——这正是它值得一个字段、而不再由消费方拿
 * 「在跑吗 + 有没有待审批」自己拼的原因：
 *
 * - `idle`：没有在飞的运行，也没有人在等答案。
 * - `running`：运行在飞，不在退避。
 * - `retrying`：运行仍在飞，正等一次重试（`retryAttempt` 是第几次，倒计时读它）。
 * - `awaiting_approval`：本进程内运行已停在审批闸门后结束，`pendingApprovals` 有内容。冷启动的
 *   悬空调用不是这个阶段——审批只属于活进程，那种会话报 `idle` + `resumable`（ADR-0070）。
 *
 * `retrying` 蕴含运行在飞；`awaiting_approval` 蕴含没有在飞——运行在闸门处结束了。
 */
export type SessionPhase = "idle" | "running" | "retrying" | "awaiting_approval";

/**
 * 一个 session 的状态，按 wire 携带的形状（ADR-0033 自投影半边收编）。
 *
 * 构造者是 `sessionSnapshot`（`agent.ts` 的快照节，2026-11-22 自原 snapshot.ts 并入），发布与 REST
 * 读取共同经过它，所以一帧与一次冷读不可能各执一词。只有活跃会话能回答的四个字段——`phase`、
 * `queued`、`retryAttempt`、`pendingApprovals`——是构造输入而不是发现；`resumable` 两边都能从
 * 账本算出，但同样由调用方递入。这正是两种回答可比的原因。
 */
export interface SessionSnapshot {
	id: string;
	cwd: string;
	createTime: number;
	title: string;
	/** 会话所在行的名字。 */
	model: string;
	thinkingLevel: string;
	/** 会话所在的模式名，窗口直接显示的座位；undefined 即内置「默认」（跟随全局默认，或指针悬空）。 */
	mode?: string;
	/**
	 * 活跃链的消息，每条带着自己那一行的 `id`：窗口按它给 fork / 分支画落点。压缩摘要消息没有
	 * 自己的行，`id` 缺席。
	 */
	messages: Message[];
	/**
	 * 本会话日志的分支图：主 list 是活跃链上的 user 消息，`branches` 是离开它的每条路，每条自带
	 * 挂载点。
	 *
	 * entry 从来就是一棵树，链只是穿过它的其中一条路；这是窗口画出树的其余部分并在其中移动所需的
	 * 全部信息。是整棵树，不只是链上的——挪动 leaf 不改变图的形状，只改变哪条路平铺成主 list。
	 * 每个节点恰好出现在全图的一个 list 里，挂载点因此永远无歧义。
	 */
	branchGraph: BranchGraph;
	/** 会话所在的 entry：链的尖端，第一条 entry 之前为 null。 */
	leafId: string | null;
	/**
	 * baseline 分页事实：仅当这份快照按链尾截页时在场（打开会话的第一帧，ADR-0047 的 baseline 半）。
	 *
	 * 打开一个长会话不必要地传输整份历史，所以订阅交付把 `messages` 截成链尾一页；这里说明这一页
	 * 之外还有没有历史、以及继续往前的游标——本页最早一条消息背后的 entry id。`null` 是「本页没有
	 * 可定位的行，往前也没有历史」——只剩空会话一种情形。REST 读取与 fork/branch
	 * 的应答不截页，字段缺席即全量。
	 */
	history?: { hasMore: boolean; oldestEntryId: string | null };
	/**
	 * 此刻正在写下的 assistant 消息，当本进程正在运行时。
	 *
	 * 只有活跃会话能回答它——存储在消息结束时才得到它——它的存在是为了让运行中途挂上来的窗口不
	 * 必等一句自己从未见过开头的句子：baseline 画这些字符，随后的 delta 接着追加。已落定的
	 * 会话记录与一切冷读都缺失。
	 */
	partial?: Message;
	/** 会话此刻处在哪个阶段。活半作答；冷读只能说 `idle` 或 `awaiting_approval`（文件只记录已完成的事与闸门标记）。 */
	phase: SessionPhase;
	/** 运行中途被接受、尚未被取走的用户消息，按窗口绘制它们的样子。 */
	queued: QueuedPrompt[];
	/** 在飞的重试是第几次（1 起算），没有待处理的重试时为 0。 */
	retryAttempt: number;
	/**
	 * 账本此刻的用量总计：形状是 {@link UsageTotals}（infra 折好的 {@link UsageSummary} 加
	 * `contextTokens` / `contextWindow` 两个上文值）。
	 */
	usage: UsageTotals;
	pendingApprovals: PendingApproval[];
	/**
	 * 账本尾部有没有没跑完的事（ADR-0070）：一次中断、崩溃或停在闸门的运行留下可继续的尾巴。
	 *
	 * 它是「显示继续按钮」的唯一事实，与 `pendingApprovals` 分工：审批只在本进程的运行真正挂起时
	 * 非空（`awaiting_approval`），冷启动的悬空调用由本字段点亮继续横幅，点继续后才重新过闸门。
	 */
	resumable: boolean;
}

/**
 * 一个快照的全部构建材料，已由调用方解析完毕（ADR-0033 自投影半边收编）。
 *
 * 每个字段都是定值而不是待查项：模型已经过 `createModel` 或 `placeholderModel`，审批表已经合并过
 * 记录值，工具列表已是注册表的。正是这样，活 session 和冷读者才能用同样的部件构建同一个对象，而不
 * 必有谁替对方干活。
 */
export interface SnapshotInput {
	/**
	 * 会话记录自身读取所经的服务——只有袋级的，所以快照仍然不读文件、不写任何东西。
	 */
	sessionManager: SessionManager;
	/** 会话记录自己的状态：下面每次读取的来源袋。 */
	session: Session;
	/** session 运行所在的工作目录，绝对路径。 */
	cwd: string;
	/** 已解析：`createModel(row, level)` 或 `placeholderModel()`。 */
	model: Model<Api>;
	/** 会话所在的模式座位；undefined 即内置「默认」。 */
	mode?: string;
	/** 已由调用方从活半的三件事实算出；见 `SessionPhase`。 */
	phase: SessionPhase;
	queued: QueuedPrompt[];
	retryAttempt: number;
	pendingApprovals: PendingApproval[];
	/** 账本尾部是否可继续（ADR-0070）；与 `phase` 一样由调用方从账本算出后递入。 */
	resumable: boolean;
	/**
	 * 活 run 此刻正在写的 assistant 消息。
	 *
	 * 冷读者永远没有这个：store 在消息结束时才收到它。这个不对称正是该字段的意义——run 中途接上
	 * 的窗口需要已发送的字符，而只有执行这条 run 的进程才拥有它们。
	 */
	partial?: Message;
	/**
	 * 递入时快照按链尾截页：`messages` 只保留最后 N 条，快照携带
	 * {@link SessionSnapshot.history} 说明游标。缺席即全量交付——REST 读取与 fork/branch 应答走的
	 * 就是这条；订阅交付的 baseline 半递入 {@link SESSION_BASELINE_TAIL_LIMIT}。
	 */
	historyTailLimit?: number;
}

/**
 * 打开会话时 baseline 携带的消息尾页条数（政策常量）。
 *
 * 一页覆盖普通会话的一两屏往返；更大的页只省翻页次数、不省首屏时间。往前翻页的条数按请求各自
 * 的 `limit` 走，与本常量无关——它只管打开的那一帧。
 */
export const SESSION_BASELINE_TAIL_LIMIT = 50;

/**
 * 会话历史的一页：**原始链**上的消息，未施加任何投影——压缩切口之前、被清空的 tool result 都按
 * 文件里写下的原样（会话历史浏览的语义，不是发给模型的语义）。
 *
 * 按链序旧→新；每条消息带着自己那一行的 `id`（原始历史里每条消息都有行，所以每个 `id` 都在）。
 * `hasMore` 说明链上朝链根方向还有没有更多消息。
 */
export interface SessionHistory {
	messageList: Message[];
	hasMore: boolean;
}

/** 模型半的一次现读：目录各行（ModelManager 的 {@link ModelManager.catalog}）。默认 ref 不在这里——ADR-0044 起它是会话簇的默认，随 `sessionDefaults` 进 {@link resolveSettings}。 */
export interface ModelView {
	/** 本安装运行的模型行，按文件里的顺序。 */
	rows: readonly ModelConfig[];
}

/**
 * 会话与两个持有者组合出的设置：一个会话在一个时刻的**有效**视图（ADR-0019，随类型归拢自设置组合收编）。
 *
 * 会话侧只贡献选择——快照上的模式指针与模型选择（`Session.settings`）；global 侧贡献
 * 默认值与命名预设——来自 `toolDefaults` 的 `modes` 表、全局默认工具集与审批基线，以及来自
 * `sessionDefaults` 的新会话默认（模型 ref、档位、模式指针，ADR-0044）。三个解析出的字段是这份视图存在的理由：
 *
 * - `tools`：活跃工具集。模式指针指名的预设整份生效，指针缺席或悬空读作内置「默认」——全局默认
 *   的活视图。名字收窄到本构建仍认识的工具，升级中删掉的一个在读的时候被删掉，不会拒绝 session
 *   重开。
 * - `approval`：有效审批映射。模式（或全局默认）的基线，整份生效——没有会话级的一层。
 * - `model`：完整模型行。按会话记录的选择从目录现查（回落链见 `resolveSettings`），一行都
 *   没有时以占位行的事实作答，拒绝发送的是传输层。
 */
export interface Settings {
	/** 会话这一刻的活跃工具集，收窄到本构建认识的工具。 */
	tools: string[];
	/** 有效审批映射：模式（或全局默认）的基线。 */
	approval: Record<string, boolean>;
	/** 会话所在的模式的座位；指针缺席或悬空读作 undefined——窗口把它显示为内置「默认」。 */
	mode?: string;
	/** 解析出的完整模型行与档位；无行应答时 `config` 是占位行（保留被选的名字）。 */
	model: { config: ModelConfig; thinkingLevel?: string };
}

// ============================================================================
// 子包类型的统一之家（2026-11-24：子包各自的 types.ts 全部并入本模块，删除）
//
// 本模块自此是 **agent 包的限界上下文**：子包（context / instructions / model / session /
// skill / systemprompt / tool）不再有自己的 types.ts，凡是被跨包消费、被编排层消费、被上层从属主
// 消费的形状，都只在这里定义一份。子包向上一律 `import ... from "../types.ts"`——R2 的合法住址从
// 「四处 + 各自的 types.ts」收成「四处」，因为后者已经不存在。
//
// 原住址按节保留在每节标题里，方便追溯 ADR-0043（「单主子包的类型住该包自己的 types.ts」）当年
// 的分工——那条纪律在今天被替换成「agent 包一份限界上下文」，理由与它相反：形状在子包间来回被
// 引用时，分散的家换来的只是跨文件的跳跃，而没有换来任何隔离（子包本就只准 import 根）。
// ============================================================================

// ----------------------------------------------------------------------------
// context（原 context/types.ts，ADR-0037）
// ----------------------------------------------------------------------------

/**
 * {@link ContextManager} 的构造端口：记账经 domain 唯一的存储端口（ADR-0036），摘要经模型端口
 * （spec：模型端口——Summarize 接缝退场后，「子包调模型」只有这一条正路）。与 SessionManager 的
 * 构造纪律同形：两端口字段，仅此而已。
 */
export interface ContextManagerOptions {
	agentRepository: AgentRepository;
	modelPort: ModelPort;
}

/**
 * 一次请求的骨架：打头的 system 消息（有项目指示时它那条 user 消息）与本次声明的工具。
 *
 * 摘要请求原样复用它（ADR-0100：压缩请求复用本请求前缀）——system 文本逐字节相同、工具是同一个
 * 数组与同一个顺序，prompt 缓存才命中。骨架由编排层按整轮冻结的值拼一次（ADR-0069、ADR-0096），
 * context 包只把它排到消息前面，不另造一只 system。
 */
export interface RequestPrefix {
	/** 打头的 system 消息；没有 prompt 时为空数组。 */
	messages: Message[];
	/** 本次运行声明过的工具实例，与正常请求同一个数组、同一个顺序。 */
	tools: Tool<any>[];
}

/**
 * 一次请求前处理的输入。
 *
 * 视图而非袋：context 包不认识 `Session` 类型（R2），只认识端口交出的会话视图；`absJsonl` 缺席即
 * 不落盘的会话——它没有 entry 可写，施加由 context 自己完成（全仓唯一的内存镜像，ADR-0037）。
 *
 * 模型与取消点重新收值（对 ADR-0050 字面的显式反转——当年移出 `Model` 与 `signal` 的理由是「回调
 * 闭包拿着」，Summarize 接缝退场后值必须旅行；0050 的「只收值」精神保留）：收模型纯记录，不收
 * `ChatTransport`（该接口已随端口统一消亡，ADR-0053）。「摘要用哪个模型」照旧由编排层解析成值递入，
 * 端口不解析设置（ADR-0013 纪律不变）——递的是运行冻结的那只 `Model`（ADR-0071）：窗口、预算与
 * 档位都在它身上，不必再拆回配置行。
 */
export interface ContextRequest {
	view: SessionLedgerView;
	/** 落盘会话的 `.jsonl` 绝对路径；缺席即纯内存会话。 */
	absJsonl?: string;
	/**
	 * 这一请求的骨架：打头的 system 消息、有项目指示时它那条 user 消息，以及工具实例。
	 *
	 * 摘要请求原样复用它（ADR-0100）——前缀才与普通请求逐字节相同。
	 */
	prefix: RequestPrefix;
	/**
	 * 消息之外那部分请求的估算：system prompt 与工具声明。
	 *
	 * 触发线量的是整个请求——provider 三者一起计费——而消息只是其中一段。调用方在把这两处拼好之后
	 * 量一次递进来；`0` 只给不装配请求的调用方（演练阶梯的 `scripts/agent-internals.ts` 的 `maybeCompact`）。
	 */
	overheadTokens: number;
	/** 判定缓存是否过期的时间点（ms）。 */
	now: number;
	/**
	 * 摘要请求所用的模型：一次请求的配置就是模型本身（`createModel` 的纪律）。窗口、一次响应的
	 * token 上限与被要求的思考强度都从它身上读，不再另列字段。
	 */
	model: Model;
	/** 摘要调用的取消点。abort 不在这里裁决——编排层用它区分「压缩失败」与「运行正在结束」。 */
	signal?: AbortSignal;
}

/**
 * 一条工具结果写进账本之前的输入：`spillIfOversized` 判定它要不要归档。
 *
 * 五个字段都是「这一条结果是谁的」——路径由 session 与 call id 推导，正文就是即将落账的那一份。
 * 与 {@link ContextRequest} 同一形状纪律：context 包不认识 `Session`、`Message` 那些袋，只收它
 * 用得上的值。
 */
export interface SpillRequest {
	/** 归档放在哪个工作目录之下（`.my-agent/tool-results/`）。 */
	cwd: string;
	/** 归档目录按会话分开，所以它是路径的一部分。 */
	sessionId: string;
	/** 文件名的一部分：读回来时知道这是谁产出的。 */
	toolName: string;
	/** 文件名的一部分：一次调用一份归档，重复落账不会重写。 */
	toolCallId: string;
	/** 即将写进账本的正文；判定与折视图都只看它。 */
	content: ToolResultContent;
}

/**
 * 一次请求前处理的产物。
 *
 * `view` 只在有一步真的改了东西时出现——调用方用它整体替换袋（`SessionManager.adoptView`）；缺席
 * 意味着原视图就是答案，没有任何记录被写下。三个 fact 是发事件的原料，字段与对应事件的形状一致
 * （`tool_call_args_trimmed` / `tool_results_cleared` / `compaction`），context 包自己不碰事件
 * 契约（那归编排层，ADR-0016）。`failure` 是摘要失败的报告（不抛）：压缩是一项优化，为它失败一轮
 * 会把清晰的上下文溢出错误换成请求路径内部的一次崩溃。
 */
export interface ContextOutcome {
	/** 要发送的消息：没有一步改变东西时是请求原样的那些。 */
	messages: Message[];
	view?: SessionLedgerView;
	/** 截短一步发生了什么，字段与 `tool_call_args_trimmed` 事件同形。 */
	trimmed?: {
		trimmed: number;
		tokensBefore: number;
		contextTokens: number;
	};
	/** 清空一步发生了什么，字段与 `tool_results_cleared` 事件同形。 */
	cleared?: {
		cleared: number;
		tokensBefore: number;
		contextTokens: number;
	};
	/** 折叠一步发生了什么，字段与 `compaction` 事件同形。 */
	compaction?: {
		summary: string;
		firstKeptEntryId: string;
		summarized: number;
		tokensBefore: number;
		contextTokens: number;
	};
	failure?: string;
}

/**
 * 拼装一份检查点的输入：模型正文、本次要折叠的消息、上一份检查点正文与预算。
 *
 * 纯函数的入参，不住 context 包：形状按 agent 包「一份限界上下文」的纪律收在这里。
 */
export interface CheckpointInput {
	/** 模型写出的摘要正文。 */
	summary: string;
	/** 被摘要段（`messagesToSummarize`），选取只从这里扫。 */
	messages: readonly Message[];
	/** 上一份检查点的正文（`compactionSummaryOf(messages[0])`），没有就是 undefined。 */
	previous?: string;
	/** 四块合计的 token 预算；`0` 即退回今天的行为——只留模型摘要正文。 */
	budgetTokens: number;
}

/** 一条已加载的技能；`body` 缺席即已降级（`truncated="true"` 或 `changed="true"`）。 */
export interface LoadedSkill {
	name: string;
	path: string;
	body?: string;
	/** 这条路径来自 `write` / `edit`：正文不是文件当前内容，只留 name + path 与一行说明。 */
	changed?: boolean;
}

/** 一个最近读过的文件；`body` 缺席即已降级为路径 + 一行说明。 */
export interface ReadFile {
	path: string;
	body?: string;
	/** 这条路径来自 `write` / `edit`：正文不是文件当前内容，只留路径与一行说明。 */
	changed?: boolean;
}

/** 续传块：下一次压缩从上一份检查点正文里抠出来的用户原话、技能与文件（ADR-0100）。 */
export interface CarriedBlocks {
	users: readonly string[];
	skills: readonly LoadedSkill[];
	reads: readonly ReadFile[];
}

// ----------------------------------------------------------------------------
// instructions（原 instructions/types.ts，ADR-0038）
// ----------------------------------------------------------------------------

/**
 * 一份项目指示文件：端口 `collect` 的返回形状，也是
 * `InstructionsManager.instructionsForRun` 折段的输入——「文件名 = 主角类型」的惯例。
 *
 * 名字不叫 AgentsMdFile：清单里有 CLAUDE.md / GEMINI.md / copilot-instructions.md，
 * 类型名说的是「一份项目指示文件」，不是某一家。
 */
export interface ProjectInstructionFile {
	/** 文件在哪里找到的，绝对路径。 */
	absPath: string;
	/** 已 trim 的正文；空文件不进清单。 */
	content: string;
}

/**
 * 一条可以落账的懒加载项目指示：`InstructionsManager.instructionsBelow` 的返回形状，也是端口
 * `recordInstructionLoaded` 的进件（逐字段原样落成账本行的第七种）。
 *
 * 与 {@link ProjectInstructionFile} 差的正是两件事：`text` 已经套好 `<system-reminder>` 外框（infra
 * 不认识这个标签，它只把 `text` 变成一条消息），`absPath` 是去重键。所以这不是「又一份文件读法」，
 * 是读完之后的那一份成品。
 */
export interface NestedInstruction {
	/** 文件的绝对路径：会话里「哪些目录已经加载过」的判定键就是它。 */
	absPath: string;
	/** 已带外框的正文，落账原样——重放不重新拼外框（标签政策只在 domain 一处）。 */
	text: string;
	/** 显示用路径：相对工作目录、正斜杠，与启动集 `labelOf` 同一口径。 */
	label: string;
}

// ----------------------------------------------------------------------------
// session（原 session/types.ts，ADR-0035、ADR-0043）
// ----------------------------------------------------------------------------

/**
 * {@link SessionManager} 的构造端口（分层重构 spec §5.2）：会话文件对的读写与 会话簇设置文件的
 * 读写，全部必填——domain 造不出 infra，「缺省真实 home」不再是 domain 的知识。
 */
export interface SessionManagerOptions {
	/** domain 对存储的唯一端口（ADR-0036）：会话文件对与 home JSON 文件族都从它现取。 */
	agentRepository: AgentRepository;
}

/**
 * 会话簇的设置：**新会话的默认配置**，`<home>/sessions.json` 补默认后的视图（设置归属重构
 * spec §5；ADR-0044 起从两条队列扩成新会话默认的全份——模型、思考档位与模式指针收编进本簇，
 * `defaultModel` 自 `models.json` 出走）。本票只加 global 侧的这一份；会话自己的选择仍住在它
 * `.json` 快照的设置半（`Session.settings`），那份格式不动（ADR-0008/0018）。
 *
 * 三个可选字段都遵守同一条缺席规则：缺席即「跟随内置默认」——`model` 缺席开在内置默认行
 * （`DEFAULT_MODEL_NAME` → 第一行），`thinkingLevel` 缺席请求不带档位，`mode` 缺席开在内置
 * 「默认」模式。文件是手可写的，坏值在读取半被吸收（读成缺席），解析的校验发生在组合层。
 */
export interface SessionDefaultSetting {
	/** 新会话默认打开的模型行：`name`，或 `<name>/<model-id>` ref。 */
	model?: string;
	/** 新会话默认的思考档位；缺席即会话从未选择时请求不带档位。 */
	thinkingLevel?: string;
	/** 新会话默认指向的模式：`modes` 表里的一个名字；缺席即内置「默认」。 */
	mode?: string;
	/** 一个取走点注入多少条 steer 消息。 */
	steeringMode: QueueMode;
	/** 一个取走点注入多少条 followUp 消息。 */
	followUpMode: QueueMode;
}

/**
 * session 的 `.json` 那一半：session 的**持久状态**——它是谁（身份半）加上它此刻的所有选择
 * （选择半），作为一个原子重写的快照。名字里的 state 对着账本说：`.json` 回答「这个会话**现在**
 * 是什么」，`.jsonl` 回答「它经历过什么」；也对着 `SessionState` 说：那是活的一半（盘上没有、重启
 * 即丢），这里是盘上的那一半。
 *
 * 前五个字段是 v4 header 携带的身份——session 是谁、何时创建、在哪儿打开、从哪个文件 fork 而来。
 * 其余是 session 自己的当前选择，即 v≤4 用 last-wins 条目（`rename`、`model_change`、
 * `thinking_level_change`、`tool_config`）记录的那些：只保留生效值，那些条目承载的历史刻意消失
 * ——从没人读过它。字段缺席意味着「从未选择」，这让读者能区分选了 `off` 的 session 和从未选的。
 * 唯一不是选择的字段是 `resumable`：一个可重建的展示缓存，缺席即 false。
 *
 * 每次变更都整体重写文件（temp + rename），因为它是快照不是日志——旁边的 JSONL 才是日志，两者按
 * stem 配对：两个文件都在，session 才存在。
 *
 * 这是**磁盘**形状。内存中 session 把选择字段重组为 `settings` 字段——thinking level 折进
 * `model`——两者之间的翻译只存在于两处：fill 路径在进入时合并，`stateOf`（session-manager.ts）在输出
 * 时拆开。盘上再无其他变化：版本号不动，旧 session 照旧读取。
 */
export interface SessionRecord {
	version: number;
	id: string;
	/** session 创建时的 ISO 时间戳；文件名以同一时刻开头。 */
	timestamp: string;
	/** session 打开时所在的工作目录，绝对路径。 */
	cwd: string;
	/** 会话自己的名字，由人起的；缺席即「去派生」。 */
	title?: string;
	/** session 最后一次运行的模型行，以其标识名记录。 */
	model?: { name: string; modelId: string };
	/** session 最后一次请求的 thinking level；缺席即「从未选择」。 */
	thinkingLevel?: string;
	/**
	 * 会话所在的模式：settings `modes` 表里的一个名字，会话的工具与审批随它活态解析（ADR-0018）。
	 * 缺席即「跟随全局默认」——「默认」模式的指针形态就是缺席。指针指向的名字消失（改名/删除）时
	 * 读作全局默认，指针本身保留：模式再出生时重新挂上。
	 */
	mode?: string;
	/**
	 * 账本尾部有没有没跑完的事——一个中断、崩溃或停在审批闸门的运行留下的尾巴（ADR-0070）。
	 *
	 * 列表冷启动用的展示缓存：扫描只读快照，要知道账本尾部是否可继续就得对每个会话做完整重放。
	 * 账本始终是权威——这个字段随时可从账本重建，且没有任何控制流读它。只在 true 时写入，缺席即
	 * false，所以版本号不动，也没有迁移。
	 */
	resumable?: true;
	/**
	 * 旧版的审批标记，只作兼容读：值为 true 时同样意味着账本尾部可继续（ADR-0070 取代
	 * ADR-0015 的「冷启动点审批」半）。新写入不再产生这个字段。
	 */
	pendingApproval?: true;
}

/**
 * 分支标签携带消息第一句话的多少。
 *
 * 节点只显示一行省略号截断的文字，别的什么都没有——没有悬停展开——所以界限按一句真实的话来定，
 * 而不是按一行定，需要更长的句子由样式表直接截断：分支图随每个快照传递，这些整体随行，这正是
 * 预览只是提示而不是消息本身的原因。图上每个节点都是图发出时已存在的那条 user 消息自己，没有
 * 更长的回落可言。
 */
export const BRANCH_LABEL_MAX = 200;

/** 分支图上的一个节点：一条 user 消息。图上只画「人做过的决定」。 */
export interface BranchNode {
	/** 这条 user 消息的条目 id：切换的落点，选中即把叶子移向它。 */
	entryId: string;
	/** 消息第一行文本，截到 {@link BRANCH_LABEL_MAX} 字，供节点标签。 */
	preview: string;
	/**
	 * 落点：这条路从本节点走到**下一条 user 消息之前**的最后一行——通常是本回合的回答，也含
	 * 中间的状态行（一次移动写下的 leaf 记录、压缩检查点）。
	 *
	 * 选中本节点时叶子落到它，下一条消息便接在本回合之后、而不是成为它的兄弟分叉；对话回来时
	 * 显示问题*和*它产出的内容。缺席读作落在本节点自己：它和下一条 user 消息之间没有别的行
	 * （还没有回答，或紧挨着），或者它本身是岔口——往下不止一条路，没有唯一的落点，选中即从
	 * 这个问题另起一条路。
	 */
	tail?: string;
}

/**
 * 一条分支路：一个节点 list，加上它挂在哪个节点上。
 *
 * `attachTo` 指名的节点在主 list 或另一条分支 list 里；`nodes` 从挂载点分出去的链外孩子开始，
 * 按链序平铺，走到这条路上第一个再分叉的节点为止——它的孩子们各自另起一条 list，挂回这个节点。
 * 所以每个节点在全图恰好出现一次，list 之间不重复；`branches` 按文件顺序、祖先的路先到，任何
 * 一条分支被处理时，它的挂载点必然已经在更早的 list 里出现过。
 */
export interface BranchList {
	/** 挂载点：这条分支从哪个节点岔出来（主链或另一条分支上的一个节点）。 */
	attachTo: string;
	/** 这条路的节点，按链序。 */
	nodes: BranchNode[];
}

/**
 * 一个会话的分支图：主 list 是当前那条路，分支 list 各自带挂载点。
 *
 * 图只由 user 消息组成——assistant 回合与状态行（工具结果清理、压缩、leaf 记录）被折叠进边里：
 * 边的语义是「从这里分出去」，不是「下一跳是谁」。子树里一条 user 消息都没有的备选（实践中几乎
 * 不会发生——分支由 user 追加产生）没有节点可挂，从图上消失，这是刻意的省略。不落盘的会话没有
 * 树可导航：leaf 永远推进，主 list 为空、分支不存在。
 */
export interface BranchGraph {
	/** 主 list：活跃链上的 user 消息按链序平铺成一条横线，最后一个节点就是叶子所在。 */
	main: BranchNode[];
	/** 其余的路，每条自带挂载点，按文件顺序（祖先的路先到）。 */
	branches: BranchList[];
}

/**
 * 侧边栏的一行，wire 上唯一的行形状：整行与增量发同一个类型。`GET /api/sessions` 为脚本与诊断
 * 作答，`GET /api/directories` 与通道的行帧为侧栏作答，冷扫描、出生/fork/改名的探测、快照发布的
 * 增量，用的都是它（ADR-0045）。
 *
 * 除 `id` 外全部可选：服务端不为行养存储（ADR-0027），推送只携带事件自己说得出的字段——想发什么
 * 发什么，缺席的字段读作「没动」，客户端逐字段合并、保持自己手里那一份。整行（冷扫描、探测、
 * overview）永远带全所有字段；同一行到达两次或乱序到达，得到的都是同一张表。对表中从未持有的
 * id，只有带全字段的行才被收进表里——增量是关于「那一行现在怎样」的话，没听过这一行就无从合并。
 *
 * `modifyTime` 由存储为排序算好；`phase` 的两头来源不同——运行/重试完全是*本*进程循环的事实，
 * 从来不是会话记录的；`awaiting_approval` 只属于活进程（审批只属于活进程，ADR-0070），冷行一律
 * 报 `idle`，悬空调用点亮的是 `resumable`，由「继续」按钮接手。
 *
 * 一个字段能在这里占位，仅当没有任何东西订阅内容时它仍然为真：一旦无人注视就冻结的行，正是这个
 * 类型要防的失败。token 计数有意不够格——它们属于会话自己的流，抬到这里就是给每个窗格发一整列
 * 数字。fork 出来的会话与普通会话没有区别——没有出身字段，每行就是它自己的标题。
 */
export interface SessionRow {
	/** 哪一行。整行与增量都以它为地址。 */
	id: string;
	/**
	 * 本会话工作的目录，绝对路径。建行时 `resolvePath` 过——分组因此只需比较字符串。
	 *
	 * 只有**完整行**（出生、存储型改名、refreshRow）带它；事件折算出的增量不带（缺席即「没动」），
	 * 所以一条订阅「这一行属不属于我」靠首部的名单加完整行判定，不靠增量。
	 */
	cwd?: string;
	/** 创建时刻的毫秒时间戳：快照头部的时间，写下后永不再变。 */
	createTime?: number;
	/** 会话的名字，人在快照上记下的；首条 user 消息到来时由追加派生落档，之后只有改名才换。 */
	title?: string;
	/** 最近活动：账本流（`.jsonl`）自己的文件修改时间。只前进。 */
	modifyTime?: number;
	/** 会话此刻处在哪个阶段。热行取活半；冷行只能说出 `idle`（审批只属于活进程，ADR-0070）。 */
	phase?: SessionPhase;
	/**
	 * 账本尾部有没有没跑完的事（ADR-0070）。热行取活半的 `resumableOf`，冷行取快照上的展示缓存；
	 * 侧栏据此显示「可继续」。
	 */
	resumable?: boolean;
}

/**
 * 一个 `cwd` 目录的会话，侧栏分组的一段。
 *
 * store 是扁平的，会话属于哪个项目只住在它自己的快照里；调用方用 `cwd` 收窄读取，所以一张表
 * 至多一组。形状保留一个数组，是因为窗口与 REST 兜底共用同一条渲染路径。
 */
export interface SessionGroup {
	cwd: string;
	sessions: SessionRow[];
}

/**
 * 把行按目录分组，按侧栏绘制的顺序排：组内最近活动在前，组按各自最新的行排。
 *
 * 规则只这一份，两侧都调它：服务端的分组（`SessionManager.getSessionGroupList`）与窗口的行表
 * （`SessionRows.groups`）。窗口必须自己分组——通道一帧只到达一行，没人替它摆出组结构——所以这
 * 条规则不能只住在服务端；而让两侧各写一份，它们会在某一行移动的那一刻开始分歧，侧栏的第一个组
 * 就不再是刚收到消息的那个目录。
 *
 * 输入的顺序不进结果：组内在这里重排（行已排好时是无操作）。没有工作目录的行落进空键的组——要不
 * 要它们、要不要那一组，是调用方的政策（服务端在分组前就丢掉它们，窗口用空键放草稿的假组）。
 *
 * 组键就是行上的 `cwd`：路径算术（`resolvePath`）发生在建行的时候，不在这里——客户端
 * 不该、也不必做路径解析。
 */
export function groupSessionsByDirectory(rows: readonly SessionRow[]): SessionGroup[] {
	const groups = new Map<string, SessionRow[]>();
	for (const row of rows) {
		const cwd = row.cwd ?? "";
		const group = groups.get(cwd);
		if (group === undefined) groups.set(cwd, [row]);
		else group.push(row);
	}
	return [...groups.entries()]
		.map(([cwd, sessions]) => ({ cwd, sessions: byNewest(sessions) }))
		.sort((a, b) => newestActivity(b) - newestActivity(a));
}

/** 最近活动在前，在副本上排：分组不重排调用方手里的表。 */
function byNewest(rows: readonly SessionRow[]): SessionRow[] {
	return [...rows].sort((a, b) => (b.modifyTime ?? 0) - (a.modifyTime ?? 0));
}

/** 一组最近的活动，组与组排序的依据。 */
function newestActivity(sessionGroup: SessionGroup): number {
	return sessionGroup.sessions.reduce((latest, row) => Math.max(latest, row.modifyTime ?? 0), 0);
}

/**
 * 一次追加的收据：`{ id, branched, created }`。行 id 以它为准（撞车时 infra 重发自己的），`branched`
 * 说这次追加是否发生在已有后继的消息处——新的备选分支，发布半据此发 `branch_changed`；`created`
 * 说这次追加是否让文件对诞生，袋上的 `fileCreated` 由它翻转。
 *
 * 时间不在收据上：消息的时间就是消息自己的 `timestamp`，写盘原样采用，收据没有第二个时刻要交。
 */
export interface SessionAppendResult {
	/** 落账的行 id。 */
	readonly id: string;
	/** 追加发生在已有后继的消息处（含 leaf 记录）：一条新的备选分支。 */
	readonly branched: boolean;
	/** 这次追加让文件对诞生（两文件 `wx`、快照最后写）。 */
	readonly created: boolean;
}

/**
 * 一个 session 的纯数据状态：session 操作读写的东西，仅此而已。
 *
 * 每个 session 操作都是一个以 `Session` 为第一参数的文件级函数——没有任何方法在调用之间持有这个
 * 状态（session-manager.ts 底部的 `SessionManager` 类是这些函数之上的无状态服务）。状态刻意是纯
 * 数据：哪个函数碰哪个字段在签名里一目了然，测试可以直接构造一个裸状态并对它调用任何操作。
 *
 * 这些字段是两个文件重放进去的内容。身份是袋自己的——id、创建时间戳、两个文件路径——
 * `settings` 字段持有 `.json` 快照的当前选择，在内存里重新组合：盘上文件保持扁平，load 路径
 * 和 `stateOf`（session-manager.ts）是仅有的翻译点。消息半是账本的活跃链投影（ADR-0035）：
 * `messages` 是发给模型的那份、每条带着自己那一行的 `id` 与自己的 `timestamp`（一条消息一个时间，
 * 没有与它逐位对齐的第二条时间数组），`leafId` 是对话此刻所在的位置，`usage` 是整份文件、文件序的
 * 用量汇总（重放时由 infra 折好）。分支与压缩施加半都不在袋
 * 上——`branch` 与记录动词经端口改文件、用返回的视图整体替换这些数组；不落盘的会话
 * （`persist: false`）由 domain 自己维护同一些字段。
 */
export interface Session {
	sessionId: string;
	/** session 创建时的 ISO 时间戳；快照携带它，文件名不带。 */
	timestamp: string;
	/** `.jsonl` 账本的路径，绝对；`.json` 快照在同一个 stem 上。 */
	sessionFileAbsPath?: string;
	/**
	 * 本 session 写入的 store，绝对路径——`<id>.jsonl` 和 `<id>.json` 所在的目录。从不落盘的
	 * session 为 null。
	 */
	sessionDirAbsPath: string | null;
	persist: boolean;
	/**
	 * 本 session 的文件已存在且持有最后一次写入时的日志后为 true。
	 *
	 * 它决定下一次写入如何发生：false 表示还没写过任何东西，所以第一条值得保留的消息在端口上
	 * 一次性创建两个文件（诞生的唯一地点是端口的 `appendMessage`）；true 表示消息追加、state 变更
	 * 重写快照。袋上的这个字段由追加收据的 `created` 翻转。
	 */
	fileCreated: boolean;
	/**
	 * session 自己的选择——`.json` 快照的设置半，从盘上快照的扁平字段（`SessionRecord`，上文）在
	 * 内存里重新组合；load 路径和 `stateOf`（session-manager.ts）是盘↔内存仅有的两个翻译点。
	 * thinking level 住在 `model` 里面而不是旁边：session 的 level 和它的行是输入框一起发送的
	 * 一个选择，所以内存把它们作为一个对象持有。每个选择字段在选定之前缺席，与盘上字段一致；
	 * `resumable` 是唯一的例外——是推导出的事实而不是选择，始终存在。
	 * （原是独立的 `SessionSettings` 接口，2026-11-21 内联——它本质上只在说 `Session`。）
	 */
	settings: {
		/** session 打开时所在的工作目录，绝对路径。 */
		cwd: string;
		/** 会话自己的名字，由人起的；缺席即「去派生」。 */
		title?: string;
		/**
		 * 生效的模型选择，连同请求它的 level：`name` / `modelId` 指名行，`thinkingLevel` 是 session 最后
		 * 一次选择的级别。每部分选定之前缺席——记下了 level 但没记行，就是一个只有 `thinkingLevel` 的
		 * model，输出到盘上时再拆回两个字段。
		 */
		model?: { name?: string; modelId?: string; thinkingLevel?: string };
		/**
		 * 会话所在的模式：settings `modes` 表里的一个名字，工具与审批随它活态解析；缺席即跟随全局默认
		 * （ADR-0018）。
		 */
		mode?: string;
		/**
		 * 账本尾部有没有没跑完的事（ADR-0070）。可重建的展示缓存，不是用户选择：账本的
		 * `resumableOf` 才是权威，这个字段只是给列表的冷扫描省一次完整重放。它住在这里是因为
		 * 盘↔内存的翻译恰好只有两个点，一个推导字段不值得开第三个。内存中始终存在；只有 true
		 * 才会写到盘上。没有任何控制流读它。
		 */
		resumable: boolean;
	};
	/** 活跃链投影后的消息：发给模型的那份，压缩切口/截短/清空都已应用（ADR-0035）。 */
	messages: Message[];
	/**
	 * 活跃链上最新压缩检查点行的 id；视图里没有切口时缺席。
	 *
	 * 摘要消息自己没有 `id`——它不是一条消息行。这个字段把那条行的真实地址保留下来，作为历史分页
	 * 的游标兜底：视图里只有摘要消息（切口之后还没有新消息）时，页里没有别的真实行 id 可作
	 * `before`，翻页沿它继续往链根走。
	 */
	checkpointRowId?: string;
	/** 对话此刻所在的位置：一个行 id，null 即「第一条之前」。 */
	leafId: string | null;
	/** 整份文件、文件序的用量汇总（assistant 消息 + 压缩记录 + usage 行三处来源，重放时折好）。 */
	usage: UsageSummary;
	/** 活跃链第一条「`shortenTitle` 后非空」的 user 消息原文；没有则为 undefined。标题回落。 */
	firstUserText?: string;
	/** 整份文件最大的消息时间戳（ms）：`nextStamp` 的下限，防同一毫秒的 echo 撞戳。 */
	lastStamp: number;
	/**
	 * 已经加载过的懒加载项目指示（绝对路径），与视图同名字段同口径：活跃链上、压缩切口之后、链序。
	 *
	 * 袋上不缓存第二份账：它来自最近一次视图（记录动词 / `load` / `adoptView`），与 `messages` 一
	 * 起整体替换。去重读它，而不是读任何「加载过什么」的持久字段。
	 */
	loadedInstructions: string[];
}

// ----------------------------------------------------------------------------
// skill（原 skill/types.ts，ADR-0042）
//
// 一条只有目录事实的记录——名字、一句话说明、文件在哪。**正文不在记录里。** 收集当然要读文件
// （frontmatter 的两个键、空正文的判定、描述的兜底都来自那次读取），但读完就丢：正文是模型决定
// 使用某个技能时、用它自己的 `read` 工具按清单里的路径去取的东西。把正文揣进记录，等于替模型预付
// 一份它多半不会用的上下文。用户 `/名字` 点名也只是让模型去读——不是装载。
//
// **作用域也不是字段。** 全局还是项目级，是收集方的遍历顺序（infra 的 `AgentFileStore` 按由近及远、
// 全局最后的顺序扫，同名近者赢），不是模型该看到的事实——它从哪一层生效，是去重与覆盖的机制，
// 藏在路径本身里（清单行末尾的路径已经说明一切）。
//
// 名字说的是它是什么，不是谁造的它：`ParsedSkill` 那样的分词式命名把「被解析」这道工序写进了
// 类型名，工序一换名字就得跟着换。
// ----------------------------------------------------------------------------

/**
 * 一个技能：一份 `SKILL.md` 的目录事实——它是谁（`name` / `description`）、文件在哪（`absPath`）。
 *
 * 端口的 `collectSkills` 返回它的数组；prompt 的清单取全部三样（路径折成相对工作目录的形式），
 * 正文不在任何字段里——模型用 `read` 按路径自己取。
 */
export interface Skill {
	/** 技能的名字，frontmatter 的 `name`。**模型看得到**：它在清单里，也是对话里指名这份技能的身份。 */
	name: string;
	/** 一句话说明，**模型在清单里看得到**。可能为空：文件没写描述、正文也没有可用的一行。 */
	description: string;
	/** 这份 `SKILL.md` 的绝对路径，**模型看得到它的相对形式**：清单行末尾的路径就是模型递给 `read` 的实参。 */
	absPath: string;
}

// ----------------------------------------------------------------------------
// systemprompt（原 systemprompt/types.ts，ADR-0038）
// ----------------------------------------------------------------------------

/**
 * system prompt 拼装收显式参数时经过的输入。项目指示**不在这里**（ADR-0096）：它是随项目而变的
 * 数据，作为请求开头的 `<system-reminder>` user 消息到达，系统提示词只留一句解释那个标签是什么。
 */
export interface SystemPromptInput {
	/** 相对路径解析的基准目录，命令启动的目录。不是边界。 */
	cwd: string;
	getToolNameList: readonly string[];
	/** 运行前需要用户审批的工具。 */
	approvalTools: readonly string[];
	/**
	 * 已格式化的技能清单（ADR-0042）；没有就是 undefined，那一整段连同标题都不出现。
	 *
	 * 清单是 `SkillManager.skillsForRun` 折好的一段文本，技能叫什么、住哪里是 skill 子包与 infra
	 * 的事。编排层只在加载它的工具可调用时才递这一段——清单 + 加载手段是同一件事的两半。
	 */
	skills?: string;
	/**
	 * 本次运行被用户 `/名字` 点名的技能，按出现顺序；没有点名时缺席或为空。
	 *
	 * 点名**不是装载**：正文不在提示词里。这一段是给 Skills 段末尾那句强指令用的——点名了哪些技能，
	 * 让模型先用 `read` 去读清单里对应的文件、再动手，别凭名字猜。
	 */
	designatedSkills?: readonly string[];
}

// ----------------------------------------------------------------------------
// tool（原 tool/types.ts，2026-11-22 类型归拢）
//
// 工具侧的形状与运行期 helper。与工具簇设置同形的类型（`BashSettings` / `ModeSettings`）与同形的
// 视图/补丁（`ToolDefaults` / `ToolDefaultsPatch`）仍留守 manager.ts（设置归属重构 §5，ADR-0028）；
// 六工具的参数别名（`Static<typeof parameters>`）随各自的 schema 常量留在工具文件里——类型引用到
// 的运行期值不动。helper 与类型同住本模块的先例是 {@link describeToolCall} 与 {@link contentText}。
// ----------------------------------------------------------------------------

/** 把纯文本包装成 tool result。 */
export function textResult(text: string, details?: unknown): ToolResult<unknown> {
	return { content: [{ type: "text", text }], details };
}

/** run 已被取消时停止工具的工作，但不把它报告成工具失败。 */
export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Aborted");
}

/** `truncate` 的答案：截短后的文本，与丢了多少。 */
export interface Truncated {
	text: string;
	truncated: boolean;
	omittedChars: number;
}

/** 在当前平台启动 shell 命令的方式。 */
export interface Launcher {
	file: string;
	args: string[];
}

/** diff 报告的选项：上下文预算与行数上限（算法半住 tool/diff.ts）。 */
export interface DiffOptions {
	/** 变更两侧各保留多少未变行。默认 {@link DIFF_CONTEXT}（diff.ts）。 */
	context?: number;
	/** `lines` 最多携带的行数；其余计入 `omitted`。默认无限制。 */
	maxLines?: number;
	/** 文件此前是否不存在。默认把 `before` 当作空的。 */
	created?: boolean;
}

/**
 * 工具改动的文件中的一行。
 *
 * 行号是文件自己的：1 起算，旧文件与新文件各有一套，所以窗口不用回读任何东西就能显示改动落在哪里。
 * 只有旧文件有的行不带新行号，反之亦然；`skip` 行代表报告省略的未改动行。
 */
export interface DiffLine {
	kind: "add" | "remove" | "context" | "skip";
	oldLine: number | null;
	newLine: number | null;
	text: string;
	/**
	 * `text` 中发生变化的那段半开区间，用于「一行删除加紧随其后的新增」其实是同一行被重写的情形。
	 * 整行变更时缺失，那种情况下行本身的颜色已把标记想说的话说完了。
	 */
	changed?: [number, number];
	/** 这条 `skip` 行所代表的未改动行数。 */
	skipped?: number;
}

/**
 * 一次工具调用对一个文件做了什么。
 *
 * 改动文件的工具在 `ToolResult.details` 里以此作答，与模型读的文本并列：文本写给模型，这份写给
 * 窗口。两者是同一处改动，所以视图永远不必解析文本——工具的文本也得以保持简短，对整个文件的
 * `write` 而言，这就是「点一下文件名」与「把内容再付一遍钱」的差别。
 *
 * 它搭引擎自己的 `tool_execution_end` 事件走，wire 无需为它加成员，而引擎记录的是整个结果
 * ——会话记录便把这份报告存在工具文本旁边。任何供应商都看不到它：请求携带工具结果时只携带
 * content。
 */
export interface FileDiff {
	/** 文件按工作目录的显示方式——目录内相对，之外绝对。 */
	relPath: string;
	lines: DiffLine[];
	added: number;
	removed: number;
	/** 文件此前不存在时为 true，每一行都是新增。 */
	created: boolean;
	/** 因改动超出报告上限而未进 `lines` 的行数。 */
	omitted: number;
}

/**
 * `bash` 执行实现的外部接缝：直接驱动 `runBash` 的调用方（测试、冒烟）只递这次运行的 abort
 * signal。工具实例不持有它，所以它是实参而不是字段。
 */
export interface BashHooks {
	signal?: AbortSignal;
}

/**
 * 一个 session 所处的工具选择，纯数据：session 的 `.json` 快照记录的内容。
 *
 * `activeToolNames` 是模型可以调用的；`approvalOverride` 是 session 自己的审批表叠在全局默认之上，
 * session 从未选择、跟随全局时为 undefined。名字可以包含本构建已不认识的工具——记录的集合在 fill
 * 和装配时收窄，从不把收窄后的存回去，所以降级再升级仍能保住选择。
 */
export interface ToolState {
	activeToolNames: string[];
	approvalOverride?: Record<string, boolean>;
}

/**
 * 一次 fill 所依据的 context：种子要对照的设置。
 *
 * `globalTools` 是全局默认的工具集，按设置文件的拼写，未指名时是全集；`known` 是本构建实际能构建
 * 的，不在其内的名字被丢弃而不是被抛错——手改的设置文件不欠 catalog 任何顺序和任何成员资格。
 * 默认视图的审批一半不需要输入：它是「跟随全局审批」，读者通过合并活设置来实现。
 */
export interface ToolFillContext {
	modes: readonly ModeSettings[];
	globalTools: readonly string[];
	known: readonly string[];
}

/** {@link ToolManager} 的构造端口（ADR-0036 的一只对象）：工具簇的读写从它现取。 */
export interface ToolManagerOptions {
	/** domain 对存储的唯一端口：工具簇设置文件（`tools.json`，迁移源 `settings.json`）的读写经它。 */
	agentRepository: AgentRepository;
}

/**
 * 一批工具调用交给工具服务的执行上下文（ADR-0089）。
 *
 * 批的每一项都会随请求或运行变化，所以都随实参抵达，不存进表：声明面是本轮请求的投影（判活的
 * 结果由引擎给定）、cwd 是本会话的执行基准、审批映射由引擎现读一次、signal 是这次运行的
 * abort。`handleEvent` 是引擎的事件出口，与它最终落到的方法同名（ADR-0102）——工具服务只构造事件，
 * 不落账、不扇出，所以它仍然不认会话。
 *
 * 审批映射整批共用而不是逐调用重读：它是会话的设置，同一批里不会变；恢复遍也按这个口径一次
 * 读够（原来逐调用重放账本，现在一次）。
 */
export interface ToolBatchContext {
	/** 本轮请求声明过的实例数组：判活归引擎，工具服务只按它解析名字。 */
	declaredTools: readonly Tool<any>[];
	/** 本批所属会话的工作目录：工具 `execute` 的第三个实参。 */
	cwd: string;
	/** 本会话当前生效的审批映射：整批共用，引擎现读一次。 */
	approval: Record<string, boolean>;
	/** 这次运行的 abort signal。 */
	signal: AbortSignal | undefined;
	/** 事件出口：引擎的 `handleEvent`——落账与扇出仍归编排层（ADR-0083）。 */
	handleEvent: (agentEvent: AgentEvent) => Promise<void>;
}

/** 一批调用的产物：落到账本的消息，以及审批是否挂起了这一批。 */
export interface ExecutedToolCallBatch {
	messages: ToolResultMessage[];
	/**
	 * 审批停驻了这一批：整批一条都不执行、**一个结果都不写**，全部调用留作悬空，运行不发请求就
	 * 结束——等的答案从任何运行之外抵达，宿主经一次恢复运行续上这些调用（ADR-0090）。
	 */
	suspended?: boolean;
}

// ============================================================================
// 设置的形状与默认值
//
// 原是独立的 `config.ts`（设置归属重构 ADR-0028 的留守文件），曾短暂住过编排层（agent.ts），现
// 归拢到本模块——放这里而不是编排层，正是为了不留加载环。所有权仍然分属三个持有者——行、种子
// 标记与重试在 `models.json`，工具簇在 `tools.json`，新会话默认（模型 ref、思考档位、模式指针、
// 两条队列）在 `sessions.json`（默认模型自 models.json 出走：ADR-0044）
// ——这里只留守两样：各持有者回落用的默认值，与 wire 和门面读模型需要的类型名。各簇的规范化器
// 仍随簇住在各持有者文件里，本节没有任何规范化函数。
// ============================================================================

import { homedir } from "node:os";
import { isAbsolute, join, resolve as nodeResolve } from "node:path";

// ----------------------------------------------------------------------------
// 路径语义（自 session/paths.ts 迁入，分层重构 §2.3）
//
// session 包与 agent 根都消费的两件路径语义（session-manager 的文件键、袋构造的 cwd 解析），
// 子包只准 import 根 types.ts（守卫 R2），所以只能住这里；`AGENT_HOME` 迁往组合根（app）之后，
// 这两个函数是 types.ts 里仅存的路径语义。
// ----------------------------------------------------------------------------

/** 把 Git Bash、MSYS、Cygwin 和 WSL 的盘符路径转换成原生 Windows API 接受的形式。 */
function normalizeWindowsShellPath(pathInput: string): string {
	if (!pathInput.startsWith("/") || pathInput.startsWith("//") || pathInput.includes("\\")) return pathInput;
	const match = pathInput.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
	if (!match) return pathInput;
	const suffix = match[2]?.replaceAll("/", "\\");
	return `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
}

/** 展开开头的 `~` 并规范化 shell 风格的盘符路径，其余不动。 */
export function normalizePath(pathInput: string): string {
	let normalized = pathInput;
	if (process.platform === "win32") normalized = normalizeWindowsShellPath(normalized);

	const home = homedir();
	if (normalized === "~") return home;
	if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
		return join(home, normalized.slice(2));
	}
	return normalized;
}

/** 展开开头的 `~`、规范化 shell 风格的盘符路径，相对路径按 `baseDirInput` 解析为绝对路径。 */
export function resolvePath(pathInput: string, baseDirInput: string = process.cwd()): string {
	const normalized = normalizePath(pathInput);
	const base = normalizePath(baseDirInput);
	return isAbsolute(normalized) ? nodeResolve(normalized) : nodeResolve(base, normalized);
}

/**
 * `bash` 工具的默认超时。类型随簇住进了 tools/manager.ts（设置归属重构 §5）；工具行为与
 * {@link DEFAULT_GLOBAL_SETTINGS} 都从这份常量取默认。
 */
export const DEFAULT_BASH_SETTINGS: BashSettings = { defaultTimeoutMs: 120_000, maxTimeoutMs: 3_600_000 };

// `RetrySettings` 随票 01 的词汇半住根 model-wire.ts（曾住 model 子包自己的 types.ts，ADR-0043）：
// 所有权随模型簇归 `ModelManager`（ADR-0028 修正，2026-11-20），`models.json` 的 `retry` 键，
// 持有者自己的规范化器（`retryOr`）住在 model-manager.ts。本模块按需 type-only 导入
// （下面的 GlobalSettings / SettingsPatch）。

/**
 * 内置默认模式的名字，设置从不存储它。
 *
 * 默认模式*就是*全局默认——默认工具集与默认审批映射，实时读取——所以它没有自己的一行需要与它们
 * 保持同步（ADR-0004）。这个名字是保留名：一个存储模式若占用它，会遮住输入框必须永远能找到的那
 * 个答案。
 */
export const DEFAULT_MODE_NAME = "默认";

/**
 * global 侧设置面板的读模型：`Agent.getGlobalSettings()` 从三个持有者现读、组装出的这份形状。
 *
 * 真实的家已按设置归属重构（spec §3）分给三个持有者——行、默认模型与重试在 `models.json`，工具簇在
 * `tools.json`，队列模式在 `sessions.json`；UI 簇（外观、目录视图）已迁往
 * 客户端自己的存储（ADR-0029）——这个类型只剩**形状**：设置面板的 wire 面（ADR-0012/0019）不因
 * 搬家而改口。而一个会话自己的选择
 * 住在它 `.json` 快照的设置半（`Session.settings`），两者在每次读取时组合成 `Settings`
 * （编排层的 `resolveSettings`，`agent.ts`；ADR-0040），组合是派生值，这一侧从不被任何袋持有。
 */
export interface GlobalSettings {
	/**
	 * 新会话打开在哪一行：`name`，或会话记录记录的 `<name>/<model-id>` ref。
	 *
	 * 两种写法都接受，因为设置面板写第一种，修复脚本写第二种。undefined 不是「没有模型」：装配会
	 * 回落到 `DEFAULT_MODEL_NAME`（`packages/domain/src/agent/model/model-manager.ts`，ADR-0054），只有连那一行都没有的机器才打开
	 * 在第一行上。
	 */
	model?: string;
	/**
	 * 新会话默认的思考档位；缺席即「跟随内置」——会话从未选择时请求不带档位。
	 *
	 * （ADR-0044：新会话默认的模型、档位与模式指针都归会话簇，`sessions.json` 是它们唯一的家。）
	 */
	thinkingLevel?: string;
	/** 新会话默认指向的模式：`modes` 表里的一个名字；缺席即内置「默认」。 */
	mode?: string;
	/**
	 * 窗口是否已经种下内置的默认模型行。
	 *
	 * 没有导入任何模型时，客户端会种一行起始行（`packages/web/src/default-model.ts`），用户可以删掉
	 * 它。这个标记让删除成为终局：没有它，下次启动看到空列表又会把行种回来。它是设置而不是浏览器
	 * 自己的存储，因为桌面外壳每次启动都换新端口，而 `localStorage` 按 origin 隔离——这个标记恰恰会
	 * 被它为之存在的重启忘掉。
	 *
	 * 缺失表示「从未种过」，这也是旧设置文件和从未启动过窗口的机器的状态。
	 */
	defaultModelSeeded?: boolean;
	/**
	 * 从未选择过的会话打开时的工具集，也是会话级面板重置到的全局默认。undefined 表示注册表的全集，
	 * 即如今的会话打开时的样子——所以旧设置文件无需迁移，也无需自己的字段。
	 */
	tools?: string[];
	/**
	 * 用户的模式，整体存放，按选择器列出的顺序。缺失表示没有：内置默认模式从不存储，所以旧文件
	 * 已经是一份合法的 modes 文件（ADR-0004）。
	 */
	modes?: ModeSettings[];
	/** 运行前必须在 UI 里获得批准的工具，按工具名为键。 */
	approval: Record<string, boolean>;
	/** 一个取走点注入多少条 steer 消息。 */
	steeringMode: QueueMode;
	/** 一个取走点注入多少条 followUp 消息。 */
	followUpMode: QueueMode;
	/** 如何处理一次瞬时的供应商失败。 */
	retry: RetrySettings;
	/** `bash` 工具允许一条命令运行多久。 */
	bash: BashSettings;
}

/**
 * 设置的部分变更，形状与浏览器发来的 config 补丁一致（wire 契约，spec §7）。
 *
 * 设置归属重构（ADR-0028）后它从退场的 `setting-manager.ts` 迁来——形状一字未动：`Agent.applySettings`
 * 按字段名把它路由到拥有该字段的持有者，每簇独立原子落盘。
 */
export interface SettingsPatch {
	model?: string;
	/** 新会话默认的思考档位（ADR-0044）；省略的键保持现行值。 */
	thinkingLevel?: string;
	/** 新会话默认指向的模式（ADR-0044）：`modes` 表里的一个名字或内置「默认」；省略的键保持现行值。 */
	mode?: string;
	/** 窗口的「已种下内置默认」标记；见 {@link GlobalSettings.defaultModelSeeded}。 */
	defaultModelSeeded?: boolean;
	/** 全局默认活跃工具集。整份列表，如同会话上的工具集。 */
	tools?: string[];
	/**
	 * 用户的模式，像 `tools` 一样整份发送（ADR-0004）：面板编辑的是一份列表，这里改名的模式与那里
	 * 删除的模式必须同落，要么都不落。
	 */
	modes?: ModeSettings[];
	/** 变动过的审批条目，按工具名为键；省略的键保持现行值。 */
	approval?: Record<string, boolean>;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
	retry?: Partial<RetrySettings>;
	/** `bash` 工具允许一条命令运行多久。部分字段，让一个超时可以单独挪动。 */
	bash?: Partial<BashSettings>;
}

/** 设置面板读与写的东西。 */
export interface GlobalSettingsSnapshot {
	/** 全局默认活跃工具集；缺失表示本构建认识的所有工具。 */
	tools?: string[];
	/**
	 * 用户的模式，整体存放，按选择器列出的顺序；缺失表示没有定义过。
	 *
	 * 内置默认模式有意不在其中：它是实时读取的全局默认（ADR-0004），客户端用 `tools` 与 `approval`
	 * 拼出它，而不是期望有一行。
	 */
	modes?: ModeSettings[];
	approval: Record<string, boolean>;
	/** `bash` 工具允许一条命令运行多久。 */
	bash: BashSettings;
	model?: string;
	/** 新会话默认的思考档位（ADR-0044）；缺失表示「未设置」。 */
	thinkingLevel?: string;
	/** 新会话默认指向的模式（ADR-0044）；缺失表示内置「默认」。 */
	mode?: string;
	/** 窗口是否已种下内置默认行；见 `Settings.defaultModelSeeded`。 */
	defaultModelSeeded?: boolean;
}

/**
 * 不带消息地对会话所持之物做的变更：模式指针与两个队列模式。
 *
 * 模型与思考档位有意缺席。两者都在输入框里选择、都随属于它们的消息抵达（ModelSelection），
 * 因为记录一个没有请求真正用过它的选择，等于在会话记录里放一条从未生效的决定。
 */
export type ConfigPatch = {
	/**
	 * 会话要指向的模式：settings `modes` 表里的一个名字；`null` 即指回内置「默认」（指针缺席）。
	 * 省略的键保持现行值。指向不存在的预设会被拒绝——说出来，而不是按默认悄悄跑。
	 */
	mode?: string | null;
	steeringMode?: QueueMode;
	followUpMode?: QueueMode;
};

/**
 * 窗口设置提供审批开关的工具，按提供的顺序。
 *
 * 审批映射本身以工具名为键，不绑定这份列表：设置文件或会话快照可以点名任何工具，报告哪些工具被
 * 闸的读取者遍历的是映射而不是它。这份列表只是窗口的默认 offerings——本构建出厂的配置，不是
 * 映射能装什么的限制。
 */
export const APPROVAL_TOOLS: readonly string[] = ["read", "write", "edit", "glob", "grep", "bash"];

export const DEFAULT_GLOBAL_SETTINGS: GlobalSettings = {
	approval: { read: false, write: true, edit: true, glob: false, grep: false, bash: true },
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	retry: { enabled: true, maxRetries: 3, baseDelayMs: 2_000, maxAgentDelayMs: 60_000 },
	bash: { ...DEFAULT_BASH_SETTINGS },
};

/**
 * 工具名列表，字段缺失或不是数组时为 undefined。
 *
 * 文件是手编的，所以不是非空字符串的条目被丢弃而不是拒绝——一行坏数据不该连累整个字段。空列表
 * 会被*保留*：缺失的字段表示「全部工具」（旧文件的行为），而显式空列表是一个选择——「什么都不
 * 活跃」——把一个选择悄悄改写成它的反面，是设置读取者唯一不可做的事。
 *
 * 工具簇与模式表共用。
 */
export function stringListOrUndefined(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

// 工具簇的类型（`BashSettings` / `ModeSettings`）随簇住在 tool/manager.ts（设置归属重构 §5）；
// 这里只转发类型名，让 wire 网关与既有 import 路径继续经本模块拿到它们。
export type { BashSettings, ModeSettings } from "./tool/manager.ts";
