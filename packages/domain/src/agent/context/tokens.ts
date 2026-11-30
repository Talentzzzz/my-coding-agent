// 上下文的纯测量（ADR-0100）：token 估算与图片占位。它们是 context 包里最底层的叶子——决策半
// （compaction）与检查点的组成半（checkpoint）都读它，所以依赖是 compaction → checkpoint → tokens，
// 没有环（ADR-0051 的「整份请求用同一把尺子」仍是这些数字的含义）。
import type { Message } from "../types.ts";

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
