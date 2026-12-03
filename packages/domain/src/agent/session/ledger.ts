// 账本的重放、投影与索引（2026-12-01 自 infra 的 agent-repository.ts 请回 domain，ADR-0106）：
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
	type Session,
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

/**
 * 袋上的叶子位置：**链尾**，`null` 即「第一条之前」。
 *
 * 袋不另存这一格（ADR-0112）：链是唯一事实，叶子是它的尾。空链有两种来路——还没诞生、或
 * `resetLeaf` 之后——它们读作同一个位置，这与它俩在文件里的形状一致。
 */
export function leafIdOf(session: Session): string | null {
	return session.entries.at(-1)?.id ?? null;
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

/**
 * 施加半（截短）：同一条消息，但命中的 tool call 参数被截短，或消息原样返回。
 *
 * 施加下沉到**消息级**（ADR-0107）：重放投影与运行中窗口就地改必须调同一批函数，否则模型看到的与
 * 重开看到的会分叉。所以这里只认一条消息，不认行——行级的 `id` 匹配归调用方（它手里有
 * `trimmedEntryIds`），这样两个调用方各自只多一步查表，施加本身只有一份。
 */
export function applyTrimmedArgs(message: Message): Message {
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

/** 施加半（清空）：同一条 result 消息，但正文换成可重取的通知。图片和其他 block 一起被替换。 */
export function applyClearedResult(message: Message): Message {
	if (message.role !== "toolResult") return message;
	return {
		...message,
		content: [{ type: "text", text: clearedToolResultText(message.toolName) }],
	};
}

/**
 * 施加半（状态行走）：把一行刚落账的状态行就地施加到运行中的窗口上。
 *
 * 它是「先落账、后改窗口」那条顺序的第二半（ADR-0107）：账本仍是唯一的事实来源，窗口是这次运行正在
 * 用的那一份，两者由同一批消息级函数施加。三类行各自的作用：
 *
 * - `trim_tool_call_arg` / `clear_tool_result`：按行指名的 id 命中窗口里的消息，就地换掉那几条（数组
 *   引用不变，元素被替换——与投影一样）。
 * - `instruction`：懒加载指示与压缩摘要同一先例，它是状态的投影、不是消息行，所以投影出的那条消息
 *   没有 `id`，直接追加到窗口尾。它恰好落在触发它的 tool result 之后：那一刻窗口尾部正是那批结果。
 * - `compaction` 不在这里处理：折叠换掉的是前缀，调用方用一次重放投影重建整个窗口（`Agent.compactFor`）
 *   ——「切口」的定义因此仍然只有投影一份。
 *
 * `leaf` / `usage` / 未知 kind 不贡献任何消息，是 no-op。
 */
export function applyEntryToMessages(entry: SessionEntry, messages: Message[]): void {
	if (isTrimToolCallArgEntry(entry)) {
		applyToMessages(entry.trimmedEntryIds, messages, applyTrimmedArgs);
		return;
	}
	if (isClearToolResultEntry(entry)) {
		applyToMessages(entry.clearedEntryIds, messages, applyClearedResult);
		return;
	}
	if (isInstructionEntry(entry)) {
		for (const message of entryMessages(entry)) messages.push(message);
	}
}

/** 把一次施加命中到 `messages` 里那些带行地址且被指名的元素上；数组本身就地改。 */
function applyToMessages(
	entryIds: readonly string[],
	messages: Message[],
	apply: (message: Message) => Message,
): void {
	const ids = new Set(entryIds);
	for (let index = 0; index < messages.length; index++) {
		const message = messages[index]!;
		if (message.id === undefined || !ids.has(message.id)) continue;
		messages[index] = apply(message);
	}
}

/**
 * 应用了最新检查点的链：检查点本身，然后是它保留的一切。
 *
 * 以行形式记录的三个决定在投影里应用：压缩行是检查点——链上最新的一个被保留，它指名的行之前的被
 * 丢弃，从 `firstKeptEntryId` 起的被保留；截短与清空记录指名的行在原位被施加。恰好落在保留范围内的
 * 更早压缩也一并保留；贡献摘要的是最新的那个。截短与清空的收集遍历**整条链**（切口之前的记录同样
 * 施加于切口之后保留的行）。**system prompt 是例外**：它是账本第一行、不在对话里（ADR-0108），所以
 * 链上的第一条 system 消息行永远领回来，压缩不折叠它。
 */
function contextEntriesFrom(chain: readonly SessionEntry[]): SessionEntry[] {
	let compaction: CompactionEntry | null = null;
	for (const entry of chain) {
		if (isCompactionEntry(entry)) compaction = entry;
	}
	if (!compaction) return [...chain];

	const compactionIndex = chain.findIndex((entry) => entry.id === compaction!.id);
	if (compactionIndex < 0) return [...chain];

	// system prompt 是账本第一行（ADR-0108）：它不在对话里，是每次请求的前缀，所以压缩永远不折叠
	// 它。检查点之前的一切被丢掉，这一条要单独领回来——否则第一次压缩之后窗口就没有 system 了。
	// 只在它确实位于检查点之前时才领：对话中段的 system 消息留在切片里、按原位保留。
	const firstSystemEntry = chain.find((entry) => isMessageEntry(entry) && entry.message.role === "system");
	const leadingSystemEntry =
		firstSystemEntry !== undefined && chain.indexOf(firstSystemEntry) < compactionIndex ? firstSystemEntry : undefined;
	const entryList: SessionEntry[] = leadingSystemEntry === undefined ? [compaction] : [leadingSystemEntry, compaction];
	let foundFirstKept = false;
	for (let index = 0; index < compactionIndex; index++) {
		const entry = chain[index]!;
		if (entry.id === leadingSystemEntry?.id) continue;
		if (entry.id === compaction.firstKeptEntryId) foundFirstKept = true;
		if (foundFirstKept) entryList.push(entry);
	}
	entryList.push(...chain.slice(compactionIndex + 1));
	return entryList;
}

/**
 * 把一条刚投影出的消息按本链的截短 / 清空记录施加一次。
 *
 * 命中靠消息自己的行地址（{@link Message.id}）：截短与清空记录指名的是**消息行**，而视图把行地址挂在
 * 消息上。压缩摘要与懒加载指示那些状态行没有消息体、没有 `id`，所以天然不被这两步碰到——它们不是
 * 消息行，截短与清空也从不指名它们。
 */
function projectedMessageOf(message: Message, trimmed: ReadonlySet<string>, cleared: ReadonlySet<string>): Message {
	const id = message.id;
	if (id === undefined) return message;
	let applied = trimmed.has(id) ? applyTrimmedArgs(message) : message;
	if (cleared.has(id)) applied = applyClearedResult(applied);
	return applied;
}

/**
 * 把一行被选中的行投影成模型看到的消息。
 *
 * 压缩行代表它替换掉的一切：只有摘要，投影成它所代表的 user turn，并包上 `compactionSummaryOf`
 * 认得的标签——发给 provider 的是 user 消息，所以会话记录用这个形状携带摘要。懒加载行同理贡献一条
 * user 消息（正文已带 `<system-reminder>` 外框），也不挂行 id。其他行种类都是纯状态，不贡献任何
 * 东西。system prompt 在这里：会话出生时它是账本的第一条消息行（ADR-0108），`sessionViewOf` 把它
 * 提到窗口最前。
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
 * 整份文件、文件序的用量汇总：assistant 消息、压缩记录与 usage 行三处来源，一个不落。
 *
 * 这是**文件**的事实，不是链的事实（ADR-0106）：被放弃的分支上烧掉的 token 也是钱。它不住在袋上
 * （ADR-0113 删掉了那一格），由 `SessionManager.viewOf` 每次读取现折——所以每个状态帧都会读一遍整份
 * `.jsonl`，这是「袋只剩链」的直接代价。
 */
export function usageOf(entries: readonly SessionEntry[]): UsageSummary {
	let usageSummary: UsageSummary = { ...EMPTY_USAGE_SUMMARY };
	for (const entry of entries) {
		const usage = entryUsageOf(entry);
		if (usage) usageSummary = addUsageSummary(usageSummary, usage);
	}
	return usageSummary;
}

/**
 * 把一批行按**原始历史**折成消息：压缩行按摘要消息交出、懒加载行按它自己的 user 消息交出，截短与清空
 * **不施加**，切口**不施加**。行上的消息带着自己那一行的 `id`（`Message.id`）。
 *
 * 这是历史分页那条读法的消息半（ADR-0047、ADR-0113）：页按行交付，客户端按这个把更早的页画成原始
 * 历史——与 baseline 尾页的投影（{@link sessionViewOf}）刻意不同，后者施加切口、截短与清空。
 */
export function rawMessagesOf(entries: readonly SessionEntry[]): Message[] {
	const messageList: Message[] = [];
	for (const entry of entries) messageList.push(...entryMessages(entry));
	return messageList;
}

/**
 * 把袋里的那条链投影成会话视图：链上的消息（每条带着自己那一行的 `id`）、叶子位置、标题回落与时间戳
 * 下限。这是会话视图唯一的构造者——`SessionManager.viewOf` 每次读取都经过它。
 *
 * 它收的是**链**，不是账本（ADR-0106）：袋只持根 → 叶子那条链，树与全量行不经过这里。链尾就是叶子，
 * 所以视图的 `leafId` 由它推导；用量是整份文件的事实，由调用方折好递进来（`usageOf`）。
 *
 * 时间是逐行读的，且只有这一处二分：**消息行原样交出消息体，时间就是消息自己的 `timestamp`**；
 * 压缩摘要与懒加载指示这些状态行没有消息体可依，**取那一行自己的 `timestamp`**。消息的写侧则原样
 * 采用消息体的时间，盘上一行只有一个时间。
 */
export function sessionViewOf(chain: readonly SessionEntry[], usage: UsageSummary): SessionLedgerView {
	const messageList: Message[] = [];
	// 施加半只在这里与运行中的窗口（`applyEntryToMessages`）各调一次，两者共用同一批消息级函数
	// （ADR-0107）：投影与就地改不可能各执一词。
	const trimmed = trimmedEntryIds(chain);
	const cleared = clearedEntryIds(chain);
	// 「哪些懒加载指示已经加载过」是推导量（ADR-0101）：它从**施加过投影**的同一批行折出来，链序、
	// 压缩切口之后。于是分支切走时它自然变短，压缩折掉之后它同样变短，fork 随日志继承，resume 重放
	// 即恢复——不为它新增任何持久字段。
	const loadedInstructions: string[] = [];
	for (const entry of contextEntriesFrom(chain)) {
		if (isInstructionEntry(entry)) loadedInstructions.push(entry.absPath);
		for (const message of entryMessages(entry)) {
			messageList.push(projectedMessageOf(message, trimmed, cleared));
		}
	}

	// system prompt 永远是窗口的第一个元素（ADR-0108）：账本里第一条 system 行就是它，会话出生时写在
	// 最前，老会话与导入的文件里则可能在中间。投影负责把它提到最前——请求读取的、快照派生的与重放
	// 出来的因此都是同一份「第一条是 system」。更晚的 system 行保持原位（对话中段的 system 消息），
	// wire 按模型兼容性决定发出去还是并进开头那条。
	const firstSystemIndex = messageList.findIndex((message) => message.role === "system");
	if (firstSystemIndex > 0) messageList.unshift(messageList.splice(firstSystemIndex, 1)[0]!);

	// 检查点行的真实地址：摘要消息自己没有 `id`（它不是消息行），这个 id 是它背后的行——历史分页
	// 在页里没有任何带 id 的消息时拿它当 `before`（切口前的历史照常可达）。没有切口时缺席。
	let checkpointRowId: string | undefined;
	for (const entry of chain) {
		if (isCompactionEntry(entry)) checkpointRowId = entry.id;
	}

	// 时间戳下限只按**链上**的消息取最大（ADR-0106）：它只是 `nextStamp` 的下限，而链上的最大值已经够用
	// ——所有时间戳都 ≤ 现在，链外（被放弃的分支上）的消息不可能比链上的更晚到需要垫的地步。口径从
	// 「整份文件」收窄到「链上」是袋只持链的后果，不是 bug。
	let lastStamp = 0;
	for (const entry of chain) {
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
		// 链尾就是叶子（ADR-0112：袋上不另存这一格，位置因此从链推导），所以不必另收一个参数
		// ——那样反而多一处可以互相漂移的说法。
		leafId: chain.at(-1)?.id ?? null,
		...(checkpointRowId === undefined ? {} : { checkpointRowId }),
		usage,
		...(firstUserText === undefined ? {} : { firstUserText }),
		lastStamp,
		loadedInstructions,
	};
}
