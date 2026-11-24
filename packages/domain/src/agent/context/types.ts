// context 子包的公开形状（2026-11-22 自 session 包拆出，ADR-0037）：压缩算法的四件类型、一次
// 请求前处理的输入与产物，以及服务的构造端口。`Context` 不在这里——它是传输机械，住 llm（§2.3）；
// 消息词汇与 `SessionLedgerView` 住根 types.ts 共享内核，本包从那里取。端口类型 `AgentRepository`
// 住根归一文件（ADR-0036），子包不自带仓储（ADR-0034）。
import type { AssistantMessage, Message, SessionLedgerView, ToolResultContent, Usage } from "../types.ts";
import type { AgentRepository } from "../agent-repository.ts";

// ----------------------------------------------------------------------------
// 压缩算法（决策半）的形状
// ----------------------------------------------------------------------------

/** 一次压缩的产物，随时可用 `ContextManager.recordCompaction` 写入。 */
export interface CompactionResult {
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** 摘要现在代表多少条消息。 */
	summarized: number;
	usage?: Usage;
}

export interface CompactionPreparation {
	firstKeptEntryId: string;
	/** 被摘要替换的消息，按顺序。 */
	messagesToSummarize: Message[];
	tokensBefore: number;
	/** 上一次压缩写的摘要，当本次是在其上精修而不是从头再来。 */
	previousSummary?: string;
}

/** context 包知道怎么完成的一次补全；压缩提供 prompt，不管管道。取消是回调自己的事——它闭包里
 * 拿着运行的那条 signal。 */
export interface SummarizeRequest {
	systemPrompt: string;
	prompt: string;
	maxTokens: number;
}

/** 压缩的摘要回调：由编排层提供模型与传输，算法半只递出 prompt。 */
export type Summarize = (request: SummarizeRequest) => Promise<AssistantMessage>;

// ----------------------------------------------------------------------------
// 服务（ContextManager）的输入与产物
// ----------------------------------------------------------------------------

/** {@link ContextManager} 的构造端口：记账经 domain 唯一的存储端口（ADR-0036）。 */
export interface ContextManagerOptions {
	agentRepository: AgentRepository;
}

/**
 * 一次请求前处理的输入。
 *
 * 视图而非袋：context 包不认识 `Session` 类型（R2），只认识端口交出的会话视图；`absJsonl` 缺席即
 * 不落盘的会话——它没有 entry 可写，施加由 context 自己完成（全仓唯一的内存镜像，ADR-0037）。
 */
export interface ContextRequest {
	view: SessionLedgerView;
	/** 落盘会话的 `.jsonl` 绝对路径；缺席即纯内存会话。 */
	absJsonl?: string;
	/** 本模型的窗口：决定触发线（`window − 33k`）。 */
	contextWindow: number;
	/**
	 * 消息之外那部分请求的估算：system prompt 与工具声明。
	 *
	 * 触发线量的是整个请求——provider 三者一起计费——而消息只是其中一段。调用方在把这两处拼好之后
	 * 量一次递进来；`0` 只给不装配请求的调用方（演练阶梯的 `Agent.maybeCompact`）。
	 */
	overheadTokens: number;
	/** 本模型一次响应的 token 上限：摘要的预算以它为顶。 */
	maxTokens: number;
	/** 判定缓存是否过期的时间点（ms）。 */
	now: number;
	summarize: Summarize;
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
	workDirAbsPath: string;
	/** 归档目录按会话分开，所以它是路径的一部分。 */
	sessionId: string;
	/** 文件名的一部分：读回来时知道这是谁产出的。 */
	toolName: string;
	/** 文件名的一部分：一次调用一份归档，重复落账不会重写。 */
	toolCallId: string;
	/** 即将写进账本的正文；判定与折视图都只看它。 */
	content: ToolResultContent;
}

/** 截短一步发生了什么，字段与 `tool_call_args_trimmed` 事件同形。 */
export interface TrimmedFact {
	trimmed: number;
	tokensBefore: number;
	contextTokens: number;
}

/** 清空一步发生了什么，字段与 `tool_results_cleared` 事件同形。 */
export interface ClearedFact {
	cleared: number;
	tokensBefore: number;
	contextTokens: number;
}

/** 折叠一步发生了什么，字段与 `compaction` 事件同形。 */
export interface CompactionFact {
	summary: string;
	firstKeptEntryId: string;
	summarized: number;
	tokensBefore: number;
	contextTokens: number;
}

/**
 * 一次请求前处理的产物。
 *
 * `view` 只在有一步真的改了东西时出现——调用方用它整体替换袋（`SessionManager.adoptView`）；缺席
 * 意味着原视图就是答案，没有任何记录被写下。三个 `fact` 是发事件的原料，context 包自己不碰事件
 * 契约（那归编排层，ADR-0016）。`failure` 是摘要失败的报告（不抛）：压缩是一项优化，为它失败一轮
 * 会把清晰的上下文溢出错误换成请求路径内部的一次崩溃。
 */
export interface ContextOutcome {
	/** 要发送的消息：没有一步改变东西时是请求原样的那些。 */
	messages: Message[];
	view?: SessionLedgerView;
	trimmed?: TrimmedFact;
	cleared?: ClearedFact;
	compaction?: CompactionFact;
	failure?: string;
}
