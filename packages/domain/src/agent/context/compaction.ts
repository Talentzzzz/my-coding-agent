// 压缩的决策半（2026-11-22 自 session 包拆回 context 包，ADR-0037；ADR-0031 曾把它并进 session）：
// 触发计算、候选选择、token 估算与摘要产出。编排半（触发序列、记账、发事件）在 ContextManager
// （manager.ts——记账经 AgentRepository 落 entry）与 Agent 的事件出口；施加半（记录施加到视图上
// 长什么样）随账本下沉 infra——记录动词返回重投影后的视图，施加只有一个家。检查点标签
// `compactionSummaryOf` 住根 types.ts 共享内核（infra、context、session 三处消费）。
import {
	compactionSummaryOf,
	contentText,
	pairLateToolResults,
	type AssistantMessage,
	type Message,
	type Tool,
	type Usage,
} from "../types.ts";
import type { ModelPort } from "../model-port.ts";
// 摘要请求与引擎请求同形（票 01：压缩请求复用本请求前缀）：`Context` 与 `Model` 随词汇半归根共享内核，
// 工具在这里削成 wire 会读的声明形状——引擎在把请求交给端口之前做的是同一件事。不再有摘要专用的
// system 消息：system 就是骨架里那条。
import { toToolDeclaration, type Context, type Model } from "../model-wire.ts";
// 检查点的组成半（票 02 的纯函数，票 03 接进生产路径）：四块拼装、跨压缩续传与预算都在那边，
// 本文件只递值并执行「没变小就不写」的闸门（decisions §3）。
import { buildCheckpoint, checkpointBudgetFor } from "./checkpoint.ts";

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
 * 已结束的轮次被折叠成一份检查点：摘要由模型写，用户原话、已加载技能与最近读过的文件由纯函数逐字
 * 装进四块（票 03）；只有进行中的 turn——最新的 turn 起点及其之后的一切——以消息形式存活，因为那
 * 才是下一次请求真正关于的内容。遍历从最新的压缩之后开始，它的摘要已经代表之前的一切。
 */
export function prepareCompaction(messages: readonly Message[]): CompactionPreparation | undefined {
	const last = messages[messages.length - 1];
	// 压缩已经是 context 里最新的东西；它之后没有可以折入的。
	if (last !== undefined && compactionSummaryOf(last) !== undefined) return undefined;

	const boundaryStart = messages.length > 0 && compactionSummaryOf(messages[0]!) !== undefined ? 1 : 0;
	const previousSummary = boundaryStart === 1 ? compactionSummaryOf(messages[0]!) : undefined;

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
		if (message.role === "user") return index;
	}
	return undefined;
}

/**
 * 压缩会话记录：摘要一切已结束的内容，报告要保留的 turn。
 *
 * 摘要由 session 正在用的同一个模型生成，所以代价是一次请求——但它不再另起一只请求（票 01）：把这一
 * 轮本来要发的那只请求原样发出，只在末尾追加一条「把上面总结成检查点」的 user 指令。骨架（system
 * 消息与项目指示）与工具声明由调用方按整轮冻结的值递进来，消息就是本请求的视图（去掉 system），
 * 所以前缀与普通请求逐字节相同、prompt 缓存照旧命中。模型值（配置行 + 档位）与取消点由编排层解析
 * 成值递入，请求经注入的模型端口（`ModelPort`：`request` 返回事件流，摘要在这里收干）。预算、失败
 * 判别与「不写记录」的纪律逐字节不变；`cacheRetention` 不再传——省略即实现的缺省（`"short"`），
 * 与引擎请求一致。校验通过之后摘要正文装进检查点（票 02 的四块 + 续传，票 03），并对「没变小」
 * 设闸门：估算不小于压缩前就抛错，由编排层收成 `compaction_failed`。这里什么都不写：调用方把结果
 * 交给 `ContextManager.recordCompaction`，这让盘上的账本成为所发生之事的唯一记录，袋的对齐数组由
 * 记录动词返回的视图整体替换（ADR-0035）。
 */
export async function compact(
	messages: readonly Message[],
	header: readonly Message[],
	tools: readonly Tool<any>[],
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
		// 与引擎的装配同形：骨架在前，账本投影出的消息在后（去掉 system——它已经由骨架带着，且
		// 开头的 system 消息是唯一的那一条），指令是最后一条 user 消息。
		messages: [
			...header,
			...pairLateToolResults(messages.filter((message) => message.role !== "system")),
			instructionMessage(preparation),
		],
		// 本次运行声明过的工具数组，声明化之后与原请求逐字节可比（引擎在交给端口之前做同一件事）。
		tools: tools.map((tool) => toToolDeclaration(tool)),
	};
	const response = await modelPort
		.request(summaryModel, context, {
			// 行的密钥，在这里说出而不是只由模型携带：这是唯一不经引擎的一次调用——压缩摘要
			// 直接对着端口发——密钥由这里的摘要调用方从模型行抄进 options。
			apiKey: summaryModel.apiKey,
			maxTokens: summarizationMaxTokens(model.maxTokens),
			// `cacheRetention` 不再显式传（票 01）：省略即实现的缺省 `"short"`，与引擎请求完全一致；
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

	// 检查点 = 模型摘要 + 三块保留项（票 02 的纯函数）。来源只扫被摘要段（decisions §4）；上一份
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
 * 末尾那条摘要指令：请求的最后一条 user 消息（票 01：指令从 system 位置挪到这里）。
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
export const SUMMARIZATION_PROMPT = `The messages above are the conversation to summarize. The last user message above is the request in progress — do not answer it or summarize it. Create a structured context checkpoint summary that another LLM will use to continue the work.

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

export const UPDATE_SUMMARIZATION_PROMPT = `The checkpoint summary near the start of the conversation above is one you wrote earlier; the rest is new work to fold into it. Refine that checkpoint — build on it instead of starting over. The last user message above is the request in progress — do not answer it or summarize it.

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
