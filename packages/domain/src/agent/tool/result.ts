// 工具结果的投影：没有工具跑过时的那条结果、定稿结果到账本消息的投影，以及 update 帧可安全
// 差分出的文本。引擎与工具服务合成都用它，所以失败只有一种形状（ADR-0089 随批执行一起搬来）。
import type { JsonValue, ToolCall, ToolResult, ToolResultMessage } from "../types.ts";

/**
 * 引擎与工具服务合成的错误结果：没有工具跑过，也没有工具作者可对话。
 *
 * `isError` 恒置位——失败只此一个来源，出口的事件与消息都从 result 上派生它。
 */
export function createErrorToolResult(message: string): ToolResult<unknown> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
		isError: true,
	};
}

/** 一次失败的文案：错误对象有 message 就用它，别的一律字符串化。 */
export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 一条 `tool_execution_update` 里能安全差分出去的文本，不能差分时返回 `undefined`。
 *
 * 纯文本 content 上这里的拼接与窗口的 `contentToText` 逐字相同（空块按空串算），所以调用方可以
 * 只发后缀、让窗口追加在它已有的输出后面。掺进推理、图片或工具调用块之后就不再是了——窗口那边
 * 会插标记（`[思考]`、`[图片]`）——那些帧的回答必须是「不知道」，退回完整快照。
 *
 * 与 `messageDeltaOf` 是同一条契约的两半：能增量就别重发，判断不了就全量。
 */
export function appendableTextOf(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	let text = "";
	for (const block of content) {
		if (typeof block !== "object" || block === null) return undefined;
		const typed = block as { type?: unknown; text?: unknown };
		if (typed.type !== "text") return undefined;
		text += String(typed.text ?? "");
	}
	return text;
}

/**
 * 把一次定稿的调用投影成账本消息。与 `tool_execution_end` 同源、不同投影：事件带整份 `result`
 * （窗口要看工具自己的产出），消息只留喂给模型的几样——所以这里有意丢掉 `structuredContent`，并把
 * 工具自己无类型的 `details` 收窄成账本要求的 JSON。
 *
 * 时间戳在这一刻盖下，也就是消息诞生的一刻；它在账本里的位置由追加顺序决定，不读它。
 */
export function createToolResultMessage(toolCall: ToolCall, result: ToolResult<unknown>): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		// 无类型工具可以返回没有 content 的结果；规范化，让 null 从不进入会话历史或供应商载荷。
		content: result.content ?? [],
		// 工具的 details 是账本逐字存储的任意 JSON，所以本文件做的唯一收窄在这里：会话记录 的消息
		// 形状说 `JsonValue`，而工具自己的 `details` 有意无类型。
		details: result.details as JsonValue | undefined,
		usage: result.usage,
		isError: result.isError === true,
		timestamp: Date.now(),
	};
}
