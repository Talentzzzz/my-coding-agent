// 上下文管理的服务（2026-11-22 立，ADR-0037）：一次请求之前，把运行中的窗口收进模型窗口的阶梯——触发
// 计算、截短重型参数、清空过期的可重取结果、最后折叠成摘要。每一步都是*被记录的*：本服务只决定记
// 哪一行（构造 entry），落盘、袋的推进与窗口的就地施加经 `prepare` 收进的回调交回编排层（ADR-0106、
// ADR-0107）。于是这里不再区分落盘与不落盘的会话，也没有任何与账本平行的内存镜像——施加只有一个家
// （session 包的 ledger.ts），投影与就地改共用它。
//
// 编排半剩下两件不住这里的事：触发序列的调用者是 `Agent.prepareRequest`，事件契约（`compaction` /
// `tool_results_cleared` / `tool_call_args_trimmed` / `compaction_failed`）由它按本类交回的 fact 发出
// （ADR-0016）。类壳保留、无实例状态（ADR-0006）：构造只收两端口——存储端口与模型端口（spec：模型
// 端口，与 SessionManager 的构造纪律同形），方法收 `(窗口, 请求自己的参数)`，拿到的只是局部变量。
import {
	type SessionEntry,
	type ToolResultContent,
	uuidv7,
	type ClearToolResultEntry,
	type CompactionEntry,
	type ContextManagerOptions,
	type ContextOutcome,
	type ContextRequest,
	type SpillRequest,
	type TrimToolCallArgEntry,
} from "../types.ts";
import type { AgentRepository } from "../agent-repository.ts";
import type { ModelPort } from "../model-port.ts";
import { clearableToolResultIds, isCacheProbablyExpired } from "./clear.ts";
import { compact, compactionThresholdFor, shouldCompact, type CompactionResult } from "./compaction.ts";
import { estimateContextTokens, estimateTokens } from "./tokens.ts";
import { SPILL_KEEP_CHARS, oversizedText, spillPathFor, spillView } from "./spill.ts";
import { trimmableMessageIds } from "./trim.ts";

/**
 * 上下文管理：把窗口收进模型窗口的那条阶梯，以及写边界上那一次「这一条结果要不要归档」的判定。
 *
 * **两个时机，同一个问题**（「这一条/这一次占多少上下文」）：
 *
 * - **请求之前**（`prepare`）——三段阶梯按代价排序，每一步之后重新计量：最便宜的先做，够用就停。
 *   计量优先用 provider 上次报的 usage 当锚（`estimateContextTokens`），只有锚之后新增的那一段
 *   走本地估算；截短 / 清空改写窗口之后锚失效，退回全量估算（ADR-0099）。
 *
 *   1. **截短**：`write` / `edit` 携带的正文已经活在它们改过的文件里，丢掉参数不损失任何东西，
 *      也不花一次请求。这一步与缓存无关——窗口超过触发线时，下一个请求已经在麻烦之中。
 *   2. **清空**：只在供应商大概已忘记缓存时做（一小时没有调用），因为重写温热 prompt 的中段比
 *      它省下的 token 更贵；可重取的结果是仅次于最便宜的损失。
 *   3. **折叠**：把已结束的轮次摘要成一个检查点，花一次请求，除进行中的那一轮外什么都不逐字保留。
 *
 * - **每条工具结果落账之前**（`spillIfOversized`）——那是阶梯的反方向：结果刚诞生，还不在窗口里，
 *   等它下一次把窗口撑大就太晚了。超过门槛的正文整体离开 prompt、移进工作目录下的文件，账本只留
 *   头尾与路径；模型需要其余部分时用它自己的 `read` 取回来。
 *
 * 造不出的摘要让窗口原封不动、以 `failure` 报告而不是抛出：压缩是优化，为它失败一轮会把一个
 * 清晰的上下文溢出错误换成请求路径内部的一场莫名崩溃。归档同理——写不出来时以 `undefined` 作答，
 * 调用方回落到写边界的硬截断，而不是在 prompt 里放一条指名了不存在文件的通知。
 */
export class ContextManager {
	/** domain 对存储的唯一端口（ADR-0036）：只剩归档的写半经它（`writeIfAbsent`）。 */
	private readonly agentRepository: AgentRepository;
	/** domain 对模型的兄弟端口（根 model-port.ts，spec：模型端口）：折叠一步的摘要请求经它。 */
	private readonly modelPort: ModelPort;

	constructor(contextManagerOptions: ContextManagerOptions) {
		this.agentRepository = contextManagerOptions.agentRepository;
		this.modelPort = contextManagerOptions.modelPort;
	}

	/**
	 * 跑一次请求前的阶梯，**就地**施加在窗口上，返回「发生了什么」。
	 *
	 * 窗口是 `contextRequest.messages`（ADR-0107）：截短 / 清空把命中的那几条消息换成施加后的版本，
	 * 折叠由**调用方**重建整个窗口（切口是投影的事，阶梯不重造）。所以本方法不回交消息——调用方手里
	 * 那只数组就是施加之后的窗口，下一次请求直接发它。
	 *
	 * 触发与每一步之后的再计量看的是**整个请求**：有锚时是 provider 报的占用量加上锚后的增量，
	 * 没有锚时是消息估算加上 `overheadTokens`（system prompt、工具声明与项目指示）。报告出去的
	 * `tokensBefore` / `contextTokens` 仍是消息自己的估算——那是事件与账本一直以来的含义（尺子见
	 * ADR-0099：ASCII 四字符一 token、非 ASCII 一字符一 token）。
	 *
	 * `record` 是本服务对账本的唯一写口（ADR-0106）：阶梯每走一步构造那一行、交出去；落盘、id 复核、
	 * 叶子推进与窗口施加都在编排层那一侧，所以这里既不知道会话有没有文件，也不持有与账本平行的第二份
	 * 消息数组。
	 */
	async prepare(
		contextRequest: ContextRequest,
		record: (entry: SessionEntry) => void,
	): Promise<ContextOutcome> {
		const threshold = compactionThresholdFor(contextRequest.model.contextWindow);
		// 触发线量的是整个请求：有锚时锚自己就含了非消息那一段（它量的是上一次真正发出的请求），
		// 没有锚时才由这里加上调用方量好的那份（system prompt、工具声明与项目指示）。
		const overheadTokens = contextRequest.overheadTokens;
		const messages = contextRequest.messages;
		// 状态行挂在这一刻的叶子之下；每记下一行，位置就推进到那一行自己的 id（`adoptEntry` 的语义）。
		// 行 id 可能被端口在闸内改发（撞车），所以位置读的是**交出去的那个对象**：`record` 返回时它身上
		// 的 id 已经是收据为准的那一个。
		let leafId = contextRequest.leafId;
		// 锚只对这一请求的第一次判定有效：截短 / 清空改写了窗口内容，而 provider 上次报的数描述的是
		// 改写之前那一版。之后的再计量退回全量估算（ADR-0099）。
		let anchorValid = true;
		const overThreshold = (): boolean =>
			shouldCompact(
				anchorValid
					? estimateContextTokens(messages, overheadTokens, contextRequest.model)
					: estimateTokens(messages) + overheadTokens,
				threshold,
			);
		if (!overThreshold()) return {};

		const contextOutcome: ContextOutcome = {};

		// 1. 截短：最便宜的一步，不发请求、不等时钟。
		const trimmable = trimmableMessageIds(messages);
		if (trimmable.length > 0) {
			const tokensBefore = estimateTokens(messages);
			const row = trimEntryOf(leafId, trimmable, tokensBefore);
			record(row);
			leafId = row.id;
			anchorValid = false;
			contextOutcome.trimmed = { trimmed: trimmable.length, tokensBefore, contextTokens: estimateTokens(messages) };
			if (!overThreshold()) return contextOutcome;
		}

		// 2. 清空：只在供应商大概已丢弃缓存时值得失效它。
		if (isCacheProbablyExpired(messages, contextRequest.now)) {
			const clearable = clearableToolResultIds(messages);
			if (clearable.length > 0) {
				const tokensBefore = estimateTokens(messages);
				const row = clearEntryOf(leafId, clearable, tokensBefore);
				record(row);
				leafId = row.id;
				anchorValid = false;
				contextOutcome.cleared = { cleared: clearable.length, tokensBefore, contextTokens: estimateTokens(messages) };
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
				messages,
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

		record(compactionEntryOf(leafId, result));
		contextOutcome.compaction = {
			summary: result.summary,
			firstKeptEntryId: result.firstKeptEntryId,
			summarized: result.summarized,
			tokensBefore: result.tokensBefore,
			contextTokens: estimateTokens(messages),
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
	 * 与 `prepare` 是同一个问题的两个时机：那边在请求前收窗口，这边在结果诞生时收单条。调用点是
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
}

/**
 * 截短一步要记的那一行：指名被截短的消息行，挂在当前叶子之下。
 *
 * 行时间取此刻——状态行没有消息体可依，它自己的时间就是它的时间（`sessionViewOf` 的二分）。叶子是
 * 一个标量（ADR-0107）：阶梯不读视图，只把上一次记下的位置传下来。
 */
function trimEntryOf(
	leafId: string | null,
	trimmedEntryIds: readonly string[],
	tokensBefore: number,
): TrimToolCallArgEntry {
	return {
		type: "trim_tool_call_arg",
		id: uuidv7(),
		parentId: leafId,
		timestamp: new Date().toISOString(),
		trimmedEntryIds: [...trimmedEntryIds],
		tokensBefore,
	};
}

/** 清空一步要记的那一行：与 {@link trimEntryOf} 同形，只是指名的结果行失去正文。 */
function clearEntryOf(
	leafId: string | null,
	clearedEntryIds: readonly string[],
	tokensBefore: number,
): ClearToolResultEntry {
	return {
		type: "clear_tool_result",
		id: uuidv7(),
		parentId: leafId,
		timestamp: new Date().toISOString(),
		clearedEntryIds: [...clearedEntryIds],
		tokensBefore,
	};
}

/**
 * 折叠一步要记的那一行：检查点自己就是一条行，`firstKeptEntryId` 指名模型仍然看得见的第一条行。
 *
 * 摘要调用的 usage 随行落账（它没有自己的消息行）；`firstKeptEntryId` 为 null 时指向自己——
 * 这次压缩不保留任何更早的行，检查点就是剩下的全部历史。
 */
function compactionEntryOf(
	leafId: string | null,
	compactionResult: CompactionResult,
): CompactionEntry {
	const id = uuidv7();
	return {
		type: "compaction",
		id,
		parentId: leafId,
		timestamp: new Date().toISOString(),
		summary: compactionResult.summary,
		firstKeptEntryId: compactionResult.firstKeptEntryId ?? id,
		tokensBefore: compactionResult.tokensBefore,
		...(compactionResult.usage === undefined ? {} : { usage: compactionResult.usage }),
	};
}
