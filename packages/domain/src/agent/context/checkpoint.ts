// 检查点的组成半（票 02）：把模型写的摘要与三块保留项拼成检查点正文，以及跨压缩续传的解析。
//
// 纯函数：不读盘、不认识模型窗口、不认识会话——调用方把本次要折叠的消息与预算递进来（decisions
// §3），选中的来源只有账本视图（decisions §4）。信封（`COMPACTION_SUMMARY_PREFIX` / `SUFFIX`）
// 由投影外加，这里只产出 `summary` 字段的值：四块全部装在既有信封内部，`compactionSummaryOf`、
// entry 形状与投影都不动（decisions §1）。
//
// 一条已知局限（有意接受，不引入转义）：正文原样写进标签之间，所以一段正文里若出现字面的
// `</user-message>`、`</skill>` 或 `</file>`，解析会提前收尾、后续条目读不出来。转义会把模型读到的
// 正文改掉，而这里保的是原文；真遇到这种内容，损失只落在续传的选取上，拼装本身不受影响。
import { compactionSummaryOf, contentText, type Message } from "../types.ts";
import { compactionThresholdFor, estimateTextTokens } from "./compaction.ts";

/** 四块合计预算的下限与上限（token，decisions §3）。 */
const CHECKPOINT_BUDGET_FLOOR_TOKENS = 2_000;
const CHECKPOINT_BUDGET_CEILING_TOKENS = 20_000;

/** 三块的份额：用户原话 40%、已加载技能 35%、最近读过的文件 25%。 */
const USER_MESSAGES_SHARE = 0.4;
const LOADED_SKILLS_SHARE = 0.35;
const RECENT_READS_SHARE = 0.25;

/** 条目上限。 */
const MAX_USER_MESSAGES = 40;
const MAX_RECENT_READS = 5;

/** 单条上限。 */
const MAX_SKILL_TOKENS = 5_000;
const MAX_READ_TOKENS = 4_000;

/** 降级条目正文位置的那一行说明，逐字取自 decisions §1。 */
const TRUNCATED_ENTRY_TEXT = "too large to keep in the checkpoint; read the file again if you need it";

/** 技能靠路径约定识别：以 `SKILL.md` 结尾（含 `\` 分隔符），名字取父目录名（decisions §4）。 */
const SKILL_FILE_SUFFIX = "SKILL.md";

/** 选取只认这三个工具：`grep` / `glob` 不指向单个文件，`bash` 不可解析（decisions §4）。 */
const CHECKPOINT_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "write", "edit"]);

/** 一份检查点的输入：模型正文、本次要折叠的消息、上一份检查点正文与预算。 */
export interface CheckpointInput {
	/** 模型写出的摘要正文。 */
	summary: string;
	/** 被摘要段（`messagesToSummarize`），选取只从这里扫。 */
	messages: readonly Message[];
	/** 上一份检查点的正文（`compactionSummaryOf(messages[0])`），没有就是 undefined。 */
	previous?: string;
	/** 四块合计的 token 预算；`0` 即退回今天的行为——只留模型摘要正文。 */
	budgetTokens: number;
}

/** 一条已加载的技能；`body` 缺席即已降级为 name + path（`truncated="true"`）。 */
export interface LoadedSkill {
	name: string;
	path: string;
	body?: string;
}

/** 一个最近读过的文件；`body` 缺席即已降级为路径 + 一行说明。 */
export interface ReadFile {
	path: string;
	body?: string;
}

/** 续传块：下一次压缩从上一份检查点正文里抠出来的技能与文件。 */
export interface CheckpointBlocks {
	skills: readonly LoadedSkill[];
	reads: readonly ReadFile[];
}

/**
 * 一个模型窗口上四块合计的预算：触发线的十分之一，夹在 2k 与 20k 之间（decisions §3）。
 *
 * 预算里包含模型写的摘要正文——它不截（截了就是撒谎），所以摘要越长，留给三块降级的余地越小。
 */
export function checkpointBudgetFor(contextWindow: number): number {
	const tenth = Math.floor(compactionThresholdFor(contextWindow) * 0.1);
	return Math.min(CHECKPOINT_BUDGET_CEILING_TOKENS, Math.max(CHECKPOINT_BUDGET_FLOOR_TOKENS, tenth));
}

/**
 * 拼出检查点正文：模型摘要 + 用户原话 + 已加载技能 + 最近读过的文件。
 *
 * `budgetTokens` 为 0、或三块全空时，返回的就只是模型写的摘要正文（今天的行为）。否则摘要在前，
 * 三块按顺序跟在后面；每块各有份额、每条各有上限，超量按 decisions §3 的顺序降级而不丢条目。
 * `previous` 里的续传条目与新扫到的合并：同键取新、新键追加。
 */
export function buildCheckpoint(input: CheckpointInput): string {
	const { summary, messages, previous, budgetTokens } = input;
	if (budgetTokens <= 0) return summary;

	const carried: CheckpointBlocks = previous === undefined ? { skills: [], reads: [] } : checkpointBlocksOf(previous);
	const scanned = scanExchanges(messages);
	const skillList = mergeByKey(carried.skills, scanned.skills, (skill) => skill.path);
	const readList = mergeByKey(carried.reads, scanned.reads, (read) => read.path);
	const userTextList = scanUserMessages(messages);

	// 单条上限先施加：超过它的条目从一开始就只留 name/path 或路径 + 说明。
	const skillEntries: LoadedSkill[] = skillList.map((skill) => ({
		...skill,
		body: withinEntryLimit(skill.body, MAX_SKILL_TOKENS),
	}));
	// 最近读过的文件只留最新的五条（按新近度淘汰）。
	const readEntries: ReadFile[] = readList.slice(-MAX_RECENT_READS).map((read) => ({
		...read,
		body: withinEntryLimit(read.body, MAX_READ_TOKENS),
	}));

	// 分块份额：每块只允许花自己那一份。
	const skillBudget = Math.floor(budgetTokens * LOADED_SKILLS_SHARE);
	const readBudget = Math.floor(budgetTokens * RECENT_READS_SHARE);
	const userBudget = Math.floor(budgetTokens * USER_MESSAGES_SHARE);

	degradeOldestUntilWithin(skillEntries, skillBudget, (entries) => renderLoadedSkills(entries));
	degradeOldestUntilWithin(readEntries, readBudget, (entries) => renderRecentReads(entries));

	// 用户原话：先按四十条上限丢掉中段，再按自己的份额继续丢；保头尾、留一行计数。
	const minimumKeptUserMessages = Math.min(2, userTextList.length);
	let droppedUserMessages = Math.max(0, userTextList.length - MAX_USER_MESSAGES);
	while (
		estimateTextTokens(renderUserMessages(userTextList, droppedUserMessages)) > userBudget &&
		userTextList.length - droppedUserMessages > minimumKeptUserMessages
	) {
		droppedUserMessages += 1;
	}

	const render = (): string =>
		assembleCheckpoint(summary, [
			renderUserMessages(userTextList, droppedUserMessages),
			renderLoadedSkills(skillEntries),
			renderRecentReads(readEntries),
		]);

	// 四块合计超预算时的收紧顺序（decisions §3）：先最近读的正文，再技能的正文，最后用户原话的中段。
	// 摘要正文本身不截。
	let body = render();
	for (let index = 0; index < readEntries.length && estimateTextTokens(body) > budgetTokens; index += 1) {
		if (readEntries[index]?.body === undefined) continue;
		readEntries[index] = { ...readEntries[index]!, body: undefined };
		body = render();
	}
	for (let index = 0; index < skillEntries.length && estimateTextTokens(body) > budgetTokens; index += 1) {
		if (skillEntries[index]?.body === undefined) continue;
		skillEntries[index] = { ...skillEntries[index]!, body: undefined };
		body = render();
	}
	while (estimateTextTokens(body) > budgetTokens && userTextList.length - droppedUserMessages > minimumKeptUserMessages) {
		droppedUserMessages += 1;
		body = render();
	}
	return body;
}

/**
 * 从一份检查点正文里抠出续传块；旧格式（没有这些标签）返回空。
 *
 * 只认 `<loaded-skills>` 与 `<recent-reads>`：用户原话每轮重新从账本扫，摘要由模型重写，两者都不
 * 需要跨压缩携带。正文里出现字面的闭合标签会提前收尾（见文件头的局限说明）。
 */
export function checkpointBlocksOf(body: string): CheckpointBlocks {
	return {
		skills: parseSkills(blockContentOf(body, "loaded-skills")),
		reads: parseReads(blockContentOf(body, "recent-reads")),
	};
}

/** 一块的两个标签之间的内容；标签缺席或没有闭合时为空串。 */
function blockContentOf(body: string, tag: string): string {
	const open = `<${tag}>`;
	const start = body.indexOf(open);
	if (start < 0) return "";
	const contentStart = start + open.length;
	const end = body.indexOf(`</${tag}>`, contentStart);
	if (end < 0) return "";
	return body.slice(contentStart, end);
}

/** 标签之间的正文：去掉包裹时各加的一个换行，其余原样（正文自己的首尾换行不受影响）。 */
function innerText(inner: string): string {
	let text = inner;
	if (text.startsWith("\n")) text = text.slice(1);
	if (text.endsWith("\n")) text = text.slice(0, -1);
	return text;
}

function attributeOf(attributes: string, name: string): string | undefined {
	return new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1];
}

function parsedBodyOf(attributes: string, inner: string): { body?: string } {
	if (/\btruncated="true"/.test(attributes)) return {};
	const body = innerText(inner);
	return body.length === 0 ? {} : { body };
}

function parseSkills(block: string): LoadedSkill[] {
	const skills: LoadedSkill[] = [];
	for (const match of block.matchAll(/<skill\s([^>]*)>([\s\S]*?)<\/skill>/g)) {
		const attributes = match[1] ?? "";
		const name = attributeOf(attributes, "name");
		const path = attributeOf(attributes, "path");
		if (name === undefined || path === undefined) continue;
		skills.push({ name, path, ...parsedBodyOf(attributes, match[2] ?? "") });
	}
	return skills;
}

function parseReads(block: string): ReadFile[] {
	const reads: ReadFile[] = [];
	for (const match of block.matchAll(/<file\s([^>]*)>([\s\S]*?)<\/file>/g)) {
		const attributes = match[1] ?? "";
		const path = attributeOf(attributes, "path");
		if (path === undefined) continue;
		reads.push({ path, ...parsedBodyOf(attributes, match[2] ?? "") });
	}
	return reads;
}

/** 一次工具调用与它的结果：路径在参数里，正文在按 `toolCallId` 关联到的结果里（decisions §4）。 */
interface ToolExchange {
	path: string;
	/** 结果缺席或正文被清空时缺席——这一条只留路径。 */
	body?: string;
}

function scanExchanges(messages: readonly Message[]): { skills: LoadedSkill[]; reads: ReadFile[] } {
	const exchangeByCallId = new Map<string, ToolExchange>();
	const exchangeList: ToolExchange[] = [];
	for (const message of messages) {
		// 调用按消息顺序登记：没有结果的调用也要留一条路径，且它算在调用发生的那一刻。
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				if (!CHECKPOINT_TOOL_NAMES.has(block.name)) continue;
				const path = block.arguments["path"];
				if (typeof path !== "string" || path.length === 0) continue;
				const exchange: ToolExchange = { path };
				exchangeByCallId.set(block.id, exchange);
				exchangeList.push(exchange);
			}
			continue;
		}
		if (message.role !== "toolResult") continue;
		const exchange = exchangeByCallId.get(message.toolCallId);
		if (exchange === undefined) continue;
		const text = contentText(message.content);
		if (text.length > 0) exchange.body = text;
	}

	const skills: LoadedSkill[] = [];
	const reads: ReadFile[] = [];
	for (const exchange of exchangeList) {
		if (exchange.path.endsWith(SKILL_FILE_SUFFIX)) {
			skills.push({ name: skillNameOf(exchange.path), path: exchange.path, body: exchange.body });
		} else {
			reads.push({ path: exchange.path, body: exchange.body });
		}
	}
	return {
		skills: dedupeNewest(skills, (skill) => skill.path),
		reads: dedupeNewest(reads, (read) => read.path),
	};
}

/** 技能名字 = `SKILL.md` 的父目录名；路径没有父目录时退回路径本身。 */
function skillNameOf(path: string): string {
	const parts = path.split(/[\\/]+/).filter((part) => part.length > 0);
	return parts.length >= 2 ? parts[parts.length - 2]! : path;
}

/**
 * 按路径去重、取最近一次：从后往前扫，先见到的就是新的；再翻回时间序。
 *
 * 时间序是输出顺序：最旧的在前，所以「从最旧的开始降级」是列表头，续传的「新键追加」是列表尾。
 */
function dedupeNewest<T>(entries: readonly T[], keyOf: (entry: T) => string): T[] {
	const seen = new Set<string>();
	const keptNewestFirst: T[] = [];
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index]!;
		const key = keyOf(entry);
		if (seen.has(key)) continue;
		seen.add(key);
		keptNewestFirst.push(entry);
	}
	return keptNewestFirst.reverse();
}

/** 同键取新、新键追加：同键条目移到列表尾（它现在是新的），未见的条目直接追加。 */
function mergeByKey<T>(previous: readonly T[], fresh: readonly T[], keyOf: (entry: T) => string): T[] {
	const merged = [...previous];
	for (const entry of fresh) {
		const index = merged.findIndex((existing) => keyOf(existing) === keyOf(entry));
		if (index >= 0) merged.splice(index, 1);
		merged.push(entry);
	}
	return merged;
}

/** `role === "user"` 且不是检查点，按时间序；正文为空（只有图片）的消息不贡献任何文本。 */
function scanUserMessages(messages: readonly Message[]): string[] {
	const texts: string[] = [];
	for (const message of messages) {
		if (message.role !== "user") continue;
		if (compactionSummaryOf(message) !== undefined) continue;
		const text = contentText(message.content);
		if (text.length > 0) texts.push(text);
	}
	return texts;
}

/** 单条上限：正文为空或超限时返回 undefined（渲染成降级条目）。 */
function withinEntryLimit(body: string | undefined, maxTokens: number): string | undefined {
	if (body === undefined || body.trim().length === 0) return undefined;
	return estimateTextTokens(body) > maxTokens ? undefined : body;
}

function assembleCheckpoint(summary: string, blocks: readonly string[]): string {
	const keptBlocks = blocks.filter((block) => block.length > 0);
	if (keptBlocks.length === 0) return summary;
	return [`<compaction-summary>\n${summary}\n</compaction-summary>`, ...keptBlocks].join("\n\n");
}

/** 一条降级条目正文位置的唯一内容。 */
function entryText(body: string | undefined): string {
	return body ?? TRUNCATED_ENTRY_TEXT;
}

function renderLoadedSkills(skills: readonly LoadedSkill[]): string {
	if (skills.length === 0) return "";
	const entries = skills.map((skill) => {
		const truncated = skill.body === undefined ? ' truncated="true"' : "";
		return `<skill name="${skill.name}" path="${skill.path}"${truncated}>\n${entryText(skill.body)}\n</skill>`;
	});
	return `<loaded-skills>\n${entries.join("\n")}\n</loaded-skills>`;
}

function renderRecentReads(reads: readonly ReadFile[]): string {
	if (reads.length === 0) return "";
	const entries = reads.map((read) => {
		const truncated = read.body === undefined ? ' truncated="true"' : "";
		return `<file path="${read.path}"${truncated}>\n${entryText(read.body)}\n</file>`;
	});
	return `<recent-reads>\n${entries.join("\n")}\n</recent-reads>`;
}

function renderUserMessages(texts: readonly string[], dropped: number): string {
	if (texts.length === 0) return "";
	const kept = texts.length - dropped;
	const head = Math.ceil(kept / 2);
	const tail = kept - head;
	const entries: string[] = [];
	for (let index = 0; index < head; index += 1) {
		entries.push(`<user-message>\n${texts[index]}\n</user-message>`);
	}
	if (dropped > 0) entries.push(`<user-message omitted="${dropped}"/>`);
	for (let index = texts.length - tail; index < texts.length; index += 1) {
		entries.push(`<user-message>\n${texts[index]}\n</user-message>`);
	}
	return `<user-messages>\n${entries.join("\n")}\n</user-messages>`;
}

/**
 * 从最旧的开始逐条降级，直到这一块落回自己的份额；降级不删条目（技能是指令不是数据）。
 *
 * 总量收紧那一步不走这里：它按四块合计反复判断，且顺序固定。
 */
function degradeOldestUntilWithin<T extends { body?: string }>(
	entries: T[],
	budgetTokens: number,
	render: (entries: readonly T[]) => string,
): void {
	while (estimateTextTokens(render(entries)) > budgetTokens) {
		const oldest = entries.findIndex((entry) => entry.body !== undefined);
		if (oldest < 0) return;
		entries[oldest] = { ...entries[oldest]!, body: undefined };
	}
}
