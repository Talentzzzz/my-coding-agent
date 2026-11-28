// 会话账本的行词汇（ADR-0035）：六种 entry 行与它们的解析，是**infra 的私有实现**——domain 在
// 端口上只见会话视图与记录动词，不再认识任何行类型。自 domain 根 types.ts 平移（原
// `SessionEntry` 族，共享内核 §2.3 的那一份），forward-compat 规则随行搬来：本构建不认识的 kind
// 原样活过一次读取——它本来就是格式知识。
import { randomUUID } from "node:crypto";
import type { Message, Usage } from "@my-agent/domain";

/** 六种行共有的骨架：id 即地址，parentId 把行串成一棵树。 */
export interface SessionRowBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface MessageRow extends SessionRowBase {
	type: "message";
	message: Message;
}

export interface CompactionRow extends SessionRowBase {
	type: "compaction";
	summary: string;
	/** 模型仍然看得见的第一条行；它之前的一切都折进了 `summary`。 */
	firstKeptEntryId: string;
	tokensBefore: number;
	/** 生成摘要那次调用的 usage，若可知。 */
	usage?: Usage;
}

/**
 * 本构建从视图中清出的 tool result 的记录。
 *
 * result 留在文件里——这个格式从不重写一行——所以记录只指名它们，由投影施加。形状与压缩相同：
 * 一条改变更早行含义而不改变其本身的行，这让文件保持完整记录、会话视图保持它的一个投影。
 */
export interface ClearToolResultRow extends SessionRowBase {
	type: "clear_tool_result";
	/** 本记录清空其 result 的行：仍在文件里，不再在视图里。 */
	clearedEntryIds: string[];
	/** 清空前的预估 prompt 大小，让记录说明自己值多少。 */
	tokensBefore: number;
}

/**
 * 本构建在视图中截短 tool call 参数的记录。
 *
 * 与 clear 相同的决策形状：参数在文件里保持完整——这个格式从不重写一行——记录指名其记录参数被
 * 截短的消息行，由投影施加。`write` 或 `edit` 携带的重正文活在它们改的文件里；视图只保留足以说明
 * 写了什么、写到哪的部分。
 */
export interface TrimToolCallArgRow extends SessionRowBase {
	type: "trim_tool_call_arg";
	/** 本记录截短其记录参数的消息行。 */
	trimmedEntryIds: string[];
	/** 截短前的预估 prompt 大小，让记录说明自己值多少。 */
	tokensBefore: number;
}

/**
 * 对话移动位置的记录：`moveLeaf` 把叶子留在哪里，位置真的移动时才写入。
 *
 * 追加本身就推进叶子、不需要记录——文件最后一条就是位置——所以这个行是唯一的例外，它让一次移动
 * 活得比创建它的进程更久。和每条状态行一样，它不是会话记录：它不产生任何消息，新读者重放它来把
 * 叶子放回对话去过的位置。
 */
export interface LeafRow extends SessionRowBase {
	type: "leaf";
	/** 对话移动到的位置：一个行 id，null 表示「第一条之前」。 */
	leafId: string | null;
}

/**
 * 不拥有消息行的模型开销记录：本会话里引擎从未挂到 assistant 消息上的 usage。
 *
 * 这个种类存在的意义，是让没有自己消息的开销有地方落脚——会话属于另一个文件的 run、为压缩写的
 * 摘要——`operation` 按读者会问的方式指名这笔开销。usage 行是钱，不是对话：它不产生任何消息，并且
 * 按文件顺序跨所有分支计数，因为在被放弃的树路径上烧掉的 token 同样烧掉了。未知的 `operation`
 * 按普通 usage 读取而不是拒绝——与文件对未知种类的前向兼容规则相同。
 */
export interface UsageRow extends SessionRowBase {
	type: "usage";
	/** 开销归因于什么，按写入方命名。 */
	operation: string;
	/** 开销运行的模型行，按其名字。 */
	model: string;
	usage: Usage;
}

/**
 * 一行可能的形状：六种本构建认识的 kind，或一个更年轻的构建写下的行——后者按骨架原样穿过，
 * 携带它自己的一切字段。判定 kind 时以谓词收窄（字面量与骨架 union 对 `.type` 的判别不可收窄）。
 */
export type SessionRow = MessageRow | CompactionRow | ClearToolResultRow | TrimToolCallArgRow | LeafRow | UsageRow | SessionRowBase;

export function isMessageRow(sessionRow: SessionRow): sessionRow is MessageRow {
	return sessionRow.type === "message";
}

export function isCompactionRow(sessionRow: SessionRow): sessionRow is CompactionRow {
	return sessionRow.type === "compaction";
}

export function isClearToolResultRow(sessionRow: SessionRow): sessionRow is ClearToolResultRow {
	return sessionRow.type === "clear_tool_result";
}

export function isTrimToolCallArgRow(sessionRow: SessionRow): sessionRow is TrimToolCallArgRow {
	return sessionRow.type === "trim_tool_call_arg";
}

export function isLeafRow(sessionRow: SessionRow): sessionRow is LeafRow {
	return sessionRow.type === "leaf";
}

export function isUsageRow(sessionRow: SessionRow): sessionRow is UsageRow {
	return sessionRow.type === "usage";
}

/** 解析一行 JSONL，失败返回 null：一行读不了不能让 session 其余部分也读不了。 */
export function parseJsonlLine(line: string): SessionRow | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as SessionRow;
	} catch {
		return null;
	}
}

/** 未被任何行占用的短 id。`knownIds` 是按 id 查行的索引（Map 或 Set——只问 `has`）。 */
export function freshRowId(knownIds: { has(id: string): boolean }): string {
	for (let attempt = 0; attempt < 100; attempt++) {
		const id = randomUUID().slice(0, 8);
		if (!knownIds.has(id)) return id;
	}
	return randomUUID();
}
