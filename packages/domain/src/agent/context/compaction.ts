// 压缩的决策半（2026-11-22 自 session 包拆回 context 包，ADR-0037；ADR-0031 曾把它并进 session）：
// 触发计算、候选选择、token 估算与摘要产出。编排半（触发序列、记账、发事件）在 ContextManager
// （manager.ts——记账经 AgentRepository 落 entry）与 Agent 的事件出口；施加半（记录施加到视图上
// 长什么样）随账本下沉 infra——记录动词返回重投影后的视图，施加只有一个家。检查点标签
// `compactionSummaryOf` 住根 types.ts 共享内核（infra、context、session 三处消费）。
import { compactionSummaryOf, contentText, type AssistantMessage, type Message, type Usage } from "../types.ts";
import type { ModelPort } from "../model-port.ts";
// 摘要调用的新形状（票 01：端口统一——`complete` 的一次性契约消亡，收干事件流降为消费方自己的
// 用法）：`Model` 纯记录、`Context` 与 system 消息构造器随词汇半归根共享内核（R2 清单收它）。
import { createSystemMessage, type Context, type Model } from "../model-wire.ts";

/**
 * 一次压缩的产物，随时可用 `ContextManager.recordCompaction` 写入。
 *
 * 包内类型（公开面收敛，spec：模型端口与 context 包收敛）：只有 manager 与本文件的 `compact`
 * 消费它，不再出门面。
 */
export interface CompactionResult {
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
 * 一张图在这个估算尺子上的字符数（4800 字符 ≈ 1.2k token）。
 *
 * 图片没有可数的文本，但它在窗口里确实占位：按固定占位计，与 infra 估算里的同名常量同一量级。
 * 忽略它会让塞满图的会话永远估成零、压缩永不触发。
 */
const ESTIMATED_IMAGE_CHARS = 4800;

/**
 * 粗略 token 估算：约四个字符一个 token。
 *
 * provider 在每次响应后报告精确 usage，但我们在请求之前就需要一个数字来决定是否压缩，对那个用途
 * 来说，一个刻意悲观的近似就够了。
 */
export function estimateTokens(messages: readonly Message[]): number {
	let characters = 0;
	for (const message of messages) characters += messageCharacters(message);
	return Math.ceil(characters / 4);
}

/**
 * 一段文本的粗略估算，与 {@link estimateTokens} 同一把尺子（四个字符一个 token）。
 *
 * 请求里有两处不是消息：开头的 system prompt 和工具声明。它们和消息一起占窗口，量它们必须用同一
 * 个除数，否则触发线会把两笔账记成两种单位。
 */
export function estimateTextTokens(text: string): number {
	return Math.ceil(text.length / 4);
}

/**
 * 计算触发条件时从模型窗口扣回的 token 数。
 *
 * 触发条件比较的是**整个请求**：消息 + 调用方量好的非消息部分（system prompt 与工具声明，见
 * {@link shouldCompact} 的 `overheadTokens`）+ 即将生成的那条回答。最后一项对任何输入都不可见，
 * 所以触发点设在窗口之下这么远处给回复与估算误差留余量，而不是贴着窗口——四个字符一个 token 对
 * 中文这类「一字符约一 token」的文本是低估，这份余量同时兜着它。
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

/**
 * 整个请求大到下一次调用有溢出窗口的风险时为 true。
 *
 * `overheadTokens` 是消息之外那部分的估算：开头的 system prompt 与工具声明。provider 把它们和消息
 * 一起计费，所以触发线不能只量对话。缺省 0 是「只量消息」——不装配请求的调用方（演练阶梯的 smoke
 * 走 `scripts/agent-internals.ts` 的 `maybeCompact`）走的就是那条路。
 */
export function shouldCompact(messages: readonly Message[], threshold: number, overheadTokens = 0): boolean {
	if (threshold <= 0) return false;
	return estimateTokens(messages) + overheadTokens > threshold;
}

/**
 * 决定一次压缩会摘要什么，不调用模型。
 *
 * 没有任何东西被原样保留：每个已结束的 turn 都被折叠，只有进行中的 turn——最新的 turn 起点及其
 * 之后的一切——以消息形式存活，因为那才是下一次请求真正关于的内容。遍历从最新的压缩之后开始，
 * 它的摘要已经代表之前的一切。
 */
export function prepareCompaction(
	messages: readonly Message[],
	messageIds: readonly (string | null)[],
): CompactionPreparation | undefined {
	const last = messages[messages.length - 1];
	// 压缩已经是 context 里最新的东西；它之后没有可以折入的。
	if (last !== undefined && compactionSummaryOf(last) !== undefined) return undefined;

	const boundaryStart = messages.length > 0 && compactionSummaryOf(messages[0]!) !== undefined ? 1 : 0;
	const previousSummary = boundaryStart === 1 ? compactionSummaryOf(messages[0]!) : undefined;

	const cutIndex = findCutPoint(messages, boundaryStart);
	const firstKeptId = cutIndex === undefined ? undefined : messageIds[cutIndex];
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
		if (message.role === "user") return index;
	}
	return undefined;
}

/**
 * 压缩会话记录：摘要一切已结束的内容，报告要保留的 turn。
 *
 * 摘要由 session 正在用的同一个模型生成，所以代价是一次请求。模型值（配置行 + 档位）与取消点由
 * 编排层解析成值递入，请求经注入的模型端口（`ModelPort`，票 01：端口统一——`request` 返回事件流，
 * 摘要在这里收干；原 `complete` 的一次性契约随端口统一消亡）；请求面——messages 的构造、system
 * 消息、`cacheRetention: "none"`、预算——与原 `modelPortOf.complete` 实现内固定的那套逐字节逐分支
 * 一致，`cacheRetention` 自端口的固定契约降为本调用方的实参。三段 prompt 文本、预算与失败判别
 * 逐字节逐分支不变。这里什么都不写：调用方把结果交给 `ContextManager.recordCompaction`，这让盘上
 * 的账本成为所发生之事的唯一记录，袋的对齐数组由记录动词返回的视图整体替换（ADR-0035）。
 */
export async function compact(
	messages: readonly Message[],
	messageIds: readonly (string | null)[],
	model: Model,
	signal: AbortSignal | undefined,
	modelPort: ModelPort,
): Promise<CompactionResult | undefined> {
	const preparation = prepareCompaction(messages, messageIds);
	if (!preparation) return undefined;

	// 端口收模型纯记录：一次请求的配置就是模型本身（`createModel` 的纪律，ADR-0071）——编排层
	// 递入的是运行冻结的那只，密钥、端点、窗口与档位已随它旅行，这里不再从配置行现造。
	const summaryModel = model;
	const context: Context = {
		messages: [
			{ role: "user", content: [{ type: "text", text: summarizationPrompt(preparation) }], timestamp: Date.now() },
		],
		system: createSystemMessage(SUMMARIZATION_SYSTEM_PROMPT),
		tools: [],
	};
	const response = await modelPort
		.request(summaryModel, context, {
			// 行的密钥，在这里说出而不是只由模型携带：这是唯一不经引擎的一次调用——压缩摘要
			// 直接对着端口发——密钥由这里的摘要调用方从模型行抄进 options。
			apiKey: summaryModel.apiKey,
			maxTokens: summarizationMaxTokens(model.maxTokens),
			// 一次性的补全不会再发第二次，为它付缓存的费用买不到任何东西——由调用方实参说出，
			// 不再固定在实现内（票 01）。
			cacheRetention: "none",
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

	return {
		summary,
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

function summarizationPrompt(compactionPreparation: CompactionPreparation): string {
	const conversation = serializeConversation(compactionPreparation.messagesToSummarize);
	let prompt = `<conversation>\n${conversation}\n</conversation>\n\n`;
	if (compactionPreparation.previousSummary !== undefined) {
		prompt += `<previous-summary>\n${compactionPreparation.previousSummary}\n</previous-summary>\n\n`;
	}
	return prompt + (compactionPreparation.previousSummary === undefined ? SUMMARIZATION_PROMPT : UPDATE_SUMMARIZATION_PROMPT);
}

export const SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

// 三段 prompt 文本与预算常量出文件（spec：模型端口与 context 包收敛——逐字节不变的 pin，经根门面
// 以「smoke 测试缝」的身份转出，canned 假端口对同一常量来源断言请求字节；不是子包公开面）。
export const SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work.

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

export const UPDATE_SUMMARIZATION_PROMPT = `The messages above are NEW conversation messages to incorporate into the existing summary provided in <previous-summary> tags.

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

/** 一条 tool result 在序列化对话中的最大字符数。 */
const TOOL_RESULT_MAX_CHARS = 2_000;

/**
 * 把对话写成文本交给摘要器。
 *
 * 消息刻意是文本而不是活的会话记录：模型必须摘要它被展示的东西，而不是回答它。tool result 被
 * 截短，因为摘要需要的不是它们的完整正文。
 */
function serializeConversation(messages: readonly Message[]): string {
	const parts: string[] = [];

	for (const message of messages) {
		if (message.role === "user") {
			const text = contentText(message.content, "");
			if (text) parts.push(`[User]: ${text}`);
			continue;
		}
		if (message.role === "assistant") {
			const thinking: string[] = [];
			const toolCalls: string[] = [];
			for (const block of message.content) {
				if (block.type === "thinking") thinking.push(block.thinking);
				else if (block.type === "toolCall") {
					const args = Object.entries(block.arguments as Record<string, unknown>)
						.map(([key, value]) => `${key}=${JSON.stringify(value)}`)
						.join(", ");
					toolCalls.push(`${block.name}(${args})`);
				}
			}
			if (thinking.length > 0) parts.push(`[Assistant thinking]: ${thinking.join("\n")}`);
			if (message.content.some((block) => block.type === "text")) parts.push(`[Assistant]: ${contentText(message.content)}`);
			if (toolCalls.length > 0) parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
			continue;
		}
		if (message.role === "toolResult") {
			const text = contentText(message.content, "");
			if (text) parts.push(`[Tool result]: ${truncateForSummary(text, TOOL_RESULT_MAX_CHARS)}`);
		}
	}

	return parts.join("\n\n");
}

function truncateForSummary(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

function messageCharacters(message: Message): number {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;

	let total = 0;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const typed = block as { type?: unknown; text?: unknown; thinking?: unknown; arguments?: unknown };
		if (typed.type === "image") {
			total += ESTIMATED_IMAGE_CHARS;
			continue;
		}
		if (typeof typed.text === "string") total += typed.text.length;
		if (typeof typed.thinking === "string") total += typed.thinking.length;
		if (typed.arguments !== undefined) total += JSON.stringify(typed.arguments).length;
	}
	return total;
}
