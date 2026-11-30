// @my-agent/infra 的存储实现（2026-11-29 起只有这一份实现与 llm/ 网络机械两块）：domain 唯一端口
// `AgentRepository`（ADR-0036）的全部方法直接写在下方这一个类上——会话文件对、home JSON 文件族、
// tool-results 归档、项目指示收集、技能收集与出生落点的目录校验。曾经按存储域分成的五个类
// （session-store / home-json / tool-results / project-instructions / skill-store）与组合类
// AgentFileStore 已合并：这里没有转发层，方法体就是实现。
//
// 端口面的形状（ADR-0035）：domain 在边界上只见「会话视图 + 记录动词」，六种 entry JSON、树与投影是
// 本文件的私有实现。读一面 `load` 收会话视图，写一面是记录动词（`appendMessage` / `recordXxx` /
// `moveLeaf` / `forkLedger`），除追加快据外一律返回重投影后的视图——施加半只有一个家。
//
// hold 契约三条（ADR-0023 修订）：每个触碰文件对的方法对该文件对原子；撞闸、复活守卫失败、load 打
// 不开、remove 未知 id 一律读作「没有这个会话」（`UnknownSessionError` 归 domain 声明）；load 是一
// 次可能删除文件的读取——打不开的配对先 prune 再抛。
//
// 文件对布局契约：店是**扁平**目录，id 就是地址——`<storeDir>/<id>.jsonl` 装*说过什么*，
// `<storeDir>/<id>.json` 装*是什么*（诞生的提交标记，最后写）。
import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
	appendFileSync,
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
// 实现消费 domain 声明的端口与词汇（infra → domain 是允许的边）：错误种类、格式版本、路径语义，
// 以及施加半要用的共享政策与文案（标签对、截短界、清空通知、标题截短），还有项目指示与技能的位置
// 约定（ADR-0038、ADR-0042）。
import {
	addUsageSummary,
	ARG_KEEP_CHARS,
	ARG_TRIM_MARKER,
	ARG_TRIM_THRESHOLD_CHARS,
	ARG_TRIM_TOOLS,
	BRANCH_LABEL_MAX,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	compactionSummaryOf,
	clearedToolResultText,
	EMPTY_USAGE_SUMMARY,
	GLOBAL_SKILLS_DIR,
	nestedInstructionOf,
	PROJECT_INSTRUCTION_FILES,
	PROJECT_SKILLS_DIR,
	SKILL_FILE_NAME,
	shortenTitle,
	CURRENT_SESSION_VERSION,
	resolvePath,
	type AgentRepository,
	type BranchGraph,
	type BranchList,
	type BranchNode,
	type Message,
	type ProjectInstructionFile,
	type SessionAppendResult,
	type SessionHistory,
	type SessionLedgerView,
	type SessionRecord,
	type Skill,
	type Usage,
	type UsageSummary,
	UnknownSessionError,
} from "@my-agent/domain";
// 类型之家（2026-11-29 自本文件拆出）：构造 options 与账本的行词汇都住 ./types.ts，实现这里只
// 使用它们；包门面经 ./index.ts 转发公开的那一份。
import type {
	AgentFileStoreOptions,
	ClearToolResultJson,
	CompactionJson,
	InstructionJson,
	LeafJson,
	MessageJson,
	JsonIndex,
	SessionFilePair,
	SessionJson,
	SubtreeDescription,
	TrimToolCallArgJson,
	UsageJson,
} from "./types.ts";

// ============================================================================
// 会话账本的 JSON 词汇谓词（形状住 ./types.ts；ADR-0035 起是 infra 的私有实现）
// ============================================================================

function isMessageJson(sessionJson: SessionJson): sessionJson is MessageJson {
	return sessionJson.type === "message";
}

function isCompactionJson(sessionJson: SessionJson): sessionJson is CompactionJson {
	return sessionJson.type === "compaction";
}

function isClearToolResultJson(sessionJson: SessionJson): sessionJson is ClearToolResultJson {
	return sessionJson.type === "clear_tool_result";
}

function isTrimToolCallArgJson(sessionJson: SessionJson): sessionJson is TrimToolCallArgJson {
	return sessionJson.type === "trim_tool_call_arg";
}

function isLeafJson(sessionJson: SessionJson): sessionJson is LeafJson {
	return sessionJson.type === "leaf";
}

function isUsageJson(sessionJson: SessionJson): sessionJson is UsageJson {
	return sessionJson.type === "usage";
}

function isInstructionJson(sessionJson: SessionJson): sessionJson is InstructionJson {
	return sessionJson.type === "instruction";
}

/** 解析一行 JSONL，失败返回 null：一行读不了不能让 session 其余部分也读不了。 */
function parseJsonlLine(line: string): SessionJson | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as SessionJson;
	} catch {
		return null;
	}
}

/** 未被任何行占用的短 id。`knownIds` 是按 id 查行的索引（Map 或 Set——只问 `has`）。 */
function freshJsonId(knownIds: { has(id: string): boolean }): string {
	for (let attempt = 0; attempt < 100; attempt++) {
		const id = randomUUID().slice(0, 8);
		if (!knownIds.has(id)) return id;
	}
	return randomUUID();
}

// ============================================================================
// 文件对路径规则（spec §2.3：文件对命名规则是存储布局知识）
// ============================================================================

/**
 * 一个 session id 所指的 `.jsonl` 条目流。
 *
 * id→路径规则唯一的安放处：store 里其他所有地方都问这里，不自己拼名字。`storeDir` 是它的 store，
 * **必填**——文件对布局契约的声明半在 domain 的 `AgentRepository`（诞生命名拼同一条规则），实现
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
function sessionJsonlPath(absJsonPath: string): string {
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
function parseJsonlFile(absFilePath: string): SessionJson[] {
	if (!existsSync(absFilePath)) return [];

	const sessionJsonList: SessionJson[] = [];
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
				const json = parseJsonlLine(pending.slice(lineStart, newlineIndex));
				if (json) sessionJsonList.push(json);
				lineStart = newlineIndex + 1;
				newlineIndex = pending.indexOf("\n", lineStart);
			}
			pending = pending.slice(lineStart);
		}

		pending += decoder.end();
		const finalJson = parseJsonlLine(pending);
		if (finalJson) sessionJsonList.push(finalJson);
	} finally {
		closeSync(fd);
	}

	// 没有结尾换行的最后一行会被下一次追加接上去。
	if (pending) appendFileSync(absFilePath, "\n");
	return sessionJsonList;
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
// 旧布局迁移（spec §4.4 随迁）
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
// removeGate 测试缝（ADR-0023 修订）
// ============================================================================

/**
 * 仅测试的接缝：挂在 remove 的两步 rm 之间，让冒烟测试能把删除钉在中间态上——闸内的写被拒、闸
 * 放行后盘上无残留，这些只有一次可控的删除才能观察得到。生产代码永远不设置它。模块级导出
 * （消费者 smoke-sessions 与 smoke-api 重指本包），不给组合根的构造面添测试参数。
 */
let removeGate: (() => Promise<void>) | undefined;

/** 设置或清除 {@link removeGate}；传 `undefined` 即清除。 */
export function setRemoveGate(gate: (() => Promise<void>) | undefined): void {
	removeGate = gate;
}

// ============================================================================
// 账本的重放与索引（不缓存）：每次操作从盘上现读现析，一次算好树与叶子。
// ============================================================================

/** 按 id 索引行。 */
function indexById(jsons: SessionJson[]): Map<string, SessionJson> {
	const index = new Map<string, SessionJson>();
	for (const json of jsons) index.set(json.id, json);
	return index;
}

/**
 * 文件顺序重放出的叶子位置：leaf 记录指名对话去了哪；其他每个种类靠被追加这件事*就是*对话去了哪。
 * 文件顺序是最后一句话，所以任何种类的更晚行推翻更早记录所说的话。记录的 null 是一个自己的位置
 * ——「第一条之前」——只有文件不持有的目标（只有手改文件能做到这一点）才回落到记录自己的树位置，
 * 与 `chainOf` 给未知 id 的回答是同一族。
 */
function recordedLeaf(jsons: SessionJson[], byId: Map<string, SessionJson>): string | null {
	let leafId: string | null = null;
	for (const json of jsons) {
		if (isLeafJson(json)) {
			leafId = json.leafId === null || byId.has(json.leafId) ? json.leafId : (json.parentId ?? null);
		} else {
			leafId = json.id;
		}
	}
	return leafId;
}

function buildJsonIndex(jsons: SessionJson[]): JsonIndex {
	const byId = indexById(jsons);
	const childCounts = new Map<string, number>();
	for (const json of jsons) {
		if (json.parentId === null) continue;
		childCounts.set(json.parentId, (childCounts.get(json.parentId) ?? 0) + 1);
	}
	return { jsons, byId, childCounts, leafId: recordedLeaf(jsons, byId) };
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
function chainOf(jsons: SessionJson[], byId: Map<string, SessionJson>, leafId?: string | null): SessionJson[] {
	if (leafId === null) return [];
	let leaf: SessionJson | undefined;
	if (leafId) leaf = byId.get(leafId);
	leaf ??= jsons[jsons.length - 1];
	if (!leaf) return [];

	const sessionJsonList: SessionJson[] = [];
	let current: SessionJson | undefined = leaf;
	while (current) {
		sessionJsonList.push(current);
		current = current.parentId ? byId.get(current.parentId) : undefined;
	}
	sessionJsonList.reverse();
	return sessionJsonList;
}

/** 本链上每条 `clear_tool_result` 记录清空的行 id。从链读，不从视图读。 */
function clearedJsonIds(chain: SessionJson[]): Set<string> {
	const cleared = new Set<string>();
	for (const json of chain) {
		if (!isClearToolResultJson(json)) continue;
		for (const id of json.clearedEntryIds) cleared.add(id);
	}
	return cleared;
}

/** 本链上每条 `trim_tool_call_arg` 记录指名的行 id。从链读，不从视图读。 */
function trimmedJsonIds(chain: SessionJson[]): Set<string> {
	const trimmed = new Set<string>();
	for (const json of chain) {
		if (!isTrimToolCallArgJson(json)) continue;
		for (const id of json.trimmedEntryIds) trimmed.add(id);
	}
	return trimmed;
}

/** 同一行但记录的 tool call 参数被截短，或行原样返回。 */
function trimJson(sessionJson: SessionJson): SessionJson {
	if (!isMessageJson(sessionJson) || sessionJson.message.role !== "assistant") return sessionJson;

	let changed = false;
	const content = sessionJson.message.content.map((block) => {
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

	return changed ? { ...sessionJson, message: { ...sessionJson.message, content } } : sessionJson;
}

/** 同一行但 result 正文被替换。图片和其他 block 一起被替换：它们同样是可重取的。 */
function clearJson(sessionJson: SessionJson): SessionJson {
	if (!isMessageJson(sessionJson) || sessionJson.message.role !== "toolResult") return sessionJson;
	return {
		...sessionJson,
		message: { ...sessionJson.message, content: [{ type: "text", text: clearedToolResultText(sessionJson.message.toolName) }] },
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
function contextJsonsFrom(chain: SessionJson[]): SessionJson[] {
	let compaction: CompactionJson | null = null;
	for (const json of chain) {
		if (isCompactionJson(json)) compaction = json;
	}
	if (!compaction) return chain;

	const compactionIndex = chain.findIndex((json) => json.id === compaction!.id);
	if (compactionIndex < 0) return chain;

	const sessionJsonList: SessionJson[] = [compaction];
	let foundFirstKept = false;
	for (let index = 0; index < compactionIndex; index++) {
		const json = chain[index]!;
		if (json.id === compaction.firstKeptEntryId) foundFirstKept = true;
		if (foundFirstKept) {
			sessionJsonList.push(json);
		}
	}
	sessionJsonList.push(...chain.slice(compactionIndex + 1));
	return sessionJsonList;
}

/** 作用于一条链的三个视图决定，顺序为压缩、截短、清空。 */
function projectedJsons(chain: SessionJson[]): SessionJson[] {
	const trimmed = trimmedJsonIds(chain);
	const cleared = clearedJsonIds(chain);
	if (trimmed.size === 0 && cleared.size === 0) return contextJsonsFrom(chain);
	return contextJsonsFrom(chain).map((json) => {
		let applied = trimmed.has(json.id) ? trimJson(json) : json;
		if (cleared.has(json.id)) applied = clearJson(applied);
		return applied;
	});
}

/**
 * 把一行被选中的行投影成模型看到的消息。
 *
 * 压缩行代表它替换掉的一切：只有摘要，投影成它所代表的 user turn，并包上 `compactionSummaryOf`
 * 认得的标签——发给 provider 的是 user 消息，所以会话记录用这个形状携带摘要。懒加载行同理贡献一条
 * user 消息（正文已带 `<system-reminder>` 外框），也不挂行 id。其他行种类都是纯状态，不贡献任何东西。
 * system prompt 不在其中：它每次请求都从设置和活的工具集重建，所以没有行需要携带它。
 */
function jsonToMessages(sessionJson: SessionJson): Message[] {
	if (isMessageJson(sessionJson)) {
		const message = sessionJson.message;
		// 消息自己带行地址（`Message.id`）：行 id 是行的事，视图把它挂上去，消费方就不必再维护
		// 一份与 messages 逐位对齐的平行数组。
		// session 文件解析时不做校验，所以手改过的或更旧的文件可能装着 content 为 null 或缺失的
		// 消息。在这里修复它，而不是把 provider 读不了的形状递出去。
		if (message.role === "system" && message.content == null) return [{ ...message, content: "", id: sessionJson.id }];
		if (
			(message.role === "user" || message.role === "assistant" || message.role === "toolResult") &&
			message.content == null
		) {
			return [{ ...message, content: [], id: sessionJson.id }];
		}
		return [{ ...message, id: sessionJson.id }];
	}
	if (isCompactionJson(sessionJson)) {
		const message: Message = {
			role: "user",
			content: [
				{
					type: "text",
					text: `${COMPACTION_SUMMARY_PREFIX}${sessionJson.summary}${COMPACTION_SUMMARY_SUFFIX}`,
				},
			],
			timestamp: new Date(sessionJson.timestamp).getTime(),
		};
		return [message];
	}
	if (isInstructionJson(sessionJson)) {
		// 懒加载行（第七种）与压缩行同一先例：它是状态的投影，不是一条消息行——所以正文原样交给
		// 模型、消息上没有 `id`。外框与标题由 domain 拼好写在 `text` 里，这里不认识 `<system-reminder>`。
		const message: Message = {
			role: "user",
			content: [{ type: "text", text: sessionJson.text }],
			timestamp: new Date(sessionJson.timestamp).getTime(),
		};
		return [message];
	}
	return [];
}

/**
 * 写盘前摘掉视图给消息挂的行地址。
 *
 * `id` 是投影的产物（`jsonToMessages`），行的正文自己不该再持有一份——否则同一个 id 会在文件里
 * 出现两遍，而它们没有理由保持一致。没有 `id` 的消息原样返回，不付一次拷贝。
 */
function withoutEntryId(message: Message): Message {
	if (message.id === undefined) return message;
	const { id: _ignored, ...messageBody } = message;
	return messageBody as Message;
}

/** 一行携带的 usage，无论由哪种行持有。 */
function jsonUsage(sessionJson: SessionJson): Usage | undefined {
	if (isMessageJson(sessionJson)) {
		const message = sessionJson.message;
		if (message.role !== "assistant") return undefined;
		return (message as { usage?: Usage }).usage;
	}
	if (isCompactionJson(sessionJson) || isUsageJson(sessionJson)) return sessionJson.usage;
	return undefined;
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
 * 把一份账本投影成会话视图：活跃链上的消息（每条带着自己那一行的 `id`）、对齐的落账戳、
 * 整份文件的用量汇总、标题回落与时间戳下限。`load` 与每条记录动词的返回都经过这里——施加半
 * 只有一个家。
 */
function projectView(jsons: SessionJson[], leafId: string | null): SessionLedgerView {
	const byId = indexById(jsons);
	const chain = chainOf(jsons, byId, leafId);

	const messageList: Message[] = [];
	const stamps: number[] = [];
	// 「哪些懒加载指示已经加载过」是推导量（ADR-0101）：它从**施加过投影**的同一批行折出来，链序、
	// 压缩切口之后。于是分支切走时它自然变短，压缩折掉之后它同样变短，fork 随日志继承，resume 重放
	// 即恢复——不为它新增任何持久字段。
	const loadedInstructions: string[] = [];
	for (const json of projectedJsons(chain)) {
		if (isInstructionJson(json)) loadedInstructions.push(json.absPath);
		for (const message of jsonToMessages(json)) {
			messageList.push(message);
			stamps.push(Date.parse(json.timestamp));
		}
	}

	// 检查点行的真实地址：摘要消息自己没有 `id`（它不是消息行），这个 id 是它背后的行——历史分页
	// 在页里没有任何带 id 的消息时拿它当 `before`（切口前的历史照常可达）。没有切口时缺席。
	let checkpointJsonId: string | undefined;
	for (const json of chain) {
		if (isCompactionJson(json)) checkpointJsonId = json.id;
	}

	let lastStamp = 0;
	// 用量按整份文件、文件序在重放里折好（端口契约）：切走的分支、压缩之前、摘要调用与 usage 行都算。
	let usageSummary: UsageSummary = { ...EMPTY_USAGE_SUMMARY };
	for (const json of jsons) {
		const usage = jsonUsage(json);
		if (usage) usageSummary = addUsageSummary(usageSummary, usage);
		if (isMessageJson(json) && typeof json.message.timestamp === "number" && json.message.timestamp > lastStamp) {
			lastStamp = json.message.timestamp;
		}
	}

	// 标题回落：活跃链第一条「shortenTitle 后非空」的 user 消息原文。压缩检查点与懒加载行按形状都是
	// user turn，按说话者不是——靠标签而不是靠 role 识别它们。
	let firstUserText: string | undefined;
	for (const message of messageList) {
		if (message.role !== "user" || compactionSummaryOf(message) !== undefined || nestedInstructionOf(message)) continue;
		const text = extractTextContent(message);
		if (text.length > 0 && shortenTitleFallback(text)) {
			firstUserText = text;
			break;
		}
	}

	return {
		messages: messageList,
		stamps,
		leafId,
		...(checkpointJsonId === undefined ? {} : { checkpointRowId: checkpointJsonId }),
		usage: usageSummary,
		...(firstUserText === undefined ? {} : { firstUserText }),
		lastStamp,
		loadedInstructions,
	};
}

/** 截短后非空才算标题候选——与 deriveTitle 的判定一致，规则只有一份（domain 的 shortenTitle）。 */
function shortenTitleFallback(text: string): boolean {
	return shortenTitle(text).length > 0;
}

// ============================================================================
// 树导航（ADR-0035：树是账本的形状，导航是它的机械）
// ============================================================================

/** 每行的孩子，按文件顺序，一遍扫完日志建好。 */
function childrenIndex(jsons: SessionJson[]): Map<string, SessionJson[]> {
	const index = new Map<string, SessionJson[]>();
	for (const json of jsons) {
		if (json.parentId === null) continue;
		const siblings = index.get(json.parentId);
		if (siblings === undefined) index.set(json.parentId, [json]);
		else siblings.push(json);
	}
	return index;
}

/** 一个孩子的总和：`entryId` 之下的子树在哪里结束、是否可达消息。按行记忆化。 */
function subtreeDescription(
	byId: Map<string, SessionJson>,
	entryId: string,
	children: Map<string, SessionJson[]>,
	memo: Map<string, SubtreeDescription>,
): SubtreeDescription {
	const cached = memo.get(entryId);
	if (cached !== undefined) return cached;
	// 下降前先放入种子：这是被手改成环的文件绕回来时找到的东西，于是遍历在此结束而不是空转。
	memo.set(entryId, { tip: entryId, message: false });

	const json = byId.get(entryId);
	const descents = (children.get(entryId) ?? []).map((child) =>
		subtreeDescription(byId, child.id, children, memo),
	);
	const described: SubtreeDescription = {
		// 最新的孩子是最后写入的，而文件按写入顺序排列。
		tip: descents.length === 0 ? entryId : descents[descents.length - 1]!.tip,
		message: (json !== undefined && isMessageJson(json)) || descents.some((descent) => descent.message),
	};
	memo.set(entryId, described);
	return described;
}

/** `entryId` 所根的子树的最深 tip：那条工作线会从哪里恢复。 */
function subtreeTip(byId: Map<string, SessionJson>, children: Map<string, SessionJson[]>, entryId: string): string {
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
function branchGraphOf(jsons: SessionJson[], leafId: string | null): BranchGraph {
	const byId = indexById(jsons);
	const chain = chainOf(jsons, byId, leafId);
	const onChain = new Set(chain.map((json) => json.id));
	const children = childrenIndex(jsons);
	const memo = new Map<string, SubtreeDescription>();

	/** 这行之下的孩子里可达消息的那些：唯一的延续直接走下去，多于一个即分叉。 */
	const reachingChildren = (sessionJson: SessionJson): SessionJson[] =>
		(children.get(sessionJson.id) ?? []).filter(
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
		const json = chain[i]!;
		if (isMessageJson(json) && json.message.role === "user") {
			const branchNode: BranchNode = { entryId: json.id, preview: previewOfMessage(json.message) };
			// 结算上一个节点的落点：紧邻（中间没有行）时缺席，叶子落在问题自己身上。
			if (lastUserNode !== undefined && i - 1 > lastUserAt) lastUserNode.tail = chain[i - 1]!.id;
			branchNodeList.push(branchNode);
			lastUser = json.id;
			lastUserAt = i;
			lastUserNode = branchNode;
		}
		// 链上的分叉：被走的孩子就是主 list 自己的延续，其余的各起一条路。挂载点在第一个问题
		// 之前（对话以 assistant 开场的分叉）没有节点可挂，同样被丢弃。
		const kids = reachingChildren(json);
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
	function emitPath(sessionJson: SessionJson, attachTo: string): void {
		const branchNodeList: BranchNode[] = [];
		let attach = attachTo;
		const seen = new Set<string>();
		let current: SessionJson | undefined = sessionJson;
		let lastVisited: SessionJson | undefined;
		while (current !== undefined && !seen.has(current.id)) {
			seen.add(current.id);
			if (isMessageJson(current) && current.message.role === "user") {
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
// 技能文本半（ADR-0042）：`SKILL.md` 的 frontmatter 折取与名字校验
// ============================================================================

/** 兜底描述的字符上限：没有 `description` 时取正文第一行，长句不留一整段。 */
const MAX_FALLBACK_DESCRIPTION_CHARS = 400;

/**
 * 名字是不是一个可以当目录用的 skill 名。
 *
 * 名字来自 frontmatter，是手写文件里的一行：不带路径分隔符、不带 `..`，否则一个 `name` 就能把
 * 加载指向另一个目录。前缀的字母数字约束让名字同时是一个安全的目录名（不能以 `.` 开头）。
 */
export function isValidSkillName(name: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..");
}

/**
 * 解析一份 `SKILL.md`。
 *
 * `absPath` 是这份 `SKILL.md` 的绝对路径，由收集方传入——解析只折文本，不触盘、不认目录，
 * 路径是读文件那一刻就知道的事实，进参数、原样放进返回值。
 *
 * `name` 必须由 frontmatter 声明——没写 `name` 的文件不是技能，返回 `undefined`（收集方静默跳过）。
 * 正文为空的文件同样返回 `undefined`：空技能不是技能，进了清单也只是一个点了没反应的名字。
 *
 * 正文随返回值以 `content` 带回——这次读取本来就有它。带不带进最终记录是收集方按点名决定的事
 * （只有被 `/名字` 点名的技能保留 `content`，其余当场剥掉）。
 */
export function parseSkillFile(text: string, absPath: string): Skill | undefined {
	const { fields, body } = splitFrontmatter(text);
	const content = body.trim();
	if (content.length === 0) return undefined;
	const name = firstLine(fields.get("name"));
	if (name === undefined) return undefined;
	const description = firstLine(fields.get("description")) ?? summaryOf(content);
	return { name, description, absPath, content };
}

/** frontmatter 里的键 → 值（已去掉引号），正文是它之后的一切。 */
function splitFrontmatter(text: string): { fields: Map<string, string>; body: string } {
	const normalized = text.replace(/^\uFEFF/, "");
	const lines = normalized.split(/\r?\n/);
	// 第一行不是分隔线就不是 frontmatter：整份文件都是正文（也是合法的技能写法）。
	if (lines[0]?.trim() !== "---") return { fields: new Map(), body: normalized };
	const end = lines.findIndex((line, index) => index > 0 && (line.trim() === "---" || line.trim() === "..."));
	// 未闭合的 frontmatter 按正文对待：不猜作者的意思，也不把一个坏文件折成空技能。
	if (end === -1) return { fields: new Map(), body: normalized };
	return { fields: parseFields(lines.slice(1, end)), body: lines.slice(end + 1).join("\n") };
}

/** `key: value` 的行。不认识的行忽略。 */
function parseFields(lines: readonly string[]): Map<string, string> {
	const fields = new Map<string, string>();
	for (const line of lines) {
		if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
		const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
		if (match === null) continue;
		const rest = match[2]!.trim();
		// YAML 的块标量开头（`|` / `>`）：不支持多行，整个键忽略——宁让描述退回正文兜底，不留一个 `>`。
		if (rest.startsWith("|") || rest.startsWith(">")) continue;
		fields.set(match[1]!.toLowerCase(), unquote(rest));
	}
	return fields;
}

/** 单行值两侧成对的引号去掉（YAML 里为了保住冒号、井号才写引号）。 */
function unquote(value: string): string {
	const first = value[0];
	if ((first === '"' || first === "'") && value.length >= 2 && value.endsWith(first)) return value.slice(1, -1);
	return value;
}

/** 一个值的第一行（这里只是 trim 与去空）。 */
function firstLine(value: string | undefined): string | undefined {
	const line = value?.trim();
	return line === undefined || line.length === 0 ? undefined : line;
}

/**
 * 没有 `description` 时的兜底：正文第一行有内容的文字，去掉标题的井号，超过上限截断。
 *
 * 清单是模型挑技能的唯一线索，所以宁可给一行正文，也不给一个只有名字、看不出做什么的条目。
 */
function summaryOf(body: string): string {
	const line = body
		.split("\n")
		.map((candidate) => candidate.trim().replace(/^#+\s*/, ""))
		.find((candidate) => candidate.length > 0);
	if (line === undefined) return "";
	return line.length > MAX_FALLBACK_DESCRIPTION_CHARS
		? `${line.slice(0, MAX_FALLBACK_DESCRIPTION_CHARS - 1).trimEnd()}…`
		: line;
}

// ============================================================================
// 目录遍历与大小上限（项目指示与技能共用的存储政策）
// ============================================================================

/** 单份项目指示文件的大小上限：指示是指示，不是数据集。超了静默跳过。 */
const MAX_PROJECT_INSTRUCTION_BYTES = 64 * 1024;

/**
 * 单份**懒加载**指示（`collectBelow`）的字节上限：与 `collect` 的 64 KiB 不同源，因为这一条通路的
 * 真正约束是 domain 的 40,000 **字符**政策（ADR-0101）——一个字符最多 4 字节（UTF-8），所以
 * 4 × 40,000 字节保证任何落在字符政策之内的文件都读得进来，包括一份 25,000 个 CJK 字符、约 75 KB
 * 的指示；只有再大的病态文件才静默跳过，字节上限因此不会先于 40k 字符截断咬掉一份合法文件。
 */
const MAX_NESTED_INSTRUCTION_BYTES = 4 * 40_000;

/** 单份 `SKILL.md` 的大小上限：技能是指示，不是数据集。超了静默跳过。 */
const MAX_SKILL_FILE_BYTES = 64 * 1024;

/** 从文件系统根到 `start` 的各目录，含两端。项目指示按这个顺序拼接（根先、最近的后）。 */
function ancestorsRootFirst(startInput: string): string[] {
	const directories: string[] = [];
	let absCurrent = resolve(startInput);
	for (;;) {
		directories.push(absCurrent);
		const absParent = dirname(absCurrent);
		if (absParent === absCurrent) break;
		absCurrent = absParent;
	}
	return directories.reverse();
}

/** 一个技能根下的目录名，按字母序：同一个工作目录两次收集得到同一份顺序。缺失/读不了的根回答空表。 */
async function skillDirectories(root: string): Promise<string[]> {
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	return entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ============================================================================
// 存储实现
// ============================================================================

/**
 * `AgentRepository` 的唯一实现：会话文件对、home JSON 文件族、tool-results 归档、项目指示收集、
 * 技能收集与出生落点的目录校验，全部是这一个类上的方法。
 *
 * 构造收 agent home 与会话 store 目录（组合根从设置 home 翻译而来，spec §5.1）；会话目录按需创建
 * ——第一次诞生写入时（appendMessage 的诞生半），构造时不建，生产 home 布局零变化。
 */
export class AgentFileStore implements AgentRepository {
	/** 会话文件对所在的扁平 store 目录——布局契约的声明半（AgentRepository.storeDir）。 */
	readonly storeDir: string;

	/** home JSON 文件族所在的 agent home（`sessions.json` / `models.json` / `tools.json` 的父目录）。 */
	private readonly home: string;

	/** 全局技能的根 `<home>/skills`：上级给的是 home，这个路径只拼一次（ADR-0042）。 */
	private readonly globalSkillsDir: string;

	/** 旧布局的惰性迁移只做一次：迁移过的 store 不再触碰遗留目录。 */
	private migrated = false;

	constructor(agentFileStoreOptions: AgentFileStoreOptions) {
		this.storeDir = agentFileStoreOptions.storeDir;
		this.home = agentFileStoreOptions.home;
		this.globalSkillsDir = join(agentFileStoreOptions.home, GLOBAL_SKILLS_DIR);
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
	 * 这张表是易失簿记——重启即空、不落盘、不可重建也不需重建（ADR-0023 修订）。它同时也是
	 * **存储原语缺失税**：文件系统没有「存在才写」的原子原语（实证：`.scratch/fs-race-test/test.mjs`），
	 * 「两个写入方不同时碰一对文件」只能靠一张进程内的计数表补出来。换成事务型存储的那天——方法变
	 * 事务、调用方一字不动——这张表该跟着消失。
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

	// ---------------------------------------------------------------- 账本重放

	/** 整读一份账本并建它的索引：每次调用都从盘上现读现析，读到的就是当前文件。 */
	private readJsonIndex(absJsonl: string): JsonIndex {
		return buildJsonIndex(parseJsonlFile(absJsonl));
	}

	/**
	 * 诞生写入：两文件 `wx`、快照最后写（提交标记）——`appendMessage` 的诞生半与 `forkLedger` 的写
	 * 目标半共用。目录不存在时创建；流写失败不留半对。
	 */
	private createPairFiles(absJsonl: string, jsons: readonly SessionJson[], sessionRecord: SessionRecord): void {
		mkdirSync(dirname(absJsonl), { recursive: true });
		const fd = openSync(absJsonl, "wx");
		try {
			for (const json of jsons) writeFileSync(fd, `${JSON.stringify(json)}\n`);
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
	}

	// ---------------------------------------------------------------- 会话文件对（端口）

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
		let sessionJsonList: SessionJson[];
		try {
			const held = this.holdingFileKey(absPathKey(absJsonl), id, () => {
				if (!existsSync(absJsonl)) {
					// 无论如何都是未配对：清掉存在的半边，拒绝打开。
					if (existsSync(absJson)) pruneSessionFiles(absJson, absJsonl);
					throw new UnknownSessionError(id);
				}
				let openedRecord: SessionRecord;
				try {
					openedRecord = readStateFile(absJson);
				} catch {
					pruneSessionFiles(absJson, absJsonl);
					throw new UnknownSessionError(id);
				}
				const parsed = parseJsonlFile(absJsonl);
				if (parsed.length === 0) {
					// 快照存在时条目流在法律上不能是空的：诞生是两边一起写的，空流就是半途夭折的配对。
					// 和其他情况一样清掉。
					pruneSessionFiles(absJson, absJsonl);
					throw new UnknownSessionError(id);
				}
				return { record: openedRecord, jsons: parsed };
			});
			sessionRecord = held.record;
			sessionJsonList = held.jsons;
		} catch (error) {
			// 撞闸（进闸时的 closing 在场）已经是正确的种类；其余的打开失败——契约 #2——也读作
			// 「没有这个会话」。
			if (error instanceof UnknownSessionError) throw error;
			throw new UnknownSessionError(id);
		}
		// `at` 的解析在 UnknownSessionError 的包裹之外：目标未知的 `Entry <id> not found` 与
		// 「没有这个会话」是两种失败，调用方（getBranchTip 的问法）区分它们。
		const leafId = this.resolveLoadLeaf(sessionJsonList, at);
		return { record: sessionRecord, view: projectView(sessionJsonList, leafId) };
	}

	/** `at` 到叶子位置的解析：缺席即文件记录的位置；指名即该行（descend 时走到子树的 tip）。 */
	private resolveLoadLeaf(jsons: SessionJson[], at?: { id: string | null; descend?: boolean }): string | null {
		if (at === undefined) return recordedLeaf(jsons, indexById(jsons));
		if (at.id === null) return null;
		const byId = indexById(jsons);
		if (!byId.has(at.id)) throw new Error(`Entry ${at.id} not found`);
		return at.descend === true ? subtreeTip(byId, childrenIndex(jsons), at.id) : at.id;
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
		// 视图挂在消息上的行地址只属于视图：盘上的地址是行自己的 `id`，正文不再重复一份。
		const storedMessage = withoutEntryId(message);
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
			const messageJson: MessageJson = { type: "message", id: request.id, parentId: null, timestamp, message: storedMessage };
			this.holdingFileKey(absPathKey(resolved), id, () => {
				this.createPairFiles(resolved, [messageJson], request.record);
			});
			return { id: messageJson.id, branched: false, at: Date.parse(timestamp), created: true };
		}
		// 复活守卫先于闸（与今天同一顺序）：已诞生的会话的追加一律以提交标记在场为前提。
		this.reviveGuard(resolved);
		return this.holdingFileKey(absPathKey(resolved), id, (): SessionAppendResult => {
			const index = this.readJsonIndex(resolved);
			const parentId = index.leafId;
			// 分支裁决在追加之前：原始孩子数（leaf 记录也算）说清这次追加是不是一条新的备选。
			const branched = parentId !== null && (index.childCounts.get(parentId) ?? 0) > 0;
			const jsonId = index.byId.has(request.id) ? freshJsonId(index.byId) : request.id;
			const timestamp = new Date().toISOString();
			const messageJson: MessageJson = { type: "message", id: jsonId, parentId, timestamp, message: storedMessage };
			appendFileSync(resolved, `${JSON.stringify(messageJson)}\n`);
			return { id: messageJson.id, branched, at: Date.parse(timestamp), created: false };
		});
	}

	recordCompaction(
		absJsonl: string,
		record: { summary: string; firstKeptId: string | null; tokensBefore: number; usage?: Usage },
	): SessionLedgerView {
		const resolved = resolvePath(absJsonl);
		this.reviveGuard(resolved);
		return this.holdingFileKey(absPathKey(resolved), basename(resolved, ".jsonl"), () => {
			const index = this.readJsonIndex(resolved);
			const jsonId = freshJsonId(index.byId);
			const compactionJson: CompactionJson = {
				type: "compaction",
				id: jsonId,
				parentId: index.leafId,
				timestamp: new Date().toISOString(),
				summary: record.summary,
				// firstKeptId 为 null 表示这次压缩不保留任何更早的行，检查点就是剩下的全部历史，
				// 条目指向自己。
				firstKeptEntryId: record.firstKeptId ?? jsonId,
				tokensBefore: record.tokensBefore,
				...(record.usage === undefined ? {} : { usage: record.usage }),
			};
			appendFileSync(resolved, `${JSON.stringify(compactionJson)}\n`);
			index.jsons.push(compactionJson);
			return projectView(index.jsons, compactionJson.id);
		});
	}

	recordTrimmedArgs(absJsonl: string, record: { ids: readonly string[]; tokensBefore: number }): SessionLedgerView {
		return this.recordStateJson(absJsonl, (jsonId, parentId, timestamp) => ({
			type: "trim_tool_call_arg",
			id: jsonId,
			parentId,
			timestamp,
			trimmedEntryIds: [...record.ids],
			tokensBefore: record.tokensBefore,
		} satisfies TrimToolCallArgJson));
	}

	recordClearedResults(absJsonl: string, record: { ids: readonly string[]; tokensBefore: number }): SessionLedgerView {
		return this.recordStateJson(absJsonl, (jsonId, parentId, timestamp) => ({
			type: "clear_tool_result",
			id: jsonId,
			parentId,
			timestamp,
			clearedEntryIds: [...record.ids],
			tokensBefore: record.tokensBefore,
		} satisfies ClearToolResultJson));
	}

	recordUsage(absJsonl: string, record: { operation: string; model: string; usage: Usage }): SessionLedgerView {
		return this.recordStateJson(absJsonl, (jsonId, parentId, timestamp) => ({
			type: "usage",
			id: jsonId,
			parentId,
			timestamp,
			operation: record.operation,
			model: record.model,
			usage: record.usage,
		} satisfies UsageJson));
	}

	recordInstructionLoaded(absJsonl: string, record: { absPath: string; text: string }): SessionLedgerView {
		// 第七种状态行（ADR-0101）：挂在当前叶子之下、推进叶子——位置就是行在链上的位置，所以投影
		// 出来天然落在触发它的工具结果之后。外框已经在 `text` 里，这里不认识那个标签。
		return this.recordStateJson(absJsonl, (jsonId, parentId, timestamp) => ({
			type: "instruction",
			id: jsonId,
			parentId,
			timestamp,
			absPath: record.absPath,
			text: record.text,
		} satisfies InstructionJson));
	}

	/** 状态行的共同写法：生成 id、挂在当前叶子之下、追加、把新行补进这份重放、返回重投影视图。 */
	private recordStateJson(
		absJsonl: string,
		build: (jsonId: string, parentId: string | null, timestamp: string) => SessionJson,
	): SessionLedgerView {
		const resolved = resolvePath(absJsonl);
		this.reviveGuard(resolved);
		return this.holdingFileKey(absPathKey(resolved), basename(resolved, ".jsonl"), () => {
			const index = this.readJsonIndex(resolved);
			const jsonId = freshJsonId(index.byId);
			const json = build(jsonId, index.leafId, new Date().toISOString());
			appendFileSync(resolved, `${JSON.stringify(json)}\n`);
			index.jsons.push(json);
			return projectView(index.jsons, json.id);
		});
	}

	moveLeaf(absJsonl: string, id: string | null, descend?: boolean): SessionLedgerView {
		const resolved = resolvePath(absJsonl);
		this.reviveGuard(resolved);
		return this.holdingFileKey(absPathKey(resolved), basename(resolved, ".jsonl"), () => {
			const index = this.readJsonIndex(resolved);
			let target: string | null;
			if (id === null) {
				target = null;
			} else {
				if (!index.byId.has(id)) throw new Error(`Entry ${id} not found`);
				target = descend === true ? subtreeTip(index.byId, childrenIndex(index.jsons), id) : id;
			}
			// 已在位置不写：一串 no-op 移动不花任何文件，与 state setter 对自己的写入施加的守卫相同。
			if (target === index.leafId) return projectView(index.jsons, index.leafId);
			const leafJson: LeafJson = {
				type: "leaf",
				id: freshJsonId(index.byId),
				parentId: index.leafId,
				timestamp: new Date().toISOString(),
				leafId: target,
			};
			appendFileSync(resolved, `${JSON.stringify(leafJson)}\n`);
			index.jsons.push(leafJson);
			return projectView(index.jsons, target);
		});
	}

	branchGraph(absJsonl: string): BranchGraph {
		const resolved = resolvePath(absJsonl);
		// 热读不进闸（与 readSnapshot 同一裁定）：不缓存，每次从盘上现读现析。
		const index = this.readJsonIndex(resolved);
		return branchGraphOf(index.jsons, index.leafId);
	}

	loadHistoryPage(absJsonl: string, options: { before: string; limit: number }): SessionHistory {
		const resolved = resolvePath(absJsonl);
		// 热读不进闸（与 branchGraph 同一裁定）：不缓存，每次从盘上现读现析。
		const index = this.readJsonIndex(resolved);
		if (!index.byId.has(options.before)) {
			throw new Error(`Entry ${options.before} not found`);
		}
		// 游标所在行的祖先链（根→before，含两端）。这是**原始链**读法：行按文件里写下的原样交付，
		// 投影（切口、清空、截短）在这里一步也不发生——会话历史浏览说的是写过的，不是发过的。
		const chain = chainOf(index.jsons, index.byId, options.before);
		// 链的最后一行是 before 自己；页取它之前的消息行里最靠近 before 的 limit 条。
		const messageJsonList = chain.slice(0, -1).filter(isMessageJson);
		const start = Math.max(0, messageJsonList.length - options.limit);
		const pageJsonList = messageJsonList.slice(start);
		return {
			messageList: pageJsonList.map((json) => ({ ...json.message, id: json.id })),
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
		const sourceJsons = parseJsonlFile(absSource);
		if (sourceJsons.length === 0) {
			throw new Error(`Cannot fork: source session file is empty or invalid: ${absSourceJsonl}`);
		}

		const branch = atId === null ? sourceJsons : chainOf(sourceJsons, indexById(sourceJsons), atId);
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

	// ---------------------------------------------------------------- home JSON 文件族

	read(file: string): Record<string, unknown> | undefined {
		const absPath = join(this.home, file);
		let text: string;
		try {
			text = readFileSync(absPath, "utf8");
		} catch (error) {
			// 文件缺失是正常的首次运行。其余任何情况——权限、挡在路上的目录——都是真实的失败，不得以
			// 「未配置设置」的形态抵达调用方。
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}

		// trim 顺带去掉 UTF-8 BOM——Windows 编辑器会写它，而 `JSON.parse` 拒绝它。空文件是一个空层。
		const trimmed = text.trim();
		if (trimmed === "") return {};

		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch (error) {
			throw new Error(`${absPath} is not valid JSON: ${(error as Error).message}`);
		}
		if (!isRecord(parsed)) throw new Error(`${absPath} must hold a JSON object`);
		return parsed;
	}

	write(file: string, layer: Record<string, unknown>): void {
		const absPath = join(this.home, file);
		// 原子落盘：写同目录的 temp 文件再 rename 盖上去（temp 名带 pid，防多进程撞名）——读者要么
		// 看到旧文件要么看到新文件，绝不会看到写到一半的。目录不存在时创建它。
		mkdirSync(dirname(absPath), { recursive: true });
		const absTemp = `${absPath}.${process.pid}.tmp`;
		const fd = openSync(absTemp, "wx");
		try {
			writeFileSync(fd, `${JSON.stringify(layer, null, "\t")}\n`);
		} finally {
			closeSync(fd);
		}
		renameSync(absTemp, absPath);
	}

	// ---------------------------------------------------------------- tool-results 归档（只写）

	writeIfAbsent(absPath: string, text: string): boolean {
		// 归档挨着 result 所谈论的文件（工作目录之下的 `.my-agent/tool-results/<session id>/`），
		// 路径推导留在 domain 的 context 包；这里只管「不存在才写 + mkdir，失败 false 回落硬截断」。
		try {
			if (!existsSync(absPath)) {
				mkdirSync(dirname(absPath), { recursive: true });
				writeFileSync(absPath, text, "utf8");
			}
		} catch {
			return false;
		}
		return true;
	}

	// ---------------------------------------------------------------- 项目指示收集

	/**
	 * 一个目录里命中的项目指示文件，按 `PROJECT_INSTRUCTION_FILES` 的顺序；两处收集（启动集的
	 * `collect` 与懒加载的 `collectBelow`）共用这一遍 stat → 上限 → read → trim。
	 *
	 * `maxBytes` 是调用方自己那一档单文件上限（两条通路的上限不同源，见两个常量的注释）。文件不存在、
	 * 超过上限、读不出来或正文为空时静默跳过。
	 */
	private async collectInDirectory(absDirectory: string, maxBytes: number): Promise<ProjectInstructionFile[]> {
		const projectInstructionFileList: ProjectInstructionFile[] = [];
		for (const relativePath of PROJECT_INSTRUCTION_FILES) {
			const absPath = join(absDirectory, relativePath);
			const info = await stat(absPath).catch(() => undefined);
			if (!info?.isFile() || info.size > maxBytes) continue;
			const content = await readFile(absPath, "utf8").catch(() => undefined);
			if (content === undefined || content.trim().length === 0) continue;
			projectInstructionFileList.push({ absPath, content: content.trim() });
		}
		return projectInstructionFileList;
	}

	async collect(cwd: string): Promise<ProjectInstructionFile[]> {
		const projectInstructionFileList: ProjectInstructionFile[] = [];
		// 认哪些名字由 domain 的 `PROJECT_INSTRUCTION_FILES` 决定；遍历是根先、最近的后——拼装
		// prompt 时后到的条目盖过先前的。单文件过大或读不出来时静默跳过。
		for (const absDirectory of ancestorsRootFirst(cwd)) {
			projectInstructionFileList.push(...(await this.collectInDirectory(absDirectory, MAX_PROJECT_INSTRUCTION_BYTES)));
		}
		return projectInstructionFileList;
	}

	async collectBelow(cwd: string, absDirectory: string): Promise<ProjectInstructionFile[]> {
		// 边界先判：严格在 `cwd` 之下（不是它自己、不在它外面、也不是跨盘）。`relative` 在 Windows
		// 上按不区分大小写的口径算公共前缀，与 `absPathKey` 的方向一致；`..` 开头即「在外面」。
		const absCwd = resolvePath(cwd);
		const absStart = resolvePath(absDirectory);
		const rel = relative(absCwd, absStart);
		if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) return [];
		// 不是一个目录也没有「目录链」可走（调用方递的是文件所在目录，这一条是契约的防御半）。
		const startInfo = await stat(absStart).catch(() => undefined);
		if (!startInfo?.isDirectory()) return [];

		// 目录链由深到浅：absDirectory 自己、父目录……直到 cwd 之前那一层（不含 cwd，它属于启动集）。
		const directories: string[] = [];
		let absCurrent = absStart;
		while (absPathKey(absCurrent) !== absPathKey(absCwd)) {
			directories.push(absCurrent);
			const absParent = dirname(absCurrent);
			if (absParent === absCurrent) return [];
			absCurrent = absParent;
		}
		directories.reverse();

		const projectInstructionFileList: ProjectInstructionFile[] = [];
		for (const absEach of directories) {
			// 这一条通路的单文件上限是 `MAX_NESTED_INSTRUCTION_BYTES`：40,000 字符的政策属 domain，
			// 这里的字节上限只挡病态文件，不能先于它咬掉一份合法的指示。
			projectInstructionFileList.push(...(await this.collectInDirectory(absEach, MAX_NESTED_INSTRUCTION_BYTES)));
		}
		return projectInstructionFileList;
	}

	// ---------------------------------------------------------------- 技能收集（ADR-0042）

	async collectSkills(cwd: string, designatedNames?: ReadonlySet<string>): Promise<Skill[]> {
		// 根按优先级排：每一层祖先的项目级在前（近的在前），全局最后。作用域只是这个顺序，不进记录。
		const roots: string[] = [];
		for (const directory of ancestorsRootFirst(cwd).reverse()) {
			roots.push(join(directory, PROJECT_SKILLS_DIR));
		}
		roots.push(this.globalSkillsDir);

		const seen = new Set<string>();
		const skillList: Skill[] = [];
		for (const root of roots) {
			for (const name of await skillDirectories(root)) {
				const absPath = join(root, name, SKILL_FILE_NAME);
				const skill = await this.readSkill(absPath, designatedNames);
				if (skill === undefined || !isValidSkillName(skill.name) || seen.has(skill.name)) continue;
				seen.add(skill.name);
				skillList.push(skill);
			}
		}
		return skillList;
	}

	/** 读一份 `SKILL.md` 并解析；文件不存在、超上限、读不出、正文为空或没写 `name` 都回答 undefined（静默跳过）。 */
	private async readSkill(absPath: string, designatedNames?: ReadonlySet<string>): Promise<Skill | undefined> {
		const info = await stat(absPath).catch(() => undefined);
		if (!info?.isFile() || info.size > MAX_SKILL_FILE_BYTES) return undefined;
		const text = await readFile(absPath, "utf8").catch(() => undefined);
		if (text === undefined) return undefined;
		const skill = parseSkillFile(text, absPath);
		if (skill === undefined) return undefined;
		// 点名的技能带正文（解析同一次读取带回），没点名的当场剥掉：记录里只留被点名技能的正文。
		if (designatedNames === undefined || !designatedNames.has(skill.name)) delete skill.content;
		return skill;
	}

	// ---------------------------------------------------------------- 出生落点的目录校验（ADR-0065、ADR-0068）

	async directoryStatus(absPath: string): Promise<"directory" | "missing" | "not-a-directory"> {
		// `stat` 的任何失败都折进 `missing`（权限、悬空链接之类读不出的路径与真的不存在同一个答案）
		// ——判定方只需要知道「目录不在」这一个事实。
		try {
			const stats = await stat(absPath);
			return stats.isDirectory() ? "directory" : "not-a-directory";
		} catch {
			return "missing";
		}
	}
}
