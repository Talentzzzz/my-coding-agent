// 共享内核（分层重构 §2.3、ADR-0033，范围随 ADR-0043 收窄）：被多个子包消费、没有单一属主的定义
// 独占性地住在这里——消息与 tool result 的词汇、`Tool` 与 `ToolRunContext`、模型事实族，以及无自然
// 属主的政策常量（`ARG_TRIM_TOOLS` 一族、压缩检查点标签 `COMPACTION_SUMMARY_*`）。单主子包的类型
// 住该包自己的 types.ts（ADR-0043）：会话行/分支族在 session、hooks 契约在 hooks、diff 报告在
// tool、重试策略在 llm——编排层与上层从属主导入。子包只准 import 本模块、node 内建与外部依赖
// （守卫 R2），互不 import；根允许保留对子包的 type-only 边（`AssistantMessageEvent` / `Context` /
// `Model` 自 llm、`BashSettings` / `ModeSettings` 自 tool、`ContextManager` 自 context、
// `BranchGraph` 自 session、hooks 契约自 hooks、`RetrySettings` 自 llm）。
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
import type { HookEvent, HookResult, Hooks } from "./hooks/types.ts";
import type { ModelPort } from "./model-port.ts";
import type { AssistantMessageEvent, AnthropicMessagesCompat, ChatTransport, Context } from "./llm/types.ts";
import type { RetrySettings } from "./llm/types.ts";
import type { Model } from "./llm/model.ts";
import type { ModelManager } from "./llm/model-manager.ts";
import type { PendingMessageQueue } from "./queues.ts";
import type { BranchGraph, SessionRow } from "./session/types.ts";
import type { Session } from "./session/types.ts";
import type { SessionManager } from "./session/session-manager.ts";
import type { BashSettings, ModeSettings, ToolManager } from "./tool/manager.ts";
import type { Static, TSchema } from "typebox";

// session 子包要引用在飞的模型类型（`Live.model`、快照的已解析模型）而不得 import llm 子包（R2）——
// 类型经这里转发，定义仍独占在 `llm/model.ts`。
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
	/** prompt 文本。 */
	content: string | TextContent[];
	timestamp: number; // Unix 时间戳，毫秒
}

export interface UserMessage {
	role: "user";
	content: string | (TextContent | ImageContent)[];
	timestamp: number; // Unix 时间戳，毫秒
}

export interface AssistantMessage {
	role: "assistant";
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

/**
 * 一次请求可以为每档 retention 要求的尽力而为的 prompt cache 寿命（秒）。
 * 缺失的档意味着寿命未知；pi 不会预热这样的缓存。
 */
export type ModelPromptCache = Partial<Record<Exclude<CacheRetention, "none">, number>>;

export interface ModelCostRates {
	input: number; // 美元/百万 token
	output: number; // 美元/百万 token
	cacheRead: number; // 美元/百万 token
	cacheWrite: number; // 美元/百万 token
}

export interface ModelCostTier extends ModelCostRates {
	/** 总输入 usage 超过这个 token 数的请求使用本档。 */
	inputTokensAbove: number;
}

export interface ModelCost extends ModelCostRates {
	/** 请求级的定价档。最高的匹配输入阈值适用于整个请求。 */
	tiers?: ModelCostTier[];
}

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
 * config 很少指名的字段——`api`、`input`、`cost` 和下面的其余——带默认值而不是必填，因为对本构建
 * 它们只能意味着一件事，让用户在每一行上输入 `"anthropic-messages"` 是让他们抄写一个常量。什么
 * 都不指名的 config 仍然意味着「一个接受 text、实测开销为零的 Anthropic-Messages 端点」，这正是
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
	cost?: ModelCost;
	inputLimits?: ModelInputLimits;
	headers?: Record<string, string>;
	thinkingLevel?: ThinkingLevel;
	promptCache?: ModelPromptCache;
	samplingParams?: Record<string, unknown>;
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
 */
export interface ModelSelection {
	/** 行的名字——设置面板显示、会话记录记录的身份。 */
	model?: string;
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
 * 工具行动所用的 per-request 值。
 *
 * 工具不绑定目录：它作用于的东西是随调用到达的值，不是实例闭包的东西。{@link workDirAbsPath} 是
 * 相对路径解析的基准、命令启动的地方；`bash` 带着为同一次请求读取的超时。两者都随调用离开，所以
 * 一个实例服务所有 session 和所有目录（ADR-0011）。
 *
 * 它住在 {@link Tool} 旁边，因为它是 `execute` 签名的一部分：签名的类型不设第二个家，
 * 否则构建会有一个 `Tool` 却有两个来源。传输从不读它、从不构造它——它在自己收到的声明上看见
 * `execute`，却永远无法调用它，所以这个参数是它拿不到的。`tool/manager.ts` re-export 这个名字，
 * 所有既有的 import 路径不变。
 */
export interface ToolRunContext {
	/** 相对路径解析的基准目录，命令启动的地方。没有围栏。 */
	workDirAbsPath: string;
	/** `bash` 的超时；调用方未指名时用默认值。 */
	bash?: BashSettings;
}

/**
 * 唯一的工具类型。
 *
 * 传输读取的声明——name、description、parameters 和可选的受限采样配置——与引擎调用的可执行对应物
 * ——label、参数垫片、输出 schema、`execute`、重放策略、执行模式——是同一个形状，所以一次请求和
 * 一次 run 不可能在「工具是什么」上漂移。传输读声明字段、从不调用 `execute`；引擎调用 `execute`、
 * 从不从 wire 读声明。
 */
export interface Tool<TParameters extends TSchema = TSchema, TDetails = unknown> {
	name: string;
	description: string;
	parameters: TParameters;
	constrainedSampling?: false | ConstrainedSamplingConfig;
	/** 供 UI 展示的人类可读标签。 */
	label: string;
	/**
	 * schema 校验之前对原始 tool call 参数的可选兼容垫片。
	 * 必须返回一个匹配 `TParameters` 的对象。
	 */
	prepareArguments?: (args: unknown) => Static<TParameters>;
	/**
	 * 成功 result 中 `structuredContent` 的 JSON Schema。声明了它的工具应当始终设置
	 * `structuredContent`。
	 */
	outputSchema?: TSchema;
	/**
	 * 执行这个 tool call。失败时抛异常，或返回 `isError: true` 的 result；不要只在 `content` 里
	 * 描述失败。
	 *
	 * `run` 刻意必填且在第三位：一旦可选或挪到最后，忘了传它的调用方会无声地在实例构建时所对的
	 * 目录里行动——而实例构建时不对应任何目录。每个调用点都说明自己属于哪次 run。
	 */
	execute: (
		toolCallId: string,
		params: Static<TParameters>,
		run: ToolRunContext,
		signal?: AbortSignal,
		onUpdate?: ToolUpdateCallback<TDetails>,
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
	 */
	isError?: boolean;
	/**
	 * 提示 agent 应在当前工具批次之后停止。
	 * 只有批次中每个已收尾的 tool result 都设为 true 时才会提前终止。
	 */
	terminate?: boolean;
}

/**
 * 工具用来流式发送部分执行更新的回调。
 *
 * 回调的作用域是当前的 `execute()` 调用。工具 promise 落定之后的调用被忽略。
 */
export type ToolUpdateCallback<T = unknown> = (partialResult: ToolResult<T>) => void;

/** 工具结果如何携带内容：按顺序排列的文本与图片块（原 hooks.ts 的派生别名，随共享内核入住）。 */
export type ToolResultContent = ToolResult<unknown>["content"];

// 工具改动的 diff 报告（`DiffLine` / `FileDiff`）住 tool 子包自己的 types.ts（ADR-0043）——
// 定义属主是 tool 的 diff 算法，case/protocol 转发给 web；本模块不再转出，消费者从 tool 包导入。

/** 从消息 content 提取并拼接文本（自 llm/utils/text.ts 收编——context 与 llm 两处消费）。 */
export function contentText(content: string | readonly (TextContent | ImageContent | ThinkingContent | ToolCall)[], separator = "\n"): string {
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join(separator);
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
// （agent-repository.ts）只声明动词，这些形状是动词交出去的东西。会话行/分支族（SessionState /
// BranchGraph / SessionRow 一族与收据、摘要）已迁 session 子包自己的 types.ts
// （ADR-0043）；`SessionLedgerView` 是留守的唯一一个——context 子包也消费它（ContextManager 的
// 进件），R2 不许子包互指，跨子包词汇住根共享内核。

/**
 * 一次 `load` 交给 domain 的全部事实（ADR-0035）：活跃链投影后的消息、与它对齐的行 id 与落账戳、
 * 叶子位置、整份文件的 usage 事实、标题回落与时间戳下限。domain 的袋就是这个形状——记录动词返回
 * 同一份视图，袋的对齐数组整体替换，无镜像、无漂移。
 */
export interface SessionLedgerView {
	/** 活跃链投影后的消息：压缩切口、截短与清空都已应用，就是发给模型的那份。 */
	readonly messages: Message[];
	/** 与 `messages` 对齐的行 id；压缩检查点投影出的消息为 null。 */
	readonly messageIds: (string | null)[];
	/** 与 `messages` 对齐的行落账时间（ms），缓存过期判定用。 */
	readonly stamps: number[];
	/** 对话此刻所在的位置：一个行 id，null 即「第一条之前」。 */
	readonly leafId: string | null;
	/** 整份文件、文件序的 usage 事实：assistant 消息、压缩记录与 usage 行三处来源。 */
	readonly usageRecords: Usage[];
	/** 活跃链第一条「`shortenTitle` 后非空」的 user 消息原文；没有则为 undefined。标题回落。 */
	readonly firstUserText?: string;
	/** 整份文件最大的消息时间戳（ms）：`nextStamp` 的下限，防同一毫秒的 echo 撞戳。 */
	readonly lastStamp: number;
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
 * 一次运行如何恢复上一次运行留下的未答工具调用。
 *
 * 每次运行在第一个请求之前扫描上下文里的悬空调用（没有工具结果消息回答的 `toolCall` 块），因为
 * 携带悬空调用的供应商请求是非法的。每个调用的去向是固定的：{@link RunRecoveryOptions.answers} 里
 * 的答案用它自己关闭调用——grant 重跑该调用、deny 合成其结果——而没有答案点名的调用，在
 * {@link RunRecoveryOptions.enablePendingToolRecovery} 允许时用合成的错误结果关闭。
 */
export interface RunRecoveryOptions {
	/** 审批流记录的答案，按 tool call id 为键。 */
	answers?: Record<string, ToolCallAnswer>;
	/**
	 * 用合成的错误结果关闭没有答案点名的悬空调用，让运行的第一个请求对供应商合法。默认 true。
	 * 关掉它的宿主自己接管这些调用：运行原样发送未答调用，供应商怎么裁决随它。
	 */
	enablePendingToolRecovery?: boolean;
}

/**
 * 正在构建的供应商请求的替换性运行时状态。
 *
 * `prepareRequest` 的答案：下一个请求所用的 context 与 model，从那一刻的账本重建而来，而不是从
 * 上一轮带来。声明的工具数组骑在 context 上（元素是表自己的实例，ADR-0011），执行链对着它按名
 * 解析——「模型被告知什么与它可以运行什么」从同一个对象作答（ADR-0016）。
 */
export interface AgentRequestUpdate {
	/** 下一个供应商请求用的 context。 */
	context?: Context;
	/** 下一个供应商请求用的 model，带着它被要求的思考档位。 */
	model?: Model;
}

/** hooks 运行完毕后一次工具调用的最终结果。 */
export interface ToolCallOutcome {
	toolCall: ToolCall;
	result: ToolResult<unknown>;
	isError: boolean;
}

/**
 * 一次运行为 UI 更新发出的事件。
 *
 * `agent_end` 是一次运行发出的最后一个事件，但在会话为响应它所做的一切——落盘、fanout——落定
 * 之前，运行不算空闲。会话在那之后才空闲。
 */
export type AgentEvent =
	| { type: "agent_start" }
	| { type: "agent_end"; messages: Message[] }
	// 轮次生命周期——一轮是一次 assistant 响应加上随之的工具调用/结果
	| { type: "turn_start" }
	| { type: "turn_end"; message: Message; toolResults: ToolResultMessage[] }
	// 消息生命周期——system、user、assistant、toolResult 消息都会发出
	| { type: "message_start"; message: Message }
	// 只在流式期间为 assistant 消息发出
	| { type: "message_update"; message: Message; assistantMessageEvent: AssistantMessageEvent }
	| { type: "message_end"; message: Message }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: any }
	// 运行中报进度：`partialResult` 是完整快照，`textDelta` 是它相对上一帧的增量（二选一）
	| {
			type: "tool_execution_update";
			toolCallId: string;
			toolName: string;
			args: any;
			/** 完整结果的快照。第一次、以及文本不是单纯往后长的时候带它。 */
			partialResult?: any;
			/**
			 * 只带新到达的字符，追加在窗口上一次显示的那段文本之后。
			 *
			 * 与 `message_update` 的 delta 同一个理由：`bash` 每 150ms 报一次「此刻的全部输出」，
			 * 原样转发会让一次长输出的线上字节随输出长度平方增长（256KB 上限、十几帧就是数倍），
			 * 窗口还得每帧整卡重排。两侧在纯文本 content 上逐字相同——这里由
			 * `appendableTextOf` 判定，它不能差分时回答 undefined，帧就退回完整快照；
			 * `tool_execution_end` 永远带全量 result，任何失配都在那一帧收口。
			 */
			textDelta?: string;
	  }
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; result: any; isError: boolean };

// ============================================================================
// 编排的类型之家（2026-11-22 类型归拢：agent 根八个文件的导出类型随 JSDoc 搬进本节）
//
// 一次运行的生命周期（队列、live 半、事件面、hooks 三动词）与编排层的装配契约（AgentConfig、
// 两个 options 与工厂 options）、投影（快照族）与设置组合。定义原属主文件只留运行期值——
// 构造器、投影函数、hooks 注册表——类型的唯一事实源从这一节起算。
// ============================================================================

/**
 * 一条已被接受但尚未取走的用户消息，以 wire 携带的样子（自 queues.ts 收编）。
 *
 * 队列只活在运行会话的进程里，没有任何持久形态，所以这个轻量视图——按发送原样的文本，和它领到的
 * 时间戳——就是窗口能被告知的全部。它搭快照、`status` 帧与 `queue_update` 事件走，那是队列变更
 * 抵达客户端的三条路。
 */
export interface QueuedPrompt {
	/** 消息文本，按发送者写下的原样。 */
	text: string;
	/** 消息打戳的时间，epoch 毫秒。 */
	timestamp: number;
}

/** agent 流式期间发送的消息对运行做什么（自 queues.ts 收编）。 */
export type PromptBehavior = "steer" | "followUp";

/**
 * 一次进行中的 run：调用方用来停止它的句柄，以及 run 留下的 run 本地句柄（自 agent-state.ts 收编）。
 *
 * abort controller 是各层 abort 的落脚点——session 的、hub 的、进程关停的。promise/resolve 对是
 * 这条 run 的 context 句柄："等待这条 run 落定"由 promise 兑现，而触发 resolve 的正是结束这条 run
 * 的引擎，所以这一对跟着 run 走，不寄存在任何更长寿的地方。
 */
export interface ActiveRun {
	abortController: AbortController;
	/** run 本身以及所有 await 它的 listener 都落定后兑现。 */
	promise: Promise<void>;
	/** 内部用：完成 {@link ActiveRun.promise}，引擎自己留着收尾。 */
	resolve: () => void;
}

/**
 * 本进程已知的一个 session，装在一个袋里：活的那一半（自 agent-state.ts 收编）。
 *
 * 持久的那一半刻意不在这里（ADR-0013）：session 的会话记录是一对文件，每个需要它的操作都
 * 现开现放——run 在开头开一个并持有到结束，命令开一个只持有一个调用的长度。剩下的正是文件回答
 * 不了的——排了什么队、在跑什么、还没落盘的是什么。订阅者也不在这里：分发经构造注入的
 * {@link SessionSubscription} 表住在编排层自己的订阅簿记上（ADR-0047），不在这只袋上。进程重启刻意丢弃全部
 * 状态：会话记录从文件重放，活的那一半本来就是盘上没有的部分。
 */
export interface AgentState {
	/** 这个状态属于哪个 session；即它的 key，随身携带免得调用方重复传。 */
	readonly sessionId: string;
	/** session 活的那一半：进行中的、盘上没有的。 */
	readonly live: Live;
}

/**
 * 一个 session 进行中的、盘上没有的东西（自 agent-state.ts 收编）。
 *
 * 两个队列装的是 run 中途接收、还没被 run 取走的消息——取走的消息在取走点落盘，所以没消费的只存在
 * 这里。`activeRun` 是在飞的 run；`partial` 是它正在写的 assistant 消息，run 中途接上的窗口需要
 * 这些字符；`model` 是 run 的流式来源，run 中途的快照要从 run 回答而不是重新查一遍——run 在飞时
 * 用 Live，空闲时用袋。`retrying` / `retryAttempt` 是重试策略对外的一面；`suspended` 标记 run
 * 停在审批闸门处。
 *
 * 进程重启刻意丢弃全部：排队的消息丢了，订阅者重新挂，session 文件不会丢——这正是丢弃可承受的原因。
 */
export interface Live {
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
export type SessionListener = (snapshot: SessionSnapshot) => void;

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
	| { type: "retry_end"; success: boolean; attempt: number; finalError?: string };

/** session 发布的每个事件都按发生顺序交给它（自 events.ts 收编）。 */
export type SessionEventListener = (event: AgentSessionEvent) => void;

/**
 * 一个会话的一个订阅者：要什么由实现了哪几个可选方法说，不要由某个标志位说（ADR-0047）。
 *
 * 一张按会话的表装下了此前两张表（观看者与分发表）的同一批消费者——窗口要 baseline、事件、
 * 状态与告别，侧栏只要事件与状态，两者同住一个 Set。没有实现的成员就是没有兴趣：没有 `baseline`
 * 就不读盘、不交初始状态。
 *
 * 它是 `Agent` 的公开词汇，因为订阅表住在编排层上（hub 退场后，ADR-0046/0047）：编排层发布事件、
 * 折算行、按 id 分发；「有几条连接、哪条断线了」仍只有传输面知道，它只是把自己的元素挂上来。
 */
export interface SessionSubscription {
	event?(event: AgentSessionEvent): void;
	state?(snapshot: SessionSnapshot): void;
	/** 声明它 = 要初始状态。没有这个方法就不读盘、不交 baseline。 */
	baseline?(snapshot: SessionSnapshot): void;
	/** baseline 的失败半，与 baseline 成对：要初始状态的人必然也要它的失败。 */
	baselineFailed?(error: unknown): void;
	/** 会话被删除 / 进程收摊。 */
	gone?(): void;
	/** 一次运行在会话自己的流上说的那句失败（`publishFailure` 的收件人）。 */
	failure?(message: string): void;
}

/** 这台机器上的列表：无键，所以不是按会话的订阅。 */
export interface GlobalSubscription {
	/** 一行变了：整行与增量同一个形状（`SessionRow`），缺席字段读作「没动」；完整行出现在出生与存储型改名上。 */
	rows?(row: SessionRow): void;
	gone?(sessionId: string): void;
}

/**
 * `subscribe` 交付 baseline 的两口：拿到状态，或者拿到失败。
 *
 * 刻意只有两个成员：订阅方对「baseline 从哪来」没有发言权——活半还是冷半是编排层内部的决策，
 * sink 只收结果。错误归因的措辞（用户可读的帧文案）不归编排层，交的是原始 error 对象。
 */
export interface SubscriptionSink {
	/** baseline，恰好一次：活半同步到达，冷半在盘上重放完成后异步到达。 */
	onBaseline(snapshot: SessionSnapshot): void;
	/** 冷读取失败（含未知会话），恰好一次；活半不存在失败。此后不再有任何交付。 */
	onError(error: unknown): void;
}

// hooks 的形状半（`HookMap` / `HookName` / `HookEvent` / `HookResult` / `Hooks`）住 hooks 子包
// 自己的 types.ts（ADR-0043，机制住 registry.ts、ADR-0041）：编排层与宿主的契约归定义属主，本模块
// 按需 type-only 导入（下面的 AgentConfig 与工具链裁决签名）。

/**
 * 一次运行的起点：打开它的那条消息，或恢复用来关闭悬空调用的答案（自 agent.ts 收编）。
 *
 * 两者是备选、不是可同时设置的字段：被提示的运行除了崩溃留下的之外没有可恢复的，恢复的运行没有
 * 新消息——它的第一个动作就是对上一次运行留下的未答调用做恢复遍。
 */
export type RunStart =
	| { prompt: Message; answers?: undefined }
	| { prompt?: undefined; answers: Record<string, ToolCallAnswer> };

/**
 * 一次运行的全部入参（ADR-0016）：三件每次调用的值，没有依赖面——运行要用的服务全在 `Agent` 自己
 * 身上。运行局部的东西不进这里：模型、abort controller、两个闸门、重试包装的 transport、
 * thinkingLevel 全是运行自己的局部变量（自 agent.ts 收编）。
 */
export interface RunInput {
	/** 这次运行写瞬态的对象：两条队列、在飞运行、partial、重试与挂起位（ADR-0013 的 live 半）。 */
	agentState: AgentState;
	/** 运行袋：开跑时重放一次盘得到的 会话记录，整条运行只带这一只（ADR-0013）。 */
	session: Session;
	/** 运行起点：打开它的那条消息，或恢复用来关闭悬空调用的答案（见 {@link RunStart}）。 */
	start: RunStart;
}

/** 一次请求的工具面：活跃名单与同一派生查表所得的声明数组，一次派生（ADR-0011，自 agent.ts 收编）。 */
export interface ActiveTools {
	/** 本次请求活跃的名字：整条链成员判断的唯一依据。 */
	names: readonly string[];
	/** 同一派生按名字查表的声明数组：元素是表自己的实例（ADR-0011）。 */
	declared: readonly Tool<any>[];
}

/** 执行动词的形状：`ToolManager.execute` 的镜像，`name` 是首参（票 001 §D）。 */
type ToolChainExecute = (
	name: string,
	toolCallId: string,
	params: unknown,
	run: ToolRunContext,
	signal?: AbortSignal,
	onUpdate?: ToolUpdateCallback<any>,
) => Promise<ToolResult<any>>;

/** 工具调用之前的裁决。 */
type ToolChainDecideBefore = (event: HookEvent<"before_tool">) => Promise<HookResult<"before_tool">>;

/** 工具结果上的裁决。 */
type ToolChainDecideAfter = (event: HookEvent<"after_tool">) => Promise<HookResult<"after_tool">>;

/**
 * 一次运行的工具链：两个闸门、解析与执行（自 agent.ts 收编）。批处理机件是文件级的、不持有会话，
 * 所以运行把自己需要的接缝以实参递给它们——与这条链上处处一样以实参抵达，不经过 context。解析只
 * 对着 `declared` 按名查：调用只能落到本请求声明过的工具上（ADR-0011）。
 */
export interface ToolChain {
	/** 运行所在会话的 id：闸门事件点名它。 */
	sessionId: string;
	/** 本次请求声明过的工具：解析所依据的声明数组，元素是表自己的实例。 */
	declared: readonly Tool<any>[];
	/** 运行一次工具调用：`ToolManager.execute` 的动词化。 */
	executeTool: ToolChainExecute;
	/** 工具调用之前的裁决。 */
	decideBeforeTool: ToolChainDecideBefore;
	/** 工具结果上的裁决。 */
	decideAfterTool: ToolChainDecideAfter;
}

/** 会话记录 仍在等的一个工具调用：调用块，与发出它的那条消息（自 agent.ts 收编）。 */
export type DanglingToolCall = {
	toolCall: ToolCall;
	assistantMessage: AssistantMessage;
};

/**
 * 一个编排层所协调的服务，由调用方先行构建（自 agent.ts 收编）。
 *
 * 会话从不加载设置、创建工作目录、读 AGENTS.md 或挑模型：每个方法按 id 点名会话，在需要它的那一
 * 行、从拥有它的服务现取所需——会话记录 来自 session manager 的缓存，live 半来自会话自己的状态，
 * 模型来自账本与实时的行。这正是让这个类无状态的（ADR-0006）：除状态表本身外这里没有任何
 * per-session 字段，所以测试把自己的编排层打开一个会话来驱动它（`openAgent`），拥有服务的宿主把
 * 每份 会话记录 打开到它保有的那一个上。装配的解析规则（`assemble`）与冷读（`readSessionSnapshot`）
 * 住在 agent.ts 尾部同一节——「每个会话由什么形状描述」只写一次，激活半（seed 半）就是
 * {@link Agent.assembleAgentStateBySession}。
 *
 * 这些字段没有一个是会话*状态*。本类协调的服务——账本、各设置簇的持有者（模型目录、UI 视图、
 * 工具表、接缝、prompt builder、传输层）——各自持有自己的纯数据状态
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
	 * 每次分发都经过的接缝：`context`、`before_tool`（审批闸门）、`after_tool`。
	 *
	 * 与工厂安装默认处理器的是同一个实例，因为加处理器的宿主注册在它们之后、精修它们的决定——见
	 * {@link Agent.hooks}。
	 */
	hooks: Hooks;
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
	 * 本会话每个请求走的传输层。
	 *
	 * 模型是发起请求用的东西，传输层是发送它的方式，所以每个模型都用装配它时的那条传输层构造，之后
	 * 每一个都从行重新派生。由工厂解析（`anthropicMessages`，本应用唯一会说的一种）而不是在这里给
	 * 默认值，因为 smoke 会递入脚本化的。
	 */
	chatTransport: ChatTransport;
	/**
	 * 子包调模型的正路（spec：模型端口，Implementation Decision 1）：压缩摘要等需要模型调用的子包
	 * 功能经它收取。由工厂解析（`modelPortOf(chatTransport)`，与传输层同一个缺省推导）而不是在
	 * 这里给默认值；编排层持有它，票 02 起 `ContextManager` 构造时收它。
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
	 * 本会话每个请求走的传输层。
	 *
	 * 真实进程里省略，表示 Anthropic Messages。smoke 传脚本化的传输层，让运行可以在没有供应商密钥
	 * 的情况下被驱动。只有编排层的构造读它——装配从不发送任何东西，这正是它不在
	 * {@link AssembleAgentStateOptions} 里的原因。
	 */
	chatTransport?: ChatTransport;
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
 * {@link Agent.assembleAgentStateBySession} 需要什么：会话记录，仅此而已（自 agent.ts 收编）。
 *
 * 有意比 {@link OpenAgentOptions} 窄。差别是权威性：这扇门属于编排层，所以服务是*它自己的*
 * ——调用方无法递给它第二只 `ModelManager` 或自己的工具表，这正是 `adopt` 曾允许而无人检查的
 * 失配。留在这里的是编排层无法知道的那部分：**哪个** 会话记录（宿主的决定，session manager 的
 * 重放）——会话记录 在 `settings.workDirAbsPath` 上自带工作目录。
 *
 * 模型字段不是宿主控制默认值的把手。面向宿主的动词（`createAndPrompt`、`snapshotOf`）
 * 都不收它：会话的模型是一个设置事实，装配在每次打开时从磁盘现读；出生时的选择由
 * `createAndPrompt` 在装配之前落到会话记录自己的快照上。
 */
export interface AssembleAgentStateOptions {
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
	/** 该编排层发出的每个请求走的传输层。默认 Anthropic Messages。 */
	chatTransport?: ChatTransport;
	/**
	 * 子包调模型的端口（spec：模型端口，Implementation Decision 3）。缺席时缺省
	 * `modelPortOf(chatTransport ?? anthropicMessages)`——与传输层的既有缺省是同一性质的 wart
	 * （`?? anthropicMessages` 的清算另立 spec），本票不单独修。smoke 要注入假端口时递它。
	 */
	modelPort?: ModelPort;
	/** 仅测试的接缝：调用方自己的工具表，取代六个内置工具。 */
	toolManager?: ToolManager;
}

export interface UsageTotals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	/** 最近一次请求的 prompt 的 token 数，供上下文表使用。 */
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
 * 一个 session 的状态，按 wire 携带的形状（ADR-0033 自投影半边收编）。
 *
 * 构造者是 `sessionSnapshot`（`agent.ts` 的快照节，2026-11-22 自原 snapshot.ts 并入），发布与 REST
 * 读取共同经过它，所以一帧与一次冷读不可能各执一词。只有活跃会话能回答的五个字段——`running`、
 * `queued`、`isRetrying`、`retryAttempt`、`pendingApprovals`——是构造输入而不是发现，这正是两种回答
 * 可比的原因。
 */
export interface SessionSnapshot {
	id: string;
	workDirAbsPath: string;
	createTime: number;
	title: string;
	/** 会话所在行的名字。 */
	model: string;
	thinkingLevel: string;
	/** 会话所在的模式名，窗口直接显示的座位；undefined 即内置「默认」（跟随全局默认，或指针悬空）。 */
	mode?: string;
	messages: Message[];
	/**
	 * `messages` 里每条消息背后的 entry id，顺序一致。
	 *
	 * 没有亲眼看着消息写下的会话记录仍需要指名 fork 从哪条 entry 开始，所以会话从自己的 session
	 * manager 填这一栏。压缩摘要没有属于自己的消息条目。
	 */
	messageEntryIds: (string | null)[];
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
	 * 此刻正在写下的 assistant 消息，当本进程正在运行时。
	 *
	 * 只有活跃会话能回答它——存储在消息结束时才得到它——它的存在是为了让运行中途挂上来的窗口不
	 * 必等一句自己从未见过开头的句子：baseline 画这些字符，随后的 delta 接着追加。已落定的
	 * 会话记录与一切冷读都缺失。
	 */
	partial?: Message;
	/** 有在飞的运行——loop 正在跑；活半作答，冷读恒 false（文件只记录已完成的事）。 */
	running: boolean;
	/** 运行中途被接受、尚未被取走的用户消息，按窗口绘制它们的样子。 */
	queued: QueuedPrompt[];
	/** 瞬时供应商失败正在等退避走完时为 true。 */
	isRetrying: boolean;
	/** 在飞的重试是第几次（1 起算），没有待处理的重试时为 0。 */
	retryAttempt: number;
	usage: UsageTotals;
	pendingApprovals: PendingApproval[];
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
	workDirAbsPath: string;
	/** 已解析：`createModel(row, level)` 或 `placeholderModel()`。 */
	model: Model<Api>;
	/** 会话所在的模式座位；undefined 即内置「默认」。 */
	mode?: string;
	/** 已由调用方按其持有的设置判断过；见 `SessionSnapshot`。 */
	running: boolean;
	queued: QueuedPrompt[];
	isRetrying: boolean;
	retryAttempt: number;
	pendingApprovals: PendingApproval[];
	/**
	 * 活 run 此刻正在写的 assistant 消息。
	 *
	 * 冷读者永远没有这个：store 在消息结束时才收到它。这个不对称正是该字段的意义——run 中途接上
	 * 的窗口需要已发送的字符，而只有执行这条 run 的进程才拥有它们。
	 */
	partial?: Message;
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
// session 包与 agent 根都消费的两件路径语义（session-manager 的文件键、袋构造的 workDir 解析），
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

// `RetrySettings` 住 llm 子包自己的 types.ts（ADR-0043）：所有权随模型簇归 `ModelManager`
// （ADR-0028 修正，2026-11-20），`models.json` 的 `retry` 键，持有者自己的规范化器（`retryOr`）
// 住在 model-manager.ts。本模块按需 type-only 导入（下面的 GlobalSettings / SettingsPatch）。

/**
 * 内置默认模式的名字，设置从不存储它。
 *
 * 默认模式*就是*全局默认——默认工具集与默认审批映射，实时读取——所以它没有自己的一行需要与它们
 * 保持同步（ADR-0004）。这个名字是保留名：一个存储模式若占用它，会遮住输入框必须永远能找到的那
 * 个答案。
 */
export const DEFAULT_MODE_NAME = "默认";

/**
 * global 侧设置面板的读模型：`Agent.settings()` 从三个持有者现读、组装出的这份形状。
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
	 * 回落到 `DEFAULT_MODEL_NAME`（`packages/domain/src/agent/llm/model-manager.ts`），只有连那一行都没有的机器才打开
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
