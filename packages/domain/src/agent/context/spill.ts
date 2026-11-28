import { join } from "node:path";
// 内容词汇住根 types.ts 共享内核（分层重构 §2.3）。
// 归档的落盘走注入的 AgentRepository（ADR-0036，`writeIfAbsent` 那一半——只写，实例由编排层持有、
// 经参数表递入），本文件不触碰 node:fs。
//
// 2026-11-22 自 session 包搬入 context（ADR-0037）：它不在 `prepareRequest` 的阶梯上，而是在
// **工具执行完之后、写进账本之前**——写边界问 `ContextManager.spillIfOversized` 一次：结果超过
// 门槛就把全文归档、账本只留头尾视图。与请求前的阶梯回答同一个问题（「这一条结果该占多少
// 上下文」），只是时机在结果诞生的那一刻；两处判定同住 `ContextManager`（2026-11-23，ADR-0049），
// 本文件只剩纯机械：门槛、路径推导、头尾折视图——没有状态、不碰端口、不碰 node:fs。
import type { ToolResultContent } from "../types.ts";
import type { AgentRepository } from "../agent-repository.ts";

/**
 * 完整正文离开 context、移入文件的 tool result 大小门槛。
 *
 * 行为良好的工具会自己限流输出（`tools/truncate.ts`，60,000 字符）并尽可能分页，所以超过这条线的
 * result 是一个没被限流的工具的产物。约 20k token：这个大小的一条 result 已占 context window 的
 * 可观份额，比任何单个答案应得的多。刻意高于每个工具自身的预算，所以已被工具限流的 result 永远
 * 碰不到这里。
 */
export const SPILL_RESULT_CHARS = 80_000;

/** 被归档的 result 模型仍能看到的头尾各多少。 */
export const SPILL_KEEP_CHARS = 2_000;

/**
 * 被归档的 result 存放的位置，在工作目录之下：`.my-agent/tool-results/<session id>/`。
 *
 * 目录是 session 自己的项目，所以归档挨着 result 所谈论的文件，离开这个项目的 session 会把归档留在
 * 一个人会去找它的地方。路径的任何部分都不是边界：result 归档在那里只是因为那是对它有用的地方。
 */
const SPILL_DIR_PARTS = [".my-agent", "tool-results"] as const;

/** 一个文件名段，session id、工具名或 call id 都破坏不了它。 */
function safeSegment(value: string): string {
	return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** 一条 result 的完整正文该写入的文件，按 session 和 call 命名，视图因此可以日后重建。 */
export function spillPathFor(
	cwd: string,
	sessionId: string,
	toolName: string,
	toolCallId: string,
): { absPath: string; relPath: string } {
	const segments = [...SPILL_DIR_PARTS, safeSegment(sessionId), `${safeSegment(toolCallId)}-${safeSegment(toolName)}.txt`];
	return {
		absPath: join(cwd, ...segments),
		relPath: segments.join("/"),
	};
}

/** result 的各 text block 的文字，按顺序拼接。图片和其他 block 不在其中。 */
export function spillText(toolResultContent: ToolResultContent): string {
	return toolResultContent
		.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

/** 这条 result 的文字总量若超过门槛，返回它的全文；否则 `undefined`（不过大）。 */
export function oversizedText(toolResultContent: ToolResultContent): string | undefined {
	let total = 0;
	for (const block of toolResultContent) {
		if (block.type !== "text") continue;
		total += block.text.length;
	}
	if (total <= SPILL_RESULT_CHARS) return undefined;
	return spillText(toolResultContent);
}

/**
 * 模型为一条已归档 result 读到的内容：头尾夹着一条指名文件的通知。
 *
 * 非 text 的东西——图片 block——在通知之后原样通过。text 短到头尾会重叠时整体保留：归档里已经
 * 存着它，为了省字符而让视图重复相同文字是荒谬的。
 */
export function spillView(toolResultContent: ToolResultContent, text: string, relPath: string, keepChars: number): ToolResultContent {
	const notice =
		`\n\n[... the full output was saved to ${relPath}; ` +
		`use the read tool on that file if you need the rest ...]\n\n`;
	if (text.length <= keepChars * 2) {
		return [{ type: "text", text: `${text}${notice}` }, ...toolResultContent.filter((block) => block.type !== "text")];
	}
	const head = text.slice(0, keepChars);
	const tail = text.slice(text.length - keepChars);
	const omitted = `\n\n[... ${text.length - head.length - tail.length} characters omitted — the full output was saved to ${relPath}; ` +
		`use the read tool on that file if you need the rest ...]\n\n`;
	return [{ type: "text", text: `${head}${omitted}${tail}` }, ...toolResultContent.filter((block) => block.type !== "text")];
}

/**
 * 把一个工具结果整体归档，并以 `after_tool` 处理器返回的内容作答。
 *
 * 这是**写侧决定**在 hook 里的显式入口：hook 已经决定要约束这一条结果，所以它不问门槛、直接归档。
 * 写边界上那次自动判定不在这里——它是 {@link ContextManager.spillIfOversized}，两者共用本文件的
 * 路径推导与折视图。
 *
 * 这条接缝现在承载的写侧规则是：**改写即定稿**——账本保存的正是处理器返回的内容，所以要约束一个
 * 结果，全文必须先去别处。这里就是那个别处，一次调用完成：它把结果的文本整体写在工作目录之下
 * （`.my-agent/tool-results/`，与写边界自己兜底相同的路径推导），并以点名该文件的头尾视图作答，
 * 需要其余部分的模型自己去读回来。文件写不下的结果原样返回，而不是「截断+一个不存在的路径」
 * ——写边界仍会约束它。
 *
 * `cwd` 由处理器自己提供：hook 事件只点名会话，归档到哪个目录是处理器闭包里的事。
 * 归档端口由编排层递入（构造注入，实例归它持有）。
 *
 * ```ts
 * hooks.on("after_tool", (event) => archiveToolResult(event, cwd, agentRepository));
 * ```
 */
export function archiveToolResult(
	event: { sessionId: string; toolCallId: string; toolName: string; content: ToolResultContent },
	cwd: string,
	agentRepository: AgentRepository,
): { content: ToolResultContent } {
	const text = spillText(event.content);
	const { absPath, relPath } = spillPathFor(cwd, event.sessionId, event.toolName, event.toolCallId);
	if (!agentRepository.writeIfAbsent(absPath, text)) return { content: event.content };
	return { content: spillView(event.content, text, relPath, SPILL_KEEP_CHARS) };
}
