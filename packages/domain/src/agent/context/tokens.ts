// 上下文的纯测量（ADR-0100）：token 估算、图片占位与「这次请求占了多少」。它们是 context 包里最底层的
// 叶子——决策半（compaction）与检查点的组成半（checkpoint）都读它，所以依赖是
// compaction → checkpoint → tokens，没有环（ADR-0051 的「整份请求用同一把尺子」仍是这些数字的含义）。
import type { Model } from "../model-wire.ts";
import type { AssistantMessage, Message, Usage } from "../types.ts";

/**
 * 一张图在这个估算尺子上的字符数（4800 字符 ≈ 1.2k token）。
 *
 * 图片没有可数的文本，但它在窗口里确实占位：按固定占位计，与 infra 估算里的同名常量同一量级。
 * 忽略它会让塞满图的会话永远估成零、压缩永不触发。
 */
const ESTIMATED_IMAGE_CHARS = 4800;

/**
 * 非 ASCII 字符在这把尺子上的权重：一个字符记一个 token。
 *
 * provider 对 CJK 一般是每字符 0.6–1.5 token；`/4` 把一个汉字算成 0.25，是 2.5–4 倍的低估。按一字符
 * 一 token 记是刻意保守的一侧——触发宁可偏早，溢出不可恢复（ADR-0099 决定 6）。
 */
const NON_ASCII_CHAR_WEIGHT = 4;

/**
 * 一段文本在这把尺子上的字符数：ASCII 一个字符记一个，其余每个记 {@link NON_ASCII_CHAR_WEIGHT} 个。
 */
function textCharacters(text: string): number {
	let characters = text.length;
	for (let index = 0; index < text.length; index += 1) {
		if (text.charCodeAt(index) > 0x7f) characters += NON_ASCII_CHAR_WEIGHT - 1;
	}
	return characters;
}

/**
 * 粗略 token 估算：ASCII 约四个字符一个 token，非 ASCII 一个字符一个 token。
 *
 * 有锚时这条线不用它——{@link estimateContextTokens} 拿 provider 上次报的 usage 当底，这把尺子只量
 * 锚之后新增的那一小段。没有锚时（首个请求、压缩之后、改写过账本的某一步之后）它独自兜底，所以它对
 * 中文是刻意悲观的。
 */
export function estimateTokens(messages: readonly Message[]): number {
	let characters = 0;
	for (const message of messages) characters += messageCharacters(message);
	return Math.ceil(characters / 4);
}

/**
 * 一段文本的粗略估算，与 {@link estimateTokens} 同一把尺子。
 *
 * 请求里有两处不是消息：开头的 system prompt 和工具声明。它们和消息一起占窗口，量它们必须用同一把
 * 尺子，否则触发线会把两笔账记成两种单位。
 */
export function estimateTextTokens(text: string): number {
	return Math.ceil(textCharacters(text) / 4);
}

/**
 * 一次请求此刻装了多少 token：provider 上次报的占用量 + 它之后新增消息的估算。
 *
 * provider 的 usage 是唯一一个量过整份请求的数字——system prompt、工具声明、项目指示都在里面。所以
 * 有锚时**不再**另加 `overheadTokens`：那是没有锚时对同一批东西的估算，两笔不能同时记。
 *
 * 锚只描述它发出那一刻的视图：压缩检查点比它替换掉的消息新，旧响应于是不再冒充锚；换过模型或 api
 * 也失效；错误与中止的响应没有可用读数。任何一条不成立就退回全量估算，并把非消息开销加回去。
 */
export function estimateContextTokens(messages: readonly Message[], overheadTokens: number, model: Model): number {
	const anchor = lastMeasuredAnchor(messages, model);
	if (anchor === undefined) return estimateTokens(messages) + overheadTokens;
	return anchor.tokens + estimateTokens(messages.slice(anchor.index + 1));
}

/**
 * 最近一条能当锚的 assistant 响应：它报的 usage 描述得了当前这条前缀。
 *
 * 四个条件缺一不可：成功响应（错误与中止的 usage 不是一次完整请求的量）、同一次请求的模型（`api`
 * 与 `model.id`——换过模型就不是同一把 token 尺子）、usage 非零（占位响应报零）、它之前没有比它更新
 * 的消息（{@link prefixTimestamp}——压缩检查点的戳比被它替换的消息新，这一条让检查点之前的旧响应
 * 不再冒充锚）。
 */
function lastMeasuredAnchor(messages: readonly Message[], model: Model): { index: number; tokens: number } | undefined {
	let prefixTimestamp = Number.NEGATIVE_INFINITY;
	let anchor: { index: number; tokens: number } | undefined;
	for (let index = 0; index < messages.length; index += 1) {
		const message = messages[index]!;
		if (message.role === "assistant") {
			const assistantMessage: AssistantMessage = message;
			const tokens = usageContextTokens(assistantMessage.usage);
			const usable =
				tokens > 0 &&
				assistantMessage.stopReason !== "error" &&
				assistantMessage.stopReason !== "aborted" &&
				assistantMessage.api === model.api &&
				assistantMessage.model === model.id &&
				assistantMessage.timestamp >= prefixTimestamp;
			if (usable) anchor = { index, tokens };
		}
		prefixTimestamp = Math.max(prefixTimestamp, message.timestamp);
	}
	return anchor;
}

/** 一条响应把自己占掉的窗口报了多少：输入三段加上它自己的输出。 */
function usageContextTokens(usage: Usage): number {
	return usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
}

function messageCharacters(message: Message): number {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return textCharacters(content);
	if (!Array.isArray(content)) return 0;

	let total = 0;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const typed = block as { type?: unknown; text?: unknown; thinking?: unknown; arguments?: unknown };
		if (typed.type === "image") {
			total += ESTIMATED_IMAGE_CHARS;
			continue;
		}
		if (typeof typed.text === "string") total += textCharacters(typed.text);
		if (typeof typed.thinking === "string") total += textCharacters(typed.thinking);
		if (typed.arguments !== undefined) total += textCharacters(JSON.stringify(typed.arguments));
	}
	return total;
}
