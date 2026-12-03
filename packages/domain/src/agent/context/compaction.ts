// 压缩的决策半（2026-11-22 自 session 包拆回 context 包，ADR-0037；ADR-0031 曾把它并进 session）：
// 触发计算、候选选择、token 估算与摘要产出。编排半（触发序列、记账、发事件）在 ContextManager
// （manager.ts——构造检查点行、经 `prepare` 的回调交回编排层落账）与 Agent 的事件出口；施加半（记录
// 施加到视图上长什么样）住 session/ledger.ts（ADR-0106）。检查点标签 `compactionSummaryOf` 住根
// types.ts 共享内核（session、context 两处消费）。
import {
	compactionSummaryOf,
	contentText,
	nestedInstructionOf,
	requestMessagesOf,
	type AssistantMessage,
	type Message,
	type RequestPrefix,
	type Usage,
} from "../types.ts";
import type { ModelPort } from "../model-port.ts";
// 摘要请求与引擎请求同形（ADR-0100：压缩请求复用本请求前缀）：`Context` 与 `Model` 随词汇半归根
// 共享内核；工具以表里的实例随请求旅行，wire 自己读声明字段。不再有摘要专用的 system 消息：system
// 就是骨架里那条。
import { type Context, type Model } from "../model-wire.ts";
// 检查点的组成半（ADR-0100 的纯函数，ADR-0037 的阶梯把它接进生产路径）：四块拼装、跨压缩续传与
// 预算都在那边，本文件只递值并执行「没变小就不写」的闸门（decisions §3）。纯测量住 `tokens.ts`，
// 检查点预算住本文件（它读触发线），所以依赖是 compaction → checkpoint → tokens，没有环。
import { buildCheckpoint } from "./checkpoint.ts";
import { estimateTextTokens, estimateTokens } from "./tokens.ts";

/**
 * 一次压缩的产物，随时可用 `ContextManager.recordCompaction` 写入。
 *
 * 包内类型（公开面收敛，spec：模型端口与 context 包收敛）：只有 manager 与本文件的 `compact`
 * 消费它，不再出门面。
 */
export interface CompactionResult {
	/** 最终检查点正文：模型摘要 + 各块（逐字的用户原话、技能与文件），界面与模型看到同一份。 */
	summary: string;
	firstKeptEntryId: string;
	tokensBefore: number;
	/** 摘要现在代表多少条消息。 */
	summarized: number;
	usage?: Usage;
}

/** 决定一次压缩会摘要什么——`prepareCompaction` 的答案，只在本文件与摘要 prompt 的折算里旅行。 */
interface CompactionPreparation {
	firstKeptEntryId: string;
	/** 被摘要替换的消息，按顺序。 */
	messagesToSummarize: Message[];
	tokensBefore: number;
	/** 上一次压缩写的摘要，当本次是在其上精修而不是从头再来。 */
	previousSummary?: string;
}

/**
 * 计算触发条件时从模型窗口扣回的 token 数。
 *
 * 触发条件比较的是**整个请求**：消息 + 非消息部分（有锚时已含在 usage 里，没有锚时由调用方量好
 * 递进来）+ 即将生成的那条回答。最后一项对任何输入都不可见，尾部估算也仍有误差（一汉字按一 token
 * 是保守值，英文与代码的 4:1 也可能偏低），所以触发点设在窗口之下这么远处给它们留余量，而不是
 * 贴着窗口。ADR-0099 之后它兜的只剩这两件，中文低估不再是它的职责。
 */
const COMPACTION_RESERVE_TOKENS = 33_000;

/**
 * 这个模型上的 session 在下一次请求之前触发压缩的 prompt 大小：`window − 33k`。
 *
 * 拿不出 33k 的窗口改为放弃自己的一半。否则小窗口模型会算出一个非正的触发点，{@link shouldCompact}
 * 把它读作「永不压缩」——这恰恰是保证触发条件要防止的溢出的唯一答案。
 */
export function compactionThresholdFor(contextWindow: number): number {
	if (!(contextWindow > 0)) return 0;
	const reserve = contextWindow > COMPACTION_RESERVE_TOKENS ? COMPACTION_RESERVE_TOKENS : Math.floor(contextWindow / 2);
	return contextWindow - reserve;
}

/** 检查点四块合计预算的地板上界与上限（token，ADR-0100）。 */
const CHECKPOINT_BUDGET_FLOOR_TOKENS = 2_000;
const CHECKPOINT_BUDGET_CEILING_TOKENS = 20_000;

/**
 * 一个模型窗口上四块合计的预算：触发线的十分之一，夹在「地板」与 20k 之间（ADR-0100）。
 *
 * 地板本身随触发线缩放（`min(2_000, 触发线 / 4)`）：4k 窗口的触发线只有 2_048，固定 2k 地板几乎
 * 必然让检查点过不了「没变小就不写」的闸门。预算里包含模型写的摘要正文——它不截（截了就是撒谎），
 * 所以摘要越长，留给三块降级的余地越小。
 */
export function checkpointBudgetFor(contextWindow: number): number {
	const threshold = compactionThresholdFor(contextWindow);
	const floor = Math.min(CHECKPOINT_BUDGET_FLOOR_TOKENS, Math.floor(threshold / 4));
	const tenth = Math.floor(threshold * 0.1);
	return Math.max(floor, Math.min(CHECKPOINT_BUDGET_CEILING_TOKENS, tenth));
}

/**
 * 整个请求大到下一次调用有溢出窗口的风险时为 true。
 *
 * 收的是量好的整个请求 token 数：{@link estimateContextTokens} 有锚时已经含了非消息那一段，没有
 * 锚时调用方把 `overheadTokens` 加上再递进来。阈值归决策半（ADR-0051），量法归上一行（ADR-0099）。
 */
export function shouldCompact(contextTokens: number, threshold: number): boolean {
	if (threshold <= 0) return false;
	return contextTokens > threshold;
}

/**
 * 决定一次压缩会摘要什么，不调用模型。
 *
 * 已结束的轮次被折叠成一份检查点：摘要由模型写，用户原话、已加载技能与最近读过的文件由纯函数逐字
 * 装进四块（ADR-0100）；只有进行中的 turn——最新的 turn 起点及其之后的一切——以消息形式存活，因为那
 * 才是下一次请求真正关于的内容。遍历从最新的压缩之后开始，它的摘要已经代表之前的一切。
 */
export function prepareCompaction(messages: readonly Message[]): CompactionPreparation | undefined {
	const last = messages[messages.length - 1];
	// 压缩已经是 context 里最新的东西；它之后没有可以折入的。
	if (last !== undefined && compactionSummaryOf(last) !== undefined) return undefined;

	// 窗口的第一个元素是 system prompt（ADR-0108），所以「对话的开头」在它之后；上一份检查点也住在
	// 那里，是 system 之后的第一条。
	const systemPrefix = messages[0]?.role === "system" ? 1 : 0;
	const conversationStart = messages[systemPrefix];
	const boundaryStart =
		conversationStart !== undefined && compactionSummaryOf(conversationStart) !== undefined
			? systemPrefix + 1
			: systemPrefix;
	const previousSummary =
		boundaryStart === systemPrefix + 1 ? compactionSummaryOf(conversationStart!) : undefined;

	const cutIndex = findCutPoint(messages, boundaryStart);
	const firstKeptId = cutIndex === undefined ? undefined : messages[cutIndex]?.id;
	if (!firstKeptId) return undefined;

	const messagesToSummarize = messages.slice(boundaryStart, cutIndex).filter((message) => message.role !== "system");
	if (messagesToSummarize.length === 0) return undefined;

	return {
		firstKeptEntryId: firstKeptId,
		messagesToSummarize,
		tokensBefore: estimateTokens(messages),
		...(previousSummary === undefined ? {} : { previousSummary }),
	};
}

/**
 * 保留的 turn 开始处的消息下标，没有值得压缩的东西时为 undefined。
 *
 * 它是最新的 turn 起点，从最新消息往回走找到：只有 turn 起点是候选，因为在别处切可能把 assistant
 * 消息和回答它的 tool result 拆开——provider 会拒绝 call 缺失的 tool result。落在边界上的切点意味
 * 着之前的一切已经是摘要，与「不压缩」是同一个答案。
 */
function findCutPoint(messages: readonly Message[], startIndex: number): number | undefined {
	for (let index = messages.length - 1; index > startIndex; index--) {
		const message = messages[index]!;
		// 检查点按形状是 user turn，按说话者不是——靠标签而不是靠 role 识别它。
		if (compactionSummaryOf(message) !== undefined) continue;
		// 懒加载的项目指示同一处境（ADR-0101）：按形状是 user turn，按说话者不是，而且它没有自己的
		// 消息行（行地址归 `SessionLedgerView.loadedInstructions`）。拿它当切点就取不到「第一条保留
		// 消息的行地址」，整次压缩只能静默放弃；它属于触发它的那一个 turn，跟着那个 turn 走。
		if (nestedInstructionOf(message)) continue;
		if (message.role === "user") return index;
	}
	return undefined;
}

/**
 * 压缩会话记录：摘要一切已结束的内容，报告要保留的 turn。
 *
 * 摘要由 session 正在用的同一个模型生成，所以代价是一次请求——但它不再另起一只请求（ADR-0100）：把这一
 * 轮本来要发的那只请求原样发出，只在末尾追加一条「把上面总结成检查点」的 user 指令。骨架（system
 * 消息与项目指示）与工具实例由调用方按整轮冻结的值作为一只 `RequestPrefix` 递进来，消息就是本请求的
 * 视图（去掉 system），所以前缀与普通请求逐字节相同、prompt 缓存照旧命中。模型值（配置行 + 档位）与
 * 取消点由编排层解析成值递入，请求经注入的模型端口（`ModelPort`：`request` 返回事件流，摘要在这里
 * 收干）。预算、失败判别与「不写记录」的纪律逐字节不变；`cacheRetention` 不再传——省略即实现的缺省
 * （`"short"`），与引擎请求一致。校验通过之后摘要正文装进检查点（ADR-0100 的四块 + 续传），并对
 * 「没变小」设闸门：估算不小于压缩前就抛错，由编排层收成 `compaction_failed`。这里什么都不写：调用方
 * 把结果交给 `ContextManager.prepare` 的阶梯，由阶梯构造检查点行、经回调交回编排层落进账本
 * （ADR-0106），这让盘上的账本成为所发生之事的唯一记录。
 */
export async function compact(
	prefix: RequestPrefix,
	messages: readonly Message[],
	model: Model,
	signal: AbortSignal | undefined,
	modelPort: ModelPort,
): Promise<CompactionResult | undefined> {
	const preparation = prepareCompaction(messages);
	if (!preparation) return undefined;

	// 端口收模型纯记录：一次请求的配置就是模型本身（`createModel` 的纪律，ADR-0071）——编排层
	// 递入的是运行冻结的那只，密钥、端点、窗口与档位已随它旅行，这里不再从配置行现造。
	const summaryModel = model;
	const context: Context = {
		// 与引擎的装配同形：前缀（窗口首条的 system 消息与项目指示）在前，账本投影出的消息在后，
		// 指令是最后一条 user 消息。`requestMessagesOf` 只去掉前缀已经携带的那条开头 system，对话中段
		// 的 system 消息原样保留、由 wire 按模型兼容性处理（ADR-0108）。
		messages: [...requestMessagesOf(prefix.messages, messages), instructionMessage(preparation)],
		// 本次运行声明过的工具定义，原样交给端口（与引擎同形）：模型只看到 name / description /
		// parameters，两条请求的字节相同（ADR-0100、ADR-0108）。
		toolDefinitions: [...prefix.toolDefinitions],
	};
	const response = await modelPort
		.request(summaryModel, context, {
			// 行的密钥，在这里说出而不是只由模型携带：这是唯一不经引擎的一次调用——压缩摘要
			// 直接对着端口发——密钥由这里的摘要调用方从模型行抄进 options。
			apiKey: summaryModel.apiKey,
			maxTokens: summarizationMaxTokens(model.maxTokens),
			// `cacheRetention` 不再显式传（ADR-0100）：省略即实现的缺省 `"short"`，与引擎请求完全一致；
			// 传 `"none"` 会让前缀相同也不读缓存。
			...(signal === undefined ? {} : { signal }),
		})
		.result();

	const failure = summarizationFailure(response);
	if (failure) throw new Error(failure);
	if (response.content.some((block) => block.type === "toolCall")) {
		throw new Error("Summarization attempted to call a tool");
	}

	// 空摘要比不压缩更糟：context 会丢掉它所代表的历史、换回一个空，所以 run 留在它已有的会话记录
	// 上。
	const summary = contentText(response.content);
	if (summary.trim().length === 0) throw new Error("Summarization returned an empty summary");

	// 检查点 = 模型摘要 + 三块保留项（ADR-0100 的纯函数）。来源只扫被摘要段（decisions §4）；上一份
	// 检查点的技能/文件条目由纯函数按标签续传，旧检查点没有标签时读作「没有块」（天然兼容）。
	const checkpoint = buildCheckpoint({
		summary,
		messages: preparation.messagesToSummarize,
		...(preparation.previousSummary === undefined ? {} : { previous: preparation.previousSummary }),
		budgetTokens: checkpointBudgetFor(model.contextWindow),
	});

	// 「没变小就不写」（decisions §3）：检查点加保留段的估算不小于压缩前的估算时，这次压缩是白做
	// 的。抛错交 `ContextManager.prepare` 收成 `compaction_failed`，账本一个 entry 都不写——部分
	// 写入比不写更糟。保留段从 `firstKeptEntryId` 那一条起。
	const keptIndex = messages.findIndex((message) => message.id === preparation.firstKeptEntryId);
	const keptTokens = estimateTokens(keptIndex < 0 ? [] : messages.slice(keptIndex));
	const checkpointTokens = estimateTextTokens(checkpoint);
	if (checkpointTokens + keptTokens >= preparation.tokensBefore) {
		throw new Error(
			`Summarization failed: the checkpoint plus the kept messages estimate ${checkpointTokens + keptTokens} tokens, no smaller than the ${preparation.tokensBefore} tokens before compaction`,
		);
	}

	return {
		summary: checkpoint,
		firstKeptEntryId: preparation.firstKeptEntryId,
		tokensBefore: preparation.tokensBefore,
		summarized: preparation.messagesToSummarize.length,
		usage: response.usage,
	};
}

/**
 * 摘要的预算。
 *
 * pi 为一次响应保留 16384 token，摘要分得其中 80%；模型自己的上限更小时以它为准，因为超过它的
 * 请求会被直接拒绝。
 */
const SUMMARIZATION_RESERVE_TOKENS = 16_384;

function summarizationMaxTokens(modelMaxTokens: number): number {
	const budget = Math.floor(0.8 * SUMMARIZATION_RESERVE_TOKENS);
	return modelMaxTokens > 0 ? Math.min(budget, modelMaxTokens) : budget;
}

/**
 * 不能作为检查点信任的响应。
 *
 * `length` 和 `error` 同等重要：文字是不完整的，被截断的摘要无声地丢失它声称代表的历史。abort 是
 * 同一问题的另一面——文字只是 run 结束前流出来的部分——所以同样在这里拒绝而不是写下来。
 */
function summarizationFailure(assistantMessage: AssistantMessage): string | undefined {
	if (assistantMessage.stopReason === "error") return `Summarization failed: ${assistantMessage.errorMessage || "Unknown error"}`;
	if (assistantMessage.stopReason === "length") return "Summarization failed: generation hit the token cap and the summary is incomplete";
	if (assistantMessage.stopReason === "aborted") return "Summarization aborted";
	return undefined;
}

/**
 * 末尾那条摘要指令：请求的最后一条 user 消息（ADR-0100：指令从 system 位置挪到这里）。
 *
 * 边界说明是必须的：保留段永远从最后一条 user 消息开始（`findCutPoint` 的定义），所以那条消息是
 * 正在进行的请求，不能被回答、也不能被总结。上一份检查点就在消息数组开头（不是嵌进提示词的
 * `<previous-summary>`），所以 update 变体说的是「上面开头那份检查点是你以前写的」。
 */
function instructionMessage(compactionPreparation: CompactionPreparation): Message {
	const text = compactionPreparation.previousSummary === undefined ? SUMMARIZATION_PROMPT : UPDATE_SUMMARIZATION_PROMPT;
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

// 两段指令文本出文件（spec：模型端口与 context 包收敛——逐字节不变的 pin，经根门面以「smoke 测试
// 缝」的身份转出，canned 假端口对同一常量来源断言请求字节；不是子包公开面）。名字保留，形态从
// 「system prompt + 序列化对话」改成末尾指令：结构化输出格式不变，边界与续传口径写进正文。
export const SUMMARIZATION_PROMPT = `The messages above are the conversation to summarize. The user request immediately before this instruction is the request in progress — do not answer it or summarize it. Create a structured context checkpoint summary that another LLM will use to continue the work.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

export const UPDATE_SUMMARIZATION_PROMPT = `The checkpoint summary near the start of the conversation above is one you wrote earlier; the rest is new work to fold into it. Refine that checkpoint — build on it instead of starting over. The user request immediately before this instruction is the request in progress — do not answer it or summarize it.

Update the existing structured summary with new information. RULES:
- PRESERVE all existing information from the previous summary
- ADD new progress, decisions, and context from the new messages
- UPDATE "Progress" section: move items from "In Progress" to "Done" when completed
- UPDATE "Next Steps" based on what was accomplished
- PRESERVE exact file paths, function names, and error messages
- If something is no longer relevant, you may remove it

Use this EXACT format:

## Goal
[Preserve existing goals, add new ones if the task expanded]

## Constraints & Preferences
- [Preserve existing, add new ones discovered]

## Progress
### Done
- [x] [Include previously done items AND newly completed items]

### In Progress
- [ ] [Current work - update based on progress]

### Blocked
- [Current blockers - remove if resolved]

## Key Decisions
- **[Decision]**: [Brief rationale] (preserve all previous, add new)

## Next Steps
1. [Update based on current state]

## Critical Context
- [Preserve important context, add new if needed]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;
