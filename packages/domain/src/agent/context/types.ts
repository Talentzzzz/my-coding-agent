// context 子包的公开形状（2026-11-22 自 session 包拆出，ADR-0037）：一次请求前处理的输入与产物，
// 以及服务的构造端口。压缩算法的内部形状（`CompactionResult`、折叠的准备）住 compaction.ts 包内
// ——公开面收敛后（spec：模型端口与 context 包收敛）类型不再单独出门面，事件消费方认
// `ContextOutcome` 的字段名就够；三个 fact 类型随之内联，字段名不变。`Context` 不在这里——它是
// 传输机械，住 llm（§2.3）；消息词汇与 `SessionLedgerView` 住根 types.ts 共享内核，本包从那里取。
// 端口类型 `AgentRepository` 住根归一文件（ADR-0036）、`ModelPort` 住根 model-port.ts（spec：模型
// 端口），子包不自带仓储（ADR-0034）。
import type { Message, ModelConfig, SessionLedgerView, ThinkingLevel, ToolResultContent } from "../types.ts";
import type { AgentRepository } from "../agent-repository.ts";
import type { ModelPort } from "../model-port.ts";

// ----------------------------------------------------------------------------
// 服务（ContextManager）的输入与产物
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
 * 一次请求前处理的输入。
 *
 * 视图而非袋：context 包不认识 `Session` 类型（R2），只认识端口交出的会话视图；`absJsonl` 缺席即
 * 不落盘的会话——它没有 entry 可写，施加由 context 自己完成（全仓唯一的内存镜像，ADR-0037）。
 *
 * 模型与取消点重新收值（对 ADR-0050 字面的显式反转——当年移出 `Model` 与 `signal` 的理由是「回调
 * 闭包拿着」，Summarize 接缝退场后值必须旅行；0050 的「只收值」精神保留）：收配置行与档位，不收
 * `ChatTransport`（该接口已随端口统一消亡，票 01）。「摘要用哪个模型」照旧由编排层从会话现行
 * `resolvedSettings` 解析成值递入，端口不解析设置（ADR-0013 纪律不变）。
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
	/** 摘要请求用的模型配置行（`models.json` 的一行），编排层现解析的那一份。 */
	model: ModelConfig;
	/** 摘要请求被要求的思考强度；缺席即「不要思考」（与 `off` 是同一个请求，ADR-0013 的档位纪律）。 */
	thinkingLevel?: ThinkingLevel;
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
