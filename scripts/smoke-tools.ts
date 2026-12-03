// Tool-level smoke test: exercises the six tools against a temporary fixture directory.
// Run with: node scripts/smoke-tools.ts
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
	ARG_TRIM_MARKER,
	BRANCH_LABEL_MAX,
	buildCheckpoint,
	checkpointBlocksOf,
	checkpointBudgetFor,
	clearableToolResultIds,
	clearedToolResultText,
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	contentText,
	ContextManager,
	compactionThresholdFor,
	CURRENT_SESSION_VERSION,
	createModel,
	createToolManager,
	deriveTitle,
	DIFF_MAX_ROWS,
	DIFF_TEXT_MAX_ROWS,
	diffText,
	estimateContextTokens,
	estimateTextTokens,
	estimateTokens,
	fillSession,
	fileDiff,
	isCacheProbablyExpired,
	isClearedToolResult,
	leafIdOf,
	ModelManager,
	prepareCompaction,
	resolvePath,
	SessionManager,
	shouldCompact,
	spillPathFor,
	SUMMARIZATION_PROMPT,
	toToolDefinition,
	trimmableMessageIds,
	UPDATE_SUMMARIZATION_PROMPT,
	fillTools,
	createSessionAgent,
	openAgent,
	type AgentSessionEvent,
	type Tool,
	type FileDiff,
	type Message,
	type ModelConfig,
	type Session,
	compactionSummaryOf,
} from "@my-agent/domain";
import { AgentFileStore, sessionMetaPath, sessionTranscriptPath } from "@my-agent/infra";
import { createFakeModelPort, type FakeModelPort } from "./fake-model-port.ts";
import { approvalsOf, internalsOf, maybeCompact, messagesOf } from "./agent-internals.ts";

// 不发请求的编排层调用点（设置与生命周期测试）用的占位端口：端口必填（票 01）后，意外的请求以
// 一条错误消息完成，而不是向真实端点出发。
const spareModelPort = createFakeModelPort().port;

// 单端口装配（ADR-0036 的「一只 AgentRepository」）：账本操作、发现半与设置族同住一只
// AgentFileStore，指临时 store（spec §5.2）；各站点按自己的 home 就地构造。
const root = await mkdtemp(join(tmpdir(), "my-agent-tools-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-tools--store-"));
const sessionStore = new AgentFileStore({ home: join(root, "agent-home-defaults"), storeDir: storeRoot });
/** The ledger's operations are the service's methods, so a script holds one to call them on. */
const sessionManager = new SessionManager({ agentRepository: sessionStore });

/** 袋上派生数据的唯一读法：`messages` 等由账本现算，不在 `Session` 上另存一份（ADR-0105）。 */
const viewOf = (session: Session) => sessionManager.viewOf(session);

/** 把一条压缩检查点收进袋：setup 的手写记录，落盘与推叶都交给 `adoptEntry`（ADR-0105）。 */
function adoptCompaction(session: Session, summary: string, firstKeptId: string | undefined, tokensBefore: number): void {
	const entryId = randomUUID().slice(0, 8);
	sessionManager.adoptEntry(session, {
		type: "compaction",
		id: entryId,
		parentId: leafIdOf(session),
		timestamp: new Date().toISOString(),
		summary,
		firstKeptEntryId: firstKeptId ?? entryId,
		tokensBefore,
	});
}

/** 把一条参数截短记录收进袋：与 {@link adoptCompaction} 同一形状，只是行的种类不同。 */
function adoptTrimmedArgs(session: Session, ids: readonly string[], tokensBefore: number): void {
	const entryId = randomUUID().slice(0, 8);
	sessionManager.adoptEntry(session, {
		type: "trim_tool_call_arg",
		id: entryId,
		parentId: leafIdOf(session),
		timestamp: new Date().toISOString(),
		trimmedEntryIds: [...ids],
		tokensBefore,
	});
}

// canned 假端口（spec：模型端口，Testing Decisions；假件先例 fake-model-port.ts）：记录请求面、
// 可编程 stopReason 与正文。直接构造 ContextManager 的本实例只垫住两端口构造签名（spill 判定不经
// 端口）；压缩的请求字节与失败出口断言在 exerciseCannedCompaction 里经编排层驱动同一只假件。
const fakeModelPort = createFakeModelPort();
const contextManager = new ContextManager({ agentRepository: sessionStore, modelPort: fakeModelPort.port });
// One table for the whole script: the six built-ins are instances now, and a fresh table per lookup
// would be a different six every time (ADR-0011).
const toolManager = createToolManager({ agentRepository: new AgentFileStore({ home: join(root, "agent-home-tools"), storeDir: join(root, "agent-home-tools", "sessions") }) });
/** 一份临时 home 的单端口装配（ADR-0036 的「一只 AgentRepository」）：一只 AgentFileStore 同住设置族与归档，会话半落在脚本统一的 storeRoot。 */
function portsOf(home: string) {
	return {
		agentRepository: new AgentFileStore({ home, storeDir: storeRoot }),
	};
}

let failures = 0;

/**
 * 账本一行的只读视图（ADR-0105 之后行词汇是 domain 的，但 smoke 仍以裸形状读盘）：行级断言——
 * parent 链、未知 kind 的穿越、记录的行数——直接对盘上的 JSONL 作答，而不是经过任何投影。
 */
interface LedgerLine {
	id: string;
	parentId: string | null;
	type: string;
	message?: Message;
}

/** 一个会话文件的原样行，文件序——不整读投影，只看账本本身。 */
function ledgerLines(sessionFileAbsPath: string): LedgerLine[] {
	return readFileSync(sessionFileAbsPath, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as LedgerLine);
}

/**
 * Run a promise with a deadline that records a failure when it is exceeded.
 *
 * `ok: false` means the timeout fired, which is why callers assert on `ok` rather than on the value:
 * a `void` promise resolving to `undefined` would otherwise look identical to a timeout.
 */
async function within<T>(label: string, ms: number, work: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<{ ok: false }>((resolve) => {
		timer = setTimeout(() => {
			check(`${label} settles`, false, `still pending after ${ms} ms`);
			resolve({ ok: false });
		}, ms);
	});
	try {
		const value = await Promise.race([work.then((value) => ({ ok: true as const, value })), timeout]);
		return value;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

function tool(name: string): Tool<any> {
	const found = toolManager.get(name);
	if (!found) throw new Error(`no tool named ${name}`);
	return found;
}

/** This script's run value: the temp directory it writes into. Tool config comes from the settings owner. */
const cwd = root;

async function call(name: string, args: unknown): Promise<{ text: string; details?: unknown; error?: string }> {
	try {
		// No config: tools that declare no `needsConfig` ignore it, and `bash` falls back to its shipped defaults.
		const result = await tool(name).execute("test", args, cwd, undefined, undefined);
		const text = result.content
			.map((block) => (block.type === "text" ? block.text : ""))
			.join("");
		return { text, details: result.details };
	} catch (error) {
		return { text: "", error: error instanceof Error ? error.message : String(error) };
	}
}

/** The diff a tool result carries, so an assertion can say what it found rather than only that it failed. */
function diffOf(details: unknown): FileDiff | undefined {
	return (details as { diff?: FileDiff } | undefined)?.diff;
}

try {
	await mkdir(join(root, "src"), { recursive: true });
	await writeFile(join(root, "src", "app.ts"), "const first = 1;\nconst second = 2;\nconst third = 3;\n", "utf8");
	await writeFile(join(root, "src", "other.ts"), "export const value = 42;\n", "utf8");
	await writeFile(join(root, "crlf.txt"), "alpha\r\nbeta\r\ngamma\r\n", "utf8");
	await writeFile(join(root, "notes.md"), "# Notes\n\nvalue appears twice: value and value\n", "utf8");

	process.stdout.write("read\n");
	const numbered = await call("read", { path: "src/app.ts" });
	check("returns numbered lines", numbered.text.includes("1\u2192const first = 1;"), numbered.text);
	const limited = await call("read", { path: "src/app.ts", offset: 2, limit: 1 });
	check("honours offset and limit", limited.text.includes("2\u2192const second = 2;") && !limited.text.includes("third"));
	const missing = await call("read", { path: "nope.ts" });
	check("missing file throws", missing.error?.includes("File not found") === true, missing.error);

	// An image file is answered with the image itself: signature-sniffed, base64 on the wire, intact.
	const png = Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
		"base64",
	);
	await writeFile(join(root, "dot.png"), png);
	const image = await tool("read").execute("test", { path: "dot.png" }, cwd, undefined, undefined);
	const second = image.content[1];
	const isPng = second?.type === "image" && second.mimeType === "image/png" && Buffer.from(second.data, "base64").equals(png);
	check(
		"answers an image with the image itself",
		isPng && image.content[0]?.type === "text" && image.content[0].text.includes("image/png"),
		JSON.stringify(image.content.map((block) => block.type)),
	);

	process.stdout.write("glob\n");
	const found = await call("glob", { pattern: "src/**/*.ts" });
	check("finds both sources", found.text.includes("app.ts") && found.text.includes("other.ts"), found.text);
	const globAbove = await call("glob", { pattern: "*", path: ".." });
	check("walks to a parent directory without complaint", globAbove.error === undefined, globAbove.error);

	process.stdout.write("grep\n");
	const matches = await call("grep", { pattern: "value", include: "**/*.ts" });
	check("finds a match with line number", matches.text.includes("other.ts:1:"), matches.text);
	const absent = await call("grep", { pattern: "zzz-not-here" });
	check("reports no matches", absent.text.includes("none"), absent.text);

	process.stdout.write("write\n");
	const created = await call("write", { path: "src/new.ts", content: "export {};\n" });
	check("creates a file", created.text.includes("Created"), created.text);
	check("file exists on disk", (await readFile(join(root, "src", "new.ts"), "utf8")) === "export {};\n");
	const createdDiff = diffOf(created.details);
	check("reports the new file as a diff", createdDiff?.created === true && createdDiff.added === 1, JSON.stringify(createdDiff));
	check(
		"whose line is an addition numbered in the new file",
		createdDiff?.lines.length === 1 && createdDiff.lines[0]?.kind === "add" && createdDiff.lines[0].newLine === 1 && createdDiff.lines[0].oldLine === null,
		JSON.stringify(createdDiff?.lines),
	);
	const refused = await call("write", { path: "src/new.ts", content: "changed\n" });
	check("refuses to overwrite without the flag", refused.error?.includes("already exists") === true, refused.error);
	const overwritten = await call("write", { path: "src/new.ts", content: "changed\n", overwrite: true });
	check("overwrites with the flag", overwritten.text.includes("Replaced"), overwritten.text);
	const replacedDiff = diffOf(overwritten.details);
	check(
		"reports the overwrite as one line out and one line in",
		replacedDiff?.created === false &&
			replacedDiff.added === 1 &&
			replacedDiff.removed === 1 &&
			replacedDiff.lines.map((line) => `${line.kind}${line.oldLine ?? "-"}${line.newLine ?? "-"}`).join() === "remove1-,add-1",
		JSON.stringify(replacedDiff?.lines),
	);
	const unchanged = await call("write", { path: "src/new.ts", content: "changed\n", overwrite: true });
	check("reports a no-op write", unchanged.text.includes("No change"), unchanged.text);
	check("and claims no diff for a write that changed nothing", diffOf(unchanged.details) === undefined);

	process.stdout.write("edit\n");
	const edited = await call("edit", { path: "src/app.ts", old_string: "const second = 2;", new_string: "const second = 22;" });
	check("replaces text", edited.text.includes("1 replacement"), edited.text);
	check("reports a diff", edited.text.includes("-const second = 2;") && edited.text.includes("+const second = 22;"), edited.text);
	check("wrote the change", (await readFile(join(root, "src", "app.ts"), "utf8")).includes("second = 22"));
	const editedDiff = diffOf(edited.details);
	check("names the file it changed", editedDiff?.relPath.endsWith("app.ts") === true, String(editedDiff?.relPath));
	check(
		"with the changed line numbered in both files and its context",
		editedDiff?.lines.map((line) => `${line.kind}${line.oldLine ?? "-"}${line.newLine ?? "-"}`).join() ===
			"context11,remove2-,add-2,context33",
		JSON.stringify(editedDiff?.lines),
	);
	// The line gained a digit, so the mark is what was inserted: a range on the added side and nothing
	// on the removed one, which is what says the rest of the line was left alone.
	const removedLine = editedDiff?.lines.find((line) => line.kind === "remove");
	const addedLine = editedDiff?.lines.find((line) => line.kind === "add");
	check(
		"and the part of it that differs marked on the side it changed",
		removedLine?.changed?.[0] === removedLine?.changed?.[1] &&
			addedLine?.text.slice(addedLine.changed?.[0] ?? 0, addedLine.changed?.[1] ?? 0) === "2",
		JSON.stringify([removedLine?.changed, addedLine?.changed]),
	);
	const ambiguous = await call("edit", { path: "notes.md", old_string: "value", new_string: "thing" });
	// "value" appears three times in the fixture: twice in the body and once in the front matter line.
	check("rejects an ambiguous match", ambiguous.error?.includes("appears 3 times") === true, ambiguous.error);
	const all = await call("edit", { path: "notes.md", old_string: "value", new_string: "thing", replace_all: true });
	check("replace_all works", all.text.includes("3 replacements"), all.text);
	const crlf = await call("edit", { path: "crlf.txt", old_string: "beta", new_string: "BETA" });
	check("edits a CRLF file", crlf.error === undefined, crlf.error);
	check("keeps CRLF endings", (await readFile(join(root, "crlf.txt"), "utf8")).includes("BETA\r\n"));
	const absentNeedle = await call("edit", { path: "src/app.ts", old_string: "not in the file", new_string: "x" });
	check("missing old_string errors helpfully", absentNeedle.error?.includes("not found") === true, absentNeedle.error);

	process.stdout.write("bash\n");
	const echo = await call("bash", { command: "echo hello-from-bash" });
	check("runs a command", echo.text.includes("hello-from-bash"), echo.text);
	check("reports the exit code", echo.text.includes("exited with code 0"), echo.text);
	const printedDir = await call("bash", {
		command: process.platform === "win32" ? "cd" : "pwd",
	});
	check("runs in the directory", printedDir.text.toLowerCase().includes(root.toLowerCase().replace(/\\/g, "\\")), `${printedDir.text} vs ${root}`);
	const failure = await call("bash", { command: "exit 3" });
	check("reports a non-zero exit", failure.text.includes("exited with code 3"), failure.text);
	// An hour is the shipped ceiling, so a ten-minute request now runs uncapped and says nothing about
	// a cap; the annotation is reserved for a request that was actually pulled down.
	const long = await call("bash", { command: "echo x", timeout_ms: 1_000_000 });
	check(
		"runs a request under the ceiling without a cap note",
		long.error === undefined && long.text.includes("x") && !long.text.includes("capped"),
		long.error ?? long.text,
	);
	// The timeouts come from the tool cluster's owner, read fresh on every call: push the ceiling down
	// through the settings and the manager's next batch is capped and says so — the value never sits on
	// the tool instance, so no rebuild is needed for the change to land.
	const originalBash = toolManager.toolDefaults().bash;
	toolManager.applyToolDefaults({ bash: { defaultTimeoutMs: 60_000, maxTimeoutMs: 1_000 } });
	const cappedToolCallList = [
		{ type: "toolCall", id: "capped", name: "bash", arguments: { command: "echo y", timeout_ms: 1_000_000 } },
	] as const;
	await toolManager.beforeExecuteToolCalls(cappedToolCallList, [tool("bash")], {}, undefined);
	const cappedBatch = await toolManager.executeToolCalls(
		cappedToolCallList,
		[tool("bash")],
		cwd,
		undefined,
		// 这一批不落账：事件出口是空操作，两样只会被转发的会话值因此没有意义。
		undefined as never,
		undefined as never,
		async () => {},
	);
	toolManager.applyToolDefaults({ bash: originalBash });
	const cappedText = cappedBatch.messages
		.flatMap((message) => message.content)
		.map((block) => (block.type === "text" ? block.text : ""))
		.join("");
	check(
		"caps at the configured ceiling and says so",
		cappedText.includes("y") && cappedText.includes("requested 1000000 ms, capped at 1000 ms"),
		cappedText,
	);

	process.stdout.write("no fence around the working directory\n");
	// The directory is the frame a relative path is read in, not a boundary: an absolute path is taken
	// as it stands and `..` walks out of it, which is the whole point of a cwd rather than a fence.
	const outsideRoot = await mkdtemp(join(tmpdir(), "my-agent-tools-outside-"));
	await writeFile(join(outsideRoot, "outside.txt"), "reachable\n", "utf8");
	const absoluteOutside = await call("read", { path: join(outsideRoot, "outside.txt") });
	check("reads an absolute path outside the directory", absoluteOutside.error === undefined && absoluteOutside.text.includes("reachable"), absoluteOutside.error ?? absoluteOutside.text);
	const relativeOutside = await call("read", { path: relative(root, join(outsideRoot, "outside.txt")) });
	check("and one reached by walking out with ..", relativeOutside.error === undefined && relativeOutside.text.includes("reachable"), relativeOutside.error ?? relativeOutside.text);
	const writtenOutside = await call("write", { path: join(outsideRoot, "written.txt"), content: "ok\n" });
	check("writes outside the directory too", writtenOutside.text.includes("Created") && existsSync(join(outsideRoot, "written.txt")), writtenOutside.error ?? writtenOutside.text);
	await rm(outsideRoot, { recursive: true, force: true });

	process.stdout.write("session manager\n");
	await exerciseSessionManager();

	process.stdout.write("branch points\n");
	exerciseBranchPoints();

	process.stdout.write("branch label preview\n");
	exerciseBranchLabelPreview();

	process.stdout.write("session file format\n");
	await exerciseFileFormat();

	process.stdout.write("settings manager\n");
	await exerciseSettings();

	process.stdout.write("tool state fill\n");
	exerciseFillTools();

	process.stdout.write("compaction\n");
	exerciseCompaction();

	process.stdout.write("checkpoint blocks\n");
	exerciseCheckpointBlocks();

	process.stdout.write("stale tool results\n");
	await exercisePruning();

	process.stdout.write("canned compaction\n");
	await exerciseCannedCompaction();

	process.stdout.write("tool argument trimming\n");
	exerciseTrimToolCallArgs();

	process.stdout.write("file diffs\n");
	exerciseDiffs();

	process.stdout.write("oversized tool results\n");
	exerciseSpilling();

	process.stdout.write("session lifecycle\n");
	await exerciseSessionLifecycle();
} finally {
	// Sessions live under the agent home, keyed by the working directory path, so removing the temporary
	// directory is not enough: without this every run leaves an orphan store behind.
	await rm(storeRoot, { recursive: true, force: true });
	await rm(root, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nall tool checks passed\n" : `\n${failures} check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);

/** A session must survive a restart with the same session record, and compaction must not delete lines. */
async function exerciseSessionManager(): Promise<void> {
	const session = sessionManager.createSession(root);
	const first: Message = { role: "user", content: [{ type: "text", text: "first question" }], timestamp: 1 };
	const reply: Message = {
		role: "assistant",
		content: [{ type: "text", text: "first answer" }],
		api: "test",
		model: "test/model",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 2,
	};
	const firstEntryId = sessionManager.appendMessage(session, first).id;
	sessionManager.appendMessage(session, reply);

	const header = sessionManager.getState(session);
	check("writes a versioned snapshot", header?.version === CURRENT_SESSION_VERSION, String(header?.version));
	// 创建时刻是文件的事实，不是袋的字段（ADR-0109）：断言对盘上的快照作答，而不是对 `getState`。
	const snapshotOf = (absJsonl: string): { title?: unknown; timestamp?: unknown } =>
		JSON.parse(readFileSync(absJsonl.replace(/\.jsonl$/, ".json"), "utf8")) as { title?: unknown; timestamp?: unknown };
	const sessionFileAbsPath = sessionTranscriptPath(session.sessionId, storeRoot);
	const bornSnapshot = snapshotOf(sessionFileAbsPath);
	check("stamped with an ISO time", typeof bornSnapshot.timestamp === "string" && !Number.isNaN(Date.parse(bornSnapshot.timestamp)), String(bornSnapshot.timestamp));
	check("naming the directory it belongs to", header?.cwd === resolvePath(root), header?.cwd);
	// 扁平 store（id 就是地址）：文件名就是 `<id>.jsonl`，没有别的前缀可依。
	check("the file is named after the session id", sessionFileAbsPath.endsWith(`${session.sessionId}.jsonl`), sessionFileAbsPath);
	check("derives a title from the first user message", sessionManager.getTitle(session) === "first question", sessionManager.getTitle(session));
	// 行级断言对盘上的账本作答（ADR-0105：行是 domain 的词汇，但断言钉的是盘上写下的原样）。
	const lines = ledgerLines(sessionFileAbsPath);
	check("the first entry has no parent", lines[0]?.parentId === null, String(lines[0]?.parentId));
	check("each entry chains to the previous one", lines[1]?.parentId === firstEntryId, String(lines[1]?.parentId));
	check("the leaf is the last entry", leafIdOf(session) === lines.at(-1)?.id, String(leafIdOf(session)));

	const reopened = fillSession(session.sessionId, sessionStore);
	check("reloads both messages", viewOf(reopened).messages.length === 2, String(viewOf(reopened).messages.length));
	check(
		"reads the same entry ids back",
		ledgerLines(sessionFileAbsPath).map((line) => line.id).join() === lines.map((line) => line.id).join(),
	);
	check("reads the same leaf back", leafIdOf(reopened) === leafIdOf(session), String(leafIdOf(reopened)));
	check("reads the title back", sessionManager.getTitle(reopened) === "first question", sessionManager.getTitle(reopened));
	check("finds the session by id", sessionManager.hasSession(session.sessionId));

	const listed = (await sessionManager.getSessionRowList(root)).find((entry) => entry.id === session.sessionId);
	check("lists the session for the directory", listed !== undefined);
	check("the list shows the derived title", listed?.title === "first question", listed?.title);

	// 重写快照沿用同一个创建时刻（ADR-0109）：它是文件的事实，任何一次变更都不该把它换掉。
	sessionManager.setTitle(session, "renamed by a test");
	const rewritten = snapshotOf(sessionFileAbsPath);
	check("a rewritten snapshot keeps its creation stamp", rewritten.timestamp === bornSnapshot.timestamp, `${String(rewritten.timestamp)} vs ${String(bornSnapshot.timestamp)}`);
	check("and carries the new title", rewritten.title === "renamed by a test", String(rewritten.title));

	// A compaction is a checkpoint: the entry it names and everything after it stay in context, the
	// summary stands for the rest, and the file keeps every line it ever wrote.
	// 检查点在账本里是自己的行：setup 手写一行交给 `adoptEntry`，落盘与推叶都由它负责（ADR-0105）。
	const replyEntryId = viewOf(session).messages[1]?.id ?? "";
	adoptCompaction(session, "a summary of the first exchange", replyEntryId, 120);
	const context = viewOf(session).messages;
	check("the model view leads with the compaction summary", context[0]?.role === "user", context[0]?.role);
	check("carrying the summary text", compactionSummaryText(context[0]) === "a summary of the first exchange");
	check("the kept entry is still there", context[1]?.role === "assistant", context[1]?.role);
	check("and what it replaced is not", !JSON.stringify(context).includes("first question"), JSON.stringify(context));
	check("while the file keeps every message", ledgerLines(sessionFileAbsPath).filter((line) => line.type === "message").length === 2);

	const compacted = fillSession(session.sessionId, sessionStore);
	check("and a reload reads the same checkpoint", viewOf(compacted).messages[0]?.role === "user" && compactionSummaryText(viewOf(compacted).messages[0]) !== undefined);
	check(
		"with the same entries",
		viewOf(compacted).messages.map((message) => message.id).join() === viewOf(session).messages.map((message) => message.id).join(),
		`${JSON.stringify(viewOf(compacted).messages.map((message) => message.id))} vs ${JSON.stringify(viewOf(session).messages.map((message) => message.id))}`,
	);

	check("deriveTitle ignores assistant messages", deriveTitle([reply]) === "新会话");
}

/**
 * The branch graph, and the tip a branch would resume at.
 *
 * The entries have always been a tree, so these are the two questions a window asks of it: which
 * user messages the active chain runs through, and where one of the ways off it ends.
 */
function exerciseBranchPoints(): void {
	const session = sessionManager.createSession(root);
	const sessionFileAbsPath = sessionTranscriptPath(session.sessionId, storeRoot);
	const question = (text: string, at: number): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: at });
	const graphOf = (): ReturnType<SessionManager["getBranchGraph"]> => sessionManager.getBranchGraph(session);

	const firstId = sessionManager.appendMessage(session, question("first", 1)).id;
	const answerId = sessionManager.appendMessage(session, answerMessage("answer one", 2)).id;
	check("a chain is one straight line", graphOf().main.length === 1 && graphOf().main[0]?.entryId === firstId && graphOf().branches.length === 0, JSON.stringify(graphOf()));
	check("and its tip is where it stopped", sessionManager.getBranchTip(session, firstId) === answerId, `${sessionManager.getBranchTip(session, firstId)} vs ${answerId}`);

	// Rewind, ask again. The `.json` snapshot carries the model now, so there is no state entry to
	// write: only a message lands, and it must not read as an alternative of its own either way.
	sessionManager.branch(session, firstId);
	const secondId = sessionManager.appendMessage(session, question("second", 3)).id;

	const graph = graphOf();
	check(
		"the main line is the chain the leaf is on",
		graph.main.length === 2 && graph.main[0]?.entryId === firstId && graph.main[1]?.entryId === secondId,
		JSON.stringify(graph),
	);
	// The way off the main line runs through the assistant answer only, so it has no user message to
	// become a node: a way without a question is deliberately invisible in the graph.
	check("a way without a question is invisible", graph.branches.length === 0, JSON.stringify(graph.branches));
	check("a branch resumes at its newest tip", sessionManager.getBranchTip(session, firstId) === secondId, `${sessionManager.getBranchTip(session, firstId)} vs ${secondId}`);
	// The move this exercise made is a real move, so it wrote its record as a child of the answer, and
	// the subtree's newest tip is that record. Landing on it is landing on the answer's branch — the
	// next append continues under it, and the replay takes the file's last word. The record itself is
	// read from the ledger (ADR-0105: the record is a `leaf` row, and the file is what it lands on).
	const otherTip = sessionManager.getBranchTip(session, answerId);
	const otherEntry = ledgerLines(sessionFileAbsPath).find((line) => line.id === otherTip);
	check(
		"which for the other alternative ends at the record its move wrote",
		otherEntry?.type === "leaf" && otherEntry.parentId === answerId,
		`${otherTip} vs ${answerId}`,
	);
	check(
		"an entry the session does not have is refused",
		(() => {
			try {
				sessionManager.getBranchTip(session, "no-such-entry");
				return false;
			} catch {
				return true;
			}
		})(),
	);

	// The gesture this window now offers: rewind to an *assistant answer* and ask again. The fork is
	// on that answer, so the way that left the main line hangs off the question above it.
	const assistantSession = sessionManager.createSession(root);
	const q1Id = sessionManager.appendMessage(assistantSession, question("q1", 10)).id;
	const firstAnswer = sessionManager.appendMessage(assistantSession, answerMessage("a1", 11)).id;
	sessionManager.appendMessage(assistantSession, question("q2", 12));
	sessionManager.branch(assistantSession, firstAnswer);
	sessionManager.appendMessage(assistantSession, question("q3", 13));
	const forked = sessionManager.getBranchGraph(assistantSession);
	check("a fork below an answer hangs off the question above it", forked.branches.length === 1 && forked.branches[0]?.attachTo === q1Id, JSON.stringify(forked));
	check("the main line is the chain the leaf is on", JSON.stringify(forked.main.map((node) => node.preview)) === JSON.stringify(["q1", "q3"]), JSON.stringify(forked.main));
	check(
		"and the way off it is named by the question that continues it",
		forked.branches[0]?.nodes.length === 1 && forked.branches[0]?.nodes[0]?.preview === "q2",
		JSON.stringify(forked.branches[0]?.nodes),
	);
}

/**
 * A branch label is the only text a card carries, so the preview has to be sized for a sentence.
 *
 * The card shows one ellipsised line, and nothing unfolds the rest — but an option travels in every
 * snapshot, so the label cannot be the message itself either: it is a preview, and the bound is what
 * keeps it one. It was capped at 64 characters, which cut the ordinary Chinese sentence below in
 * half, so the bound is now `BRANCH_LABEL_MAX` — this asserts the message arrives whole, and keeps a
 * future tightening of that bound from silently shortening every card in the branch graph.
 */
function exerciseBranchLabelPreview(): void {
	const session = sessionManager.createSession(root);
	const question = (text: string, at: number): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: at });

	const firstId = sessionManager.appendMessage(session, question("first", 1)).id;
	// Long enough to have been cut by the old 64-character bound, short enough to survive today's — so
	// this fails on a regression rather than on a future, larger bound.
	const sentence = "把整个窗口的布局问题一次说清楚：从标题栏到输入框、从侧边栏到状态行，连同分支图卡片为什么会被一段很长的消息撑高、把下面那一行盖住。".slice(0, 150);
	sessionManager.appendMessage(session, question(sentence, 2));
	// Back to the first message and ask again: the fork is now `firstId`, and the way that just left
	// the main line is the one a branch node is drawn from. The abandoned first way runs through the
	// assistant answer only, so it never becomes a node at all.
	sessionManager.branch(session, firstId);
	sessionManager.appendMessage(session, question("second", 3));

	const graph = sessionManager.getBranchGraph(session);
	check(
		"一条很长的消息，分支节点的预览仍然是整句（卡片靠它取名）",
		graph.branches.length === 1 && graph.branches[0]?.nodes[0]?.preview === sentence,
		graph.branches.flatMap((list) => list.nodes).map((node) => `${node.preview.length}:${node.preview}`).join(" | "),
	);
	check(
		"主链的节点照样是它自己那句",
		JSON.stringify(graph.main.map((node) => node.preview)) === JSON.stringify(["first", "second"]),
		JSON.stringify(graph.main.map((node) => node.preview)),
	);

	check("一串没有空白的超长文本仍然被裁到上限", (() => {
		sessionManager.branch(session, firstId);
		sessionManager.appendMessage(session, question("x".repeat(BRANCH_LABEL_MAX + 50), 4));
		// 又问一次：长句那条路此刻已离开主链，带着自己的完整预览；新的走法在主链上，x 串被裁到上限。
		const next = sessionManager.getBranchGraph(session);
		const offLine = next.branches.flatMap((list) => list.nodes).find((node) => node.preview === sentence);
		const capped = next.main.find((node) => node.preview.startsWith("xxx"))?.preview ?? "";
		return offLine !== undefined && capped.length === BRANCH_LABEL_MAX && capped.endsWith("...");
	})());
}

/**
 * The on-disk shape is two files sharing a stem: the `.json` snapshot naming the session, and the
 * `.jsonl` tree of entries.
 *
 * Three invariants matter more than the field names. An entry kind this build does not understand has
 * to survive a read, because a newer build wrote it and the stream is never rewritten; an append has
 * to leave every earlier line exactly as it was, because that is what makes the stream append-only;
 * and the snapshot is rewritten whole on a change, never torn — a reader sees one version or the other.
 */
async function exerciseFileFormat(): Promise<void> {
	const id = "01a0a0a0-a0a0-70a0-a0a0-a0a0a0a0a0a0";
	const createdAt = new Date().toISOString();
	const dir = storeRoot;
	await mkdir(dir, { recursive: true });
	const path = sessionTranscriptPath(id, dir);
	const lines = [
		JSON.stringify({ type: "message", id: "aaaa0001", parentId: null, timestamp: createdAt, message: { role: "user", content: [{ type: "text", text: "written elsewhere" }], timestamp: 5 } }),
		JSON.stringify({ type: "message", id: "aaaa0002", parentId: "aaaa0001", timestamp: createdAt, message: { role: "assistant", content: [{ type: "text", text: "answered elsewhere" }], timestamp: 6 } }),
		JSON.stringify({ type: "future_thing", id: "aaaa0003", parentId: "aaaa0002", timestamp: createdAt, payload: { kept: true } }),
	];
	await writeFile(path, `${lines.join("\n")}\n`, "utf8");
	await writeFile(
		sessionMetaPath(path),
		`${JSON.stringify({ version: CURRENT_SESSION_VERSION, id, timestamp: createdAt, cwd: resolvePath(root) }, null, "\t")}\n`,
		"utf8",
	);

	const session = fillSession(id, sessionStore);
	check("reads both messages", viewOf(session).messages.length === 2, String(viewOf(session).messages.length));
	check("chains the entries it was given", ledgerLines(path)[1]?.parentId === "aaaa0001", String(ledgerLines(path)[1]?.parentId));
	check("the leaf is the last entry", leafIdOf(session) === "aaaa0003", String(leafIdOf(session)));
	check("keeps the messages an unknown entry does not touch", viewOf(session).messages.length === 2);

	const unknown = ledgerLines(path).find((line) => line.type === "future_thing");
	check("keeps an unknown entry kind", unknown !== undefined);
	check("with the fields it arrived with", JSON.stringify(unknown).includes('"kept":true'), JSON.stringify(unknown));

	const appended = sessionManager.appendMessage(session, { role: "user", content: [{ type: "text", text: "after the upgrade" }], timestamp: 20 }).id;
	check("gives the new entry an id of its own", appended !== "aaaa0003" && appended.length === 8, appended);
	check("chained to the entry that was the tip", ledgerLines(path).at(-1)?.parentId === "aaaa0003", String(ledgerLines(path).at(-1)?.parentId));

	const text = await readFile(path, "utf8");
	check("never rewrites earlier lines", text.startsWith(lines.join("\n")), text.slice(0, 48));
	check("the unknown entry is still in the file", text.includes("future_thing"));

	// A state change rewrites the snapshot in place and leaves the stream alone.
	sessionManager.setTitle(session, "a name of its own");
	const metaText = await readFile(sessionMetaPath(path), "utf8");
	check("a state change lands on the snapshot", JSON.parse(metaText).title === "a name of its own", metaText.slice(0, 80));
	check("and the stream is untouched by it", (await readFile(path, "utf8")) === text, "");

	const reopened = fillSession(id, sessionStore);
	check("reopens with the same session record", viewOf(reopened).messages.length === 3, String(viewOf(reopened).messages.length));
	check("and the same leaf", leafIdOf(reopened) === appended, String(leafIdOf(reopened)));
	check("and the recorded title", sessionManager.getTitle(reopened) === "a name of its own", sessionManager.getTitle(reopened));

	check("sessions live under the store this process was pointed at", dir.startsWith(sessionStore.storeDir), dir);
	check("and the id names the file directly", dir === sessionStore.storeDir, dir);
}

/**
 * Settings route through the facade to the five holders (settings redistribution spec §6).
 *
 * The property worth pinning is the one that is easy to get wrong: a patch is routed by field name,
 * so each cluster lands in its own file and each holder's write stays atomic; the read model is
 * assembled fresh from all five; and the legacy `settings.json` the holders migrate from is never
 * written back.
 */
async function exerciseSettings(): Promise<void> {
	const agentDir = join(root, "settings-agent-home");
	const legacyFile = join(agentDir, "settings.json");
	await mkdir(agentDir, { recursive: true });
	// 一份旧 settings.json：各持有者首读时从这里捡走自己的簇（spec §4.2），`keepRecentTokens` 是本
	// 构建不再读的键——它代表任何新构建写下的东西，必须在迁移后原样留在旧文件里。
	await writeFile(
		legacyFile,
		JSON.stringify({ model: "faux/faux-1", approval: { bash: false }, keepRecentTokens: 5_000, customKey: "kept" }),
		"utf8",
	);
	// ADR-0021：出生消息让会话落地，编排层按 id 现开文件。
	const state = sessionManager.createSession(root);
	sessionManager.appendMessage(state, { role: "user", content: [{ type: "text", text: "settings route birth" }], timestamp: 1 });
	const agent = await openAgent({
		session: state,
		modelPort: spareModelPort,
		...portsOf(agentDir),
	});
	const id = state.sessionId;

	// 读模型：五个持有者的现读组装（spec §6）。迁移捡走的簇各就各位，文件没点名的字段保持缺席。
	check("migration hands the model cluster to the read model", agent.getGlobalSettings().model === "faux/faux-1", String(agent.getGlobalSettings().model));
	check("a field the file names keeps its value", agent.getGlobalSettings().approval.bash === false, JSON.stringify(agent.getGlobalSettings().approval));
	check("while an unnamed field keeps its default", agent.getGlobalSettings().approval.edit === true, JSON.stringify(agent.getGlobalSettings().approval));
	check("and no cluster invents a field the file never named", agent.getGlobalSettings().tools === undefined && agent.getGlobalSettings().modes === undefined, JSON.stringify(agent.getGlobalSettings()));

	// 写路径按字段名路由（spec §6）：一个簇的补丁落在那个簇自己的文件上，别无他处。
	agent.applySettings({ approval: { read: true } });
	const toolsOnDisk = JSON.parse(await readFile(join(agentDir, "tools.json"), "utf8")) as Record<string, unknown>;
	check("the approval patch lands in tools.json", (toolsOnDisk.approval as Record<string, boolean>)?.read === true && (toolsOnDisk.approval as Record<string, boolean>)?.bash === false, JSON.stringify(toolsOnDisk));
	check("and the read model answers it", agent.getGlobalSettings().approval.read === true);

	agent.applySettings({ steeringMode: "all" });
	const sessionsOnDisk = JSON.parse(await readFile(join(agentDir, "sessions.json"), "utf8")) as Record<string, unknown>;
	check("the queue patch lands in sessions.json", sessionsOnDisk.steeringMode === "all", JSON.stringify(sessionsOnDisk));
	check("and the read model answers it", agent.getGlobalSettings().steeringMode === "all");

	agent.applySettings({ model: "hand/edited" });
	// ADR-0044：新会话默认的模型自 models.json 出走，归会话簇——落 sessions.json 的 `model` 键。
	const sessionsOnDiskModel = JSON.parse(await readFile(join(agentDir, "sessions.json"), "utf8")) as Record<string, unknown>;
	check("the default-model patch lands in sessions.json under its own key", sessionsOnDiskModel.model === "hand/edited", JSON.stringify(sessionsOnDiskModel));
	check("and the read model answers it", agent.getGlobalSettings().model === "hand/edited");

	// UI 簇已迁往客户端存储（ADR-0029）：appearance 的补丁不再是编排层的事，没有文件接它。
	agent.applySettings({ retry: { maxRetries: 5 } });
	const modelsOnDiskRetry = JSON.parse(await readFile(join(agentDir, "models.json"), "utf8")) as Record<string, unknown>;
	check("the retry patch lands in models.json under its own key", (modelsOnDiskRetry.retry as Record<string, unknown>)?.maxRetries === 5, JSON.stringify(modelsOnDiskRetry));
	check("and the read model answers it", agent.getGlobalSettings().retry.maxRetries === 5);
	check("while tools.json never sees another cluster's field", toolsOnDisk.steeringMode === undefined && toolsOnDisk.model === undefined, JSON.stringify(toolsOnDisk));

	// 跨簇补丁：一次补丁跨簇时逐簇分发（spec §6），每一簇自己的写入原子落地。
	agent.applySettings({ followUpMode: "all", bash: { maxTimeoutMs: 1_800_000 } });
	const toolsAgain = JSON.parse(await readFile(join(agentDir, "tools.json"), "utf8")) as Record<string, unknown>;
	check("a cross-cluster patch routes each field to its owner", (toolsAgain.bash as Record<string, number>)?.maxTimeoutMs === 1_800_000 && (JSON.parse(await readFile(join(agentDir, "sessions.json"), "utf8")) as Record<string, unknown>).followUpMode === "all", JSON.stringify(toolsAgain));
	check("and the read model answers both", agent.getGlobalSettings().bash.maxTimeoutMs === 1_800_000 && agent.getGlobalSettings().followUpMode === "all", JSON.stringify(agent.getGlobalSettings().bash));

	// 旧文件本身永不删除、永不写入：写路径只落各簇自己的文件。
	const legacyAfter = JSON.parse(await readFile(legacyFile, "utf8")) as Record<string, unknown>;
	check("the legacy file is never written back", legacyAfter.customKey === "kept" && legacyAfter.keepRecentTokens === 5_000 && legacyAfter.model === "faux/faux-1", JSON.stringify(legacyAfter));

	// bash 默认钳制照旧：高于上限的默认值被压到上限（经 ToolManager 的写路径规范化）。
	const loweredHome = join(root, "settings-lowered-home");
	await mkdir(loweredHome, { recursive: true });
	const lowered = createToolManager({ agentRepository: new AgentFileStore({ home: loweredHome, storeDir: join(loweredHome, "sessions") }) });
	lowered.applyToolDefaults({ bash: { defaultTimeoutMs: 9_000_000, maxTimeoutMs: 600_000 } });
	check("a default above the ceiling is pulled down to it", lowered.toolDefaults().bash.defaultTimeoutMs === 600_000, JSON.stringify(lowered.toolDefaults().bash));

	// 读不出的文件是错误，不是静默回落到默认——持有者拒绝坏 JSON，从不覆盖。
	await writeFile(join(agentDir, "tools.json"), "{ not json", "utf8");
	let failure = "";
	try {
		agent.getGlobalSettings();
	} catch (error) {
		failure = (error as Error).message;
	}
	check("reports a settings file it cannot parse", failure.includes("tools.json"), failure);
}

/**
 * The lifecycle calls must settle before they resolve, not just fire a signal.
 *
 * Persistence happens as the loop reports messages, so an abort cannot lose them. What this contract
 * guarantees is that a caller can hand the socket to a new session only once no more frames can arrive
 * from the old one. These assertions pin the "settles rather than hangs" half of it.
 */
async function exerciseSessionLifecycle(): Promise<void> {
	const state = sessionManager.createSession(root);
	const message: Message = { role: "user", content: [{ type: "text", text: "lifecycle question" }], timestamp: 1 };
	sessionManager.appendMessage(state, message);

	// In memory no more: the settings seam is homes now (settings redistribution spec §8). A config
	// change must land where the session reads it back, and never in the developer's
	// `~/.my-agent/` files. The approval map and the row are seeded into a throwaway home first.
	// A model has to be imported for assembly to have one to record: the catalog is the user's now, and
	// an empty one yields the placeholder, which is deliberately never written to a session.
	const modelConfig: ModelConfig = {
		name: "smoke",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "unused",
		id: "smoke-model",
		contextWindow: 128_000,
		maxTokens: 8_192,
	};
	const lifecycleHome = join(root, "settings-lifecycle-home");
	await mkdir(lifecycleHome, { recursive: true });
	const lifecycleTools = createToolManager({ agentRepository: new AgentFileStore({ home: lifecycleHome, storeDir: join(lifecycleHome, "sessions") }) });
	lifecycleTools.applyToolDefaults({ approval: { read: false, write: false, edit: false, glob: false, grep: false, bash: false } });
	new ModelManager({ agentRepository: new AgentFileStore({ home: lifecycleHome, storeDir: join(lifecycleHome, "sessions") }) }).replaceRows([modelConfig]);
	const agent = await openAgent({
		session: state,
		modelPort: spareModelPort,
		...portsOf(lifecycleHome),
	});
	const id = state.sessionId;

	check("opens with the stored session record", messagesOf(agent.snapshot(id)).length === 1, String(messagesOf(agent.snapshot(id)).length));
	check("is idle before any prompt", agent.snapshot(id).phase === "idle");

	// The session reads and writes the homes it was given — through the files behind them, not a copy:
	// a config patch is routed to the holders and read back by the next call, which is what the
	// write-through below proves. The value is put back, because the exercises that follow read
	// through the same holders.
	const modeBefore = new SessionManager({ agentRepository: new AgentFileStore({ home: lifecycleHome, storeDir: storeRoot }) }).sessionDefaults().steeringMode;
	agent.applyConfig(id, { steeringMode: "all" });
	check("the session reads and writes the settings it was given", new SessionManager({ agentRepository: new AgentFileStore({ home: lifecycleHome, storeDir: storeRoot }) }).sessionDefaults().steeringMode === "all", new SessionManager({ agentRepository: new AgentFileStore({ home: lifecycleHome, storeDir: storeRoot }) }).sessionDefaults().steeringMode);
	agent.applyConfig(id, { steeringMode: modeBefore });
	check(
		"applyConfig leaves the settings files alone",
		lifecycleTools.toolDefaults().approval.bash === false,
		JSON.stringify(lifecycleTools.toolDefaults().approval),
	);

	// Both calls must resolve without an active run, and must not disturb the session record.
	const aborted = await within("abort()", 5_000, agent.abort(id));
	check("abort() settles when idle", aborted.ok);
	const closed = await within("close()", 5_000, internalsOf(agent).close(id));
	check("close() settles", closed.ok);
	check("lifecycle calls keep the session record", messagesOf(agent.snapshot(id)).length === 1, String(messagesOf(agent.snapshot(id)).length));

	const reloaded = fillSession(id, sessionStore);
	check(
		"the session record is still on disk",
		viewOf(reloaded).messages.length === 1,
		String(viewOf(reloaded).messages.length),
	);
	// Assembly writes nothing, and neither does a config change: a session that opened on a model and
	// was never spoken to has not used it, so the session stays the session it opened with. The
	// entries land with the first request that carries them — see `smoke-session.ts`.
	check(
		"and neither assembly nor a config change recorded a model",
		sessionManager.getRecordedSettings(reloaded).model === undefined,
		JSON.stringify(sessionManager.getRecordedSettings(reloaded)),
	);

	// The defaults are session-agnostic now: reopening the same file and a second session over the
	// same directory both open on the settings defaults.
	const reopened = await openAgent({
		session: reloaded,
		modelPort: spareModelPort,
		...portsOf(lifecycleHome),
	});
	check("reopening opens on the settings defaults", approvalsOf(reopened, reloaded.sessionId).bash === false, JSON.stringify(approvalsOf(reopened, reloaded.sessionId)));
	const otherState = sessionManager.createSession(root);
	// ADR-0021：会话随第一条消息出生，编排层的读取按 id 现开文件——先落一条首消息再打开。
	sessionManager.appendMessage(otherState, { role: "user", content: [{ type: "text", text: "another session's first words" }], timestamp: 1 });
	const other = await openAgent({
		session: otherState,
		modelPort: spareModelPort,
		...portsOf(lifecycleHome),
	});
	check(
		"and another session over the directory keeps the defaults",
		approvalsOf(other, otherState.sessionId).bash === false,
		JSON.stringify(approvalsOf(other, otherState.sessionId)),
	);
}

/**
 * The tool choice is a fill: a mode seed in, a complete `ToolState` out.
 *
 * What the checks pin: the built-in default mode is the global default's live view and reads no
 * stored entry; a name this build no longer knows is dropped from the answer rather than thrown at
 * (a replayed set must not refuse a session its reopen); and an unknown mode name throws, because a
 * session asked to run in a mode nobody defined has no configuration to fall back on.
 */
function exerciseFillTools(): void {
	const known = toolManager.getToolNameList();
	const modes = [
		{
			name: "reader",
			tools: ["read", "glob", "vanished"],
			approval: { read: false, write: true, edit: true, glob: false, grep: true, bash: true },
		},
	];
	const context = { modes, globalTools: [...known, "vanished"], known };

	check(
		"a missing seed is the global default's view",
		JSON.stringify(fillTools(undefined, context).activeToolNames) === JSON.stringify(known),
		JSON.stringify(fillTools(undefined, context)),
	);
	check(
		"and so is the built-in mode's name",
		JSON.stringify(fillTools("默认", context).activeToolNames) === JSON.stringify(known),
		JSON.stringify(fillTools("默认", context)),
	);
	check(
		"the default view carries no approval override of its own",
		fillTools(undefined, context).approvalOverride === undefined,
		JSON.stringify(fillTools(undefined, context).approvalOverride),
	);
	check(
		"a name this build dropped is narrowed out of the default",
		fillTools(undefined, context).activeToolNames.includes("vanished") === false,
		JSON.stringify(fillTools(undefined, context).activeToolNames),
	);

	const reader = fillTools("reader", context);
	check("a named mode picks its own tool set", JSON.stringify(reader.activeToolNames) === JSON.stringify(["read", "glob"]), JSON.stringify(reader.activeToolNames));
	check("carrying its approval map whole", reader.approvalOverride?.write === true && reader.approvalOverride?.read === false, JSON.stringify(reader.approvalOverride));

	let threw = "";
	try {
		fillTools("no-such-mode", context);
	} catch (error) {
		threw = (error as Error).message;
	}
	check("an unknown mode name throws", threw.includes("no-such-mode"), threw);
}

function exerciseCompaction(): void {
	// ADR-0021 后不再用内存会话：追加循环本身就会让文件随第一条消息出生，其余操作与从前相同。
	const session = sessionManager.createSession(root);
	for (let index = 0; index < 10; index += 1) {
		sessionManager.appendMessage(session, { role: "user", content: [{ type: "text", text: `question ${index} ${"x".repeat(50)}` }], timestamp: index * 2 + 1 });
		sessionManager.appendMessage(session, {
			role: "assistant",
			content: [{ type: "text", text: `answer ${index}` }],
			api: "t",
			model: "m",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: index * 2 + 2,
		});
	}
	// The trigger is the model's own window minus a fixed 33k reserve, halved for a window that cannot
	// give up that much.
	check("the trigger follows the model's window", compactionThresholdFor(128_000) === 95_000, String(compactionThresholdFor(128_000)));
	check(
		"a window under the reserve gives up half of itself",
		compactionThresholdFor(32_768) === 16_384,
		String(compactionThresholdFor(32_768)),
	);
	check("a window nobody declared never triggers", compactionThresholdFor(0) === 0, String(compactionThresholdFor(0)));

	const messages = viewOf(session).messages;
	const threshold = 10;

	check("estimates tokens from content", estimateTokens(messages) > 0);
	check("does not compact below the threshold", shouldCompact(estimateTokens(messages), 1_000_000) === false);
	check("compacts above the threshold", shouldCompact(estimateTokens(messages), threshold) === true);

	// 触发线量的是整个请求（ADR-0051）：没有锚时，prompt 与工具声明由调用方量好加上。
	const conversationOnly = estimateTokens(messages);
	check("text is measured on the same ruler as messages", estimateTextTokens("x".repeat(400)) === 100, String(estimateTextTokens("x".repeat(400))));
	check(
		"a request whose prompt and tools push it over the trigger",
		shouldCompact(conversationOnly, conversationOnly + 50) === false &&
			shouldCompact(conversationOnly + 100, conversationOnly + 50),
	);

	// ADR-0099 的尺子：非 ASCII 一字符一 token，ASCII 仍是四字符一 token。
	check("CJK counts one token per character", estimateTextTokens("中".repeat(400)) === 400, String(estimateTextTokens("中".repeat(400))));
	check(
		"and mixed text adds both sides",
		estimateTextTokens("x".repeat(400) + "中".repeat(40)) === 140,
		String(estimateTextTokens("x".repeat(400) + "中".repeat(40))),
	);
	exerciseMeasuredAnchor();

	const prepared = prepareCompaction(viewOf(session).messages);
	check("produces a preparation", prepared !== undefined);
	if (!prepared) return;

	// 记录动词只回答「视图里还剩几条」：每个已结束的轮次都被折进切口，只有进行中的那一轮以消息形式
	// 存活。**逐字保留不在这里**——用户原话、技能与文件正文活在检查点的文本里（ADR-0100），所以这条
	// 断言钉的是切点之后的消息条数（检查点 + 保留段 = 3），不是「什么都没留下」。
	check(
		"summarizing every finished turn",
		prepared.messagesToSummarize.length === messages.length - 2,
		`${prepared.messagesToSummarize.length} of ${messages.length}`,
	);
	check("cutting between turns rather than inside one", prepared.messagesToSummarize.length % 2 === 0, String(prepared.messagesToSummarize.length));
	check("and keeping the newest turn", prepared.firstKeptEntryId === viewOf(session).messages[messages.length - 2]?.id, String(prepared.firstKeptEntryId));
	check("naming an entry the session record still has", viewOf(session).messages.some((message) => message.id === prepared.firstKeptEntryId));

	// 检查点同样是一行手写的账本行，交给 `adoptEntry`（ADR-0105）。
	adoptCompaction(session, "summary of the dropped turns", prepared.firstKeptEntryId, prepared.tokensBefore);
	check("is smaller after compaction", estimateTokens(viewOf(session).messages) < estimateTokens(messages));
	check("with the summary in front", compactionSummaryText(viewOf(session).messages[0]) !== undefined);
	check(
		"and nothing left but the turn it kept",
		viewOf(session).messages.length === 3,
		String(viewOf(session).messages.length),
	);
	check("and nothing left to compact again", prepareCompaction(viewOf(session).messages) === undefined);
}

/** 一条 user 消息，形状与账本里的相同。 */
function userMessage(text: string, at: number): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: at };
}

/** 一次工具调用与它写进账本的结果：路径在参数里、正文在结果里，检查点的选取只从这里扫。 */
function toolExchange(callId: string, toolName: string, path: string, text: string, at: number): Message[] {
	return [
		{
			role: "assistant",
			content: [{ type: "toolCall", id: callId, name: toolName, arguments: { path } }],
			api: "t",
			model: "m",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: at,
		},
		{ role: "toolResult", toolCallId: callId, toolName, content: [{ type: "text", text }], isError: false, timestamp: at + 1 },
	];
}

/** 检查点正文里某一块的内容，标签不存在时为空串。 */
function checkpointBlockOf(body: string, tag: string): string {
	return new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`).exec(body)?.[1] ?? "";
}

function countOccurrences(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

/**
 * 检查点四块（ADR-0100）：纯函数直调，不跑会话——选取、预算、降级与跨压缩续传都在这里作答。
 */
function exerciseCheckpointBlocks(): void {
	const summary = "the model's summary";

	// 预算本身：触发线的十分之一，夹在 2k 与 20k 之间（decisions §3）。
	check("the budget is a tenth of the trigger line", checkpointBudgetFor(128_000) === 9_500, String(checkpointBudgetFor(128_000)));
	check("a mid-sized window follows the same tenth", checkpointBudgetFor(100_000) === 6_700, String(checkpointBudgetFor(100_000)));
	check("a window under the reserve keeps the floor", checkpointBudgetFor(32_768) === 2_000, String(checkpointBudgetFor(32_768)));
	// 小窗口的地板随触发线缩放：4k 窗口的触发线只有 2_048，固定 2_000 的地板几乎等于整条触发线。
	check(
		"a small window scales the floor instead of spending the whole trigger line",
		checkpointBudgetFor(4_096) === 512 && checkpointBudgetFor(4_096) < compactionThresholdFor(4_096) / 2,
		String(checkpointBudgetFor(4_096)),
	);
	check("a big window is capped", checkpointBudgetFor(300_000) === 20_000, String(checkpointBudgetFor(300_000)));

	// 用户原话：逐字、按时间序。
	const spokenMessages: Message[] = [
		userMessage("first ask", 1),
		answerMessage("an answer", 2),
		userMessage("second ask", 3),
		userMessage("third ask", 4),
	];
	const spokenBody = buildCheckpoint({ summary, messages: spokenMessages, budgetTokens: 20_000 });
	const spokenBlock = checkpointBlockOf(spokenBody, "user-messages");
	check("the checkpoint keeps the user's own words in a block of their own", spokenBlock.length > 0);
	check(
		"verbatim and in the order they were said",
		spokenBlock.includes("<user-message>\nfirst ask\n</user-message>") &&
			spokenBlock.indexOf("first ask") < spokenBlock.indexOf("second ask") &&
			spokenBlock.indexOf("second ask") < spokenBlock.indexOf("third ask"),
		spokenBlock,
	);
	check("no block at all leaves the summary exactly as the model wrote it", buildCheckpoint({ summary, messages: [], budgetTokens: 20_000 }) === summary);

	// 四十条上限：保留头尾、丢掉中段、把丢掉的条数写在原处。
	const manyMessages: Message[] = [];
	for (let index = 0; index < 45; index += 1) manyMessages.push(userMessage(`ask ${index}`, index));
	const cappedBody = buildCheckpoint({ summary, messages: manyMessages, budgetTokens: 20_000 });
	const cappedBlock = checkpointBlockOf(cappedBody, "user-messages");
	check(
		"past forty messages the middle goes, the head and tail stay, and the drop is counted",
		countOccurrences(cappedBlock, "<user-message>") === 40 &&
			cappedBlock.includes('<user-message omitted="5"/>') &&
			cappedBlock.includes("ask 0") &&
			cappedBlock.includes("ask 44") &&
			!cappedBlock.includes("ask 22"),
		cappedBlock,
	);

	// 最近读过的文件：按新近度、去重、最多五条。
	const readMessages: Message[] = [];
	for (const [index, path] of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts", "g.ts"].entries()) {
		readMessages.push(...toolExchange(`read-${index}`, "read", path, `body of ${path}`, 10 + index * 2));
	}
	const readBody = buildCheckpoint({ summary, messages: readMessages, budgetTokens: 20_000 });
	const readBlock = checkpointBlockOf(readBody, "recent-reads");
	check(
		"the newest five reads survive and the older two do not",
		["c.ts", "d.ts", "e.ts", "f.ts", "g.ts"].every((path) => readBlock.includes(`path="${path}"`)) &&
			!readBlock.includes('path="a.ts"') &&
			!readBlock.includes('path="b.ts"'),
		readBlock,
	);
	check(
		"and the survivors run from oldest to newest",
		["c.ts", "d.ts", "e.ts", "f.ts", "g.ts"]
			.map((path) => readBlock.indexOf(`path="${path}"`))
			.every((at, index, all) => index === 0 || at > all[index - 1]!),
		readBlock,
	);

	const dedupedMessages: Message[] = [
		...toolExchange("dup-1", "read", "src/dup.ts", "old dup body", 20),
		...toolExchange("dup-other", "read", "src/other.ts", "other body", 22),
		...toolExchange("dup-2", "read", "src/dup.ts", "new dup body", 24),
	];
	const dedupedBlock = checkpointBlockOf(buildCheckpoint({ summary, messages: dedupedMessages, budgetTokens: 20_000 }), "recent-reads");
	check(
		"a file read twice keeps one entry holding its newest body",
		countOccurrences(dedupedBlock, 'path="src/dup.ts"') === 1 && dedupedBlock.includes("new dup body") && !dedupedBlock.includes("old dup body"),
		dedupedBlock,
	);

	// 去重键按路径字符串归一（`\` → `/`、去掉开头的 `./`、合并连续 `/`）：同一份文件换一种写法不该留两条。
	const normalizedMessages: Message[] = [
		...toolExchange("norm-1", "read", "./src/a.ts", "old normalized body", 26),
		...toolExchange("norm-2", "read", "src//a.ts", "new normalized body", 28),
		...toolExchange("norm-3", "read", "src\\a.ts", "newest normalized body", 29),
	];
	const normalizedBlock = checkpointBlockOf(buildCheckpoint({ summary, messages: normalizedMessages, budgetTokens: 20_000 }), "recent-reads");
	check(
		"paths that differ only in separators or a leading ./ are one entry",
		countOccurrences(normalizedBlock, "<file ") === 1 &&
			normalizedBlock.includes("newest normalized body") &&
			!normalizedBlock.includes("old normalized body") &&
			!normalizedBlock.includes("new normalized body"),
		normalizedBlock,
	);
	const normalizedSkillBlock = checkpointBlockOf(
		buildCheckpoint({
			summary,
			messages: [
				...toolExchange("norm-skill-1", "read", "./skills/deploy/SKILL.md", "old skill body", 30),
				...toolExchange("norm-skill-2", "read", "skills/deploy/SKILL.md", "new skill body", 31),
			],
			budgetTokens: 20_000,
		}),
		"loaded-skills",
	);
	check(
		"and so are skill paths",
		countOccurrences(normalizedSkillBlock, "<skill ") === 1 && normalizedSkillBlock.includes("new skill body"),
		normalizedSkillBlock,
	);

	// 单条超预算：只留路径与一行说明，正文不进检查点。
	const hugeReadBody = "z".repeat(4_000 * 4 + 400);
	const bigReadBlock = checkpointBlockOf(
		buildCheckpoint({ summary, messages: toolExchange("big-read", "read", "src/big.ts", hugeReadBody, 30), budgetTokens: 20_000 }),
		"recent-reads",
	);
	check(
		"a read too large for the block keeps its path and one line instead of its body",
		bigReadBlock.includes('<file path="src/big.ts" truncated="true">') &&
			bigReadBlock.includes("too large to keep in the checkpoint; read the file again if you need it") &&
			!bigReadBlock.includes("z".repeat(100)),
		bigReadBlock,
	);

	// 工具结果缺席（没有结果，或正文被清空）时只留路径。
	const unansweredMessages: Message[] = [
		{
			role: "assistant",
			content: [{ type: "toolCall", id: "unanswered", name: "read", arguments: { path: "src/unanswered.ts" } }],
			api: "t",
			model: "m",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 31,
		},
	];
	const unansweredBlock = checkpointBlockOf(buildCheckpoint({ summary, messages: unansweredMessages, budgetTokens: 20_000 }), "recent-reads");
	check("a read with no result at all still keeps its path", unansweredBlock.includes('<file path="src/unanswered.ts" truncated="true">'), unansweredBlock);
	const clearedBlock = checkpointBlockOf(
		buildCheckpoint({ summary, messages: toolExchange("cleared", "read", "src/cleared.ts", "", 32), budgetTokens: 20_000 }),
		"recent-reads",
	);
	check("and one whose body was cleared does the same", clearedBlock.includes('<file path="src/cleared.ts" truncated="true">'), clearedBlock);

	// `write` / `edit` 的结果是「头部 + diff」，不是文件正文：只留路径与一行「改过、需要时重读」的说明，
	// 不能把 diff 当正文喂回模型（lead-findings 第 1 条）。
	const changedBlock = checkpointBlockOf(
		buildCheckpoint({
			summary,
			messages: [
				...toolExchange("changed-write", "write", "src/written.ts", "Successfully wrote 12 bytes\n+diff body for write", 33),
				...toolExchange("changed-edit", "edit", "src/edited.ts", "Applied 1 edit\n@@ -1 +1 @@\n-diff body for edit", 34),
			],
			budgetTokens: 20_000,
		}),
		"recent-reads",
	);
	check(
		"a write or edit keeps its path and says it changed, never its diff as file content",
		changedBlock.includes('<file path="src/written.ts" changed="true">') &&
			changedBlock.includes('<file path="src/edited.ts" changed="true">') &&
			changedBlock.includes("changed in this session; read it again if you need its current content") &&
			!changedBlock.includes("diff body for write") &&
			!changedBlock.includes("diff body for edit"),
		changedBlock,
	);

	// 分块份额：预算 2000 时用户原话 40%（800 token / 3200 字符）、最近读 25%（500 token）。
	const readShareBlock = checkpointBlockOf(
		buildCheckpoint({
			summary,
			messages: [
				...toolExchange("share-read-old", "read", "src/old.ts", "o".repeat(1_500), 100),
				...toolExchange("share-read-new", "read", "src/new.ts", "n".repeat(1_500), 102),
			],
			budgetTokens: 2_000,
		}),
		"recent-reads",
	);
	check(
		"the reads block is held to its own quarter of the budget",
		estimateTextTokens(readShareBlock) <= 500 &&
			readShareBlock.includes('<file path="src/old.ts" truncated="true">') &&
			readShareBlock.includes('<file path="src/new.ts">'),
		readShareBlock,
	);

	const shareUserMessages: Message[] = [];
	for (let index = 1; index <= 5; index += 1) shareUserMessages.push(userMessage(`m${index}` + "u".repeat(898), index));
	const userShareBlock = checkpointBlockOf(buildCheckpoint({ summary, messages: shareUserMessages, budgetTokens: 2_000 }), "user-messages");
	check(
		"the user block is held to its own forty percent, dropping middle messages",
		estimateTextTokens(userShareBlock) <= 800 &&
			countOccurrences(userShareBlock, "<user-message>") === 3 &&
			userShareBlock.includes('<user-message omitted="2"/>') &&
			userShareBlock.includes("m1u") &&
			userShareBlock.includes("m2u") &&
			userShareBlock.includes("m5u") &&
			!userShareBlock.includes("m3u"),
		userShareBlock,
	);

	// 技能：按路径去重（读与编辑同一个 SKILL.md 是同一份）、单条超预算降级、总量超预算降级但不删。
	const skillMessages: Message[] = [
		...toolExchange("skill-1", "read", "skills/deploy/SKILL.md", "first deploy body", 40),
		...toolExchange("skill-2", "edit", "skills/deploy/SKILL.md", "second deploy body", 42),
	];
	const skillBody = checkpointBlockOf(buildCheckpoint({ summary, messages: skillMessages, budgetTokens: 20_000 }), "loaded-skills");
	check(
		"a skill loaded twice is one entry, and the newer edit keeps only its name and path",
		countOccurrences(skillBody, "<skill ") === 1 &&
			skillBody.includes('<skill name="deploy" path="skills/deploy/SKILL.md" changed="true">') &&
			skillBody.includes("changed in this session; read it again if you need its current content") &&
			!skillBody.includes("first deploy body") &&
			!skillBody.includes("second deploy body"),
		skillBody,
	);

	const hugeSkillBody = "s".repeat(5_000 * 4 + 400);
	const hugeSkillBlock = checkpointBlockOf(
		buildCheckpoint({
			summary,
			messages: toolExchange("huge-skill", "read", "skills/huge/SKILL.md", hugeSkillBody, 44),
			budgetTokens: 20_000,
		}),
		"loaded-skills",
	);
	check(
		"a skill too large keeps its name and path and says it was truncated",
		hugeSkillBlock.includes('<skill name="huge" path="skills/huge/SKILL.md" truncated="true">') && !hugeSkillBlock.includes("s".repeat(100)),
		hugeSkillBlock,
	);

	// 技能分类按归一后的完整文件名：`MY_SKILL.md` 是普通文件，不能混进「技能」块（lead-findings 第 4 条）。
	const lookalikeSkillMessages: Message[] = [
		...toolExchange("lookalike", "read", "notes/MY_SKILL.md", "a notes file", 46),
		...toolExchange("real-skill", "read", "skills/review/SKILL.md", "the real skill body", 48),
	];
	const lookalikeBody = buildCheckpoint({ summary, messages: lookalikeSkillMessages, budgetTokens: 20_000 });
	const lookalikeSkills = checkpointBlockOf(lookalikeBody, "loaded-skills");
	const lookalikeReads = checkpointBlockOf(lookalikeBody, "recent-reads");
	check(
		"only a path that is exactly SKILL.md belongs in the skills block",
		countOccurrences(lookalikeSkills, "<skill ") === 1 &&
			lookalikeSkills.includes('<skill name="review" path="skills/review/SKILL.md">') &&
			!lookalikeSkills.includes("MY_SKILL.md"),
		lookalikeSkills,
	);
	check(
		"while a file merely ending in SKILL.md is an ordinary recent read",
		countOccurrences(lookalikeReads, "<file ") === 1 &&
			lookalikeReads.includes('<file path="notes/MY_SKILL.md">') &&
			lookalikeReads.includes("a notes file") &&
			!lookalikeReads.includes("skills/review/SKILL.md"),
		lookalikeReads,
	);

	const crowdedSkills: Message[] = [
		...toolExchange("skill-old", "read", "skills/older/SKILL.md", "o".repeat(2_000), 50),
		...toolExchange("skill-new", "read", "skills/newer/SKILL.md", "n".repeat(2_000), 52),
	];
	const crowdedBody = buildCheckpoint({ summary, messages: crowdedSkills, budgetTokens: 2_000 });
	const crowdedSkillBlock = checkpointBlockOf(crowdedBody, "loaded-skills");
	check(
		"a skills block over its own budget degrades the oldest to name and path without deleting it",
		countOccurrences(crowdedSkillBlock, "<skill ") === 2 &&
			crowdedSkillBlock.includes('<skill name="older" path="skills/older/SKILL.md" truncated="true">') &&
			crowdedSkillBlock.includes('<skill name="newer" path="skills/newer/SKILL.md">') &&
			!crowdedSkillBlock.includes("o".repeat(100)),
		crowdedSkillBlock,
	);

	// 跨压缩续传：上一份检查点的块与新扫到的合并，同键取新、新键追加。
	const firstCheckpoint = buildCheckpoint({
		summary: "first checkpoint",
		messages: [
			userMessage("the first ask", 55),
			answerMessage("an answer", 56),
			userMessage("a mid-way constraint", 57),
			...toolExchange("carry-read", "read", "src/keep.ts", "old keep body", 60),
			...toolExchange("carry-skill", "read", "skills/deploy/SKILL.md", "old skill body", 62),
		],
		budgetTokens: 20_000,
	});
	const secondCheckpoint = buildCheckpoint({
		summary: "second checkpoint",
		messages: [
			userMessage("a later ask", 68),
			...toolExchange("carry-read-2", "read", "src/keep.ts", "new keep body", 70),
			...toolExchange("carry-read-new", "read", "src/added.ts", "added body", 72),
		],
		previous: firstCheckpoint,
		budgetTokens: 20_000,
	});
	const carriedReads = checkpointBlockOf(secondCheckpoint, "recent-reads");
	const carriedSkills = checkpointBlockOf(secondCheckpoint, "loaded-skills");
	const carriedUsers = checkpointBlockOf(secondCheckpoint, "user-messages");
	check(
		"the previous checkpoint's reads carry forward, the same key taking the newer body",
		carriedReads.includes("new keep body") && !carriedReads.includes("old keep body"),
		carriedReads,
	);
	check(
		"and a file read only in this segment is appended after it",
		carriedReads.includes("added body") && carriedReads.indexOf("new keep body") < carriedReads.indexOf("added body"),
		carriedReads,
	);
	check(
		"a skill loaded before this segment survives the next checkpoint",
		carriedSkills.includes("old skill body") && carriedSkills.includes('<skill name="deploy"'),
		carriedSkills,
	);
	// 用户原话也跨压缩续传（ADR-0100）：第二份检查点的扫描只看见新一段，第一段的原话必须从上一份
	// 检查点的 `<user-messages>` 里续上来，且逐字、按时间序（旧的在前）。
	check(
		"the user's words from before this segment survive a second compaction verbatim",
		carriedUsers.includes("<user-message>\nthe first ask\n</user-message>") &&
			carriedUsers.includes("<user-message>\na mid-way constraint\n</user-message>") &&
			carriedUsers.includes("<user-message>\na later ask\n</user-message>"),
		carriedUsers,
	);
	check(
		"and they are not duplicated: carried first, then this segment's",
		countOccurrences(carriedUsers, "<user-message>") === 3 &&
			carriedUsers.indexOf("the first ask") < carriedUsers.indexOf("a mid-way constraint") &&
			carriedUsers.indexOf("a mid-way constraint") < carriedUsers.indexOf("a later ask"),
		carriedUsers,
	);
	const duplicateUserBody = buildCheckpoint({
		summary: "deduped checkpoint",
		messages: [userMessage("keep me once", 76)],
		previous: buildCheckpoint({ summary: "previous", messages: [userMessage("keep me once", 74)], budgetTokens: 20_000 }),
		budgetTokens: 20_000,
	});
	check(
		"a user message already carried at the same text is not written twice",
		countOccurrences(checkpointBlockOf(duplicateUserBody, "user-messages"), "<user-message>") === 1,
		checkpointBlockOf(duplicateUserBody, "user-messages"),
	);

	// 旧格式（没有这些标签）读作「没有块」，什么也不合并。
	const oldCheckpointBlocks = checkpointBlocksOf("a summary written before the blocks existed");
	check(
		"an old checkpoint with no tags reads as no blocks at all",
		oldCheckpointBlocks.users.length === 0 && oldCheckpointBlocks.skills.length === 0 && oldCheckpointBlocks.reads.length === 0,
	);
	check(
		"so nothing is merged from it into the next checkpoint",
		buildCheckpoint({ summary: "new summary", messages: [], previous: "a summary written before the blocks existed", budgetTokens: 20_000 }) === "new summary",
	);

	// 预算为 0 退回今天的行为：只有模型写的摘要正文。
	check(
		"a zero budget falls back to the model's summary alone",
		buildCheckpoint({ summary, messages: spokenMessages, budgetTokens: 0 }) === summary,
	);

	// 四块合计超总量：先读的正文、再技能的正文、最后用户原话的中段。
	const tightSummary = "m".repeat(5_200);
	const tightBody = buildCheckpoint({
		summary: tightSummary,
		messages: [
			...["one", "two", "three"].map((word, index) => userMessage(word + "u".repeat(999), 80 + index)),
			...toolExchange("tight-read", "read", "src/tight.ts", "r".repeat(1_900), 86),
			...toolExchange("tight-skill", "read", "skills/tight/SKILL.md", "s".repeat(2_700), 88),
		],
		budgetTokens: 2_000,
	});
	const tightReadBlock = checkpointBlockOf(tightBody, "recent-reads");
	const tightSkillBlock = checkpointBlockOf(tightBody, "loaded-skills");
	const tightUserBlock = checkpointBlockOf(tightBody, "user-messages");
	check(
		"over the total budget the reads give up their bodies first",
		tightReadBlock.includes('truncated="true"') && !tightReadBlock.includes("r".repeat(100)),
		tightReadBlock,
	);
	check(
		"then the skills give up theirs, keeping name and path",
		tightSkillBlock.includes('truncated="true"') && tightSkillBlock.includes('<skill name="tight"') && !tightSkillBlock.includes("s".repeat(100)),
		tightSkillBlock,
	);
	check(
		"and only then does the middle of what the user said go",
		countOccurrences(tightUserBlock, "<user-message>") === 2 &&
			tightUserBlock.includes('<user-message omitted="1"/>') &&
			tightUserBlock.includes("oneu") &&
			tightUserBlock.includes("threeu") &&
			!tightUserBlock.includes("twou"),
		tightUserBlock,
	);
	check("and the checkpoint is back inside its budget", estimateTextTokens(tightBody) <= 2_000, String(estimateTextTokens(tightBody)));
	check("the model's summary is never cut", tightBody.includes(tightSummary));

	// 往返：拼进去的条目与解析出来的一致。
	const roundTripBody = buildCheckpoint({
		summary,
		messages: [
			userMessage("round-trip ask", 89),
			...toolExchange("rt-read", "read", "src/rt.ts", "round-trip body", 90),
			...toolExchange("rt-skill", "read", "skills/rt/SKILL.md", "round-trip skill", 92),
		],
		budgetTokens: 20_000,
	});
	const parsed = checkpointBlocksOf(roundTripBody);
	check(
		"parsing a built checkpoint gives back what was written",
		parsed.users.length === 1 &&
			parsed.users[0] === "round-trip ask" &&
			parsed.reads.length === 1 &&
			parsed.reads[0]?.path === "src/rt.ts" &&
			parsed.reads[0]?.body === "round-trip body" &&
			parsed.skills.length === 1 &&
			parsed.skills[0]?.name === "rt" &&
			parsed.skills[0]?.path === "skills/rt/SKILL.md" &&
			parsed.skills[0]?.body === "round-trip skill",
		JSON.stringify(parsed),
	);
}

/**
 * ADR-0099：触发线优先拿 provider 上次报的 usage 当锚，本地尺子只量锚之后新增的那一段。
 *
 * 锚量的是**上一次真正发出的请求**——system prompt、工具声明与项目指示都在里面，所以有锚时
 * `overheadTokens` 不再另加（加了就是重复记同一批东西）。
 */
function exerciseMeasuredAnchor(): void {
	const model = createModel({ id: "acme", name: "acme", baseUrl: "https://example.invalid", contextWindow: 200_000, maxTokens: 8_000 });
	const assistant = (
		input: number,
		output: number,
		timestamp: number,
		options: { model?: string; stopReason?: "stop" | "error" } = {},
	): Message => ({
		role: "assistant",
		content: [{ type: "text", text: "answer" }],
		api: "anthropic-messages",
		model: options.model ?? model.id,
		usage: {
			input,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + output,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: options.stopReason ?? "stop",
		timestamp,
	});
	const user = (text: string, timestamp: number): Message => ({ role: "user", content: [{ type: "text", text }], timestamp });

	const measured = [user("q", 1), assistant(80_000, 200, 2)];
	check(
		"a measured anchor replaces the whole-history estimate",
		estimateContextTokens(measured, 5_000, model) === 80_200,
		String(estimateContextTokens(measured, 5_000, model)),
	);
	// 400 个 ASCII 字符 = 100 token，只加在锚后面。
	const withTrailing = [...measured, user("x".repeat(400), 3)];
	check(
		"only what arrived after the anchor is estimated",
		estimateContextTokens(withTrailing, 5_000, model) === 80_300,
		String(estimateContextTokens(withTrailing, 5_000, model)),
	);

	const noUsage = [user("q", 1), assistant(0, 0, 2)];
	check(
		"a zero usage response is not an anchor",
		estimateContextTokens(noUsage, 5_000, model) === estimateTokens(noUsage) + 5_000,
		String(estimateContextTokens(noUsage, 5_000, model)),
	);

	const failed = [user("q", 1), assistant(80_000, 200, 2, { stopReason: "error" })];
	check(
		"a failed response is not an anchor",
		estimateContextTokens(failed, 5_000, model) === estimateTokens(failed) + 5_000,
		String(estimateContextTokens(failed, 5_000, model)),
	);

	const otherModel = [user("q", 1), assistant(80_000, 200, 2, { model: "other" })];
	check(
		"an anchor from another model is not usable",
		estimateContextTokens(otherModel, 5_000, model) === estimateTokens(otherModel) + 5_000,
		String(estimateContextTokens(otherModel, 5_000, model)),
	);

	// 压缩检查点的戳比它替换掉的消息新：旧响应因此描述不了当前这条前缀。
	const summary: Message = {
		role: "user",
		content: [{ type: "text", text: `${COMPACTION_SUMMARY_PREFIX}older turns${COMPACTION_SUMMARY_SUFFIX}` }],
		timestamp: 100,
	};
	const afterCompaction = [summary, user("q", 1), assistant(80_000, 200, 2)];
	check(
		"a compaction checkpoint invalidates the anchor before it",
		estimateContextTokens(afterCompaction, 5_000, model) === estimateTokens(afterCompaction) + 5_000,
		String(estimateContextTokens(afterCompaction, 5_000, model)),
	);
}

/** An assistant turn whose only content is one tool call, as the loop records it. */
function callMessage(callId: string, toolName: string, at: number): Message {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name: toolName, arguments: {} }],
		api: "t",
		model: "m",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: at,
	};
}

/** What a tool answered, as the loop records it. */
function resultMessage(callId: string, toolName: string, text: string, at: number): Message {
	return { role: "toolResult", toolCallId: callId, toolName, content: [{ type: "text", text }], isError: false, timestamp: at };
}

/** The final assistant turn, so the session ends with a provider call rather than a result. */
function answerMessage(text: string, at: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "t",
		model: "m",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: at,
	};
}

/**
 * A session file whose messages are stamped two hours ago.
 *
 * A store appends with today's clock and there is no seam for a test to move it, so the fixture is
 * written by hand: whether a clear happens is a decision about the clock, and only a file can hold
 * yesterday's time. Writing it also lets the test read the session back the way a new process would.
 */
async function writeIdleSession(storeDir: string, workDir: string, sourceId: string, at: number): Promise<string> {
	// ADR-0021 之后编排层按 id 现开文件，而 id→路径的唯一规则是扁平 store 里的 `<id>.jsonl`
	// ——手写的 fixture 因此必须写进 store 本身，`open(id)` 才找得到它；工作目录仍由快照的
	// `cwd` 指名，与存放位置无关。
	const file = join(storeDir, "idle-session.jsonl");
	await writeFile(
		sessionMetaPath(file),
		`${JSON.stringify({ version: CURRENT_SESSION_VERSION, id: "idle-session", timestamp: new Date(at).toISOString(), cwd: resolvePath(workDir) }, null, "\t")}\n`,
		"utf8",
	);
	const lines: string[] = [];
	let clock = at;
	for (const line of ledgerLines(sessionTranscriptPath(sourceId, storeDir))) {
		clock += 1_000;
		// 「闲置两小时」必须落在**消息自己的**时间上：缓存过期判定读的是消息体的 `timestamp`，行时间
		// 是盘上同一条记录的另一个字段（ADR-0103 之后两者本就同源，各写一次只是让夹具不依赖这一点）。
		// 状态行（压缩、懒加载）没有消息体，仍只有行时间。
		const message = line.type === "message" && line.message ? { ...line.message, timestamp: clock } : undefined;
		lines.push(JSON.stringify({ ...line, timestamp: new Date(clock).toISOString(), ...(message === undefined ? {} : { message }) }));
	}
	await writeFile(file, `${lines.join("\n")}\n`, "utf8");
	return "idle-session";
}

/**
 * A conversation that sat idle for over an hour loses its prompt cache, so the tool results nobody
 * has looked at since are being paid for in full.
 *
 * What a tool can produce again is the cheapest thing in the session to lose, and clearing it costs
 * no request at all — which is why it happens before a summary is paid for. What no tool can produce
 * again, such as a report a tool wrote once, is never touched however old it is. The clear is recorded
 * rather than held in memory, so the file is the thing every later reader decides from.
 */
async function exercisePruning(): Promise<void> {
	const now = Date.now();
	const longAgo = now - 2 * 60 * 60 * 1000;
	// Big bodies on the three oldest results, so clearing them is what brings the estimate down; the
	// five newest are small and survive, which is the "keep the newest five" half of the rule.
	const bodyOf = (index: number): string => (index < 3 ? `body ${index} ${"x".repeat(20_000)}` : `body ${index}`);

	const session = sessionManager.createSession(root);
	sessionManager.appendMessage(session, { role: "user", content: [{ type: "text", text: "look through the package" }], timestamp: longAgo });
	const resultEntryIds: string[] = [];
	for (let index = 0; index < 8; index += 1) {
		sessionManager.appendMessage(session, callMessage(`call-${index}`, "read", longAgo));
		resultEntryIds.push(sessionManager.appendMessage(session, resultMessage(`call-${index}`, "read", bodyOf(index), longAgo)).id);
	}
	sessionManager.appendMessage(session, callMessage("call-task", "task", longAgo));
	sessionManager.appendMessage(session, resultMessage("call-task", "task", "REPORT: rewrote the parser", longAgo));
	sessionManager.appendMessage(session, answerMessage("done", longAgo));

	// The entries are appended with today's clock, so the store is rewound to the idle conversation the
	// clock test is about: this is the only way to hand a session a record that sat for two hours.
	await writeIdleSession(storeRoot, root, session.sessionId, longAgo);
	const fixture = sessionTranscriptPath("idle-session", storeRoot);
	const store2 = fillSession("idle-session", sessionStore);

	const text = (messages: readonly Message[]): string => JSON.stringify(messages);

	// The clock is the newest provider call, and the message a user just typed is not one.
	const lastCall = viewOf(store2).messages.filter((message) => message.role === "assistant").at(-1)?.timestamp;
	if (lastCall === undefined) throw new Error("the idle fixture should end with a provider call");
	check("a session fresh off a call is not expired", isCacheProbablyExpired(viewOf(store2).messages, lastCall + 59 * 60 * 1000) === false);
	check("and one idle for an hour is", isCacheProbablyExpired(viewOf(store2).messages, lastCall + 60 * 60 * 1000) === true);
	check(
		"a session with no call in it never expires",
		isCacheProbablyExpired([{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: longAgo }], now) === false,
	);

	// Which results a clear would empty: the three oldest, because the newest five are kept.
	const clearable = clearableToolResultIds(viewOf(store2).messages);
	check(
		"the three oldest read results are the ones to clear",
		clearable.join() === resultEntryIds.slice(0, 3).join(),
		clearable.join(),
	);
	check(
		"a result no tool can produce again is never a candidate",
		!clearable.includes(viewOf(store2).messages.at(-2)?.id ?? ""),
		clearable.join(),
	);

	// The whole point of clearing first: when it is enough on its own, no summary is paid for.
	const modelConfig: ModelConfig = {
		name: "smoke",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "unused",
		id: "smoke-model",
		// 33,500 puts the trigger at 500 estimated tokens, between the session before the clear and
		// the one after it.
		contextWindow: 33_500,
		maxTokens: 8_192,
	};
	const announced: string[] = [];
	// 设置归属重构（spec §8）：审批与模型行种进临时 home，homes 透传给 openAgent。
	const compactionHome = join(root, "settings-compaction-home");
	await mkdir(compactionHome, { recursive: true });
	const compactionTools = createToolManager({ agentRepository: new AgentFileStore({ home: compactionHome, storeDir: join(compactionHome, "sessions") }) });
	compactionTools.applyToolDefaults({ approval: { read: false, write: false, edit: false, glob: false, grep: false, bash: false } });
	new ModelManager({ agentRepository: new AgentFileStore({ home: compactionHome, storeDir: join(compactionHome, "sessions") }) }).replaceRows([modelConfig]);
	const agent = await openAgent({
		session: store2,
		modelPort: spareModelPort,
		...portsOf(compactionHome),
	});
	// 订阅是编排层自己的动词（ADR-0047）：播报的三种事件各记一笔，其余不关心。
	agent.subscribe({}, store2.sessionId, {
		event: (event) => {
			if (event.type === "compaction" || event.type === "compaction_failed" || event.type === "tool_results_cleared") announced.push(event.type);
		},
	});

	check("the trigger fired before the clear", estimateTokens(viewOf(store2).messages) > 500);
	// A session that never recorded a model is still *on* one: the choice is derived (the file's,
	// else the settings' default) rather than seeded onto a bag, and this session's bag is a replay
	// nobody keeps (ADR-0013). The trigger below is measured off that row's window, so a placeholder
	// here would silently disable compaction.
	check("a session that never chose a model reads the settings' default", agent.snapshot(store2.sessionId).model === "smoke", agent.snapshot(store2.sessionId).model);
	const kept = await maybeCompact(agent, store2.sessionId, now);
	const keptText = text(kept);
	check("the clear alone left it under the trigger", estimateTokens(kept) <= 500, String(estimateTokens(kept)));
	check("so the request carries the cleared view", keptText.includes(clearedToolResultText("read")) && !keptText.includes("body 0 "));
	check("and the newest results as they were", keptText.includes("body 7") && keptText.includes("REPORT: rewrote the parser"));
	check("the clear was announced and nothing was summarized", announced.join() === "tool_results_cleared", JSON.stringify(announced));
	check(
		"clearing keeps the entry and replaces only its text",
		(() => {
			const cleared = kept.find(
				(message): message is Extract<Message, { role: "toolResult" }> =>
					message.role === "toolResult" && message.toolCallId === "call-0",
			);
			return (
				cleared !== undefined &&
				cleared.content.length === 1 &&
				cleared.content[0]?.type === "text" &&
				cleared.content[0].text === clearedToolResultText("read") &&
				isClearedToolResult(cleared) &&
				estimateTokens([cleared]) < 20
			);
		})(),
	);
	check(
		"and one record now says what it cleared",
		// Read back from the file, not from the bag this exercise opened: the clear is recorded by a
		// replay the orchestrator took and dropped (ADR-0013), so the copy opened here is the one thing
		// that cannot see it.
		ledgerLines(fixture).filter((line) => line.type === "clear_tool_result").length === 1,
		JSON.stringify(ledgerLines(fixture).map((line) => line.type)),
	);

	// A second pass has nothing left to clear and the trigger no longer fires, so nothing is written.
	// It is handed the file's own view, the one the next request is built from: a record the first pass
	// wrote is only visible to a replay, so the copy this exercise opened would look un-cleared and buy
	// a second record for work already done.
	await maybeCompact(agent, store2.sessionId, now);
	check(
		"a second pass writes no second record",
		ledgerLines(fixture).filter((line) => line.type === "clear_tool_result").length === 1,
	);
	await internalsOf(agent).close(store2.sessionId);

	// The point of recording it: a process that reads the file again sees the cleared view without
	// re-deciding anything, and the file still holds every result the view dropped.
	const reread = fillSession("idle-session", sessionStore);
	const rereadText = text(viewOf(reread).messages);
	check("a reload reads the cleared view", rereadText.includes(clearedToolResultText("read")) && !rereadText.includes("body 0 "));
	check("with the newest results still there", rereadText.includes("body 7") && rereadText.includes("REPORT: rewrote the parser"));
	check("and nothing left for a clear to do", clearableToolResultIds(viewOf(reread).messages).length === 0);
	check(
		"while the file itself keeps what the view dropped",
		ledgerLines(fixture).some((line) => JSON.stringify(line).includes("body 0 ")),
	);
}

/**
 * The canned model port's compaction contract: the summary request's bytes and budget, and every
 * exit a summary can take.
 *
 * ADR-0100 之后摘要请求不再是「换一份 system、把对话序列化成一段文本」：它就是本请求的骨架（这里的
 * system 消息与工具声明由探针递进来）+ 账本投影出的消息 + 末尾一条指令。所以这一块钉的是骨架原样
 * 复用、指令换变体、预算取行上限、以及失败分支一个 entry 都不写。
 */
async function exerciseCannedCompaction(): Promise<void> {
	const now = Date.now();
	const question = (text: string, at: number): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: at });
	// 标准语料：一整轮已结束的问答加一个进行中的问题——切口永远落在轮与轮之间，摘要收走第一轮。
	const u1 = "第一问 " + "x".repeat(1_500);
	const a1 = "第一答 " + "y".repeat(1_500);
	const u2 = "第二问 " + "z".repeat(1_500);
	const u3 = "第三问 " + "w".repeat(1_500);
	const seedOverThreshold = (session: Session): { secondQuestionId: string } => {
		sessionManager.appendMessage(session, question(u1, 1));
		sessionManager.appendMessage(session, answerMessage(a1, 2));
		return { secondQuestionId: sessionManager.appendMessage(session, question(u2, 3)).id };
	};
	// 探针递进来的一只合成前缀（`RequestPrefix`）：摘要请求必须原样复用它（system 消息与工具定义），
	// 而不是自己另造。真实运行的前缀由 `prepareRequest` 拼出（窗口首条 system + 项目指示 + 工具
	// 定义），这条断言钉的是「摘要请求拿到的东西与普通请求同形」。
	const skeletonSystemText = "canned 骨架 system prompt";
	const readTool = toolManager.get("read");
	if (readTool === undefined) throw new Error("the built-in read tool is missing");
	const skeleton = {
		messages: [{ role: "system", content: skeletonSystemText, timestamp: 0 } as Message],
		toolDefinitions: [toToolDefinition(readTool)],
	};
	// 请求只携带工具的声明半（ADR-0108）：两处请求带同一组定义、同一顺序，前缀才逐字节相同。
	const skeletonTools = JSON.stringify(skeleton.toolDefinitions);

	/** 一只 canned 假端口的编排层：临时 home 种一行模型（窗口 33_500 → 触发线 500），账本落 storeRoot。 */
	async function cannedAgent(fakeModelPort: FakeModelPort, maxTokens: number): Promise<{
		agent: ReturnType<typeof createSessionAgent>;
		session: Session;
		id: string;
		fixture: string;
		announced: AgentSessionEvent[];
	}> {
		const home = join(root, `canned-home-${cannedHomes++}`);
		await mkdir(home, { recursive: true });
		const store = new AgentFileStore({ home, storeDir: storeRoot });
		new ModelManager({ agentRepository: store }).replaceRows([
			{ name: "canned", baseUrl: "http://127.0.0.1:1/v1", apiKey: "unused", id: "canned-model", contextWindow: 33_500, maxTokens },
		]);
		const session = sessionManager.createSession(root);
		const sessionFileAbsPath = sessionTranscriptPath(session.sessionId, storeRoot);
		// 票 01 的注入点按它的文档注释服役：「smoke 要注入假端口时递它」。既有调用点零改形，
		// 这一處是 canned 断言的新调用点。
		const agent = createSessionAgent({ agentRepository: store, modelPort: fakeModelPort.port });
		const agentSessionEventList: AgentSessionEvent[] = [];
		agent.subscribe({}, session.sessionId, { event: (event) => agentSessionEventList.push(event) });
		return { agent, session, id: session.sessionId, fixture: sessionFileAbsPath, announced: agentSessionEventList };
	}
	let cannedHomes = 0;

	// 成功路径 + 精修路径：两次压缩的请求面逐字节、预算逐分支，entry 落两条，视图重载读回。
	const fakeA = createFakeModelPort();
	fakeA.program([
		{ stopReason: "stop", text: "第一版摘要" },
		{ stopReason: "stop", text: "第二版摘要" },
	]);
	const a = await cannedAgent(fakeA, 8_192);
	const { secondQuestionId } = seedOverThreshold(a.session);
	await maybeCompact(a.agent, a.id, now, undefined, skeleton);

	const firstRequest = fakeA.requests[0];
	check(
		"the summary request reuses the skeleton's system text",
		firstRequest?.systemPrompt === skeletonSystemText,
		JSON.stringify(firstRequest?.systemPrompt),
	);
	check(
		"and its tool declarations",
		JSON.stringify(firstRequest?.toolDefinitions ?? []) === skeletonTools,
		JSON.stringify(firstRequest?.toolDefinitions),
	);
	check(
		"its messages are that skeleton, the ledger view and one trailing instruction",
		JSON.stringify((firstRequest?.messages ?? []).map(messageText)) ===
			JSON.stringify([skeletonSystemText, u1, a1, u2, SUMMARIZATION_PROMPT]),
		JSON.stringify((firstRequest?.messages ?? []).map(messageText)),
	);
	check("with the run's default cache retention", firstRequest?.cacheRetention === undefined, String(firstRequest?.cacheRetention));
	check("and its budget is the row's own cap", firstRequest?.maxTokens === 8_192, String(firstRequest?.maxTokens));
	// ADR-0100：事件的 summary 是最终检查点正文（摘要 + 各块），不再是模型正文本身。
	check(
		"the compaction is announced with the checkpoint body",
		a.announced.length === 1 &&
			a.announced[0]?.type === "compaction" &&
			a.announced[0].summary.includes("<compaction-summary>") &&
			a.announced[0].summary.includes("第一版摘要") &&
			a.announced[0].summary.includes("<user-messages>") &&
			a.announced[0].summary.includes(u1) &&
			a.announced[0].summarized === 2,
		JSON.stringify(a.announced),
	);
	check("naming the turn it kept", a.announced[0]?.type === "compaction" && a.announced[0].firstKeptEntryId === secondQuestionId, `${a.announced[0]?.type === "compaction" ? a.announced[0].firstKeptEntryId : ""} vs ${secondQuestionId}`);
	check("one compaction entry is on the ledger", ledgerLines(a.fixture).filter((line) => line.type === "compaction").length === 1, JSON.stringify(ledgerLines(a.fixture).map((line) => line.type)));

	// 精修：压缩后再长出一轮、重新过线——上一份检查点已经是 messages[0]，指令换成 update 变体，
	// 不再有 `<previous-summary>` 包装。
	sessionManager.appendMessage(fillSession(a.id, sessionStore), question(u3, 4));
	await maybeCompact(a.agent, a.id, now, undefined, skeleton);
	const refinementMessages = (fakeA.requests[1]?.messages ?? []).map(messageText);
	check(
		"the refinement request carries the previous checkpoint as a real message",
		refinementMessages.length === 5 &&
			refinementMessages[0] === skeletonSystemText &&
			refinementMessages[1]?.includes("第一版摘要") === true &&
			refinementMessages[2] === u2 &&
			refinementMessages[3] === u3 &&
			refinementMessages[4] === UPDATE_SUMMARIZATION_PROMPT,
		JSON.stringify(refinementMessages),
	);
	check(
		"with the same system text, tools and cache retention",
		fakeA.requests[1]?.systemPrompt === skeletonSystemText &&
			JSON.stringify(fakeA.requests[1]?.toolDefinitions ?? []) === skeletonTools &&
			fakeA.requests[1]?.cacheRetention === undefined,
		JSON.stringify(fakeA.requests[1]?.toolDefinitions),
	);
	check("and the same budget", fakeA.requests[1]?.maxTokens === 8_192, String(fakeA.requests[1]?.maxTokens));
	check("two compactions announced, no failure", a.announced.filter((event) => event.type === "compaction").length === 2 && a.announced.every((event) => event.type !== "compaction_failed"), JSON.stringify(a.announced.map((event) => event.type)));
	check("two entries on the ledger", ledgerLines(a.fixture).filter((line) => line.type === "compaction").length === 2);
	const reloadedA = fillSession(a.id, sessionStore);
	const announcedA = a.announced.filter((event): event is Extract<AgentSessionEvent, { type: "compaction" }> => event.type === "compaction");
	check("a reload reads the newest checkpoint", compactionSummaryText(viewOf(reloadedA).messages[0])?.includes("第二版摘要") === true, String(compactionSummaryText(viewOf(reloadedA).messages[0])));
	check(
		"and its body is exactly what the second event announced",
		compactionSummaryText(viewOf(reloadedA).messages[0]) === announcedA[1]?.summary,
		String(compactionSummaryText(viewOf(reloadedA).messages[0])).slice(0, 120),
	);
	check("and the turn it kept", viewOf(reloadedA).messages.length === 2 && JSON.stringify(viewOf(reloadedA).messages[1]).includes("第三问"), JSON.stringify(viewOf(reloadedA).messages.map((message) => message.role)));

	// 预算的另一分支：行上限比 80% × 16384 大时，预算落在 13107——独立字面量，不是同式重算。
	const fakeB = createFakeModelPort();
	fakeB.program([{ stopReason: "stop", text: "预算摘要" }]);
	const b = await cannedAgent(fakeB, 200_000);
	seedOverThreshold(b.session);
	await maybeCompact(b.agent, b.id, now, undefined, skeleton);
	check("the budget is 80% of the 16384 reserve when the row allows it", fakeB.requests[0]?.maxTokens === 13_107, String(fakeB.requests[0]?.maxTokens));

	// 失败出口：五个分支各写一条 compaction_failed、一个 entry 都不写、袋子原样；同一个 aborted
	// 剧本在 signal 已中止时一个事件都不发—— suppression 的判据是 signal，不是 stopReason。
	const fakeC = createFakeModelPort();
	fakeC.program([
		{ stopReason: "length" },
		{ stopReason: "error", errorMessage: "canned 供应商错误" },
		{ stopReason: "aborted" },
		{ stopReason: "stop", toolCall: true },
		{ stopReason: "stop", text: "" },
		{ stopReason: "aborted" },
	]);
	const c = await cannedAgent(fakeC, 8_192);
	seedOverThreshold(c.session);
	const viewBefore = JSON.stringify(viewOf(fillSession(c.id, sessionStore)).messages);
	await maybeCompact(c.agent, c.id, now, undefined, skeleton); // length
	await maybeCompact(c.agent, c.id, now, undefined, skeleton); // error
	await maybeCompact(c.agent, c.id, now, undefined, skeleton); // aborted，signal 未中止
	await maybeCompact(c.agent, c.id, now, undefined, skeleton); // toolCall 妄图
	await maybeCompact(c.agent, c.id, now, undefined, skeleton); // 空摘要
	const controller = new AbortController();
	controller.abort();
	await maybeCompact(c.agent, c.id, now, controller.signal, skeleton); // 同一 aborted 剧本，signal 已中止
	const failures = c.announced.flatMap((event) => (event.type === "compaction_failed" ? [event.message] : []));
	check(
		"each failed summary reports itself and nothing is announced for an aborted run",
		JSON.stringify(failures) === JSON.stringify([
			"Summarization failed: generation hit the token cap and the summary is incomplete",
			"Summarization failed: canned 供应商错误",
			"Summarization aborted",
			"Summarization attempted to call a tool",
			"Summarization returned an empty summary",
		]),
		JSON.stringify(c.announced.map((event) => event.type)),
	);
	check("and no compaction is announced for any of them", c.announced.every((event) => event.type !== "compaction"), JSON.stringify(c.announced.map((event) => event.type)));
	check("the ledger keeps no compaction entry", ledgerLines(c.fixture).filter((line) => line.type === "compaction").length === 0, JSON.stringify(ledgerLines(c.fixture).map((line) => line.type)));
	check("the session view is exactly what it was", JSON.stringify(viewOf(fillSession(c.id, sessionStore)).messages) === viewBefore);
	check(
		"every failed attempt asked byte-for-byte the same request",
		fakeC.requests.length === 6 &&
			fakeC.requests.every(
				(request) =>
					request.systemPrompt === skeletonSystemText &&
					JSON.stringify(request.toolDefinitions) === skeletonTools &&
					JSON.stringify(request.messages.map(messageText)) ===
						JSON.stringify([skeletonSystemText, u1, a1, u2, SUMMARIZATION_PROMPT]) &&
					request.maxTokens === 8_192 &&
					request.cacheRetention === undefined,
			),
		String(fakeC.requests.length),
	);

	// 四块：被摘要段里有人读过技能与文件时，事件里的 summary 就是最终检查点正文——界面与模型看到
	// 同一份，块按场景出现（ADR-0100）。
	const fakeD = createFakeModelPort();
	fakeD.program([{ stopReason: "stop", text: "四块摘要" }]);
	const d = await cannedAgent(fakeD, 8_192);
	// 33_500 窗口的触发线只有 500，检查点预算因此只有 125 token（ADR-0100 的地板公式）：这一问必须
	// 短，四块的正文才有地方——长答案负责把消息推过触发线，它不进检查点。
	const firstAsk = "第一问：把发布流程读一遍";
	const skillBody = "# deploy\n先读发布脚本，再跑两遍。";
	const deployBody = "export const answer = 42;";
	sessionManager.appendMessage(d.session, question(firstAsk, 1));
	for (const exchange of toolExchange("call-skill", "read", "skills/deploy/SKILL.md", skillBody, 2)) {
		sessionManager.appendMessage(d.session, exchange);
	}
	for (const exchange of toolExchange("call-deploy", "read", "scripts/deploy.ts", deployBody, 4)) {
		sessionManager.appendMessage(d.session, exchange);
	}
	sessionManager.appendMessage(d.session, answerMessage("读完两处，按脚本发布 " + "y".repeat(1_200), 5));
	sessionManager.appendMessage(d.session, question("第二问：开始发布 " + "z".repeat(1_200), 6));
	await maybeCompact(d.agent, d.id, now, undefined, skeleton);
	const fourBlockEvent = d.announced.find((event): event is Extract<AgentSessionEvent, { type: "compaction" }> => event.type === "compaction");
	const fourBlockBody = fourBlockEvent?.summary ?? "";
	check(
		"the compaction event carries the summary block",
		fourBlockBody.includes("<compaction-summary>") && fourBlockBody.includes("四块摘要"),
		JSON.stringify(fourBlockBody.slice(0, 200)),
	);
	check(
		"and the user's own words, verbatim",
		fourBlockBody.includes("<user-messages>") && fourBlockBody.includes(firstAsk),
		JSON.stringify(fourBlockBody.slice(0, 400)),
	);
	check(
		"and the loaded skill's body",
		fourBlockBody.includes("<loaded-skills>") &&
			fourBlockBody.includes('<skill name="deploy" path="skills/deploy/SKILL.md">') &&
			fourBlockBody.includes(skillBody),
		JSON.stringify(fourBlockBody),
	);
	check(
		"and the recently read file, but the skill is not also a recent read",
		fourBlockBody.includes("<recent-reads>") &&
			fourBlockBody.includes('<file path="scripts/deploy.ts">') &&
			fourBlockBody.includes(deployBody) &&
			!fourBlockBody.includes('<file path="skills/deploy/SKILL.md">'),
		JSON.stringify(fourBlockBody),
	);
	check("with the messages it stands for", fourBlockEvent?.summarized === 6, JSON.stringify(fourBlockEvent?.summarized));
	check("one compaction entry on the ledger", ledgerLines(d.fixture).filter((line) => line.type === "compaction").length === 1);
	const reloadedD = fillSession(d.id, sessionStore);
	check(
		"and a reload reads the same checkpoint body the event announced",
		compactionSummaryText(viewOf(reloadedD).messages[0]) === fourBlockBody,
		String(compactionSummaryText(viewOf(reloadedD).messages[0])).slice(0, 200),
	);

	// 闸门（decisions §3）：摘要长到让「检查点 + 保留段」不再小于压缩前，这次压缩就是白做的——
	// 不写 entry，以新文本报告，视图与账本原样。
	const fakeE = createFakeModelPort();
	fakeE.program([{ stopReason: "stop", text: "x".repeat(30_000) }]);
	const e = await cannedAgent(fakeE, 8_192);
	seedOverThreshold(e.session);
	const viewBeforeFailure = JSON.stringify(viewOf(fillSession(e.id, sessionStore)).messages);
	await maybeCompact(e.agent, e.id, now, undefined, skeleton);
	const shrinkFailures = e.announced.flatMap((event) => (event.type === "compaction_failed" ? [event.message] : []));
	check(
		"a checkpoint that did not shrink fails with both token counts",
		shrinkFailures.length === 1 &&
			shrinkFailures[0]?.startsWith("Summarization failed: ") === true &&
			(shrinkFailures[0]?.match(/\d+ tokens/g) ?? []).length === 2 &&
			shrinkFailures[0]?.includes("no smaller than") === true,
		JSON.stringify(shrinkFailures),
	);
	check("and no compaction is announced", e.announced.every((event) => event.type !== "compaction"), JSON.stringify(e.announced.map((event) => event.type)));
	check("and the ledger keeps no compaction entry", ledgerLines(e.fixture).filter((line) => line.type === "compaction").length === 0, JSON.stringify(ledgerLines(e.fixture).map((line) => line.type)));
	check("and the session view is exactly what it was", JSON.stringify(viewOf(fillSession(e.id, sessionStore)).messages) === viewBeforeFailure);

	// 旧检查点兼容：手写一条没有块标签的 compaction entry——切点照旧认得，下一次压缩不合并任何块、
	// 也不报错（旧会话天然兼容）。
	const fakeF = createFakeModelPort();
	fakeF.program([{ stopReason: "stop", text: "接在旧检查点之后的摘要" }]);
	const f = await cannedAgent(fakeF, 8_192);
	sessionManager.appendMessage(f.session, question("旧检查点之前的问题 " + "x".repeat(1_000), 1));
	const oldKept = sessionManager.appendMessage(f.session, answerMessage("旧检查点保留的答 " + "y".repeat(1_000), 2));
	adoptCompaction(f.session, "手写的旧摘要（没有块标签）", oldKept.id, 500);
	sessionManager.appendMessage(f.session, question("旧检查点之后的第一问 " + "z".repeat(1_000), 3));
	sessionManager.appendMessage(f.session, answerMessage("旧检查点之后的第一答 " + "w".repeat(1_000), 4));
	const carryingQuestionId = sessionManager.appendMessage(f.session, question("旧检查点之后的第二问 " + "v".repeat(500), 5)).id;
	await maybeCompact(f.agent, f.id, now, undefined, skeleton);
	const oldEvents = f.announced.filter((event): event is Extract<AgentSessionEvent, { type: "compaction" }> => event.type === "compaction");
	check(
		"an old checkpoint without block tags still yields a cut",
		oldEvents.length === 1 && oldEvents[0]?.firstKeptEntryId === carryingQuestionId,
		JSON.stringify(f.announced),
	);
	const oldBody = oldEvents[0]?.summary ?? "";
	check("and nothing is merged from it", !oldBody.includes("<loaded-skills>") && !oldBody.includes("<recent-reads>"), JSON.stringify(oldBody));
	check(
		"while the user words of the summarized segment are kept",
		oldBody.includes("<user-messages>") && oldBody.includes("旧检查点之后的第一问"),
		JSON.stringify(oldBody),
	);
	check(
		"and two compaction entries are on the ledger",
		ledgerLines(f.fixture).filter((line) => line.type === "compaction").length === 2,
		JSON.stringify(ledgerLines(f.fixture).map((line) => line.type)),
	);
}

/**
 * The heavy bodies a `write` or an `edit` carried are in the files they changed, so the recorded
 * arguments are the cheapest thing compaction can shorten: no request, no clock.
 *
 * What the checks pin: only a call whose result is already on the branch is a candidate — the
 * arguments of a call still in flight belong to the turn the model is inside — and the trim is a
 * recorded view, so the file keeps the full body while every reader of the context sees the marker.
 */
function exerciseTrimToolCallArgs(): void {
	const session = sessionManager.createSession(root);
	const sessionFileAbsPath = sessionTranscriptPath(session.sessionId, storeRoot);
	const body = Array.from({ length: 500 }, (_, index) => `line-${index} ${"x".repeat(10)}`).join("\n");
	sessionManager.appendMessage(session, { role: "user", content: [{ type: "text", text: "write a big file" }], timestamp: 1 });
	const answeredWrite = sessionManager.appendMessage(session, {
		role: "assistant",
		content: [{ type: "toolCall", id: "big-write", name: "write", arguments: { path: "src/big.ts", content: body } }],
		api: "t",
		model: "m",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: 2,
	}).id;
	sessionManager.appendMessage(session, resultMessage("big-write", "write", "Created src/big.ts.", 3));
	// Same shape, but its result has not been recorded: the call may still be the turn in flight.
	const openWrite = sessionManager.appendMessage(session, {
		role: "assistant",
		content: [{ type: "toolCall", id: "open-write", name: "write", arguments: { path: "src/other.ts", content: body } }],
		api: "t",
		model: "m",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: 4,
	}).id;

	const candidates = trimmableMessageIds(viewOf(session).messages);
	check("an answered write call is the candidate", candidates.join() === answeredWrite, candidates.join());
	check("a call awaiting its result is not", !candidates.includes(openWrite), candidates.join());

	const before = estimateTokens(viewOf(session).messages);
	adoptTrimmedArgs(session, candidates, before);
	const view = viewOf(session).messages;
	// The open write keeps its body on purpose, so the assertions below target the answered call only.
	const entryText = (needle: string): string => {
		const entry = view.find((candidate) => JSON.stringify(candidate).includes(needle));
		return entry ? JSON.stringify(entry) : "";
	};
	const answeredText = entryText("big-write");
	const openText = entryText("open-write");
	check("the answered call's view drops the body", answeredText !== "" && !answeredText.includes("line-250"), answeredText.slice(0, 200));
	check("with the marker in its place", answeredText.includes(ARG_TRIM_MARKER) && answeredText.includes("line-0"), answeredText.slice(0, 300));
	check("keeping the arguments that say what happened", answeredText.includes("src/big.ts"));
	check("while the call in flight keeps its body whole", openText.includes("line-250"));
	check("the estimate fell with the body", estimateTokens(view) < before);
	check("the file keeps the full argument", ledgerLines(sessionFileAbsPath).some((line) => JSON.stringify(line).includes("line-250")));
	check(
		"a reload reads the same trimmed view",
		!JSON.stringify(viewOf(fillSession(session.sessionId, sessionStore)).messages.find((message) => JSON.stringify(message).includes("big-write"))).includes("line-250"),
	);
	check("and nothing is left for a second trim", trimmableMessageIds(view).length === 0);
}

/**
 * The line diff behind the cards, checked where the interesting cases live rather than only through
 * a tool call: a change in the middle of a long file has to skip the lines between its hunks without
 * losing their numbers, and a report longer than its bound has to say what it left out.
 */
function exerciseDiffs(): void {
	const file = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join("\n");
	const changed = file.split("\n");
	changed[9] = "line 10 rewritten";
	changed[49] = "line 50 rewritten";

	const twoHunks = fileDiff("src/long.ts", file, changed.join("\n"));
	check("reports one addition and one removal per rewritten line", twoHunks.added === 2 && twoHunks.removed === 2, JSON.stringify(twoHunks));
	check("names the file it was given", twoHunks.relPath === "src/long.ts", twoHunks.relPath);
	check("does not call an existing file new", twoHunks.created === false);

	const skip = twoHunks.lines.find((line) => line.kind === "skip");
	// Lines 7-13 and 47-53 are shown with their context; the 33 lines between the two hunks are not.
	check("gathers the change and its context into hunks", twoHunks.lines.length === 17, JSON.stringify(twoHunks.lines.map((line) => `${line.kind}${line.oldLine ?? "-"}`)));
	check("and says how many lines it skipped between them", skip?.skipped === 33, JSON.stringify(skip));
	check("the skipped head of the file is not reported as a gap", twoHunks.lines[0]?.oldLine === 7, JSON.stringify(twoHunks.lines[0]));
	const afterSkip = twoHunks.lines[twoHunks.lines.indexOf(skip!) + 1];
	check("and the numbers resume where the file says", afterSkip?.oldLine === 47 && afterSkip.newLine === 47, JSON.stringify(afterSkip));

	const insertion = fileDiff("src/app.ts", "one\ntwo\n", "one\ninserted\ntwo\n");
	check(
		"an inserted line numbers the lines below it in the new file only",
		insertion.lines.map((line) => `${line.kind}${line.oldLine ?? "-"}${line.newLine ?? "-"}`).join() ===
			"context11,add-2,context23",
		JSON.stringify(insertion.lines),
	);

	const deletion = fileDiff("src/app.ts", "one\ntwo\n", "one\n");
	check(
		"a deleted line is a removal with no new number",
		deletion.lines.map((line) => `${line.kind}${line.oldLine ?? "-"}${line.newLine ?? "-"}`).join() === "context11,remove2-",
		JSON.stringify(deletion.lines),
	);

	const empty = fileDiff("src/app.ts", "one\n", "one\n");
	check("no change is no diff", empty.lines.length === 0 && empty.added === 0 && empty.removed === 0, JSON.stringify(empty));

	const shrunk = fileDiff("src/app.ts", "const total = 100;\n", "const total = 1;\n");
	const removedPart = shrunk.lines.find((line) => line.kind === "remove");
	const addedPart = shrunk.lines.find((line) => line.kind === "add");
	check(
		"a rewritten line marks the characters that went and the ones that arrived",
		removedPart?.text.slice(removedPart.changed?.[0] ?? 0, removedPart.changed?.[1] ?? 0) === "00" &&
			addedPart?.changed?.[0] === addedPart?.changed?.[1],
		JSON.stringify([removedPart?.changed, addedPart?.changed]),
	);

	const rewritten = fileDiff("src/app.ts", "one\ntwo\n", "three\nfour\n");
	check(
		"a line with nothing left in common is not marked at all",
		rewritten.lines.every((line) => line.changed === undefined),
		JSON.stringify(rewritten.lines),
	);

	const big = fileDiff("src/big.ts", "", Array.from({ length: 700 }, (_, index) => `new line ${index}`).join("\n"), {
		maxLines: DIFF_MAX_ROWS,
	});
	check("a new file is every line added", big.created === true && big.added === 700 && big.removed === 0, JSON.stringify({ created: big.created, added: big.added }));
	check("a report longer than its bound says how much it left out", big.lines.length === DIFF_MAX_ROWS && big.omitted === 200, `${big.lines.length} rows, ${big.omitted} omitted`);

	const text = diffText(big);
	check("the model's half of the report is capped on its own", text.split("\n").length === DIFF_TEXT_MAX_ROWS + 1, String(text.split("\n").length));
	check("and says so rather than ending mid-change", text.endsWith(`[... ${700 - DIFF_TEXT_MAX_ROWS} diff lines omitted ...]`), text.slice(-48));
	check(
		"the text form carries no line numbers",
		diffText(fileDiff("p", "old\n", "new\n")) === "-old\n+new",
		JSON.stringify(diffText(fileDiff("p", "old\n", "new\n"))),
	);
}

/**
 * A result no tool bounded is archived under the working directory whole, and the model is served its
 * head and tail plus the archive's path — so nothing is lost, and the agent can read the rest back.
 */
function exerciseSpilling(): void {
	const cwd = root;
	const middle = Array.from({ length: 10_000 }, (_, index) => `line-${index} ${"y".repeat(8)}`).join("\n");
	const content = [{ type: "text" as const, text: `BEGIN-OF-OUTPUT\n${middle}\nEND-OF-OUTPUT` }];

	const small = contextManager.spillIfOversized({ cwd, sessionId: "spill-session", toolName: "bash", toolCallId: "small-call", content: [{ type: "text", text: "small" }] });
	check("a small result is not touched", small === undefined);

	const view = contextManager.spillIfOversized({ cwd, sessionId: "spill-session", toolName: "bash", toolCallId: "spill/call:1", content });
	check("an oversized result comes back as a view", view !== undefined);
	if (!view) return;
	const shown = view.find((block) => block.type === "text");
	const { absPath, relPath } = spillPathFor(cwd, "spill-session", "bash", "spill/call:1");
	const archived = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
	check("the full text is archived under the directory", archived.startsWith("BEGIN-OF-OUTPUT") && archived.endsWith("END-OF-OUTPUT"), absPath);
	check("under the path the view names", archived.length > 0 && shown?.type === "text" && shown.text.includes(relPath), relPath);
	check("the view keeps the head", shown?.type === "text" && shown.text.startsWith("BEGIN-OF-OUTPUT"));
	check("and the tail", shown?.type === "text" && shown.text.endsWith("END-OF-OUTPUT"));
	check("and drops the middle", shown?.type === "text" && !shown.text.includes("line-5000"));
	check("and says how to read the rest", shown?.type === "text" && shown.text.includes("use the read tool"));

	const again = contextManager.spillIfOversized({ cwd, sessionId: "spill-session", toolName: "bash", toolCallId: "spill/call:1", content });
	check("a second pass reuses the archive without rewriting it", again !== undefined && existsSync(absPath));
}

function compactionSummaryText(message: unknown): string | undefined {
	return compactionSummaryOf(message as Message);
}

/** 一条消息的文本正文——摘要请求的消息数组按它与独立语料逐条对齐。 */
function messageText(message: Message): string {
	return contentText(message.content);
}
