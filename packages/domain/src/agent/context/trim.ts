// 截短的决策半（2026-11-22 自 session 包拆回 context 包，ADR-0037；ADR-0031 曾把它并进 session）：
// 哪些调用合格被截短。施加半（记录施加到视图上长什么样）随账本下沉 infra——记录动词返回重投影后
// 的视图（落盘会话经 AgentRepository，不落盘会话的唯一内存镜像住 ContextManager）；政策常量
// （`ARG_TRIM_TOOLS` / `ARG_TRIM_THRESHOLD_CHARS`）住根 types.ts 共享内核（§2.3），两个半都从它取。
import { ARG_TRIM_THRESHOLD_CHARS, ARG_TRIM_TOOLS, type Message } from "../types.ts";

/**
 * 记录的 tool call 参数会被截短的那些调用的行 id。
 *
 * 一个 call 只有在它的 result 已在分支上时才合格：还在等 result 的 call 的参数属于进行中的 turn，
 * 在 turn 中途截短它们会让模型看到一条它不记得发过的 call。result 已记录意味着 turn 已结束，参数
 * 不再是任何人的工作集。
 *
 * 答案是行 id 而不是重写后的消息，因为截短是被记录的，不是在这里应用的：调用方写记录，施加半
 * （infra 的投影）截短它指名的内容，与清空的做法相同。更早的记录指名过的消息从视图回来时已经是
 * 短的，所以不再是候选，第二遍无事可做。
 */
export function trimmableMessageIds(
	messages: readonly Message[],
	messageIds: readonly (string | null)[],
): string[] {
	const answered = new Set<string>();
	for (const message of messages) {
		if (message.role === "toolResult") answered.add(message.toolCallId);
	}

	const candidates: string[] = [];
	for (let index = 0; index < messages.length; index++) {
		const id = messageIds[index];
		if (id === null || id === undefined) continue;
		if (hasTrimmableArgs(messages[index]!, answered)) candidates.push(id);
	}
	return candidates;
}

/** 一条 assistant 消息是否持有已被回答的可截短 call。 */
function hasTrimmableArgs(message: Message, answered: ReadonlySet<string>): boolean {
	if (message.role !== "assistant") return false;
	return message.content.some((block) => {
		if (block.type !== "toolCall" || !ARG_TRIM_TOOLS.has(block.name)) return false;
		if (!answered.has(block.id)) return false;
		const args = block.arguments;
		if (typeof args !== "object" || args === null || Array.isArray(args)) return false;
		return Object.values(args).some((value) => typeof value === "string" && value.length > ARG_TRIM_THRESHOLD_CHARS);
	});
}
