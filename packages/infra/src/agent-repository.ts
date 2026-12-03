// @my-agent/infra 的存储实现（2026-11-29 起只有这一份实现与 llm/ 网络机械两块）：domain 唯一端口
// `AgentRepository`（ADR-0036）的全部方法直接写在下方这一个类上——会话文件对、home JSON 文件族、
// tool-results 归档、项目指示收集、技能收集与出生落点的目录校验。曾经按存储域分成的五个类
// （session-store / home-json / tool-results / project-instructions / skill-store）与组合类
// AgentFileStore 已合并：这里没有转发层，方法体就是实现。
//
// 端口面的形状（ADR-0106）：domain 在边界上只见「JSONL 的行流 + 文件对机械」——行词汇、树与投影
// 都是 domain 的（ADR-0035 曾把它们下沉到这里）。读两面（`load` 交回全部行、`readEntries` 哑读），
// 写一面 `appendEntry` / `createSessionPair` 各搬行，返回的收据只说行 id 与 `branched`。
// 投影与分支图不在本文件里发生；袋只持叶子的那条链（ADR-0106），所以树与历史读 `readEntries`。
//
// **出生归本实现（ADR-0111）。** 域不再持「是否落盘」「文件是否已存在」的字段：`beginSession` 登记
// 新 id，文件在第一条 user / assistant / system 消息到达时创建（`appendEntry` 的诞生半）；登记与
// 文件都不在的写入读作「没有这个会话」。登记表是易失簿记，与 hold 同类——重启即空，重启后的会话
// 都经 `load` 重放，不依赖它。
//
// hold 契约三条（ADR-0023 修订）：每个触碰文件对的方法对该文件对原子；撞闸、复活守卫失败、load 打
// 不开、remove 未知 id 一律读作「没有这个会话」（`UnknownSessionError` 归 domain 声明）；load 是一
// 次可能删除文件的读取——打不开的配对先 prune 再抛。
//
// 文件对布局（ADR-0110 起是本实现的私有知识，端口只收 id）：店是**扁平**目录，id 就是地址——
// `<storeDir>/<id>.jsonl` 是 **transcript**（装*说过什么*），`<storeDir>/<id>.json` 是 **meta**
// （装*是什么*：诞生的提交标记，最后写）。
// domain 既不拼也不问路径；换布局只改这里与 `sessionTranscriptPath`。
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
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
// 实现消费 domain 声明的端口与词汇（infra → domain 是允许的边）：错误种类、格式版本、路径语义，
// 以及项目指示与技能的位置约定（ADR-0038、ADR-0042）。transcript 的行词汇与投影自 ADR-0106 起也归
// domain——本文件只把行当 JSON 搬运，不认识它们的语义。
import {
	CURRENT_SESSION_VERSION,
	GLOBAL_SKILLS_DIR,
	isMessageEntry,
	PROJECT_INSTRUCTION_FILES,
	PROJECT_SKILLS_DIR,
	resolvePath,
	SKILL_FILE_NAME,
	type AgentRepository,
	type ProjectInstructionFile,
	type SessionEntry,
	type SessionEntryReceipt,
	type SessionRecord,
	type SessionRecordPatch,
	type Skill,
	UnknownSessionError,
} from "@my-agent/domain";
// 类型之家（2026-11-29 自本文件拆出）：构造 options 与扫描簿记住 ./types.ts，实现这里只使用它们；
// 包门面经 ./index.ts 转发公开的那一份。
import type { AgentFileStoreOptions, SessionFilePair, SessionMeta, SessionTranscript } from "./types.ts";

// ============================================================================
// transcript 行的读写机械（ADR-0106：行词汇归 domain，这里只认「一行是 JSON」）
// ============================================================================

/** 解析一行 JSONL，失败返回 null：一行读不了不能让 session 其余部分也读不了。 */
function parseTranscriptLine(line: string): SessionEntry | null {
	if (!line.trim()) return null;
	try {
		return JSON.parse(line) as SessionEntry;
	} catch {
		return null;
	}
}

/** 未被任何行占用的短 id（撞车时重发用）。`knownIds` 只被问 `has`。 */
function freshEntryId(knownIds: { has(id: string): boolean }): string {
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
 * 一个 session id 所指的 `.jsonl` transcript。
 *
 * id→路径规则唯一的安放处：store 里其他所有地方都问这里，不自己拼名字。`storeDir` 是它的 store，
 * **必填**——布局是实现的私有知识（ADR-0110），端口只收 id，domain 既不拼也不问路径；导出它是为了
 * smoke 能按同一条规则取路径，而不是另抄一份。
 */
export function sessionTranscriptPath(sessionId: string, storeDir: string): string {
	return join(storeDir, `${sessionId}.jsonl`);
}

/** `.jsonl` 在 `absTranscriptPath` 的 session 的 `.json` meta 路径——两个文件共享 stem，按 stem 配对。 */
export function sessionMetaPath(absTranscriptPath: string): string {
	return absTranscriptPath.replace(/\.jsonl$/, ".json");
}

/** `.json` 在 `absMetaPath` 的 session 的 `.jsonl` transcript 路径——配对的另一半。 */
function sessionTranscriptPathFromMeta(absMetaPath: string): string {
	return absMetaPath.replace(/\.json$/, ".jsonl");
}

/** 一次查找可以建 key 的路径：已解析，并在文件系统不区分大小写的地方同样折叠。 */
function absPathKey(absPath: string): string {
	const absResolved = resolvePath(absPath);
	return process.platform === "win32" ? absResolved.toLowerCase() : absResolved;
}

// ============================================================================
// meta 与 transcript 的读半
// ============================================================================

const SESSION_READ_BUFFER_SIZE = 1024 * 1024;

/** 整体读取一个 session 的 transcript 并解析成行。`absFilePath` 已由调用方解析。 */
function parseTranscriptFile(absFilePath: string): SessionTranscript {
	if (!existsSync(absFilePath)) return [];

	const entryList: SessionEntry[] = [];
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
				const entry = parseTranscriptLine(pending.slice(lineStart, newlineIndex));
				if (entry) entryList.push(entry);
				lineStart = newlineIndex + 1;
				newlineIndex = pending.indexOf("\n", lineStart);
			}
			pending = pending.slice(lineStart);
		}

		pending += decoder.end();
		const finalEntry = parseTranscriptLine(pending);
		if (finalEntry) entryList.push(finalEntry);
	} finally {
		closeSync(fd);
	}

	// 没有结尾换行的最后一行会被下一次追加接上去。
	if (pending) appendFileSync(absFilePath, "\n");
	return entryList;
}

/**
 * 读取 session 的 `.json` meta（{@link SessionMeta}），读不了就拒绝。
 *
 * 创建时刻是文件的事实，不是 domain 的字段（ADR-0109）：domain 的 `SessionRecord` 不声明它，本文件
 * 在诞生写对时盖下、之后每次重写沿用。所以读半把它当身份字段校验——缺了它，这依旧是「不是本构建
 * 的 session」——而写半从不问调用方要它。
 *
 * 读不了的文件、缺身份字段的文件、版本不是本构建的文件，答案都一样：不是本构建的 session。拒绝
 * 意味着什么由调用方决定——load 把它变成删掉再抛，发现环节变成跳过。
 *
 * 消息文本里的 "my-agent" 是 {@link SessionRecord} 的身份措辞（APP_NAME 自 domain 迁往组合根后的
 * 内联，分层重构 §2.3）。
 */
function readMetaFile(absMetaPath: string): SessionMeta {
	// 2026-11-27：盘上字段从 `workDir` 改名为 `cwd`，版本号不动。旧文件照旧读取，下一次写 meta 时
	// 自然换成新名字——不需要迁移，也不会因为改名丢掉一个会话。
	const raw = JSON.parse(readFileSync(absMetaPath, "utf8")) as Partial<SessionMeta> & { workDir?: unknown };
	const cwd = raw.cwd ?? raw.workDir;
	if (
		typeof raw?.id !== "string" ||
		typeof raw?.timestamp !== "string" ||
		typeof cwd !== "string" ||
		cwd === ""
	) {
		throw new Error(`Session file is not a valid my-agent session: ${absMetaPath}`);
	}
	if (raw.version !== CURRENT_SESSION_VERSION) {
		throw new Error(`Session version ${String(raw.version)} is not this build's ${CURRENT_SESSION_VERSION}: ${absMetaPath}`);
	}
	// 上面三道检查就是这里的证明：身份字段齐了，`timestamp` 也是字符串。
	return { ...raw, cwd } as SessionMeta;
}

/**
 * 写出一个 session 的 `.json` meta：同目录 temp 再 rename，读者要么看到旧 meta 要么看到新 meta，
 * 绝不会看到撕裂的。
 *
 * `timestamp` 只在这里决定：旧 meta 在场就沿用它的创建时刻，不在场（诞生）就盖下这一刻。每次重写
 * 都必须沿用——meta 是整体替换的，落下旧值就等于把创建时刻从文件里抹掉，而 {@link readMetaFile}
 * 仍把它当身份字段。旧 meta 读不出来时（被外部改坏）落回「此刻」：文件对仍然可打开，比留下一个永远
 * 打不开的配对好。身份三字段在前，与旧文件的写法同序。
 */
function writeMetaFile(absMetaPath: string, sessionRecord: SessionRecord): void {
	const { version, id, cwd, ...selection } = sessionRecord;
	const stored: SessionMeta = {
		version,
		id,
		timestamp: readTimestampOf(absMetaPath) ?? new Date().toISOString(),
		cwd,
		...selection,
	};
	const absTemp = `${absMetaPath}.${process.pid}.tmp`;
	const fd = openSync(absTemp, "wx");
	try {
		writeFileSync(fd, `${JSON.stringify(stored, null, "\t")}\n`);
	} finally {
		closeSync(fd);
	}
	renameSync(absTemp, absMetaPath);
}

/**
 * 把一次补丁合进盘上的 meta（ADR-0113）：只替换补丁里**出现**的键，其余字段原样留着。
 *
 * 「出现」按 `undefined` 判定——JSON 没有「把键设成 undefined」这件事，所以补丁的缺席就是不动；
 * 唯一的清除写法是 `mode: null`（回到内置默认在盘上的形态就是指针缺席）。值没变时**返回原对象**，
 * 调用方拿 `merged !== current` 就能省掉一次重写：盘上 meta 是小文件，但一次改名不值得多写一次。
 *
 * `model` 复制成新对象，不让补丁里的那一个被写方与读者共用；`timestamp`、`version`、`id`、`cwd`
 * 不在补丁词汇里，因此总跟着旧 record 走（创建时刻由 {@link writeMetaFile} 自己沿用）。
 */
function mergeMeta(current: SessionRecord, patch: SessionRecordPatch): SessionRecord {
	let merged: SessionRecord | undefined;
	const touch = (): SessionRecord => {
		merged ??= { ...current };
		return merged;
	};

	if (patch.title !== undefined && patch.title !== current.title) touch().title = patch.title;
	if (patch.thinkingLevel !== undefined && patch.thinkingLevel !== current.thinkingLevel) {
		touch().thinkingLevel = patch.thinkingLevel;
	}
	if (patch.model !== undefined) {
		const previous = current.model;
		if (previous === undefined || previous.name !== patch.model.name || previous.modelId !== patch.model.modelId) {
			touch().model = { ...patch.model };
		}
	}
	if (patch.mode !== undefined) {
		if (patch.mode === null) {
			if (current.mode !== undefined) delete touch().mode;
		} else if (patch.mode !== current.mode) {
			touch().mode = patch.mode;
		}
	}

	return merged ?? current;
}

/** 盘上 meta 记下的创建时刻；没有 meta、读不出来或值不像时间戳时缺席（诞生、或已被删掉的半对）。 */
function readTimestampOf(absMetaPath: string): string | undefined {
	try {
		const raw = JSON.parse(readFileSync(absMetaPath, "utf8")) as { timestamp?: unknown };
		return typeof raw.timestamp === "string" && raw.timestamp !== "" ? raw.timestamp : undefined;
	} catch {
		return undefined;
	}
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
function pruneSessionFiles(absMetaPath: string, absTranscriptPath: string): void {
	try {
		rmSync(absMetaPath, { force: true });
	} catch {
		// 删除失败不能掩盖配对失败的原因；下一次扫描会再试。
	}
	try {
		rmSync(absTranscriptPath, { force: true });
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
 * 清除抓不到进行中的诞生：整个函数是一个同步块，诞生（appendEntry 的诞生半）也是一个同步块，一个
 * 进程从不同时跑两者——并发写入的情形不在格式的章程之内。
 */
function settleSessionFiles(absDir: string): { absTranscript: string; meta: SessionMeta }[] {
	const pairs = new Map<string, SessionFilePair>();
	for (const file of readdirSync(absDir)) {
		const dot = file.lastIndexOf(".");
		if (dot <= 0) continue;
		const ext = file.slice(dot);
		if (ext !== ".json" && ext !== ".jsonl") continue;
		const pair = pairs.get(file.slice(0, dot)) ?? {};
		if (ext === ".json") pair.absMeta = join(absDir, file);
		else pair.absTranscript = join(absDir, file);
		pairs.set(file.slice(0, dot), pair);
	}

	const settled: { absTranscript: string; meta: SessionMeta }[] = [];
	for (const pair of pairs.values()) {
		if (pair.absMeta === undefined || pair.absTranscript === undefined) {
			pruneSessionFiles(pair.absMeta ?? "", pair.absTranscript ?? "");
			continue;
		}
		try {
			const meta = readMetaFile(pair.absMeta);
			// meta 存在时 transcript 在法律上不可能是空的——诞生先写完整条日志再写 meta——所以空
			// transcript 是半途夭折的配对。
			if (statSync(pair.absTranscript).size === 0) {
				pruneSessionFiles(pair.absMeta, pair.absTranscript);
				continue;
			}
			settled.push({ absTranscript: pair.absTranscript, meta });
		} catch {
			pruneSessionFiles(pair.absMeta, pair.absTranscript);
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
		if (!name.endsWith(".json")) continue; // 每个配对按其 meta（身份那一半）找到
		const absMeta = join(absDir, name);
		const absTranscript = sessionTranscriptPathFromMeta(absMeta);
		if (!existsSync(absTranscript)) continue;
		let id: string;
		try {
			id = readMetaFile(absMeta).id;
		} catch {
			empty = false; // 读不了：store 扫描会清理它，这次移动不碰它
			continue;
		}
		const target = sessionTranscriptPath(id, storeDir);
		if (existsSync(sessionMetaPath(target))) {
			empty = false; // 已诞生的 session 占用了这个 id：旧配对原地不动
			continue;
		}
		try {
			// 先移 transcript，后移 meta：两次 rename 之间目标处放着一个未配对的 transcript，所有读者把它
			// 读成「没有这个 session」——绝不会读成半个诞生的 session。被早前中断的一轮遗落在那的
			// transcript 本来就是这个 id 自己的日志，所以 rename 之前清掉它不会让另一个 session 付出任何代价。
			rmSync(target, { force: true });
			renameSync(absTranscript, target);
			renameSync(absMeta, sessionMetaPath(target));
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
 * 正文只在解析过程中用（空正文判定与描述兜底），**不进返回值**——正文由模型按清单里的路径用
 * `read` 取，收集方不带它。
 */
export function parseSkillFile(text: string, absPath: string): Skill | undefined {
	const { fields, body } = splitFrontmatter(text);
	const content = body.trim();
	if (content.length === 0) return undefined;
	const name = firstLine(fields.get("name"));
	if (name === undefined) return undefined;
	const description = firstLine(fields.get("description")) ?? summaryOf(content);
	return { name, description, absPath };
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
 * 单份**懒加载**指示（`readInstruction`）的字节上限：与 `collect` 的 64 KiB 不同源，因为这一条通路的
 * 真正约束是 domain 的 40,000 **字符**政策（ADR-0101）——一个字符最多 4 字节（UTF-8），所以
 * 4 × 40,000 字节保证任何落在字符政策之内的文件都读得进来，包括一份 25,000 个 CJK 字符、约 75 KB
 * 的指示；只有再大的病态文件才静默跳过，字节上限因此不会先于 40k 字符截断咬掉一份合法文件。
 */
const MAX_NESTED_INSTRUCTION_BYTES = 4 * 40_000;

/** 单份 `SKILL.md` 的大小上限：技能是指示，不是数据集。超了静默跳过。 */
const MAX_SKILL_FILE_BYTES = 64 * 1024;

/** 从文件系统根到 `start` 的各目录，含两端。技能收集按这个顺序（远先近后）走；项目指示只读 `cwd` 一层，不用它。 */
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
 * ——第一次诞生写入时（appendEntry 的诞生半），构造时不建，生产 home 布局零变化。
 */
export class AgentFileStore implements AgentRepository {
	/** 会话文件对所在的扁平 store 目录——**本实现的布局知识**（ADR-0110：端口只收 id，路径不出这一层）。 */
	readonly storeDir: string;

	/** home JSON 文件族所在的 agent home（`sessions.json` / `models.json` / `tools.json` 的父目录）。 */
	private readonly home: string;

	/** 全局技能的根 `<home>/skills`：上级给的是 home，这个路径只拼一次（ADR-0042）。 */
	private readonly globalSkillsDir: string;

	/** 旧布局的惰性迁移只做一次：迁移过的 store 不再触碰遗留目录。 */
	private migrated = false;

	/**
	 * 已登记、还没诞生的新会话：id → 登记时刻（或最新一次 meta 补丁）的值。
	 *
	 * 域的一声「这个 id 是新的」（`beginSession`）落在这里，诞生写入把它换成文件对并删除条目。
	 * 它是易失簿记，重建不必要——重启之后没有「还没诞生」的会话，它们要么在盘上经 `load` 重放，
	 * 要么随进程一起消失。登记值服务于两件事：未诞生会话的 meta 读（`readSnapshot` / `patchSnapshot`）
	 * 与诞生写入带上的整份 meta（`appendEntry`）。
	 */
	private readonly pendingBirths = new Map<string, SessionRecord>();

	constructor(agentFileStoreOptions: AgentFileStoreOptions) {
		this.storeDir = agentFileStoreOptions.storeDir;
		this.home = agentFileStoreOptions.home;
		this.globalSkillsDir = join(agentFileStoreOptions.home, GLOBAL_SKILLS_DIR);
	}

	/** 旧布局迁移的惰性触发点：locate / hasSession / load / getSessionPairList——会错过遗留配对的读取。 */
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
	 * （readSnapshot / readEntries）从不进闸；load 是冷路径唯一的入口，做 I/O 且可能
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
	 * remove 的 finally 整条退场；没有这道复核，一次 append 会把 `.jsonl` 造回来、一次 writeMetaFile
	 * 会把 `.json` 造回去，被删的会话无声诈尸成半个会话。标记不在即以 `UnknownSessionError` 拒绝。
	 */
	private reviveGuard(absTranscript: string): void {
		if (!existsSync(sessionMetaPath(absTranscript))) {
			throw new UnknownSessionError(basename(absTranscript, ".jsonl"));
		}
	}

	// ---------------------------------------------------------------- transcript 重放

	/**
	 * 诞生写入：两文件 `wx`、meta 最后写（提交标记）——`appendEntry` 的诞生半与 `createSessionPair`
	 * 的写目标半共用。目录不存在时创建；流写失败不留半对。
	 */
	private createPairFiles(absTranscript: string, entries: readonly SessionEntry[], sessionRecord: SessionRecord): void {
		mkdirSync(dirname(absTranscript), { recursive: true });
		const fd = openSync(absTranscript, "wx");
		try {
			for (const entry of entries) writeFileSync(fd, `${JSON.stringify(entry)}\n`);
		} catch (error) {
			// 没能落盘的流什么也不留下；下一次有闸门的写入从同一份内存日志重试诞生。
			closeSync(fd);
			rmSync(absTranscript, { force: true });
			throw error;
		}
		closeSync(fd);
		writeMetaFile(sessionMetaPath(absTranscript), sessionRecord);
	}

	// ---------------------------------------------------------------- 会话文件对（端口）

	/**
	 * id → 这个实现里那对文件的 `.jsonl` transcript 路径；配对不存在时 `undefined`。
	 *
	 * **不在端口上**（ADR-0110）：地址是实现的私有知识，domain 只认 id。导出它是给 smoke 看盘上的
	 * 原样行用的；端口的存在性检查是 {@link hasSession}，行为与它同源（配对 = 提交标记在场）。
	 */
	locate(id: string): string | undefined {
		this.ensureStoreMigrated();
		const absTranscript = sessionTranscriptPath(id, this.storeDir);
		// transcript 旁边的 `.json` meta 是诞生的提交标记，它的存在才是「配对存在」的那一半。meta 没了
		// 的名字回答 `undefined`，每个调用方读作「没有这个 session」；transcript 没了的 meta 是一次
		// 半途夭折的诞生，load 被要求打开它时会清除。
		return existsSync(sessionMetaPath(absTranscript)) ? absTranscript : undefined;
	}

	hasSession(id: string): boolean {
		return this.locate(id) !== undefined;
	}

	isDeleting(id: string): boolean {
		const absPath = this.locate(id);
		if (absPath === undefined) return false;
		return this.holds.get(absPathKey(absPath))?.closing !== undefined;
	}

	load(id: string): { record: SessionRecord; entries: SessionEntry[] } {
		this.ensureStoreMigrated();
		const absTranscript = sessionTranscriptPath(id, this.storeDir);
		const absMeta = sessionMetaPath(absTranscript);
		try {
			return this.holdingFileKey(absPathKey(absTranscript), id, () => {
				if (!existsSync(absTranscript)) {
					// 无论如何都是未配对：清掉存在的半边，拒绝打开。
					if (existsSync(absMeta)) pruneSessionFiles(absMeta, absTranscript);
					throw new UnknownSessionError(id);
				}
				let openedRecord: SessionRecord;
				try {
					openedRecord = readMetaFile(absMeta);
				} catch {
					pruneSessionFiles(absMeta, absTranscript);
					throw new UnknownSessionError(id);
				}
				const entries = parseTranscriptFile(absTranscript);
				if (entries.length === 0) {
					// meta 存在时 transcript 在法律上不能是空的：诞生是两边一起写的，空 transcript 就是
					// 半途夭折的配对。和其他情况一样清掉。
					pruneSessionFiles(absMeta, absTranscript);
					throw new UnknownSessionError(id);
				}
				return { record: openedRecord, entries };
			});
		} catch (error) {
			// 撞闸（进闸时的 closing 在场）已经是正确的种类；其余的打开失败——契约 #2——也读作
			// 「没有这个会话」。
			if (error instanceof UnknownSessionError) throw error;
			throw new UnknownSessionError(id);
		}
	}

	readEntries(id: string): SessionEntry[] {
		this.ensureStoreMigrated();
		// 哑读（ADR-0106）：不配对裁决、不 prune、不进闸。fork 的源半要的是文件里有什么行，
		// meta 读不了是那次调用的另一件事（`readSnapshot` 自己会拒绝）。缺席回答空数组。
		return parseTranscriptFile(sessionTranscriptPath(id, this.storeDir));
	}

	beginSession(id: string, sessionRecord: SessionRecord): void {
		// 只登记，不触盘：文件在诞生写入那一拍创建（ADR-0111 把「没有对话就没有文件」的实现整个
		// 收到这里）。登记值是那一刻的整份 meta，诞生写入会用调用方交来的更新的一份盖掉它。
		this.pendingBirths.set(id, sessionRecord);
	}

	readSnapshot(id: string): SessionRecord {
		// meta 读半：不 prune、不进闸（读不拿锁）。打不开以普通错误拒绝——调用方决定怎么读它
		// （fork 的源半、recordedOnDisk、发现环节的尽力而为各不相同）。还没诞生的已登记会话回答
		// 登记值：那正是诞生写入将会落下的内容，读者不必知道文件还不存在。
		const absMeta = sessionMetaPath(sessionTranscriptPath(id, this.storeDir));
		if (!existsSync(absMeta)) {
			const pending = this.pendingBirths.get(id);
			if (pending !== undefined) return pending;
		}
		return readMetaFile(absMeta);
	}

	patchSnapshot(id: string, patch: SessionRecordPatch): SessionRecord {
		const absTranscript = sessionTranscriptPath(id, this.storeDir);
		const absMeta = sessionMetaPath(absTranscript);
		if (!existsSync(absMeta)) {
			// 还没诞生：登记值合并后写回登记表，文件不动。没有登记、盘上也没有配对的 id 是陈旧袋
			// ——复活守卫的相遇点，绝不把 meta 造出来。
			const pending = this.pendingBirths.get(id);
			if (pending === undefined) throw new UnknownSessionError(id);
			const merged = mergeMeta(pending, patch);
			if (merged !== pending) this.pendingBirths.set(id, merged);
			return merged;
		}
		this.reviveGuard(absTranscript);
		return this.holdingFileKey(absPathKey(absTranscript), id, () => {
			// 闸内现读、合并、写回：补丁只陈述变动的键，其余（含更年轻构建写下的未知键与创建时刻）
			// 原样留在盘上。值没变时连写都不发生。
			const current = readMetaFile(absMeta);
			const merged = mergeMeta(current, patch);
			if (merged !== current) writeMetaFile(absMeta, merged);
			return merged;
		});
	}

	async remove(id: string): Promise<void> {
		this.ensureStoreMigrated();
		const absPath = this.locate(id);
		if (absPath === undefined) throw new UnknownSessionError(id);
		const fileKey = absPathKey(absPath);
		const entry = this.enterHold(fileKey, id);
		const closing = (async () => {
			// 两步 rm 的顺序是刻意的：先删 `.json`（诞生的提交标记），后删 `.jsonl`（transcript）。
			// `.json` 先走，两步 rm 之间到达的一切新写入方都查 meta、都读到「不存在」——中间态读作半途
			// 夭折的诞生，由既有扫描自愈。两步 rm 都带 `force`：扫描自愈可能在 rm 的 await 窗口里抢先
			// 清掉另一半——文件已被删掉就是删除已经达成。
			await rm(sessionMetaPath(absPath), { force: true });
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

	async getSessionPairList(): Promise<{ id: string; record: SessionRecord }[]> {
		this.ensureStoreMigrated();
		// 缺失或读不了的目录是正常的首次运行/不可读的 store：发现是尽力而为，回答空表（与迁移前的
		// existsSync 守卫 + try/catch 同一答案）。行按 id 交回——路径是实现的内部形状。
		try {
			return settleSessionFiles(this.storeDir).map((pair) => ({ id: basename(pair.absTranscript, ".jsonl"), record: pair.meta }));
		} catch {
			return [];
		}
	}

	appendEntry(id: string, entry: SessionEntry): SessionEntryReceipt {
		const absTranscript = sessionTranscriptPath(id, this.storeDir);
		const absMeta = sessionMetaPath(absTranscript);
		// 诞生闸（ADR-0111）：配对缺席而 id 已登记时，这一行若是 user / assistant / system 的**消息行**
		// 就建对——先写行后写 meta，提交标记最后写；半途夭折的诞生留下未配对的半边，由 store 扫描
		// 清除。system 是会话的第一行（ADR-0108，system prompt 作为窗口首条落账）。别的种类不建对，
		// 文件不动。
		//
		// 诞生写下的 meta 取**登记值**（ADR-0113）：`beginSession` 收下出生选择、此后的
		// `patchSnapshot` 就地更新登记表，所以它就是文件该有的那一刻的值——追加不再随行带一份
		// record，让「痛一次」的 meta 写入只有一个来源。
		if (!existsSync(absMeta)) {
			// 复活守卫的相遇点：配对缺席、这个 id 也从未登记过，是一次删除完成后的陈旧追加——
			// 读作「没有这个会话」，绝不把文件对造回来。
			const birthRecord = this.pendingBirths.get(id);
			if (birthRecord === undefined) throw new UnknownSessionError(id);
			if (
				!(
					isMessageEntry(entry) &&
					(entry.message.role === "user" || entry.message.role === "assistant" || entry.message.role === "system")
				)
			) {
				// 没有文件可读，所以没有父行有孩子：`branched` 只能答 false（ADR-0106）。
				return { id: entry.id, branched: false };
			}
			// 第一条行没有父：根就是根，调用方交来的 parentId 在诞生这一拍只能是 null。
			const firstEntry: SessionEntry = { ...entry, parentId: null };
			this.holdingFileKey(absPathKey(absTranscript), id, () => {
				this.createPairFiles(absTranscript, [firstEntry], birthRecord);
			});
			this.pendingBirths.delete(id);
			return { id: firstEntry.id, branched: false };
		}
		// 复活守卫先于闸：已诞生的会话的追加一律以提交标记在场为前提。
		this.reviveGuard(absTranscript);
		return this.holdingFileKey(absPathKey(absTranscript), id, (): SessionEntryReceipt => {
			// 重读文件为两件事：id 复核（撞车时重发自己的，收据为准），以及 `branched`——父行在文件里
			// 是否已有孩子，含 leaf 行（ADR-0106）。判据与 domain 索引的 `childCounts` 同一问法；它归
			// 端口，是因为袋只持链，而链上问不出这个文件事实。
			const existing = parseTranscriptFile(absTranscript);
			const knownIds = new Set(existing.map((row) => row.id));
			const parentIds = new Set<string>();
			for (const row of existing) {
				if (row.parentId !== null) parentIds.add(row.parentId);
			}
			const entryId = knownIds.has(entry.id) ? freshEntryId(knownIds) : entry.id;
			const storedEntry: SessionEntry = { ...entry, id: entryId };
			appendFileSync(absTranscript, `${JSON.stringify(storedEntry)}\n`);
			return { id: entryId, branched: entry.parentId !== null && parentIds.has(entry.parentId) };
		});
	}

	createSessionPair(id: string, entries: readonly SessionEntry[], sessionRecord: SessionRecord): void {
		const absTranscript = sessionTranscriptPath(id, this.storeDir);
		// 写目标半在闸内：两文件 `wx`、meta 最后写（提交标记）。行原样写入——保留源写入的 id 与
		// parent 链接（domain 的 fork 已经挑好了这一批）。
		this.holdingFileKey(absPathKey(absTranscript), id, () => {
			this.createPairFiles(absTranscript, entries, sessionRecord);
		});
	}

	mtimeOf(id: string): number {
		return statSync(sessionTranscriptPath(id, this.storeDir)).mtimeMs;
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
	 * 一个目录里命中的项目指示文件，按 `PROJECT_INSTRUCTION_FILES` 的顺序；启动集那条通路（`collect`）
	 * 独用这一遍 stat → 上限 → read → trim。懒加载那条走 {@link readInstruction}：它由编排层点名文件，
	 * 这里不再替它决定读哪一层。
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
		// 认哪些名字由 domain 的 `PROJECT_INSTRUCTION_FILES` 决定；**只读 `cwd` 这一层**，不向祖先爬
		// （刻意的收窄，ADR-0100：规则来源可预测，请求开头那条检查点的位置也因此恒定）。同一层内按
		// 清单先后取相对路径，单文件过大或读不出来时静默跳过。技能不受影响：`collectSkills` 仍按祖先
		// 收集；`cwd` 之下那几层归 `readInstruction` 按需回答（ADR-0101），两条通路不相交。
		return this.collectInDirectory(resolve(cwd), MAX_PROJECT_INSTRUCTION_BYTES);
	}

	async readInstruction(absPath: string): Promise<string | undefined> {
		// 单文件读：清单、目录链与 `cwd` 边界都由编排层决定，这里只回答「这个文件里是什么」。
		const info = await stat(absPath).catch(() => undefined);
		if (!info?.isFile() || info.size > MAX_NESTED_INSTRUCTION_BYTES) return undefined;
		const content = await readFile(absPath, "utf8").catch(() => undefined);
		if (content === undefined || content.trim().length === 0) return undefined;
		return content.trim();
	}

	// ---------------------------------------------------------------- 技能收集（ADR-0042）

	async collectSkills(cwd: string): Promise<Skill[]> {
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
				const skill = await this.readSkill(absPath);
				if (skill === undefined || !isValidSkillName(skill.name) || seen.has(skill.name)) continue;
				seen.add(skill.name);
				skillList.push(skill);
			}
		}
		return skillList;
	}

	/** 读一份 `SKILL.md` 并解析；文件不存在、超上限、读不出、正文为空或没写 `name` 都回答 undefined（静默跳过）。 */
	private async readSkill(absPath: string): Promise<Skill | undefined> {
		const info = await stat(absPath).catch(() => undefined);
		if (!info?.isFile() || info.size > MAX_SKILL_FILE_BYTES) return undefined;
		const text = await readFile(absPath, "utf8").catch(() => undefined);
		if (text === undefined) return undefined;
		return parseSkillFile(text, absPath);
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
