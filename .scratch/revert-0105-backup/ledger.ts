// 账本的重放、投影与索引（2026-12-01 自 infra 的 agent-repository.ts 请回 domain，ADR-0105）：
// 行是 domain 的词汇，树与「行 → 会话视图」的施加半也回来了。纯函数——只对 entries 作答，不触盘、
// 不持有状态。infra 只负责 JSONL 的读写与文件对机械。
import {
	addUsageSummary,
	ARG_KEEP_CHARS,
	ARG_TRIM_MARKER,
	ARG_TRIM_THRESHOLD_CHARS,
	ARG_TRIM_TOOLS,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	compactionSummaryOf,
	clearedToolResultText,
	EMPTY_USAGE_SUMMARY,
	nestedInstructionOf,
	type ClearToolResultEntry,
	type CompactionEntry,
	type InstructionEntry,
	type LeafEntry,
	type Message,
	type MessageEntry,
	type SessionEntry,
	type SessionLedgerView,
	type TrimToolCallArgEntry,
	type Usage,
	type UsageEntry,
	type UsageSummary,
} from "../types.ts";
import { textOf } from "./title.ts";

/** 一份账本按 id 建好的索引：`byId`、孩子数与文件顺序重放出的叶子位置。 */
export interface SessionEntryIndex {
	entries: SessionEntry[];
	byId: Map<string, SessionEntry>;
	/** 每一行已有的孩子数（一切行种类都算）：追加收据的 `branched` 由此作答。 */
	childCounts: Map<string, number>;
	/** 记录的叶子：leaf 行按它指名的位置解析，其余每种行靠被追加这件事就是位置。 */
	leafId: string | null;
}

export function isMessageEntry(entry: SessionEntry): entry is MessageEntry {
	return entry.type === "message";
}

export function isCompactionEntry(entry: SessionEntry): entry is CompactionEntry {
	return entry.type === "compaction";
}

export function isClearToolResultEntry(entry: SessionEntry): entry is ClearToolResultEntry {
	return entry.type === "clear_tool_result";
}

export function isTrimToolCallArgEntry(entry: SessionEntry): entry is TrimToolCallArgEntry {
	return entry.type === "trim_tool_call_arg";
}

export function isLeafEntry(entry: SessionEntry): entry is LeafEntry {
	return entry.type === "leaf";
}

export function isUsageEntry(entry: SessionEntry): entry is UsageEntry {
	return entry.type === "usage";
}

export function isInstructionEntry(entry: SessionEntry): entry is InstructionEntry {
	return entry.type === "instruction";
}

/** 按 id 索引行。 */
function indexById(entries: readonly SessionEntry[]): Map<string, SessionEntry> {
	const byId = new Map<string, SessionEntry>();
	for (const entry of entries) byId.set(entry.id, entry);
	return byId;
}

/**
 * 文件顺序重放出的叶子位置：leaf 记录指名对话去了哪；其他每个种类靠被追加这件事*就是*对话去了哪。
 * 文件顺序是最后一句话，所以任何种类的更晚行推翻更早记录所说的话。记录的 null 是一个自己的位置
 * ——「第一条之前」——只有文件不持有的目标（只有手改文件能做到这一点）才回落到记录自己的树位置，
 * 与 `chainOf` 给未知 id 的回答是同一族。
 */
export function recordedLeafOf(entries: readonly SessionEntry[]): string | null {
	const byId = indexById(entries);
	let leafId: string | null = null;
	for (const entry of entries) {
		if (isLeafEntry(entry)) {
			const target = (entry as { leafId?: unknown }).leafId;
			const leaf = typeof target === "string" ? target : null;
			leafId = leaf === null || byId.has(leaf) ? leaf : (entry.parentId ?? null);
		} else {
			leafId = entry.id;
		}
	}
	return leafId;
}

export function indexSessionEntries(entries: readonly SessionEntry[]): SessionEntryIndex {
	const entryList = [...entries];
	const byId = indexById(entryList);
	const childCounts = new Map<string, number>();
	for (const entry of entryList) {
		if (entry.parentId === null) continue;
		childCounts.set(entry.parentId, (childCounts.get(entry.parentId) ?? 0) + 1);
	}
	return { entries: entryList, byId, childCounts, leafId: recordedLeafOf(entryList) };
}

/**
 * 从根到 `leafId` 的链，沿 parent 链接上溯，含两端。
 *
 * `leafId` 为 null 表示「第一条之前」并得到空链。没有行持有的 id 与缺失的 id 落到同一个回落值
 * （最后一条行）——这让调用方可以不指名行就遍历整份日志。
 */
export function chainOf(
	sessionEntryIndex: SessionEntryIndex,
	leafId?: string | null,
): SessionEntry[] {
	const entries = sessionEntryIndex.entries;
	if (leafId === null) return [];
	let leaf: SessionEntry | undefined;
	if (leafId) leaf = sessionEntryIndex.byId.get(leafId);
	leaf ??= entries[entries.length - 1];
	if (!leaf) return [];

	const chain: SessionEntry[] = [];
	const seen = new Set<string>();
	let current: SessionEntry | undefined = leaf;
	while (current !== undefined && !seen.has(current.id)) {
		seen.add(current.id);
		chain.push(current);
		current = current.parentId ? sessionEntryIndex.byId.get(current.parentId) : undefined;
	}
	chain.reverse();
	return chain;
}

/** 本链上每条 `clear_tool_result` 记录清空的行 id。从链读，不从视图读。 */
function clearedEntryIds(chain: readonly SessionEntry[]): Set<string> {
	const cleared = new Set<string>();
	for (const entry of chain) {
		if (!isClearToolResultEntry(entry)) continue;
		for (const id of entry.clearedEntryIds) cleared.add(id);
	}
	return cleared;
}

/** 本链上每条 `trim_tool_call_arg` 记录指名的行 id。从链读，不从视图读。 */
function trimmedEntryIds(chain: readonly SessionEntry[]): Set<string> {
	const trimmed = new Set<string>();
	for (const entry of chain) {
		if (!isTrimToolCallArgEntry(entry)) continue;
		for (const id of entry.trimmedEntryIds) trimmed.add(id);
	}
	return trimmed;
}

/** 同一行但记录的 tool call 参数被截短，或行原样返回。 */
function trimEntry(entry: SessionEntry): SessionEntry {
	if (!isMessageEntry(entry) || entry.message.role !== "assistant") return entry;

	let changed = false;
	const content = entry.message.content.map((block) => {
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

	return changed ? { ...entry, message: { ...entry.message, content } } : entry;
}

/** 同一行但 result 正文被替换。图片和其他 block 一起被替换：它们同样是可重取的。 */
function clearEntry(entry: SessionEntry): SessionEntry {
	if (!isMessageEntry(entry) || entry.message.role !== "toolResult") return entry;
	const message = entry.message;
	return {
		...entry,
		message: { ...message, content: [{ type: "text", text: clearedToolResultText(message.toolName) }] },
	};
}

/**
 * 应用了最新检查点的链：检查点本身，然后是它保留的一切。
 *
 * 以行形式记录的三个决定在投影里应用：压缩行是检查点——链上最新的一个被保留，它指名的行之前的被
 * 丢弃，从 `firstKeptEntryId` 起的被保留；截短与清空记录指名的行在原位被施加。恰好落在保留范围内的
 * 更早压缩也一并保留；贡献摘要的是最新的那个。截短与清空的收集遍历**整条链**（切口之前的记录同样
 * 施加于切口之后保留的行）。
 */
function contextEntriesFrom(chain: readonly SessionEntry[]): SessionEntry[] {
	let compaction: CompactionEntry | null = null;
	for (const entry of chain) {
		if (isCompactionEntry(entry)) compaction = entry;
	}
	if (!compaction) return [...chain];

	const compactionIndex = chain.findIndex((entry) => entry.id === compaction!.id);
	if (compactionIndex < 0) return [...chain];

	const entryList: SessionEntry[] = [compaction];
	let foundFirstKept = false;
	for (let index = 0; index < compactionIndex; index++) {
		const entry = chain[index]!;
		if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
		if (foundFirstKept) entryList.push(entry);
	}
	entryList.push(...chain.slice(compactionIndex + 1));
	return entryList;
}

/** 作用于一条链的三个视图决定，顺序为压缩、截短、清空。 */
function projectedEntries(chain: readonly SessionEntry[]): SessionEntry[] {
	const trimmed = trimmedEntryIds(chain);
	const cleared = clearedEntryIds(chain);
	if (trimmed.size === 0 && cleared.size === 0) return contextEntriesFrom(chain);
	return contextEntriesFrom(chain).map((entry) => {
		let applied = trimmed.has(entry.id) ? trimEntry(entry) : entry;
		if (cleared.has(entry.id)) applied = clearEntry(applied);
		return applied;
	});
}

/**
 * 把一行被选中的行投影成模型看到的消息。
 *
 * 压缩行代表它替换掉的一切：只有摘要，投影成它所代表的 user turn，并包上 `compactionSummaryOf`
 * 认得的标签——发给 provider 的是 user 消息，所以会话记录用这个形状携带摘要。懒加载行同理贡献一条
 * user 消息（正文已带 `<system-reminder>` 外框），也不挂行 id。其他行种类都是纯状态，不贡献任何
 * 东西。system prompt 不在其中：它每次请求都从设置和活的工具集重建，所以没有行需要携带它。
 */
function entryMessages(entry: SessionEntry): Message[] {
	if (isMessageEntry(entry)) {
		const message = entry.message;
		// 消息自己带行地址（`Message.id`）：行 id 是行的事，视图把它挂上去，消费方就不必再维护
		// 一份与 messages 逐位对齐的平行数组。
		// session 文件解析时不做校验，所以手改过的或更旧的文件可能装着 content 为 null 或缺失的
		// 消息。在这里修复它，而不是把 provider 读不了的形状递出去。
		if (message.role === "system" && message.content == null) return [{ ...message, content: "", id: entry.id }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [], id: entry.id }];
		}
		return [{ ...message, id: entry.id }];
	}
	if (isCompactionEntry(entry)) {
		const message: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: `${COMPACTION_SUMMARY_PREFIX}${entry.summary}${COMPACTION_SUMMARY_SUFFIX}`,
				},
			],
			timestamp: new Date(entry.timestamp).getTime(),
		};
		return [message];
	}
	if (isInstructionEntry(entry)) {
		// 懒加载行（第七种）与压缩行同一先例：它是状态的投影，不是一条消息行——所以正文原样交给
		// 模型、消息上没有 `id`。
		const message: Message = {
			role: "user",
			content: [{ type: "text", text: entry.text }],
			timestamp: new Date(entry.timestamp).getTime(),
		};
		return [message];
	}
	return [];
}

/** 一行携带的 usage，无论由哪种行持有。 */
export function entryUsageOf(entry: SessionEntry): Usage | undefined {
	if (isMessageEntry(entry)) {
		const message = entry.message;
		if (message.role !== "assistant") return undefined;
		return (message as { usage?: Usage }).usage;
	}
	if (isCompactionEntry(entry)) return entry.usage;
	if (isUsageEntry(entry)) return entry.usage;
	return undefined;
}

/**
 * 把一份账本投影成会话视图：活跃链上的消息（每条带着自己那一行的 `id`）、整份文件的用量汇总、
 * 标题回落与时间戳下限。这是会话视图唯一的构造者——`SessionManager.viewOf` 每次读取都经过它。
 *
 * 时间是逐行读的，且只有这一处二分：**消息行原样交出消息体，时间就是消息自己的 `timestamp`**；
 * 压缩摘要与懒加载指示这些状态行没有消息体可依，**取那一行自己的 `timestamp`**。消息的写侧则原样
 * 采用消息体的时间，盘上一行只有一个时间。
 */
export function sessionViewOf(entries: readonly SessionEntry[], leafId: string | null): SessionLedgerView {
	const sessionEntryIndex = indexSessionEntries(entries);
	const chain = chainOf(sessionEntryIndex, leafId);

	const messageList: Message[] = [];
	// 「哪些懒加载指示已经加载过」是推导量（ADR-0101）：它从**施加过投影**的同一批行折出来，链序、
	// 压缩切口之后。于是分支切走时它自然变短，压缩折掉之后它同样变短，fork 随日志继承，resume 重放
	// 即恢复——不为它新增任何持久字段。
	const loadedInstructions: string[] = [];
	for (const entry of projectedEntries(chain)) {
		if (isInstructionEntry(entry)) loadedInstructions.push(entry.absPath);
		for (const message of entryMessages(entry)) {
			messageList.push(message);
		}
	}

	// 检查点行的真实地址：摘要消息自己没有 `id`（它不是消息行），这个 id 是它背后的行——历史分页
	// 在页里没有任何带 id 的消息时拿它当 `before`（切口前的历史照常可达）。没有切口时缺席。
	let checkpointRowId: string | undefined;
	for (const entry of chain) {
		if (isCompactionEntry(entry)) checkpointRowId = entry.id;
	}

	let lastStamp = 0;
	// 用量按整份文件、文件序折好：切走的分支、压缩之前、摘要调用与 usage 行都算。
	let usageSummary: UsageSummary = { ...EMPTY_USAGE_SUMMARY };
	for (const entry of entries) {
		const usage = entryUsageOf(entry);
		if (usage) usageSummary = addUsageSummary(usageSummary, usage);
		if (isMessageEntry(entry) && typeof entry.message.timestamp === "number" && entry.message.timestamp > lastStamp) {
			lastStamp = entry.message.timestamp;
		}
	}

	// 标题回落：活跃链第一条「shortenTitle 后非空」的 user 消息原文。压缩检查点与懒加载行按形状都是
	// user turn，按说话者不是——靠标签而不是靠 role 识别它们。
	let firstUserText: string | undefined;
	for (const message of messageList) {
		if (message.role !== "user" || compactionSummaryOf(message) !== undefined || nestedInstructionOf(message)) continue;
		const text = textOf(message.content);
		if (text.length > 0 && /\S/.test(text)) {
			firstUserText = text;
			break;
		}
	}

	return {
		messages: messageList,
		leafId,
		...(checkpointRowId === undefined ? {} : { checkpointRowId }),
		usage: usageSummary,
		...(firstUserText === undefined ? {} : { firstUserText }),
		lastStamp,
		loadedInstructions,
	};
}
