// 会话文件对的存储实现（分层重构 spec §4.4；ADR-0035 起是账本的实现家）：SessionRepository 端口的
// 全部方法 + hold 闸 + removeGate 测试缝 + migrateLegacyStore + 文件对路径规则，全家住这一个文件
// ——按存储域划分，不按端口。
//
// 行、树与投影在这里（ADR-0035）：六种 entry 行的词汇住 session-rows.ts（本目录私有），活跃链投影
// （压缩切口、截短、清空、摘要标签）、树导航（分支图、tip）与诞生写入都是本文件的私有实现——端口把
// 「会话视图 + 记录动词」递出去，domain 一概不认识行。为发布路径上的
// 高频读（load / branchGraph），实现持一张按文件键控、mtime+size 校验的已解析行索引——内部簿记，
// 不外传（先例：它自己的 hold 表）；写路径的追加原地增量更新它。
//
// hold 闸自 SessionManager 迁入（spec §7 步 5；ADR-0023 修订）：「此刻谁在改变这个会话文件对」的
// 签到表是存储实现自己的簿记——domain 连闸的存在都不知道，只见端口方法各自原子的承诺与
// `UnknownSessionError` 的拒绝。manager 的进闸出闸变成了端口方法的原子性；每个触碰文件对的方法
// 对该文件对原子，闸、closing、复活守卫是实现内部细节。
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
// 实现消费 domain 声明的端口与词汇（infra → domain 是允许的边）：错误种类、格式版本、路径语义，
// 以及施加半要用的共享政策与文案（标签对、截短界、清空通知、标题截短）。
import {
	ARG_KEEP_CHARS,
	ARG_TRIM_MARKER,
	ARG_TRIM_THRESHOLD_CHARS,
	ARG_TRIM_TOOLS,
	BRANCH_LABEL_MAX,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	compactionSummaryOf,
	clearedToolResultText,
	type BranchGraph,
	type BranchList,
	type BranchNode,
	type Message,
	type SessionAppendResult,
	type SessionHistory,
	type SessionLedgerView,
	type SessionRecord,
	type Usage,
	UnknownSessionError,
	CURRENT_SESSION_VERSION,
	resolvePath,
	shortenTitle,
} from "@my-agent/domain";
// 构造 options 的声明半住 ./types.ts：接口集中一份，公开面从那里转发。
import type { SessionFileStoreOptions } from "./types.ts";
import {
	isClearToolResultRow,
	isCompactionRow,
	isLeafRow,
	isMessageRow,
	isTrimToolCallArgRow,
	isUsageRow,
	parseJsonlLine,
	type ClearToolResultRow,
	type CompactionRow,
	type LeafRow,
	type MessageRow,
	type SessionRow,
	type TrimToolCallArgRow,
	type UsageRow,
	freshRowId,
} from "./session-rows.ts";

// ============================================================================
// 文件对路径规则（自 session/paths.ts 迁入，spec §2.3：文件对命名规则是存储布局知识）
// ============================================================================

/**
 * 一个 session id 所指的 `.jsonl` 条目流。
 *
 * id→路径规则唯一的安放处：store 里其他所有地方都问这里，不自己拼名字。`storeDir` 是它的 store，
 * **必填**——文件对布局契约的声明半在 domain 的 SessionRepository（诞生命名拼同一条规则），实现
 * 两侧同源。
 */
export function sessionPath(sessionId: string, storeDir: string): string {
	return join(storeDir, `${sessionId}.jsonl`);
}

/** `.jsonl` 在 `absJsonlPath` 的 session 的 `.json` 快照路径——两个文件共享 stem，按 stem 配对。 */
export function sessionRecordPath(absJsonlPath: string): string {
	return absJsonlPath.replace(/\.jsonl$/, ".json");
}

/** `.json` 在 `absJsonPath` 的 session 的 `.jsonl` 流路径——配对的另一半。 */
export function sessionJsonlPath(absJsonPath: string): string {
	return absJsonPath.replace(/\.json$/, ".jsonl");
}

/** 一次查找可以建 key 的路径：已解析，并在文件系统不区分大小写的地方同样折叠。 */
function absPathKey(absPath: string): string {
	const absResolved = resolvePath(absPath);
	return process.platform === "win32" ? absResolved.toLowerCase() : absResolved;
}

// ============================================================================
// 快照与账本的读半
// ============================================================================

const SESSION_READ_BUFFER_SIZE = 1024 * 1024;

/** 整体读取一个 session 的条目流并解析成行。`absFilePath` 已由调用方解析。 */
function parseJsonlFile(absFilePath: string): SessionRow[] {
	if (!existsSync(absFilePath)) return [];

	const sessionRowList: SessionRow[] = [];
	let pending = "";
	const fd = openSync(absFilePath, "r");
	try {
		const decoder = new StringDecoder("utf8");
		const buffer = Buffer.allocUnsafe(SESSION_READ_BUFFER_SIZE);

		for (;;) {
			const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
			if (bytesRead === 0) break;

			pending += decoder.write(buffer.subarray(0, bytesRead));
			let lineStart = 0;
			let newlineIndex = pending.indexOf("\n", lineStart);
			while (newlineIndex !== -1) {
				const row = parseJsonlLine(pending.slice(lineStart, newlineIndex));
				if (row) sessionRowList.push(row);
				lineStart = newlineIndex + 1;
				newlineIndex = pending.indexOf("\n", lineStart);
			}
			pending = pending.slice(lineStart);
		}

		pending += decoder.end();
		const finalRow = parseJsonlLine(pending);
		if (finalRow) sessionRowList.push(finalRow);
	} finally {
		closeSync(fd);
	}

	// 没有结尾换行的最后一行会被下一次追加接上去。
	if (pending) appendFileSync(absFilePath, "\n");
	return sessionRowList;
}

/**
 * 读取 session 的 `.json` 快照，读不了就拒绝。
 *
 * 读不了的文件、缺身份字段的文件、版本不是本构建的文件，答案都一样：不是本构建的 session。拒绝
 * 意味着什么由调用方决定——load 把它变成删掉再抛，发现环节变成跳过。
 *
 * 消息文本里的 "my-agent" 是 {@link SessionRecord} 的身份措辞（APP_NAME 自 domain 迁往组合根后的
 * 内联，分层重构 §2.3）。
 */
function readStateFile(absJsonPath: string): SessionRecord {
	// 2026-11-27：盘上字段从 `workDir` 改名为 `cwd`，版本号不动。旧快照照旧读取，下一次写快照时
	// 自然换成新名字——不需要迁移，也不会因为改名丢掉一个会话。
	const raw = JSON.parse(readFileSync(absJsonPath, "utf8")) as SessionRecord & { workDir?: unknown };
	const cwd = raw.cwd ?? raw.workDir;
	if (
		typeof raw?.id !== "string" ||
		typeof raw?.timestamp !== "string" ||
		typeof cwd !== "string" ||
		cwd === ""
	) {
		throw new Error(`Session file is not a valid my-agent session: ${absJsonPath}`);
	}
	if (raw.version !== CURRENT_SESSION_VERSION) {
		throw new Error(`Session version ${String(raw.version)} is not this build's ${CURRENT_SESSION_VERSION}: ${absJsonPath}`);
	}
	return { ...raw, cwd };
}

// ============================================================================
// prune 与发现冷半（load 的卫生与 getSessionPairList 的实现）
// ============================================================================

/**
 * 删除本构建无法打开的 session 的两半文件。
 *
 * v5 不保留迁移也不隔离：被本构建拒绝的配对是一个永远无法再打开的 session，留着它会让每次列表都
 * 为一个幽灵付代价。触发点是 store 扫描和 load——每个证明配对打不开的读者都移除它，store 保持是
 * 一个 session 清单，而不是同时还是一片坟场。
 */
function pruneSessionFiles(absJsonPath: string, absJsonlPath: string): void {
	try {
		rmSync(absJsonPath, { force: true });
	} catch {
		// 删除失败不能掩盖配对失败的原因；下一次扫描会再试。
	}
	try {
		rmSync(absJsonlPath, { force: true });
	} catch {
		// 同理：反正配对已死，下一次扫描清理这一轮没清掉的。
	}
}

/** 一个 stem 的两个文件，按 store 扫描所见。 */
interface SessionFilePair {
	absJson?: string;
	absJsonl?: string;
}

/**
 * 按 stem 配对一个 store 的文件，并移除本构建打不开的一切。
 *
 * session 是共享一个 stem 的 `.json` + `.jsonl` 配对，`.json` 是提交标记：诞生时它最后写入，所以
 * 未配对的半边是半途夭折的诞生，版本不是本构建的文件是上一代写下的文件。两者都在这里删除——扫描
 * 是唯一走遍每个文件的地方，所以也是唯一一处能不跑第二遍就淘汰打不开的配对的地方。
 *
 * 清除抓不到进行中的诞生：整个函数是一个同步块，诞生（appendMessage 的诞生半）也是一个同步块，一个
 * 进程从不同时跑两者——并发写入的情形不在格式的章程之内。
 */
function settleSessionFiles(absDir: string): { absJsonl: string; record: SessionRecord }[] {
	const pairs = new Map<string, SessionFilePair>();
	for (const file of readdirSync(absDir)) {
		const dot = file.lastIndexOf(".");
		if (dot <= 0) continue;
		const ext = file.slice(dot);
		if (ext !== ".json" && ext !== ".jsonl") continue;
		const pair = pairs.get(file.slice(0, dot)) ?? {};
		if (ext === ".json") pair.absJson = join(absDir, file);
		else pair.absJsonl = join(absDir, file);
		pairs.set(file.slice(0, dot), pair);
	}

	const settled: { absJsonl: string; record: SessionRecord }[] = [];
	for (const pair of pairs.values()) {
		if (pair.absJson === undefined || pair.absJsonl === undefined) {
			pruneSessionFiles(pair.absJson ?? "", pair.absJsonl ?? "");
			continue;
		}
		try {
			const record = readStateFile(pair.absJson);
			// 快照存在时流在法律上不可能是空的——诞生先写完整条日志再写快照——所以空流是半途夭折
			// 的配对。
			if (statSync(pair.absJsonl).size === 0) {
				pruneSessionFiles(pair.absJson, pair.absJsonl);
				continue;
			}
			settled.push({ absJsonl: pair.absJsonl, record });
		} catch {
			pruneSessionFiles(pair.absJson, pair.absJsonl);
		}
	}
	return settled;
}

// ============================================================================
// 旧布局迁移（migrateLegacyStore 随迁，spec §4.4）
// ============================================================================

/**
 * 旧构建写入的遗留布局，跑过它的机器上仍然能找到：
 * `<storeDir>/--<dashed workDir>--/<ISO stamp>_<id>.jsonl`。扁平 store 读不了它——id 埋在文件名
 * 里、藏在时间戳后面——所以第一次触碰 store 时，把每个配对移进扁平根目录并忘掉那些文件夹。
 *
 * 什么都不删：本构建读不了的配对，或目标 id 已被已诞生 session 占用的配对，原地不动；文件夹只在
 * 什么都不剩时才移除。移动每个 store 实例发生一次、惰性触发，在第一个否则会错过遗留配对的查找或
 * 列表时进行——之后，locate 就是一次 stat。
 */
function migrateLegacyStore(storeDir: string): void {
	let direntList: Dirent[];
	try {
		direntList = readdirSync(storeDir, { withFileTypes: true });
	} catch {
		return; // 没有 sessions 目录就是正常的首次运行。
	}
	for (const entry of direntList) {
		if (!entry.isDirectory()) continue;
		const absDir = join(storeDir, entry.name);
		if (!migrateLegacyDirectory(storeDir, absDir)) continue;
		try {
			rmdirSync(absDir);
		} catch {
			// 拿不走的空文件夹无害，不值得为它让启动失败。
		}
	}
}

/** 把 `absDir` 里的每个完整配对移进扁平 store；该目录里配对的东西都不剩时返回 true。 */
function migrateLegacyDirectory(storeDir: string, absDir: string): boolean {
	let names: string[];
	try {
		names = readdirSync(absDir);
	} catch {
		return false;
	}
	let empty = true;
	for (const name of names) {
		if (!name.endsWith(".json")) continue; // 每个配对按其快照（身份那一半）找到
		const absJson = join(absDir, name);
		const absJsonl = sessionJsonlPath(absJson);
		if (!existsSync(absJsonl)) continue;
		let id: string;
		try {
			id = readStateFile(absJson).id;
		} catch {
			empty = false; // 读不了：store 扫描会清理它，这次移动不碰它
			continue;
		}
		const target = sessionPath(id, storeDir);
		if (existsSync(sessionRecordPath(target))) {
			empty = false; // 已诞生的 session 占用了这个 id：旧配对原地不动
			continue;
		}
		try {
			// 先移流，后移快照：两次 rename 之间目标处放着一个未配对的流，所有读者把它读成
			// 「没有这个 session」——绝不会读成半个诞生的 session。被早前中断的一轮遗落在那的流
			// 本来就是这个 id 自己的日志，所以 rename 之前清掉它不会让另一个 session 付出任何代价。
			rmSync(target, { force: true });
			renameSync(absJsonl, target);
			renameSync(absJson, sessionRecordPath(target));
		} catch {
			empty = false;
		}
	}
	return empty;
}

// ============================================================================
// removeGate 测试缝（随迁并保持模块级导出，spec §4.4 / ADR-0023 修订）
// ============================================================================

/**
 * 仅测试的接缝：挂在 remove 的两步 rm 之间，让冒烟测试能把删除钉在中间态上——闸内的写被拒、闸
 * 放行后盘上无残留，这些只有一次可控的删除才能观察得到。生产代码永远不设置它。模块级导出
 * （消费者 smoke-sessions 与 smoke-api 重指 `@my-agent/infra`），不给组合根的构造面添测试参数。
 */
let removeGate: (() => Promise<void>) | undefined;

/** 设置或清除 {@link removeGate}；传 `undefined` 即清除。 */
export function setRemoveGate(gate: (() => Promise<void>) | undefined): void {
	removeGate = gate;
}

// ============================================================================
// 已解析行索引（ADR-0035 的读缓存）：按文件键控、mtime+size 校验、写路径原地增量更新。
// ============================================================================

/** 一份账本的已解析行，连同树与叶子一次算好的索引。 */
interface RowIndex {
	rows: SessionRow[];
	byId: Map<string, SessionRow>;
	/** 每一行已有的孩子数（一切行种类都算）：追加收据的 `branched` 由此 O(1) 作答。 */
	childCounts: Map<string, number>;
	/** 记录与追加共同落位的叶子：leaf 行按它指名的位置解析，其余每种行靠被追加这件事就是位置。 */
	leafId: string | null;
	mtimeMs: number;
	size: number;
}

/** 按 id 索引行。 */
function indexById(rows: SessionRow[]): Map<string, SessionRow> {
	const index = new Map<string, SessionRow>();
	for (const row of rows) index.set(row.id, row);
	return index;
}

/**
 * 文件顺序重放出的叶子位置，与写路径的增量更新用同一条规则：leaf 记录指名对话去了哪；其他每个
 * 种类靠被追加这件事*就是*对话去了哪。文件顺序是最后一句话，所以任何种类的更晚行推翻更早记录所说
 * 的话。记录的 null 是一个自己的位置——「第一条之前」——只有文件不持有的目标（只有手改文件能做到
 * 这一点）才回落到记录自己的树位置，与 `chainOf` 给未知 id 的回答是同一族。
 */
function recordedLeaf(rows: SessionRow[], byId: Map<string, SessionRow>): string | null {
	let leafId: string | null = null;
	for (const row of rows) {
		if (isLeafRow(row)) {
			leafId = row.leafId === null || byId.has(row.leafId) ? row.leafId : (row.parentId ?? null);
		} else {
			leafId = row.id;
		}
	}
	return leafId;
}

function buildRowIndex(rows: SessionRow[], mtimeMs: number, size: number): RowIndex {
	const byId = indexById(rows);
	const childCounts = new Map<string, number>();
	for (const row of rows) {
		if (row.parentId === null) continue;
		childCounts.set(row.parentId, (childCounts.get(row.parentId) ?? 0) + 1);
	}
	return { rows, byId, childCounts, leafId: recordedLeaf(rows, byId), mtimeMs, size };
}

// ============================================================================
// 投影：活跃链 → 会话视图（施加半的唯一家，ADR-0035）
// ============================================================================

/**
 * 从根到 `leafId` 的链，沿 parent 链接上溯，含两端。
 *
 * `leafId` 为 null 表示「第一条之前」并得到空链。没有行持有的 id 与缺失的 id 落到同一个回落值
 * （最后一条行）——这让调用方可以不指名行就遍历整份日志。
 */
function chainOf(rows: SessionRow[], byId: Map<string, SessionRow>, leafId?: string | null): SessionRow[] {
	if (leafId === null) return [];
	let leaf: SessionRow | undefined;
	if (leafId) leaf = byId.get(leafId);
	leaf ??= rows[rows.length - 1];
	if (!leaf) return [];

	const sessionRowList: SessionRow[] = [];
	let current: SessionRow | undefined = leaf;
	while (current) {
		sessionRowList.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	sessionRowList.reverse();
	return sessionRowList;
}

/** 本链上每条 `clear_tool_result` 记录清空的行 id。从链读，不从视图读。 */
function clearedRowIds(chain: SessionRow[]): Set<string> {
	const cleared = new Set<string>();
	for (const row of chain) {
		if (!isClearToolResultRow(row)) continue;
		for (const id of row.clearedEntryIds) cleared.add(id);
	}
	return cleared;
}

/** 本链上每条 `trim_tool_call_arg` 记录指名的行 id。从链读，不从视图读。 */
function trimmedRowIds(chain: SessionRow[]): Set<string> {
	const trimmed = new Set<string>();
	for (const row of chain) {
		if (!isTrimToolCallArgRow(row)) continue;
		for (const id of row.trimmedEntryIds) trimmed.add(id);
	}
	return trimmed;
}

/** 同一行但记录的 tool call 参数被截短，或行原样返回。 */
function trimRow(sessionRow: SessionRow): SessionRow {
	if (!isMessageRow(sessionRow) || sessionRow.message.role !== "assistant") return sessionRow;

	let changed = false;
	const content = sessionRow.message.content.map((block) => {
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
		// 保留的值是 call 原有的 JsonObject，被替换的那个是字符串，所以记录整体仍然是 JSON；这个
		// 类型标注只是重申 block 的形状。
		return { ...block, arguments: trimmed as typeof block.arguments };
	});

	return changed ? { ...sessionRow, message: { ...sessionRow.message, content } } : sessionRow;
}

/** 同一行但 result 正文被替换。图片和其他 block 一起被替换：它们同样是可重取的。 */
function clearRow(sessionRow: SessionRow): SessionRow {
	if (!isMessageRow(sessionRow) || sessionRow.message.role !== "toolResult") return sessionRow;
	return {
		...sessionRow,
		message: { ...sessionRow.message, content: [{ type: "text", text: clearedToolResultText(sessionRow.message.toolName) }] },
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
function contextRowsFrom(chain: SessionRow[]): SessionRow[] {
	let compaction: CompactionRow | null = null;
	for (const row of chain) {
		if (isCompactionRow(row)) compaction = row;
	}
	if (!compaction) return chain;

	const compactionIndex = chain.findIndex((row) => row.id === compaction!.id);
	if (compactionIndex < 0) return chain;

	const sessionRowList: SessionRow[] = [compaction];
	let foundFirstKept = false;
	for (let index = 0; index < compactionIndex; index++) {
		const row = chain[index]!;
		if (row.id === compaction.firstKeptEntryId) foundFirstKept = true;
		if (foundFirstKept) {
			sessionRowList.push(row);
		}
	}
	sessionRowList.push(...chain.slice(compactionIndex + 1));
	return sessionRowList;
}

/** 作用于一条链的三个视图决定，顺序为压缩、截短、清空。 */
function projectedRows(chain: SessionRow[]): SessionRow[] {
	const trimmed = trimmedRowIds(chain);
	const cleared = clearedRowIds(chain);
	if (trimmed.size === 0 && cleared.size === 0) return contextRowsFrom(chain);
	return contextRowsFrom(chain).map((row) => {
		let applied = trimmed.has(row.id) ? trimRow(row) : row;
		if (cleared.has(row.id)) applied = clearRow(applied);
		return applied;
	});
}

/**
 * 把一行被选中的行投影成模型看到的消息。
 *
 * 压缩行代表它替换掉的一切：只有摘要，投影成它所代表的 user turn，并包上 `compactionSummaryOf`
 * 认得的标签——发给 provider 的是 user 消息，所以会话记录用这个形状携带摘要。其他行种类都是
 * 状态而非对话，不贡献任何东西。system prompt 不在其中：它每次请求都从设置和活的工具集重建，所以
 * 没有行需要携带它。
 */
function rowToMessages(sessionRow: SessionRow): Message[] {
	if (isMessageRow(sessionRow)) {
		const message = sessionRow.message;
		// session 文件解析时不做校验，所以手改过的或更旧的文件可能装着 content 为 null 或缺失的
		// 消息。在这里修复它，而不是把 provider 读不了的形状递出去。
		if (message.role === "system" && message.content == null) return [{ ...message, content: "" }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [] }];
		}
		return [message];
	}
	if (isCompactionRow(sessionRow)) {
		const message: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: `${COMPACTION_SUMMARY_PREFIX}${sessionRow.summary}${COMPACTION_SUMMARY_SUFFIX}`,
				},
			],
			timestamp: new Date(sessionRow.timestamp).getTime(),
		};
		return [message];
	}
	return [];
}

/** 一行携带的 usage，无论由哪种行持有。 */
function rowUsage(sessionRow: SessionRow): Usage | undefined {
	if (isMessageRow(sessionRow)) {
		const message = sessionRow.message;
		if (message.role !== "assistant") return undefined;
		return (message as { usage?: Usage }).usage;
	}
	if (isCompactionRow(sessionRow) || isUsageRow(sessionRow)) return sessionRow.usage;
	return undefined;
}

/** 消息是否带内容字段（带 role 的对象 + content 在场）：文案与活动时间的读取都以此为门。 */
function isMessageWithContent(message: Message): boolean {
	return typeof (message as { role?: unknown }).role === "string" && "content" in message;
}

function extractTextContent(message: Message): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block): block is { type: "text"; text: string } => {
			return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text";
		})
		.map((block) => block.text)
		.join(" ");
}

/**
 * 把一份账本投影成会话视图：活跃链上的消息、对齐的行 id 与落账戳、整份文件的 usage 事实、标题
 * 回落与时间戳下限。`load` 与每条记录动词的返回都经过这里——施加半只有一个家。
 */
function projectView(rows: SessionRow[], leafId: string | null): SessionLedgerView {
	const byId = indexById(rows);
	const chain = chainOf(rows, byId, leafId);

	const messageList: Message[] = [];
	const messageIds: (string | null)[] = [];
	const stamps: number[] = [];
	for (const row of projectedRows(chain)) {
		for (const message of rowToMessages(row)) {
			messageList.push(message);
			messageIds.push(isMessageRow(row) ? row.id : null);
			stamps.push(Date.parse(row.timestamp));
		}
	}

	// 检查点行的真实地址：视图里最新切口投影出的摘要消息在 messageIds 占一个 null 位，这个 id 是
	// 那个 null 背后的行——历史分页在页里没有任何真实消息行 id 时拿它当 `before`（切口前的历史
	// 照常可达）。没有切口时缺席。
	let checkpointRowId: string | undefined;
	for (const row of chain) {
		if (isCompactionRow(row)) checkpointRowId = row.id;
	}

	let lastStamp = 0;
	const usageList: Usage[] = [];
	for (const row of rows) {
		const usage = rowUsage(row);
		if (usage) usageList.push(usage);
		if (isMessageRow(row) && typeof row.message.timestamp === "number" && row.message.timestamp > lastStamp) {
			lastStamp = row.message.timestamp;
		}
	}

	// 标题回落：活跃链第一条「shortenTitle 后非空」的 user 消息原文。压缩检查点按形状是 user
	// turn，按说话者不是——靠标签而不是靠 role 识别它。
	let firstUserText: string | undefined;
	for (const message of messageList) {
		if (message.role !== "user" || compactionSummaryOf(message) !== undefined) continue;
		const text = extractTextContent(message);
		if (text.length > 0 && shortenTitleFallback(text)) {
			firstUserText = text;
			break;
		}
	}

	return {
		messages: messageList,
		messageIds,
		stamps,
		leafId,
		...(checkpointRowId === undefined ? {} : { checkpointRowId }),
		usageRecords: usageList,
		...(firstUserText === undefined ? {} : { firstUserText }),
		lastStamp,
	};
}

/** 截短后非空才算标题候选——与 deriveTitle 的判定一致，规则只有一份（domain 的 shortenTitle）。 */
function shortenTitleFallback(text: string): boolean {
	return shortenTitle(text).length > 0;
}

// ============================================================================
// 树导航（自 session/session-manager.ts 平移，ADR-0035：树是账本的形状，导航是它的机械）
// ============================================================================

/** 每行的孩子，按文件顺序，一遍扫完日志建好。 */
function childrenIndex(rows: SessionRow[]): Map<string, SessionRow[]> {
	const index = new Map<string, SessionRow[]>();
	for (const row of rows) {
		if (row.parentId === null) continue;
		const siblings = index.get(row.parentId);
		if (siblings === undefined) index.set(row.parentId, [row]);
		else siblings.push(row);
	}
	return index;
}

/** 一行之下的子树的总和，供分支图与 tip 用。 */
interface SubtreeDescription {
	/** 行下方最新的 tip，没有后续时就是行本身。 */
	tip: string;
	/** 可达一条消息行时为 true，这是孩子算作真实延续的条件。 */
	message: boolean;
}

/** 一个孩子的总和：`entryId` 之下的子树在哪里结束、是否可达消息。按行记忆化。 */
function subtreeDescription(
	byId: Map<string, SessionRow>,
	entryId: string,
	children: Map<string, SessionRow[]>,
	memo: Map<string, SubtreeDescription>,
): SubtreeDescription {
	const cached = memo.get(entryId);
	if (cached !== undefined) return cached;
	// 下降前先放入种子：这是被手改成环的文件绕回来时找到的东西，于是遍历在此结束而不是空转。
	memo.set(entryId, { tip: entryId, message: false });

	const row = byId.get(entryId);
	const descents = (children.get(entryId) ?? []).map((child) =>
		subtreeDescription(byId, child.id, children, memo),
	);
	const described: SubtreeDescription = {
		// 最新的孩子是最后写入的，而文件按写入顺序排列。
		tip: descents.length === 0 ? entryId : descents[descents.length - 1]!.tip,
		message: (row !== undefined && isMessageRow(row)) || descents.some((descent) => descent.message),
	};
	memo.set(entryId, described);
	return described;
}

/** `entryId` 所根的子树的最深 tip：那条工作线会从哪里恢复。 */
function subtreeTip(byId: Map<string, SessionRow>, children: Map<string, SessionRow[]>, entryId: string): string {
	return subtreeDescription(byId, entryId, children, new Map()).tip;
}

/** 一行简短文字，说明一条消息说了什么，供分支切换器的标签。 */
function previewOfMessage(message: Message): string {
	const text = extractTextContent(message).replace(/\s+/g, " ").trim();
	if (text.length === 0) return "";
	return text.length > BRANCH_LABEL_MAX ? `${text.slice(0, BRANCH_LABEL_MAX - 3)}...` : text;
}

/**
 * 日志的分支图：主 list 是活跃链上的 user 消息，`branches` 是离开它的每条路。
 *
 * 图只由 user 消息组成——assistant 回合与状态行被折叠进边里，所以挂载点总是「这条备选从哪个问题
 * 岔出来」。一个孩子只有当消息经它可达时才算延续：状态行——tool result 清空、压缩、leaf 记录——
 * 被穿越下去，回退、收缩视图、再问一次是一个延续，不是两个。
 *
 * 遍历覆盖**每一条**行而不只是当前链的，这让树成为对话的属性而不是叶子当前位置的属性：回退到
 * 第一个问题，更下面的 fork 仍然可以画出来。主 list 由 leafId 决定——挪动 leaf 不改变图的形状，
 * 只改变哪条路平铺成横线。
 *
 * 每条分支按前缀路切分：从挂载点分出去的链外孩子开始，沿唯一的延续走下去，到第一个再分叉的行
 * 为止——它的孩子们各自另起一条路，挂回本路的最后一个节点。于是每个节点在全图恰好出现一次，
 * `branches` 里祖先的路先到，任何一条分支的挂载点在它之前就已发出。子树里一条 user 消息都没有
 * 的路（实践中几乎不会发生）没有节点可挂，被丢弃而不是挂错地方。
 *
 * 每个节点还带 `tail` 落点：它的路上到下一条 user 消息之前的最后一行（中间的状态行也算）。
 * 选中节点时叶子落到这里，下一条消息便接在本回合之后；节点是岔口或下面再没有行时缺席，
 * 叶子落在节点自己身上。
 */
function branchGraphOf(rows: SessionRow[], leafId: string | null): BranchGraph {
	const byId = indexById(rows);
	const chain = chainOf(rows, byId, leafId);
	const onChain = new Set(chain.map((row) => row.id));
	const children = childrenIndex(rows);
	const memo = new Map<string, SubtreeDescription>();

	/** 这行之下的孩子里可达消息的那些：唯一的延续直接走下去，多于一个即分叉。 */
	const reachingChildren = (sessionRow: SessionRow): SessionRow[] =>
		(children.get(sessionRow.id) ?? []).filter(
			(child) => subtreeDescription(byId, child.id, children, memo).message,
		);

	const branchNodeList: BranchNode[] = [];
	const branchListList: BranchList[] = [];

	// 主 list：活跃链上的 user 消息，按链序平铺。沿途记住最后一个节点——链上分叉的备选挂它，
	// 而它必然已发出：主 list 先于任何引用它的分支完成。每个节点的 tail 是链上它到下一条
	// user 消息之间的最后一行（叶子在它后面时就是叶子自己）——选中它，叶子落到那一行。
	let lastUser: string | undefined;
	let lastUserAt = -1;
	let lastUserNode: BranchNode | undefined;
	for (let i = 0; i < chain.length; i += 1) {
		const row = chain[i]!;
		if (isMessageRow(row) && row.message.role === "user") {
			const branchNode: BranchNode = { entryId: row.id, preview: previewOfMessage(row.message) };
			// 结算上一个节点的落点：紧邻（中间没有行）时缺席，叶子落在问题自己身上。
			if (lastUserNode !== undefined && i - 1 > lastUserAt) lastUserNode.tail = chain[i - 1]!.id;
			branchNodeList.push(branchNode);
			lastUser = row.id;
			lastUserAt = i;
			lastUserNode = branchNode;
		}
		// 链上的分叉：被走的孩子就是主 list 自己的延续，其余的各起一条路。挂载点在第一个问题
		// 之前（对话以 assistant 开场的分叉）没有节点可挂，同样被丢弃。
		const kids = reachingChildren(row);
		if (kids.length > 1 && lastUser !== undefined) {
			for (const kid of kids) {
				if (!onChain.has(kid.id)) emitPath(kid, lastUser);
			}
		}
	}
	// 主链最后一节点的落点：链在它后面还有行（叶子坐在回答上）就是那行。
	if (lastUserNode !== undefined && chain.length - 1 > lastUserAt) {
		lastUserNode.tail = chain[chain.length - 1]!.id;
	}
	return { main: branchNodeList, branches: branchListList };

	/** 沿一条链外的路收集 user 节点：唯一的延续走下去，分叉处把孩子们另起成路。 */
	function emitPath(sessionRow: SessionRow, attachTo: string): void {
		const branchNodeList: BranchNode[] = [];
		let attach = attachTo;
		const seen = new Set<string>();
		let current: SessionRow | undefined = sessionRow;
		let lastVisited: SessionRow | undefined;
		while (current !== undefined && !seen.has(current.id)) {
			seen.add(current.id);
			if (isMessageRow(current) && current.message.role === "user") {
				const branchNode: BranchNode = { entryId: current.id, preview: previewOfMessage(current.message) };
				// 上一个节点的落点：走到本节点之前的那一行——紧邻则缺席。
				const previous = branchNodeList.at(-1);
				if (previous !== undefined && lastVisited !== undefined && lastVisited.id !== previous.entryId) {
					previous.tail = lastVisited.id;
				}
				branchNodeList.push(branchNode);
				attach = current.id;
			}
			lastVisited = current;
			const kids = reachingChildren(current);
			if (kids.length > 1) {
				// 分叉：本路到 current 为止，先交自己，再让孩子们各起一条路挂在本路的最后一个
				// 节点上——祖先的路先到，子分支的挂载点于是总已存在。最后一个节点的 tail 缺席：
				// 往下不止一条路，没有唯一的落点，选中它就是从这个节点另起一条路。
				if (branchNodeList.length > 0) branchListList.push({ attachTo, nodes: branchNodeList });
				for (const kid of kids) emitPath(kid, attach);
				return;
			}
			current = kids.length === 1 ? byId.get(kids[0]!.id) : undefined;
		}
		// 路到头了（没有分叉）：最后一个节点的落点是这条路停下的地方——子树 tip，含终端的
		// 状态行；tip 就是它自己（下面什么都没有）时缺席。
		const last = branchNodeList.at(-1);
		if (last !== undefined) {
			const tip = subtreeTip(byId, children, last.entryId);
			if (tip !== last.entryId) last.tail = tip;
		}
		if (branchNodeList.length > 0) branchListList.push({ attachTo, nodes: branchNodeList });
	}
}

// ============================================================================
// 存储实现
// ============================================================================

/**
 * 会话文件对全家：AgentRepository（ADR-0036）的会话文件对那一半——全部方法，加上 hold 闸、
 * 已解析行索引与旧布局迁移。
 *
 * 构造收 store 目录（组合根从 settingsHome 翻译而来，spec §5.1），目录按需创建——第一次诞生写入
 * 时（appendMessage 的诞生半），构造时不建，生产 home 布局零变化。
 */
export class SessionFileStore {
	/** 会话文件对所在的扁平 store 目录——布局契约的声明半（AgentRepository.storeDir）。 */
	readonly storeDir: string;

	/** 旧布局的惰性迁移只做一次：迁移过的 store 不再触碰遗留目录。 */
	private migrated = false;

	/**
	 * 已解析行索引，按文件键控：`load` 整读一次、写路径原地增量更新一行，`branchGraph` /
	 * `moveLeaf` / 记录动词的投影都从这里走，不再重复解析整份流。mtime+size 双校验——外面的手
	 * 改（大小或时间变了）触发整读重建。这张表是易失簿记：重启即空、不落盘、随时可从磁盘重建
	 * （ADR-0027 的「现算不存储」对它同样成立——它是读缓存的形状，不是第二份真相）。
	 */
	private readonly rowIndex = new Map<string, RowIndex>();

	constructor(sessionFileStoreOptions: SessionFileStoreOptions) {
		this.storeDir = sessionFileStoreOptions.storeDir;
	}

	/** 旧布局迁移的惰性触发点：locate 与 getSessionPairList——两个否则会错过遗留配对的读取。 */
	private ensureStoreMigrated(): void {
		if (this.migrated) return;
		this.migrated = true;
		migrateLegacyStore(this.storeDir);
	}

	// ---------------------------------------------------------------- hold 闸

	/**
	 * 此刻谁在改变哪个会话文件对：按**文件键**键控的持有计数表。触碰一对文件的端口方法在自己的
	 * 长度内持闸，remove 是唯一跨 await 的持有者、闸罩它全程。
	 *
	 * 键是会话文件对的规范文件键：以 `.jsonl` 绝对路径经 {@link absPathKey}（resolvePath + win32
	 * 大小写折叠）折叠。id → 文件的解析只在进闸前做一次，此后簿记的领域里没有 id——锁的单位与它
	 * 保护的东西（同一 stem 的 `.json` + `.jsonl`）重合。进闸时发现 `closing` 在场（一次删除正跨着
	 * await），以 `UnknownSessionError` 拒绝——读作「没有这个会话」。同步方法的进出是瞬时的：
	 * 单线程进程里同步块不可被打断，它的意义不是互斥等待，而是与 `closing` 闸的相遇点。热读
	 * （readSnapshot / branchGraph）从不进闸；load 是冷路径唯一的入口，做 I/O 且可能
	 * prune，所以进闸。
	 *
	 * 这张表是易失簿记——重启即空、不落盘、不可重建也不需重建（ADR-0023 修订：它自 SessionManager
	 * 迁入，成为存储实现自己的簿记）。它同时也是**存储原语缺失税**：文件系统没有「存在才写」的原子
	 * 原语（实证：`.scratch/fs-race-test/test.mjs`），「两个写入方不同时碰一对文件」只能靠一张进程内
	 * 的计数表补出来。换成事务型存储的那天——方法变事务、调用方一字不动——这张表该跟着消失。
	 */
	private readonly holds = new Map<string, { holds: number; closing?: Promise<void> }>();

	/**
	 * 进闸：文件键计数 +1；闸正被一次删除占着时，以「没有这个会话」拒绝。返回它立起的条目，让
	 * 唯一跨 await 的持有者（remove）在同一拍挂上 `closing`，而不必回头再查一次表。
	 */
	private enterHold(fileKey: string, sessionId: string): { holds: number; closing?: Promise<void> } {
		const entry = this.holds.get(fileKey);
		if (entry?.closing !== undefined) throw new UnknownSessionError(sessionId);
		const fresh = { holds: (entry?.holds ?? 0) + 1 };
		this.holds.set(fileKey, fresh);
		return fresh;
	}

	/** 出闸：宽容释放（无人持有的文件键无事发生）、归零删条目。 */
	private leaveHold(fileKey: string): void {
		const entry = this.holds.get(fileKey);
		if (entry === undefined) return;
		const remaining = Math.max(0, entry.holds - 1);
		if (remaining === 0) this.holds.delete(fileKey);
		else this.holds.set(fileKey, { holds: remaining });
	}

	/** 以文件键进门的同一层闸括号：进闸、动作、出闸在同一个同步块里完成，嵌套不存在。 */
	private holdingFileKey<T>(fileKey: string, sessionId: string, action: () => T): T {
		this.enterHold(fileKey, sessionId);
		try {
			return action();
		} finally {
			this.leaveHold(fileKey);
		}
	}

	/**
	 * 写前复核提交标记仍在——**复活守卫**：删除完成后陈旧调用方进闸时已撞不到 `closing`，闸条目随
	 * remove 的 finally 整条退场；没有这道复核，一次 append 会把 `.jsonl` 造回来、一次 writeSnapshot
	 * 会把 `.json` 造回去，被删的会话无声诈尸成半个会话。标记不在即以 `UnknownSessionError` 拒绝。
	 */
	private reviveGuard(absJsonl: string): void {
		if (!existsSync(sessionRecordPath(absJsonl))) {
			throw new UnknownSessionError(basename(absJsonl, ".jsonl"));
		}
	}

	// ---------------------------------------------------------------- 行索引的读写

	/** 一份账本的已解析行索引：缓存命中（mtime+size 都没变）直接回答，否则整读重建。 */
	private rowIndexOf(absJsonl: string): RowIndex {
		const key = absPathKey(absJsonl);
		const cached = this.rowIndex.get(key);
		const stats = statSync(absJsonl);
		if (cached !== undefined && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached;
		const index = buildRowIndex(parseJsonlFile(absJsonl), stats.mtimeMs, stats.size);
		this.rowIndex.set(key, index);
		return index;
	}

	/** 整读一份账本并种下索引（load 的读半）：没有结尾换行的最后一行会被下一次追加接上去。 */
	private rowsFromDisk(absJsonl: string): SessionRow[] {
		const index = this.rowIndexOf(absJsonl);
		return index.rows;
	}

	/** 写路径的原地增量：一行落账后把索引推进一步，再补一次 stat 让 mtime+size 回到当前。 */
	private pushRow(absJsonl: string, sessionRow: SessionRow): void {
		const index = this.rowIndex.get(absPathKey(absJsonl));
		if (index === undefined) return;
		index.rows.push(sessionRow);
		index.byId.set(sessionRow.id, sessionRow);
		if (sessionRow.parentId !== null) {
			index.childCounts.set(sessionRow.parentId, (index.childCounts.get(sessionRow.parentId) ?? 0) + 1);
		}
		index.leafId = isLeafRow(sessionRow)
			? (sessionRow.leafId === null || index.byId.has(sessionRow.leafId) ? sessionRow.leafId : (sessionRow.parentId ?? null))
			: sessionRow.id;
		const stats = statSync(absJsonl);
		index.mtimeMs = stats.mtimeMs;
		index.size = stats.size;
	}

	/**
	 * 诞生写入：两文件 `wx`、快照最后写（提交标记）——`appendMessage` 的诞生半与 `forkLedger` 的写
	 * 目标半共用。目录不存在时创建；流写失败不留半对。写完种下行索引，让同一进程的下一次读免于重析。
	 */
	private createPairFiles(absJsonl: string, rows: readonly SessionRow[], sessionRecord: SessionRecord): void {
		mkdirSync(dirname(absJsonl), { recursive: true });
		const fd = openSync(absJsonl, "wx");
		try {
			for (const row of rows) writeFileSync(fd, `${JSON.stringify(row)}\n`);
		} catch (error) {
			// 没能落盘的流什么也不留下；下一次有闸门的写入从同一份内存日志重试诞生。
			closeSync(fd);
			rmSync(absJsonl, { force: true });
			throw error;
		}
		closeSync(fd);
		const absTemp = `${sessionRecordPath(absJsonl)}.${process.pid}.tmp`;
		const metaFd = openSync(absTemp, "wx");
		try {
			writeFileSync(metaFd, `${JSON.stringify(sessionRecord, null, "\t")}\n`);
		} finally {
			closeSync(metaFd);
		}
		renameSync(absTemp, sessionRecordPath(absJsonl));
		const stats = statSync(absJsonl);
		this.rowIndex.set(absPathKey(absJsonl), buildRowIndex([...rows], stats.mtimeMs, stats.size));
	}

	// ---------------------------------------------------------------- 端口方法

	locate(id: string): string | undefined {
		this.ensureStoreMigrated();
		const absJsonl = sessionPath(id, this.storeDir);
		// 流旁边的 `.json` 快照是诞生的提交标记，它的存在才是「配对存在」的那一半。快照没了的名字
		// 回答 `undefined`，每个调用方读作「没有这个 session」；流没了的快照是一次半途夭折的诞生，
		// load 被要求打开它时会清除。
		return existsSync(sessionRecordPath(absJsonl)) ? absJsonl : undefined;
	}

	isDeleting(id: string): boolean {
		const absPath = this.locate(id);
		if (absPath === undefined) return false;
		return this.holds.get(absPathKey(absPath))?.closing !== undefined;
	}

	load(
		absPath: string,
		at?: { id: string | null; descend?: boolean },
	): { record: SessionRecord; view: SessionLedgerView } {
		const resolved = resolvePath(absPath);
		// 路径可指两半中的任何一个：手里拿着 `.json` 的调用方传它，流在同一 stem 上找到。
		const absJsonl = resolved.endsWith(".json") ? sessionJsonlPath(resolved) : resolved;
		const absJson = sessionRecordPath(absJsonl);
		const id = basename(absJsonl, ".jsonl");
		let sessionRecord: SessionRecord;
		let sessionRowList: SessionRow[];
		try {
			const held = this.holdingFileKey(absPathKey(absJsonl), id, () => {
				if (!existsSync(absJsonl)) {
					// 无论如何都是未配对：清掉存在的半边，拒绝打开。
					if (existsSync(absJson)) pruneSessionFiles(absJson, absJsonl);
					throw new UnknownSessionError(id);
				}
				let sessionRecord: SessionRecord;
				try {
					sessionRecord = readStateFile(absJson);
				} catch {
					pruneSessionFiles(absJson, absJsonl);
					throw new UnknownSessionError(id);
				}
				const parsed = this.rowsFromDisk(absJsonl);
				if (parsed.length === 0) {
					// 快照存在时条目流在法律上不能是空的：诞生是两边一起写的，空流就是半途夭折的配对。
					// 和其他情况一样清掉。
					pruneSessionFiles(absJson, absJsonl);
					throw new UnknownSessionError(id);
				}
				return { record: sessionRecord, rows: parsed };
			});
			sessionRecord = held.record;
			sessionRowList = held.rows;
		} catch (error) {
			// 撞闸（进闸时的 closing 在场）已经是正确的种类；其余的打开失败——契约 #2——也读作
			// 「没有这个会话」。
			if (error instanceof UnknownSessionError) throw error;
			throw new UnknownSessionError(id);
		}
		// `at` 的解析在 UnknownSessionError 的包裹之外：目标未知的 `Entry <id> not found` 与
		// 「没有这个会话」是两种失败，调用方（getBranchTip 的问法）区分它们。
		const leafId = this.resolveLoadLeaf(sessionRowList, at);
		return { record: sessionRecord, view: projectView(sessionRowList, leafId) };
	}

	/** `at` 到叶子位置的解析：缺席即文件记录的位置；指名即该行（descend 时走到子树的 tip）。 */
	private resolveLoadLeaf(rows: SessionRow[], at?: { id: string | null; descend?: boolean }): string | null {
		if (at === undefined) return recordedLeaf(rows, indexById(rows));
		if (at.id === null) return null;
		const byId = indexById(rows);
		if (!byId.has(at.id)) throw new Error(`Entry ${at.id} not found`);
		return at.descend === true ? subtreeTip(byId, childrenIndex(rows), at.id) : at.id;
	}

	readSnapshot(absPath: string): SessionRecord {
		const resolved = resolvePath(absPath);
		// 快照读半：不 prune、不进闸（读不拿锁）。打不开以普通错误拒绝——调用方决定怎么读它
		// （fork 的源半、recordedOnDisk、发现环节的尽力而为各不相同）。
		return readStateFile(resolved.endsWith(".jsonl") ? sessionRecordPath(resolved) : resolved);
	}

	writeSnapshot(absJsonl: string, sessionRecord: SessionRecord): void {
		const resolved = resolvePath(absJsonl);
		this.reviveGuard(resolved);
		this.holdingFileKey(absPathKey(resolved), basename(resolved, ".jsonl"), () => {
			// 整体重写 `.json` 快照：写一个同目录的 temp 文件，再 rename 盖到快照上——读者要么看到
			// 旧快照要么看到新快照，绝不会看到撕裂的。
			const absJson = sessionRecordPath(resolved);
			const absTemp = `${absJson}.${process.pid}.tmp`;
			const fd = openSync(absTemp, "wx");
			try {
				writeFileSync(fd, `${JSON.stringify(sessionRecord, null, "\t")}\n`);
			} finally {
				closeSync(fd);
			}
			renameSync(absTemp, absJson);
		});
	}

	async remove(id: string): Promise<void> {
		this.ensureStoreMigrated();
		const absPath = this.locate(id);
		if (absPath === undefined) throw new UnknownSessionError(id);
		const fileKey = absPathKey(absPath);
		const entry = this.enterHold(fileKey, id);
		const closing = (async () => {
			// 两步 rm 的顺序是刻意的：先删 `.json`（诞生的提交标记），后删 `.jsonl`（流）。`.json`
			// 先走，两步 rm 之间到达的一切新写入方都查 state、都读到「不存在」——中间态读作半途夭折
			// 的诞生，由既有扫描自愈。两步 rm 都带 `force`：扫描自愈可能在 rm 的 await 窗口里抢先
			// 清掉另一半——文件已被删掉就是删除已经达成。
			await rm(sessionRecordPath(absPath), { force: true });
			if (removeGate !== undefined) await removeGate();
			await rm(absPath, { force: true });
		})();
		entry.closing = closing;
		try {
			await closing;
		} finally {
			this.holds.delete(fileKey);
			this.rowIndex.delete(fileKey);
		}
	}

	async getSessionPairList(): Promise<{ absJsonl: string; record: SessionRecord }[]> {
		this.ensureStoreMigrated();
		// 缺失或读不了的目录是正常的首次运行/不可读的 store：发现是尽力而为，回答空表（与迁移前的
		// existsSync 守卫 + try/catch 同一答案）。
		try {
			return settleSessionFiles(this.storeDir);
		} catch {
			return [];
		}
	}

	appendMessage(
		absJsonl: string,
		message: Message,
		request: { id: string; record: SessionRecord; birth: boolean },
	): SessionAppendResult {
		const resolved = resolvePath(absJsonl);
		const absJson = sessionRecordPath(resolved);
		const id = basename(resolved, ".jsonl");
		// 诞生闸（ADR-0035 决定 6）：配对缺席且调用方记得自己尚未诞生时建对——先写行后写快照，
		// 提交标记最后写。半途夭折的诞生留下未配对的半边，由 store 扫描清除而不是保留。
		if (!existsSync(absJson)) {
			// 复活守卫的相遇点：配对缺席而袋记得自己诞生过，是一次删除完成后的陈旧追加——
			// 读作「没有这个会话」，绝不把文件对造回来。
			if (!request.birth) throw new UnknownSessionError(id);
			if (message.role !== "user" && message.role !== "assistant") {
				// 不可达边缘（引擎的回显顺序保证 assistant 先于 toolResult，而 assistant 会诞生）：
				// 诞生被角色拒绝的追加不落盘，收据如实报告——调用方的袋照常推进，文件不动。
				return { id: request.id, branched: false, at: Date.now(), created: false };
			}
			const timestamp = new Date().toISOString();
			const messageRow: MessageRow = { type: "message", id: request.id, parentId: null, timestamp, message };
			this.holdingFileKey(absPathKey(resolved), id, () => {
				this.createPairFiles(resolved, [messageRow], request.record);
			});
			return { id: messageRow.id, branched: false, at: Date.parse(timestamp), created: true };
		}
		// 复活守卫先于闸（与今天同一顺序）：已诞生的会话的追加一律以提交标记在场为前提。
		this.reviveGuard(resolved);
		return this.holdingFileKey(absPathKey(resolved), id, (): SessionAppendResult => {
			const index = this.rowIndexOf(resolved);
			const parentId = index.leafId;
			// 分支裁决在追加之前：原始孩子数（leaf 记录也算）说清这次追加是不是一条新的备选。
			const branched = parentId !== null && (index.childCounts.get(parentId) ?? 0) > 0;
			const rowId = index.byId.has(request.id) ? freshRowId(index.byId) : request.id;
			const timestamp = new Date().toISOString();
			const messageRow: MessageRow = { type: "message", id: rowId, parentId, timestamp, message };
			appendFileSync(resolved, `${JSON.stringify(messageRow)}\n`);
			this.pushRow(resolved, messageRow);
			return { id: messageRow.id, branched, at: Date.parse(timestamp), created: false };
		});
	}

	recordCompaction(
		absJsonl: string,
		record: { summary: string; firstKeptId: string | null; tokensBefore: number; usage?: Usage },
	): SessionLedgerView {
		const resolved = resolvePath(absJsonl);
		this.reviveGuard(resolved);
		return this.holdingFileKey(absPathKey(resolved), basename(resolved, ".jsonl"), () => {
			const index = this.rowIndexOf(resolved);
			const rowId = freshRowId(index.byId);
			const compactionRow: CompactionRow = {
				type: "compaction",
				id: rowId,
				parentId: index.leafId,
				timestamp: new Date().toISOString(),
				summary: record.summary,
				// firstKeptId 为 null 表示这次压缩不保留任何更早的行，检查点就是剩下的全部历史，
				// 条目指向自己。
				firstKeptEntryId: record.firstKeptId ?? rowId,
				tokensBefore: record.tokensBefore,
				...(record.usage === undefined ? {} : { usage: record.usage }),
			};
			appendFileSync(resolved, `${JSON.stringify(compactionRow)}\n`);
			this.pushRow(resolved, compactionRow);
			return projectView(index.rows, compactionRow.id);
		});
	}

	recordTrimmedArgs(absJsonl: string, record: { ids: readonly string[]; tokensBefore: number }): SessionLedgerView {
		return this.recordStateRow(absJsonl, (rowId, parentId, timestamp) => ({
			type: "trim_tool_call_arg",
			id: rowId,
			parentId,
			timestamp,
			trimmedEntryIds: [...record.ids],
			tokensBefore: record.tokensBefore,
		} satisfies TrimToolCallArgRow));
	}

	recordClearedResults(absJsonl: string, record: { ids: readonly string[]; tokensBefore: number }): SessionLedgerView {
		return this.recordStateRow(absJsonl, (rowId, parentId, timestamp) => ({
			type: "clear_tool_result",
			id: rowId,
			parentId,
			timestamp,
			clearedEntryIds: [...record.ids],
			tokensBefore: record.tokensBefore,
		} satisfies ClearToolResultRow));
	}

	recordUsage(absJsonl: string, record: { operation: string; model: string; usage: Usage }): SessionLedgerView {
		return this.recordStateRow(absJsonl, (rowId, parentId, timestamp) => ({
			type: "usage",
			id: rowId,
			parentId,
			timestamp,
			operation: record.operation,
			model: record.model,
			usage: record.usage,
		} satisfies UsageRow));
	}

	/** 状态行的共同写法：生成 id、挂在当前叶子之下、追加、增量推进索引、返回重投影视图。 */
	private recordStateRow(
		absJsonl: string,
		build: (rowId: string, parentId: string | null, timestamp: string) => SessionRow,
	): SessionLedgerView {
		const resolved = resolvePath(absJsonl);
		this.reviveGuard(resolved);
		return this.holdingFileKey(absPathKey(resolved), basename(resolved, ".jsonl"), () => {
			const index = this.rowIndexOf(resolved);
			const rowId = freshRowId(index.byId);
			const row = build(rowId, index.leafId, new Date().toISOString());
			appendFileSync(resolved, `${JSON.stringify(row)}\n`);
			this.pushRow(resolved, row);
			return projectView(index.rows, row.id);
		});
	}

	moveLeaf(absJsonl: string, id: string | null, descend?: boolean): SessionLedgerView {
		const resolved = resolvePath(absJsonl);
		this.reviveGuard(resolved);
		return this.holdingFileKey(absPathKey(resolved), basename(resolved, ".jsonl"), () => {
			const index = this.rowIndexOf(resolved);
			let target: string | null;
			if (id === null) {
				target = null;
			} else {
				if (!index.byId.has(id)) throw new Error(`Entry ${id} not found`);
				target = descend === true ? subtreeTip(index.byId, childrenIndex(index.rows), id) : id;
			}
			// 已在位置不写：一串 no-op 移动不花任何文件，与 state setter 对自己的写入施加的守卫相同。
			if (target === index.leafId) return projectView(index.rows, index.leafId);
			const leafRow: LeafRow = {
				type: "leaf",
				id: freshRowId(index.byId),
				parentId: index.leafId,
				timestamp: new Date().toISOString(),
				leafId: target,
			};
			appendFileSync(resolved, `${JSON.stringify(leafRow)}\n`);
			this.pushRow(resolved, leafRow);
			return projectView(index.rows, target);
		});
	}

	branchGraph(absJsonl: string): BranchGraph {
		const resolved = resolvePath(absJsonl);
		// 热读不进闸（与 readSnapshot 同一裁定）：索引的 mtime+size 校验回答「文件动没动」。
		const index = this.rowIndexOf(resolved);
		return branchGraphOf(index.rows, index.leafId);
	}

	loadHistoryPage(absJsonl: string, options: { before: string; limit: number }): SessionHistory {
		const resolved = resolvePath(absJsonl);
		// 热读不进闸（与 branchGraph 同一裁定）：索引的 mtime+size 校验回答「文件动没动」。
		const index = this.rowIndexOf(resolved);
		if (!index.byId.has(options.before)) {
			throw new Error(`Entry ${options.before} not found`);
		}
		// 游标所在行的祖先链（根→before，含两端）。这是**原始链**读法：行按文件里写下的原样交付，
		// 投影（切口、清空、截短）在这里一步也不发生——会话历史浏览说的是写过的，不是发过的。
		const chain = chainOf(index.rows, index.byId, options.before);
		// 链的最后一行是 before 自己；页取它之前的消息行里最靠近 before 的 limit 条。
		const messageRowList = chain.slice(0, -1).filter(isMessageRow);
		const start = Math.max(0, messageRowList.length - options.limit);
		const pageRowList = messageRowList.slice(start);
		return {
			messageList: pageRowList.map((row) => row.message),
			entryIdList: pageRowList.map((row) => row.id),
			hasMore: start > 0,
		};
	}

	forkLedger(source: string, target: string, atId: string | null, sessionRecord: SessionRecord): void {
		const absSourceJsonl = resolvePath(source);
		const absTargetJsonl = resolvePath(target);
		// 源半是哑读（不走 prune 编排——今天 fork 不 prune，复用它会是行为变化）：快照读不了以普通
		// 错误拒绝，空源与未知 id 由这里拼出指名了源的那两句话。
		const absSource = absSourceJsonl.endsWith(".json") ? sessionJsonlPath(absSourceJsonl) : absSourceJsonl;
		const sourceMeta = readStateFile(sessionRecordPath(absSource));
		const sourceRows = parseJsonlFile(absSource);
		if (sourceRows.length === 0) {
			throw new Error(`Cannot fork: source session file is empty or invalid: ${absSourceJsonl}`);
		}

		const branch = atId === null ? sourceRows : chainOf(sourceRows, indexById(sourceRows), atId);
		if (atId !== null && branch.length === 0) {
			throw new Error(`Session ${sourceMeta.id} has no entry ${atId}`);
		}

		const targetId = basename(absTargetJsonl, ".jsonl");
		// 写目标半在闸内：两文件 `wx`、快照最后写（提交标记）。
		this.holdingFileKey(absPathKey(absTargetJsonl), targetId, () => {
			this.createPairFiles(absTargetJsonl, branch, sessionRecord);
		});
	}

	mtimeOf(absJsonl: string): number {
		return statSync(resolvePath(absJsonl)).mtimeMs;
	}
}
