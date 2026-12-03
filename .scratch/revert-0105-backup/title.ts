// 标题的派生与截短（2026-11 的 session 包先例，2026-12-01 自 session-manager.ts 拆出）：投影
// （`ledger.ts` 的 firstUserText）与活袋（`SessionManager.appendMessage`）回答同一个问题，规则只
// 留这一份。压缩检查点按形状是 user turn、按说话者不是；懒加载的项目指示同理（ADR-0101）。
import { compactionSummaryOf, nestedInstructionOf, type Message } from "../types.ts";

/**
 * 会话的名字：第一条带文本的 user 消息，为选择器截短。
 *
 * 从会话记录派生而不是存储，所以它跟随仍在被写入的 session，且首条消息变化时不需要迁移。
 */
export function deriveTitle(messages: readonly Message[]): string {
	for (const message of messages) {
		if (message.role !== "user") continue;
		// 压缩检查点按形状是 user turn，按说话者不是；context 从一个检查点开始的恢复 session，不能被
		// 它保留的摘要命名。
		if (compactionSummaryOf(message) !== undefined) continue;
		// 懒加载的项目指示同样按形状是 user turn、按说话者不是（ADR-0101）：应用注入的上下文不配
		// 命名一场对话。
		if (nestedInstructionOf(message)) continue;
		const text = shortenTitle(textOf(message.content));
		if (text.length > 0) return text;
	}
	return "新会话";
}

/**
 * 截短标题的唯一规则：先折叠空白，再在 72 字符处切断。
 *
 * 共享而不是写两遍，因为调用方对*哪一*字符串被截短回答着不同的问题——活 session 走视图，扫描走
 * 文件，重命名端点截用户的输入——标题在这些世界之间跳来跳去的行，正是这个共享要阻止的闪烁。导出
 * 是因为存储重命名的端点是 controller 的，规则必须是 store 的，不是调用方的副本。
 */
export function shortenTitle(text: string): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return collapsed.length > 72 ? `${collapsed.slice(0, 69)}...` : collapsed;
}

/** 消息正文的纯文本：字符串原样，块数组取各 text 块、空格相连。 */
export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text") {
				return String((block as { text?: unknown }).text ?? "");
			}
			return "";
		})
		.join(" ");
}
