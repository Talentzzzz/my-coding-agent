// 上下文管理的服务（2026-11-22 立，ADR-0037）：一次请求之前，把会话视图收进模型窗口的阶梯——触发
// 计算、截短重型参数、清空过期的可重取结果、最后折叠成摘要。每一步都是*被记录的*：落盘会话经
// domain 唯一的存储端口写 entry（`AgentRepository` 的 record 动词，infra 的重投影把施加带回来），
// 不落盘的会话没有 entry 可写，施加由本文件自己完成——这是全仓唯一的内存镜像，与 infra 的施加半
// 回答同一个问题、只服务没有文件的那种会话。
//
// 编排半剩下两件不住这里的事：触发序列的调用者是 `Agent.prepareRequest`，事件契约（`compaction` /
// `tool_results_cleared` / `tool_call_args_trimmed` / `compaction_failed`）由它按本类交回的 fact 发出
// （ADR-0016）。类壳保留、无实例状态（ADR-0006）：构造只收两端口——存储端口与模型端口（spec：模型
// 端口，与 SessionManager 的构造纪律同形），方法收 `(视图, 请求自己的参数)`，拿到的只是局部变量。
import {
	addUsageSummary,
	ARG_KEEP_CHARS,
	ARG_TRIM_MARKER,
	ARG_TRIM_THRESHOLD_CHARS,
	ARG_TRIM_TOOLS,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	clearedToolResultText,
	compactionSummaryOf,
	contentText,
	type Message,
	type SessionLedgerView,
	type ToolResultContent,
	uuidv7,
	type ContextManagerOptions,
	type ContextOutcome,
	type ContextRequest,
	type SpillRequest,
} from "../types.ts";
import type { AgentRepository } from "../agent-repository.ts";
import type { ModelPort } from "../model-port.ts";
import { clearableToolResultIds, isCacheProbablyExpired } from "./clear.ts";
import { compact, compactionThresholdFor, shouldCompact, type CompactionResult } from "./compaction.ts";
import { estimateContextTokens, estimateTokens } from "./tokens.ts";
import { SPILL_KEEP_CHARS, oversizedText, spillPathFor, spillView } from "./spill.ts";
import { trimmableMessageIds } from "./trim.ts";

/**
 * 上下文管理：把视图收进窗口的那条阶梯，以及写边界上那一次「这一条结果要不要归档」的判定。
 *
 * **两个时机，同一个问题**（「这一条/这一次占多少上下文」）：
 *
 * - **请求之前**（`prepare`）——三段阶梯按代价排序，每一步之后重新计量：最便宜的先做，够用就停。
 *   计量优先用 provider 上次报的 usage 当锚（`estimateContextTokens`），只有锚之后新增的那一段
 *   走本地估算；截短 / 清空改写账本之后锚失效，退回全量估算（ADR-0099）。
 *
 *   1. **截短**：`write` / `edit` 携带的正文已经活在它们改过的文件里，丢掉参数不损失任何东西，
 *      也不花一次请求。这一步与缓存无关——视图超过触发线时，下一个请求已经在麻烦之中。
 *   2. **清空**：只在供应商大概已忘记缓存时做（一小时没有调用），因为重写温热 prompt 的中段比
 *      它省下的 token 更贵；可重取的结果是仅次于最便宜的损失。
 *   3. **折叠**：把已结束的轮次摘要成一个检查点，花一次请求，除进行中的那一轮外什么都不逐字保留。
 *
 * - **每条工具结果落账之前**（`spillIfOversized`）——那是阶梯的反方向：结果刚诞生，还不在视图里，
 *   等它下一次把窗口撑大就太晚了。超过门槛的正文整体离开 prompt、移进工作目录下的文件，账本只留
 *   头尾与路径；模型需要其余部分时用它自己的 `read` 取回来。
 *
 * 造不出的摘要让视图原封不动、以 `failure` 报告而不是抛出：压缩是优化，为它失败一轮会把一个
 * 清晰的上下文溢出错误换成请求路径内部的一场莫名崩溃。归档同理——写不出来时以 `undefined` 作答，
 * 调用方回落到写边界的硬截断，而不是在 prompt 里放一条指名了不存在文件的通知。
 */
export class ContextManager {
	/** domain 对存储的唯一端口（ADR-0036）：记录动词的落盘半经它。 */
	private readonly agentRepository: AgentRepository;
	/** domain 对模型的兄弟端口（根 model-port.ts，spec：模型端口）：折叠一步的摘要请求经它。 */
	private readonly modelPort: ModelPort;

	constructor(contextManagerOptions: ContextManagerOptions) {
		this.agentRepository = contextManagerOptions.agentRepository;
		this.modelPort = contextManagerOptions.modelPort;
	}

	/**
	 * 跑一次请求前的阶梯，返回要发送的消息与「发生了什么」。
	 *
	 * 触发与每一步之后的再计量看的是**整个请求**：有锚时是 provider 报的占用量加上锚后的增量，
	 * 没有锚时是消息估算加上 `overheadTokens`（system prompt、工具声明与项目指示）。报告出去的
	 * `tokensBefore` / `contextTokens` 仍是消息自己的估算——那是事件与账本一直以来的含义（尺子见
	 * ADR-0099：ASCII 四字符一 token、非 ASCII 一字符一 token）。
	 *
	 * 返回的 `view` 只在有一步真的写了东西时出现：调用方用它整体替换袋，于是恢复的进程、下一个
	 * 请求、窗口读到的是同一份会话视图，而不是各判各的。
	 */
	async prepare(contextRequest: ContextRequest): Promise<ContextOutcome> {
		const threshold = compactionThresholdFor(contextRequest.model.contextWindow);
		// 触发线量的是整个请求：有锚时锚自己就含了非消息那一段（它量的是上一次真正发出的请求），
		// 没有锚时才由这里加上调用方量好的那份（system prompt、工具声明与项目指示）。
		const overheadTokens = contextRequest.overheadTokens;
		let view = contextRequest.view;
		// 锚只对这一请求的第一次判定有效：截短 / 清空改写了账本内容，而 provider 上次报的数描述的
		// 是改写之前那一版。之后的再计量退回全量估算（ADR-0099）。
		let anchorValid = true;
		const overThreshold = (): boolean =>
			shouldCompact(
				anchorValid
					? estimateContextTokens(view.messages, overheadTokens, contextRequest.model)
					: estimateTokens(view.messages) + overheadTokens,
				threshold,
			);
		if (!overThreshold()) return { messages: view.messages };

		const contextOutcome: ContextOutcome = { messages: view.messages };

		// 1. 截短：最便宜的一步，不发请求、不等时钟。
		const trimmable = trimmableMessageIds(view.messages);
		if (trimmable.length > 0) {
			const tokensBefore = estimateTokens(view.messages);
			view = this.recordTrimmedArgs(view, contextRequest.absJsonl, trimmable, tokensBefore);
			anchorValid = false;
			contextOutcome.view = view;
			contextOutcome.messages = view.messages;
			contextOutcome.trimmed = { trimmed: trimmable.length, tokensBefore, contextTokens: estimateTokens(view.messages) };
			if (!overThreshold()) return contextOutcome;
		}

		// 2. 清空：只在供应商大概已丢弃缓存时值得失效它。
		if (isCacheProbablyExpired(view.messages, view.stamps, contextRequest.now)) {
			const clearable = clearableToolResultIds(view.messages);
			if (clearable.length > 0) {
				const tokensBefore = estimateTokens(view.messages);
				view = this.recordClearedResults(view, contextRequest.absJsonl, clearable, tokensBefore);
				anchorValid = false;
				contextOutcome.view = view;
				contextOutcome.messages = view.messages;
				contextOutcome.cleared = { cleared: clearable.length, tokensBefore, contextTokens: estimateTokens(view.messages) };
				if (!overThreshold()) return contextOutcome;
			}
		}

		// 3. 折叠：与那一轮相同的模型，带着摘要指令——模型值与取消点随请求递进来（ADR-0050 反转后
		// 值旅行），补全走构造收进的模型端口。骨架（system 与工具实例）也随请求递进来：摘要请求原样
		// 复用它，前缀与普通请求逐字节相同（ADR-0100）。
		let result: CompactionResult | undefined;
		try {
			result = await compact(
				contextRequest.prefix,
				view.messages,
				contextRequest.model,
				contextRequest.signal,
				this.modelPort,
			);
		} catch (error) {
			// abort 不是压缩失败：运行正在结束。其余的值得大声说出来，因为下一个请求可能就是溢出的
			// 那一个。
			contextOutcome.failure = error instanceof Error ? error.message : String(error);
			return contextOutcome;
		}
		if (!result) return contextOutcome;

		view = this.recordCompaction(view, contextRequest.absJsonl, result);
		contextOutcome.view = view;
		contextOutcome.messages = view.messages;
		contextOutcome.compaction = {
			summary: result.summary,
			firstKeptEntryId: result.firstKeptEntryId,
			summarized: result.summarized,
			tokensBefore: result.tokensBefore,
			contextTokens: estimateTokens(view.messages),
		};
		return contextOutcome;
	}

	/**
	 * 一条工具结果写进账本之前的判定，返回模型应看到的版本。
	 *
	 * - 不过大：`undefined`——调用方原样落账（写边界仍会做字节级兜底）。
	 * - 过大：全文归档到 `.my-agent/tool-results/<session>/<call>-<tool>.txt`，作答头尾加一条指名
	 *   该文件的说明；归档已存在时不重写，所以重放/重试不会重复写盘。
	 * - 过大但写不出来：也是 `undefined`——调用方回落到硬截断。宁可截断，也不在 prompt 里指一条
	 *   不存在的文件。
	 *
	 * 与 `prepare` 是同一个问题的两个时机：那边在请求前收视图，这边在结果诞生时收单条。调用点是
	 * 编排层的写边界（`Agent.finalizeToolResult`），每条结果一次。
	 */
	spillIfOversized(spillRequest: SpillRequest): ToolResultContent | undefined {
		const text = oversizedText(spillRequest.content);
		if (text === undefined) return undefined;
		const { absPath, relPath } = spillPathFor(
			spillRequest.cwd,
			spillRequest.sessionId,
			spillRequest.toolName,
			spillRequest.toolCallId,
		);
		if (!this.agentRepository.writeIfAbsent(absPath, text)) return undefined;
		return spillView(spillRequest.content, text, relPath, SPILL_KEEP_CHARS);
	}

	/**
	 * 记录 tool call 参数被截短，返回重投影后的视图。
	 *
	 * 落盘会话由端口写 entry、infra 的投影截短它指名的内容；`absJsonl` 缺席的会话在这里施加——
	 * 没有文件可写，这是唯一的内存镜像。私有（公开面收敛）：没有人能绕过阶梯直接改账本视图。
	 */
	private recordTrimmedArgs(
		sessionLedgerView: SessionLedgerView,
		absJsonl: string | undefined,
		trimmedEntryIds: readonly string[],
		tokensBefore: number,
	): SessionLedgerView {
		if (absJsonl !== undefined) {
			return this.agentRepository.recordTrimmedArgs(absJsonl, { ids: trimmedEntryIds, tokensBefore });
		}
		const ids = new Set(trimmedEntryIds);
		const messages = sessionLedgerView.messages.map((message) =>
			message.id !== undefined && ids.has(message.id) ? trimMessageArgs(message) : message,
		);
		return { ...sessionLedgerView, messages, leafId: uuidv7() };
	}

	/**
	 * 记录 tool result 被清空，返回重投影后的视图。
	 *
	 * 与截短一样，记录只有 id 和这次清空值多少——result 之所以可清，正是因为 run 能重新产出
	 * 它们。私有（公开面收敛）：没有人能绕过阶梯直接改账本视图。
	 */
	private recordClearedResults(
		sessionLedgerView: SessionLedgerView,
		absJsonl: string | undefined,
		clearedEntryIds: readonly string[],
		tokensBefore: number,
	): SessionLedgerView {
		if (absJsonl !== undefined) {
			return this.agentRepository.recordClearedResults(absJsonl, { ids: clearedEntryIds, tokensBefore });
		}
		const ids = new Set(clearedEntryIds);
		const messages = sessionLedgerView.messages.map((message) =>
			message.id !== undefined && ids.has(message.id) ? clearMessageResult(message) : message,
		);
		return { ...sessionLedgerView, messages, leafId: uuidv7() };
	}

	/**
	 * 记录一个压缩检查点：`firstKeptEntryId` 之前的一切被 `summary` 替换，返回重投影后的视图。
	 *
	 * 落盘会话写一条 `compaction` entry（摘要正文、切口、tokens 与摘要调用的 usage）；不落盘的
	 * 会话在视图里直接把切口之前折叠成一条带标签的 user 消息——与 infra 的投影同形。私有（公开面
	 * 收敛）：没有人能绕过阶梯直接改账本视图。
	 */
	private recordCompaction(
		sessionLedgerView: SessionLedgerView,
		absJsonl: string | undefined,
		compactionResult: CompactionResult,
	): SessionLedgerView {
		if (absJsonl !== undefined) {
			return this.agentRepository.recordCompaction(absJsonl, {
				summary: compactionResult.summary,
				firstKeptId: compactionResult.firstKeptEntryId,
				tokensBefore: compactionResult.tokensBefore,
				...(compactionResult.usage === undefined ? {} : { usage: compactionResult.usage }),
			});
		}
		const cutIndex = sessionLedgerView.messages.findIndex(
			(message) => message.id === compactionResult.firstKeptEntryId,
		);
		const keepFrom = cutIndex < 0 ? sessionLedgerView.messages.length : cutIndex;
		const at = Date.now();
		const messageList: Message[] = [
			{
				role: "user",
				content: [{ type: "text", text: `${COMPACTION_SUMMARY_PREFIX}${compactionResult.summary}${COMPACTION_SUMMARY_SUFFIX}` }],
				timestamp: at,
			},
			...sessionLedgerView.messages.slice(keepFrom),
		];
		const firstUserText = firstUserTextOf(messageList);
		return {
			...sessionLedgerView,
			messages: messageList,
			stamps: [at, ...sessionLedgerView.stamps.slice(keepFrom)],
			leafId: uuidv7(),
			usage:
				compactionResult.usage === undefined
					? sessionLedgerView.usage
					: addUsageSummary(sessionLedgerView.usage, compactionResult.usage),
			firstUserText,
		};
	}
}

/** 截短一条 assistant 消息里重型工具被记录的参数。 */
function trimMessageArgs(message: Message): Message {
	if (message.role !== "assistant") return message;
	let changed = false;
	const content = message.content.map((block) => {
		if (block.type !== "toolCall" || !ARG_TRIM_TOOLS.has(block.name)) return block;
		const args = block.arguments;
		if (typeof args !== "object" || args === null || Array.isArray(args)) return block;

		let argsChanged = false;
		const trimmed: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(args)) {
			if (typeof value === "string" && value.length > ARG_TRIM_THRESHOLD_CHARS) {
				trimmed[key] = `${value.slice(0, ARG_KEEP_CHARS)}${ARG_TRIM_MARKER}`;
				argsChanged = true;
			} else {
				trimmed[key] = value;
			}
		}
		if (!argsChanged) return block;
		changed = true;
		return { ...block, arguments: trimmed as typeof block.arguments };
	});
	return changed ? { ...message, content } : message;
}

/** 掏空一条 tool result 的正文：图片和其他 block 一起被替换，它们同样是可重取的。 */
function clearMessageResult(message: Message): Message {
	if (message.role !== "toolResult") return message;
	return { ...message, content: [{ type: "text", text: clearedToolResultText(message.toolName) }] };
}

/**
 * 活跃链上第一条「折叠空白后非空」的 user 消息原文，供标题回落。
 *
 * 压缩检查点按形状是 user turn，按说话者不是——靠标签而不是靠 role 识别它。与 session 包对不落盘
 * 会话的规则同义（`shortenTitle` 只折叠空白与截断，都只在一个非空白字符存在时才非空）。
 */
function firstUserTextOf(messages: readonly Message[]): string | undefined {
	for (const message of messages) {
		if (message.role !== "user" || compactionSummaryOf(message) !== undefined) continue;
		const text = contentText(message.content);
		if (text.trim().length > 0) return text;
	}
	return undefined;
}
