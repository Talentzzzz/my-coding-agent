// Session-registry smoke test: proves one agent loop per session id, that a session survives losing
// its last connection, and that the two files a session is (the `.json` snapshot and the `.jsonl`
// entry stream) are what a later connection gets back.
// Nothing here reaches a model, so no provider key is needed. Run with: node scripts/smoke-sessions.ts
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { request } from "node:http";
import { createAssistantMessageEventStream, type ModelPort, type Message, type ModelConfig } from "@my-agent/domain";
import { start } from "@my-agent/app";
import { createFakeTransport, fakeAssistantMessage } from "./fake-transport.ts";
import { createFakeModelPort } from "./fake-model-port.ts";
import {
	CURRENT_SESSION_VERSION,
	type Agent,
	type SessionState,
	createSessionAgent,
	createToolManager,
	fillSession,
	leafIdOf,
	ModelManager,
	openAgent,
	readSessionSnapshot,
	SessionManager,
	UnknownSessionError,
	resolveSettings,
	type SessionSnapshot,
	type Session,
} from "@my-agent/domain";
import { AgentFileStore, sessionTranscriptPath, setRemoveGate } from "@my-agent/infra";
import { internalsOf, messagesOf } from "./agent-internals.ts";
// removeGate 测试缝随 hold 闸迁 infra（ADR-0023 修订），从 @my-agent/infra 取——同一句包名 import
// 在 Windows 上解析出大小写不同的盘符 URL 也不会造出第二个模块实例（infra 的缝挂实现自己的表上）。

const root = await mkdtemp(join(tmpdir(), "my-agent-sessions-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-sessions-store-"));
// 单端口装配（ADR-0036 的「一只 AgentRepository」）：会话文件对与设置族同住一只 AgentFileStore，
// 指临时 store（分层重构 §7 步 5）；变量保留原名，测试里对存储的直接读法不变。
const settingsDefaults = new AgentFileStore({ home: join(root, "agent-home-defaults"), storeDir: storeRoot });
/** The ledger's operations are the service's methods, so a script holds one to call them on. */
const store = new SessionManager({ agentRepository: settingsDefaults });
/**
 * 一个袋此刻的会话视图：消息、usage、标题回落都由 `entries` 与 `leafId` 现算（ADR-0106），
 * 袋上不再有第二份，所以脚本每次要用就现取一份。
 */
const viewOf = (session: Session) => store.viewOf(session);
let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

interface ReadAnswer {
	status: number;
	/** Absent when the read was refused, which is what a 404 looks like here. */
	session?: SessionSnapshot;
}

/**
 * A cold read of one session record: replay from the file pair, no assembly, no activation.
 *
 * 两步答案：快照，或「没有这个会话」——与命令路径同一份拒绝（`UnknownSessionError`），所以
 * 这里的 404 就是 REST 上那个 404。
 */
async function readCold(agent: Agent, id: string): Promise<ReadAnswer> {
	try {
		return { status: 200, session: await agent.snapshotOf(id) };
	} catch (error) {
		if (error instanceof UnknownSessionError) return { status: 404 };
		throw error;
	}
}

/** A user message the session accepts; nothing here goes near a model. */
function userMessage(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

/** One request against the booted server, for the endpoints this script exercises besides reads. */
function call(method: string, url: string, body?: unknown): Promise<{ status: number; payload: Record<string, unknown> }> {
	return new Promise((resolvePromise, reject) => {
		const headers: Record<string, string> = { accept: "application/json" };
		if (body !== undefined) headers["content-type"] = "application/json";
		const call_ = request(url, { agent: false, method, headers }, (response) => {
			let text = "";
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => {
				text += chunk;
			});
			response.on("end", () => {
				resolvePromise({
					status: response.statusCode ?? 0,
					payload: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
				});
			});
		});
		call_.on("error", reject);
		call_.end(body === undefined ? undefined : JSON.stringify(body));
	});
}

/** Entry ids in file order, for comparing a fork against the branch it copied. */
function ids(entries: readonly (string | null | undefined)[]): string {
	return entries.map((entry) => entry ?? "").join(",");
}

/** The entry ids riding on a session's messages, in branch order. */
function entryIdsOf(session: Session): (string | undefined)[] {
	return viewOf(session).messages.map((message) => message.id);
}

/** The messages of a session's current branch, which is what a provider would be sent. */
function branchMessagesOf(session: Session): Message[] {
	return viewOf(session).messages;
}

/** The ledger's raw lines, in file order — row-level facts are read off the JSONL itself (ADR-0106). */
function ledgerLines(jsonlPath: string): { id: string; parentId: string | null; type: string }[] {
	return readFileSync(jsonlPath, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as { id: string; parentId: string | null; type: string });
}

/** Replay the stored session for an id, the way a later process would. */
function openFile(id: string): Session {
	return fillSession(id, settingsDefaults);
}

/** The snapshot path of a session: same stem as the `.jsonl` stream, `.json` for the `.json` file. */
function snapshotPathOf(jsonlPath: string): string {
	return jsonlPath.replace(/\.jsonl$/, ".json");
}

/**
 * The orchestrator's own session service: the one whose open the cold paths go through. The tests
 * append directly to the session rather than speaking to a provider, which is what the id-keyed
 * `Agent` no longer exposes.
 */
function sessionsOf(agent: Agent): SessionManager {
	return internalsOf(agent).sessionManager;
}

/**
 * The orchestrator's state for an id — the per-session object a hold assembles and a close drops.
 *
 * This is what "one session per id" means now: the orchestrator is the process's own and answers by
 * id, so what a reopen can build a second of is a *state* (the queues, the live half, the assembly),
 * never the object that serves them. A cast into the orchestrator's private table, because the
 * probe wants `undefined` rather than a throw, and the state object is not the facade's to give.
 */
function entryOf(agent: Agent, id: string): SessionState | undefined {
	return (agent as unknown as { sessionStateMap: Map<string, SessionState> }).sessionStateMap.get(id);
}

/**
 * The bag behind a session, for the seeding appends below — the one test-only write that still needs
 * the bag itself.
 *
 * There is no held bag to borrow any more (ADR-0013), and no unborn bag to fall back on either
 * (ADR-0021: a session exists only once it has spoken, so an id this script holds always has a file):
 * every operation replays the file, so a test that wants to write one opens its own, and the write it
 * makes is a write to the file like any other.
 */
function bagOf(agent: Agent, id: string): Session {
	return sessionsOf(agent).open(id);
}

/** The id of a session's first user entry — the birth message's entry under ADR-0021. */
function birthEntryId(session: Session): string {
	const messages = viewOf(session).messages;
	const index = messages.findIndex((message) => message.role === "user");
	if (index < 0) throw new Error("no user entry in the ledger");
	return messages[index]?.id ?? "";
}

/** Poll until `ready` holds, and report whether it did, so no test guesses at a reap's timing. */
async function until(ready: () => boolean, ms = 5_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (ready()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return ready();
}

/** 供模型解析用的最小行：脚本化 transport 作答， baseUrl 永不被打到。 */
const vetoModelConfigList: ModelConfig[] = [
	{
		name: "anthropic",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "unused-by-the-scripted-transport",
		id: "claude-sonnet-4-5",
		contextWindow: 200_000,
		maxTokens: 8_192,
	},
];

/** 出生必带的选择所点名的行；这些会话的出生不必真的发请求，行只需与选择一致。 */
const BIRTH_ROW: ModelConfig = {
	name: "faux",
	baseUrl: "http://127.0.0.1:1/v1",
	apiKey: "unused-by-the-scripted-transport",
	id: "faux-1",
	contextWindow: 128_000,
	maxTokens: 16_384,
};
const BIRTH_SELECTION = { model: BIRTH_ROW.name, modelId: BIRTH_ROW.id };

/**
 * 把第一次供应商请求钉在流式半空的可控 gate（仿 smoke-approval-queue 的 gatedApi）：删除动手时
 * 「运行还在飞」因此是事实而不是猜测。abort 信号也放行——真正的 transport 尊重自己的 signal；
 * 被放行后剧本照常流完，被停下的轮次在磁盘上是一轮完整的轮次。
 */
function vetoGate(): { modelPort: ModelPort; held(): boolean; sawAbort(): boolean; release(): void } {
	const fake = createFakeTransport();
	fake.setResponses([fakeAssistantMessage("被删除打断前的最后一条回答")]);
	const inner = fake.modelPort.request.bind(fake.modelPort);
	let held = false;
	let aborted = false;
	let release!: () => void;
	const released = new Promise<void>((done) => {
		release = done;
	});
	const modelPort: ModelPort = {
		request: (model, context, options) => {
			const outer = createAssistantMessageEventStream();
			void (async () => {
				held = true;
				await Promise.race([
					released,
					new Promise<void>((resolve) => {
						options?.signal?.addEventListener(
							"abort",
							() => {
								aborted = true;
								resolve();
							},
							{ once: true },
						);
					}),
				]);
				const answer = inner(model, context, options);
				for await (const event of answer) outer.push(event);
				outer.end(await answer.result());
			})();
			return outer;
		},
	};
	return {
		modelPort,
		held: () => held,
		sawAbort: () => aborted,
		// 供排错用：从外面强制放行，正常路径里只有 abort 信号会到。
		release,
	};
}

// 这些会话只测设置与簿记、从不发请求；端口必填（票 01）后由一只独立的 canned 假端口占位——
// 意外的请求以一条错误消息完成，而不是向真实端点出发。
const spareModelPort = createFakeModelPort().port;
const agent = createSessionAgent({ agentRepository: settingsDefaults, modelPort: spareModelPort });
agent.replaceModels([BIRTH_ROW]);

try {
	process.stdout.write("one session per id\n");
	// The id is asked for first and then held by name, which is the only shape production has: a
	// request never omits the id. There is no "which session is current" question and no landing at
	// all — startup selects nothing, and the session this half drives is the one an explicit
	// creation returned (smoke-boot asserts the endpoint is gone).
	const landing = await agent.createAndPrompt(root, "出生的第一条消息", undefined, BIRTH_SELECTION);
	// hold 簿记已迁入 SessionManager（票 03）：表面之外不再有计数表可断言，外部行为是出生自己留下
	// 的状态——失败的出生运行散了自己的袋，文件已在盘上，没有多出来的活半。
	check("the birth leaves the session idle", !internalsOf(agent).hasSessionState(landing), String(internalsOf(agent).hasSessionState(landing)));

	process.stdout.write("the file is the whole session\n");
	sessionsOf(agent).appendMessage(bagOf(agent, landing), userMessage("survives the reap"));
	check("and nothing was ever assembled for it", !internalsOf(agent).hasSessionState(landing), String(internalsOf(agent).hasSessionState(landing)));

	process.stdout.write("the JSONL file is what survives\n");
	check(
		"and it still carries the session",
		JSON.stringify(messagesOf(agent.snapshot(landing))).includes("survives the reap"),
	);
	await agent.closeAll();

	// 出生就是出生：没有"落点"可供它移动，这条 id 只在下一次 prompt 里被用一次。
	const created = await agent.createAndPrompt(root, "another birth", undefined, BIRTH_SELECTION);

	process.stdout.write("a fork is the branch up to one entry\n");
	// Birth is the first message (ADR-0021), so the parent is born with its fork point on the ledger:
	// the birth message's own entry is the one the fork below hangs from, and everything after it is
	// seeded the ordinary way.
	const parentId = await agent.createAndPrompt(root, "first", undefined, BIRTH_SELECTION);
	const parentFile = sessionTranscriptPath(parentId, storeRoot);
	const entryOne = birthEntryId(bagOf(agent, parentId));
	sessionsOf(agent).appendMessage(bagOf(agent, parentId), userMessage("second"));

	const forkedId = agent.forkFrom(parentId, entryOne);
	// Read the file the fork wrote, before a session opens over it and records its own model.
	const forkedFile = openFile(forkedId);
	const parentBag = bagOf(agent, parentId);
	// The branch the fork copied, as the bag answers it: the prefix through the fork point (ADR-0106
	// 之后树导航住 domain 的 session/branch.ts，分支的前缀由视图的消息行 id 作答）。
	const parentMessages = viewOf(parentBag).messages;
	const systemEntryId = parentMessages[0]?.role === "system" ? parentMessages[0]?.id : undefined;
	const branchPrefix = parentMessages
		.slice(0, parentMessages.findIndex((message) => message.id === entryOne) + 1)
		.map((message) => message.id);
	check("the fork is a new session id", forkedId !== parentId, `${forkedId} vs ${parentId}`);
	check(
		"it holds the prefix through that message",
		branchMessagesOf(forkedFile).length === 2 && JSON.stringify(branchMessagesOf(forkedFile)).includes("first"),
		`${branchMessagesOf(forkedFile).length} messages`,
	);
	check(
		"with the same entry ids",
		ids(entryIdsOf(forkedFile)) === ids(branchPrefix),
		`${ids(entryIdsOf(forkedFile))} vs ${ids(branchPrefix)}`,
	);
	check(
		"and the message entry ids line up",
		JSON.stringify(entryIdsOf(forkedFile)) === JSON.stringify([systemEntryId, entryOne]),
		JSON.stringify(entryIdsOf(forkedFile)),
	);
	check("its leaf is that entry's id", leafIdOf(forkedFile) === entryOne, String(leafIdOf(forkedFile)));
	check(
		"the source keeps the entries the fork did not take",
		ledgerLines(parentFile).filter((line) => line.parentId === entryOne).length === 1,
		`children=${ledgerLines(parentFile).filter((line) => line.parentId === entryOne).length}`,
	);

	process.stdout.write("forking without an entry copies the whole log\n");
	const wholeId = store.forkFrom(parentId, null);
	const whole = fillSession(wholeId, settingsDefaults);
	check("every entry came with it", ids(entryIdsOf(whole)) === ids(entryIdsOf(parentBag)));
	check("and the session matches", branchMessagesOf(whole).length === branchMessagesOf(bagOf(agent, parentId)).length);
	check("its leaf is the source's leaf", leafIdOf(whole) === leafIdOf(bagOf(agent, parentId)));

	process.stdout.write("forking leaves the source alone\n");
	const before = await readFile(parentFile, "utf8");
	const leafBefore = leafIdOf(bagOf(agent, parentId));
	const secondFork = openFile(agent.forkFrom(parentId, entryOne));
	check("the source keeps its own leaf", leafIdOf(bagOf(agent, parentId)) === leafBefore);
	check("its file is byte-identical afterwards", (await readFile(parentFile, "utf8")) === before);
	check("nothing was assembled by any of the forks", !internalsOf(agent).hasSessionState(parentId), String(internalsOf(agent).hasSessionState(parentId)));

	process.stdout.write("a fork and its parent run side by side\n");
	const forkBefore = JSON.stringify(branchMessagesOf(bagOf(agent, forkedId)));
	const forkLeaf = leafIdOf(bagOf(agent, forkedId));
	sessionsOf(agent).appendMessage(bagOf(agent, parentId), userMessage("only the parent"));
	check(
		"appending to the parent leaves the fork's session alone",
		JSON.stringify(branchMessagesOf(bagOf(agent, forkedId))) === forkBefore,
	);
	check("and the fork's leaf did not move", leafIdOf(bagOf(agent, forkedId)) === forkLeaf);
	const parentBefore = JSON.stringify(branchMessagesOf(bagOf(agent, parentId)));
	sessionsOf(agent).appendMessage(bagOf(agent, forkedId), userMessage("only the fork"));
	check(
		"appending to the fork leaves the parent's session alone",
		JSON.stringify(branchMessagesOf(bagOf(agent, parentId))) === parentBefore,
	);

	process.stdout.write("reopening a fork restores its state\n");
	const leafAtClose = leafIdOf(bagOf(agent, forkedId));
	const messagesAtClose = branchMessagesOf(bagOf(agent, forkedId)).length;
	const reread = openFile(forkedId);
	check("and the same leaf", leafIdOf(reread) === leafAtClose, `${leafIdOf(reread)} vs ${leafAtClose}`);
	// Counted before the release: the drop takes the bag with it, so what the file kept is compared
	// against what the session had when it was still held.
	check("with the messages it had", branchMessagesOf(reread).length === messagesAtClose, `${branchMessagesOf(reread).length} vs ${messagesAtClose}`);

	process.stdout.write("forking a session nobody is watching\n");
	const onDisk = openFile(forkedId);
	const cold = agent.forkFrom(forkedId, leafIdOf(onDisk));
	check("an on-disk session forks too", cold !== forkedId && cold !== parentId, cold);
	check("it is not running until someone holds it", !internalsOf(agent).hasSessionState(cold), String(internalsOf(agent).hasSessionState(cold)));
	const coldFile = openFile(cold);
	check("its branch ends where it was told to", leafIdOf(coldFile) === leafIdOf(onDisk));
	check("the other fork is a session of its own", secondFork.sessionId !== forkedId && secondFork.sessionId !== cold);

	process.stdout.write("a listing treats a fork like any session\n");
	// forked sessions are ordinary rows: no parent link exists anywhere, so the listing is flat.
	const list = await store.getSessionRowList(root);
	const listed = new Map(list.map((info) => [info.id, info]));
	check("the fork is listed", listed.has(forkedId), String(listed.get(forkedId)?.id));
	check("and a fork of a fork is listed too", listed.has(cold), String(listed.get(cold)?.id));
	check("every listed session carries its own title", list.every((info) => (info.title ?? "").length > 0), JSON.stringify(list.map((info) => [info.id, info.title])));

	// The sidebar reads the directory groups rather than one directory; the same flat picture has
	// to survive that path.
	const groups = await store.getSessionGroupList(root);
	const group = groups.find((candidate) => candidate.sessions.some((session) => session.id === forkedId));
	check("the directory listing carries the fork", group?.sessions.some((session) => session.id === forkedId) === true, JSON.stringify(group?.sessions.map((session) => session.id)));
	check(
		"and every row there is an ordinary row",
		(group?.sessions ?? []).every((session) => (session.title ?? "").length > 0),
		JSON.stringify(group?.sessions.map((session) => session.id)),
	);

	process.stdout.write("a rename is stored and outlives a reopen\n");
	// The rename is the title on the session's `.json` snapshot, read back by every path
	// that names a session — the live manager, the scan, and the fork that copies the whole log.
	{
		const renamedId = await agent.createAndPrompt(root, "改名的会话", undefined, BIRTH_SELECTION);
		agent.setTitle(renamedId, "新名字");
		check("a live session reports the stored name", agent.snapshot(renamedId).title === "新名字", agent.snapshot(renamedId).title);

		const rescanned = await store.getSessionRowById(renamedId);
		check("the file's row carries the stored name", rescanned?.title === "新名字", rescanned?.title);
		check("a reopen reports it too", agent.snapshot(renamedId).title === "新名字", agent.snapshot(renamedId).title);

		const renameFork = agent.forkFrom(renamedId, null);
		const forkRow = await store.getSessionRowById(renameFork);
		check("a fork lands with the source's stored name", forkRow?.title === "新名字", forkRow?.title);
		agent.setTitle(renameFork, "另一条");
		check(
			"renaming the fork leaves the source alone",
			(await store.getSessionRowById(renamedId))?.title === "新名字" &&
				(await store.getSessionRowById(renameFork))?.title === "另一条",
			`${(await store.getSessionRowById(renamedId))?.title} / ${(await store.getSessionRowById(renameFork))?.title}`,
		);
	}

	process.stdout.write("a state change rewrites the snapshot whole\n");
	// The v5 format's central promise, driven by the same four setters production uses: a choice
	// rewrites the `.json` snapshot by temp+rename and never touches the `.jsonl` append stream. The
	// atomicity itself has no outside observer — a rename is one step — so what the checks below
	// pin is its observable half: the log untouched, no half-written temp left behind, and a choice
	// that changes nothing leaving the file exactly as it was.
	{
		const metaId = await agent.createAndPrompt(root, "重写的会话", undefined, BIRTH_SELECTION);
		const jsonlPath = sessionTranscriptPath(metaId, storeRoot);
		const jsonPath = snapshotPathOf(jsonlPath);
		const logBefore = await readFile(jsonlPath, "utf8");
		check("the snapshot sits beside the stream it commits", existsSync(jsonPath));

		sessionsOf(agent).setTitle(bagOf(agent, metaId), "重写的名字");
		sessionsOf(agent).setModel(bagOf(agent, metaId), "row-a", "model-a");
		sessionsOf(agent).setThinkingLevel(bagOf(agent, metaId), "high");
		sessionsOf(agent).setMode(bagOf(agent, metaId), "reader");
		check("the stream is byte-identical after the choices", (await readFile(jsonlPath, "utf8")) === logBefore);
		const stored = JSON.parse(await readFile(jsonPath, "utf8")) as Record<string, unknown>;
		check(
			"the snapshot carries every current value and the identity",
			stored.title === "重写的名字" &&
				JSON.stringify(stored.model) === JSON.stringify({ name: "row-a", modelId: "model-a" }) &&
				stored.thinkingLevel === "high" &&
				stored.mode === "reader" &&
				stored.version === CURRENT_SESSION_VERSION &&
				stored.id === metaId,
			JSON.stringify(stored),
		);
		check(
			"no temp file survived the rewrite",
			readdirSync(storeRoot).every((name) => !name.endsWith(".tmp")),
			JSON.stringify(readdirSync(storeRoot)),
		);

		// A choice is a *change*: recording what the snapshot already says must not rewrite it, or
		// every no-op patch would cost a temp+rename. The wait gives a rewrite a measurable mtime to
		// land in — same-value or not, a write cannot land with the file's own earlier timestamp.
		const quiet = statSync(jsonPath).mtimeMs;
		await new Promise((resolve) => setTimeout(resolve, 20));
		sessionsOf(agent).setTitle(bagOf(agent, metaId), "重写的名字");
		sessionsOf(agent).setMode(bagOf(agent, metaId), "reader");
		check("an unchanged value does not rewrite the snapshot", statSync(jsonPath).mtimeMs === quiet, `${statSync(jsonPath).mtimeMs} vs ${quiet}`);

		// The restore seam: a reopen is fillSession, and the recorded answers come back whole — the
		// same parts the snapshot path a window reads is built from.
		const restored = fillSession(metaId, settingsDefaults);
		check(
			"a reopen restores the model and level",
			JSON.stringify(store.getRecordedSettings(restored)) ===
				JSON.stringify({ model: { name: "row-a", modelId: "model-a" }, thinkingLevel: "high" }),
			JSON.stringify(store.getRecordedSettings(restored)),
		);
		check(
			"and the tool choices",
			JSON.stringify(store.getRecordedToolConfig(restored)) === JSON.stringify({ mode: "reader" }),
			JSON.stringify(store.getRecordedToolConfig(restored)),
		);

		// A fork is a new pair of files, and the source's current values travel whole: title, model,
		// level, mode pointer, approval delta — the session's own facts now, not entries a branch
		// replay could restore.
		const carryId = agent.forkFrom(metaId, null);
		const carryFile = openFile(carryId);
		const carryJsonl = sessionTranscriptPath(carryId, storeRoot);
		const carryJson = snapshotPathOf(carryJsonl);
		check("a fork is two files on disk", existsSync(carryJson) && existsSync(carryJsonl));
		const carryState = store.getState(carryFile);
		check(
			"the fork's snapshot carries the source's current values",
			carryState?.title === "重写的名字" &&
				carryState?.model?.name === "row-a" &&
				carryState?.model?.modelId === "model-a" &&
				carryState?.thinkingLevel === "high" &&
				carryState?.mode === "reader",
			JSON.stringify(carryState),
		);
	}

	process.stdout.write("an unknown id fails instead of quietly starting one\n");
	// hold 的存在性校验随簿记退场（票 03）：id 是否有所指现在是 Manager 的地址解析。facade 的
	// 窄读对无所指的 id 回答「没有」——不拼装、不出生。
	check("an unknown id resolves to no session", !agent.hasSession("0123456789abcdef"));
	check("and nothing entered the registry", !internalsOf(agent).hasSessionState("0123456789abcdef"), String(internalsOf(agent).hasSessionState("0123456789abcdef")));

	process.stdout.write("the settings files name the tools a session that never chose opens on\n");
	// The global default tool set is a settings field, and the mode pointer is the session's own
	// choice, so the seam is assembly itself: a session with no recorded pointer opens on the
	// configured set through the default mode, and one that points at a preset keeps its own. A
	// preset's tools are read live, so the snapshot's seat and the resolved set are checked where
	// they live. Everything here runs on holders over a throwaway home, so no file outside the
	// temporary working directory is ever touched.
	const settingsRoot = await mkdtemp(join(tmpdir(), "my-agent-settings-"));
	const settingsHome = join(settingsRoot, "agent-home");
	await mkdir(settingsHome, { recursive: true });
	try {
		// 单端口装配（ADR-0036 的「一只 AgentRepository」）：一只 AgentFileStore 同住会话文件对与
		// 设置族，home 与 storeDir 都沿用本 rig 原来的布局。
		const settingsStore = new AgentFileStore({ home: settingsHome, storeDir: join(settingsRoot, "sessions") });
		const settingsTools = createToolManager({ agentRepository: settingsStore });
		settingsTools.applyToolDefaults({
			tools: ["read", "bash"],
			modes: [{ name: "reader", tools: ["read"], approval: {} }],
		});
		new ModelManager({ agentRepository: settingsStore }).replaceRows([]);
		const settingsSessions = new SessionManager({ agentRepository: settingsStore });
		const session = settingsSessions.createSession(settingsRoot);
		const sessionId = session.sessionId;
		const options = { session, agentRepository: settingsStore, modelPort: spareModelPort };
		const known = ["read", "write", "edit", "glob", "grep", "bash"];
		// 活会话的袋在第一条消息后作废：有文件就读，还没有就返回出生时的那只（它仍是 live 半上唯一
		// 的一份，ADR-0013）。重放走本 rig 自己的 store——会话落在这里，不在全局 store。
		const replayed = (): Session => {
			return settingsStore.hasSession(sessionId) ? fillSession(sessionId, settingsStore) : session;
		};
		const resolvedOf = (): string[] => {
			const current = replayed();
			return resolveSettings(
				settingsSessions.recordOf(current),
				current.entries,
				settingsTools.toolDefaults(),
				{ rows: new ModelManager({ agentRepository: settingsStore }).getModelConfigList() },
				settingsSessions.sessionDefaults(),
				known,
			).tools;
		};

		const cold = await readSessionSnapshot(options);
		check("a session with no entry reports the default seat", cold.mode === undefined, cold.mode);

		const agent = await openAgent(options);
		try {
			// The one message the branch test below can rewind to with nothing recorded after it.
			const firstEntry = settingsSessions.appendMessage(session, userMessage("before any choice")).id;

			check(
				"the default view resolves the configured set",
				JSON.stringify(resolvedOf()) === JSON.stringify(["read", "bash"]),
				JSON.stringify(resolvedOf()),
			);

			agent.applyConfig(sessionId, { mode: "reader" });
			check("a recorded pointer wins over the default", agent.snapshot(sessionId).mode === "reader", agent.snapshot(sessionId).mode);
			check("and the resolved set is the preset's", JSON.stringify(resolvedOf()) === JSON.stringify(["read"]), JSON.stringify(resolvedOf()));

			// The pointer is the seat, not a value: `null` is the「回到默认」gesture, and the recorded
			// pointer survives the return — the session's own choice is not the mode's to erase.
			agent.applyConfig(sessionId, { mode: null });
			check("returning to the default clears the pointer", agent.snapshot(sessionId).mode === undefined, String(agent.snapshot(sessionId).mode));

			// A branch move changes the leaf and nothing else: the recorded choices are the session's
			// own now, so the pointer it recorded stays in force.
			agent.branchTo(sessionId, firstEntry, false);
			check("a branch move leaves the recorded pointer in force", agent.snapshot(sessionId).mode === undefined, String(agent.snapshot(sessionId).mode));

			agent.applyConfig(sessionId, { mode: "reader" });
			// The cold read takes a bag, and the one the assembly handed over stopped being current
			// the moment the session was born: a cold read of a spoken session is a replay (ADR-0013).
			const recold = await readSessionSnapshot({ ...options, session: fillSession(session.sessionId, settingsStore) });
			check(
				"the cold read answers the seat exactly as the live snapshot does",
				recold.mode === agent.snapshot(sessionId).mode,
				`${recold.mode} vs ${agent.snapshot(sessionId).mode}`,
			);
		} finally {
			await internalsOf(agent).close(sessionId);
		}
	} finally {
		await rm(settingsRoot, { recursive: true, force: true });
	}

	process.stdout.write("reading a session does not assemble one\n");
	// Phase 1 in one section: a read answers from the JSONL log, leaves the registry exactly as it was,
	// and agrees field-for-field with what the facade answers directly — because both build
	// their snapshot from the same parts.
	// 起 server 的半改传 settingsHome（分层重构 §7 步 5 的改形表）：store 随它派生，落进本 smoke
	// 自己的临时目录，不再碰机器真实的 home。
	const http = await start({ cwd: root, port: 0, settingsHome: join(root, "agent-home-server") });
	http.agent.replaceModels([BIRTH_ROW]);
	try {
		const readId = await http.agent.createAndPrompt(root, "read me", undefined, BIRTH_SELECTION);
		sessionsOf(http.agent).appendMessage(bagOf(http.agent, readId), userMessage("and me"));
		check("the session is idle before the read", !internalsOf(http.agent).hasSessionState(readId), String(internalsOf(http.agent).hasSessionState(readId)));

		const firstRead = await readCold(http.agent, readId);
		check("a cold read answers 200", firstRead.status === 200, `status=${firstRead.status}`);
		// Birth writes three ledger entries (the system prompt row from ADR-0108, the user message and the
	// failed run's error message), and the append above adds the fourth. The projection the client makes
	// leaves the system row out (it is not a turn), so three messages remain.
	const coldMessages = firstRead.session === undefined ? [] : messagesOf(firstRead.session);
	check("the cold session is not empty", coldMessages.length === 3, `${coldMessages.length} messages`);
		// This is the whole phase: a read never runs the session — the read is also the window's
		// decision about whether to attach a stream, and a snapshot that reports `idle` is
		// one the window renders without opening one.
		check("and it reports the session as idle", firstRead.session?.phase === "idle", String(firstRead.session?.phase));

		const secondRead = await readCold(http.agent, readId);
		check(
			"reading it twice gives the same answer",
			JSON.stringify(secondRead.session) === JSON.stringify(firstRead.session),
		);

		const unknownRead = await readCold(http.agent, "0123456789abcdef");
		check("an unknown id is still 404", unknownRead.status === 404, `status=${unknownRead.status}`);

		// What the cold read must agree with. The facade's own snapshot is the comparison point:
		// everything the session file can answer has to come out the same.
		const liveSnapshot = http.agent.snapshot(readId);

		// Everything the session file can answer must be identical; only what a loop answers may differ.
		// 快照交的是行（ADR-0113），所以比对的是 `entries`，不是窗口折出来的消息。
		const fromLog = [
			"entries",
			"title",
			"model",
			"thinkingLevel",
			"mode",
			"usage",
		] as const satisfies readonly (keyof SessionSnapshot)[];
		const mismatched = fromLog.filter(
			(field) => JSON.stringify(firstRead.session?.[field]) !== JSON.stringify(liveSnapshot[field]),
		);
		check("the cold read matches the live session field for field", mismatched.length === 0, mismatched.join(","));

		const onlyALoopAnswers = new Set<keyof SessionSnapshot>([
			"phase",
			"queued",
			"retryAttempt",
			"pendingApprovals",
		]);
		const keys = [...new Set([...Object.keys(firstRead.session ?? {}), ...Object.keys(liveSnapshot)])] as (keyof SessionSnapshot)[];
		const differing = keys.filter(
			(field) => JSON.stringify(firstRead.session?.[field]) !== JSON.stringify(liveSnapshot[field]),
		);
		check(
			"and differs only in what a loop answers",
			differing.every((field) => onlyALoopAnswers.has(field)),
			differing.join(","),
		);

		process.stdout.write("POST /api/sessions takes the directory it is given\n");
		// The directory is not a fence, so a first session in a directory the process has
		// never worked in is refused by nothing more than "exists and is a directory".
		const elsewhere = await mkdtemp(join(tmpdir(), "my-agent-elsewhere-"));
		try {
			const created = await call("POST", `${http.url}/api/sessions`, { text: "出生在别处", cwd: elsewhere, ...BIRTH_SELECTION });
			check("a new directory is accepted (201)", created.status === 201, `status=${created.status}`);
			const landed = String(created.payload.sessionId ?? "");
			const landedRead = await readCold(http.agent, landed);
			check(
				"and the session runs where it was told",
				resolve(landedRead.session?.cwd ?? "") === resolve(elsewhere),
				`${landedRead.session?.cwd}`,
			);
			// Birth's answer is the id alone (ADR-0045): the row reaches the sidebar through the
			// channel's session_row frame and the directories listing, never through the command's
			// response. The listing below is that directories path.
			check("the answer names the session it just born", created.payload.sessionId === landed);
			// Listing is scoped by the `cwd` the client names: ask for the directory the birth landed
			// in, not the server's own root.
			const groups = ((await call("GET", `${http.url}/api/directories?cwd=${encodeURIComponent(elsewhere)}`)).payload.directories as {
				cwd: string;
				sessions: { id: string }[];
			}[]) ?? [];
			const group = groups.find((candidate) => resolve(candidate.cwd) === resolve(elsewhere));
			check(
				"and the directories listing holds it at birth",
				(group?.sessions ?? []).some((session) => session.id === landed),
				JSON.stringify(group?.sessions),
			);

			// 用户在我们背后删掉了项目文件夹：程序从不替用户创建目录——哪怕本机已有会话把它当工作
			// 目录，缺席的落点也一律拒绝（ADR-0068 撤掉 ADR-0065 的重建分支），用户把文件夹放回来即可。
			await rm(elsewhere, { recursive: true, force: true });
			const vanished = await call("POST", `${http.url}/api/sessions`, { text: "x", cwd: elsewhere, ...BIRTH_SELECTION });
			check("a vanished project directory is refused (400)", vanished.status === 400, `status=${vanished.status}`);
			check("and the folder is not created behind the user's back", !existsSync(elsewhere));
			await mkdir(elsewhere, { recursive: true });

			await writeFile(join(elsewhere, "a-file"), "not a directory\n");
			const missing = await call("POST", `${http.url}/api/sessions`, { text: "x", cwd: join(elsewhere, "no-such-dir"), ...BIRTH_SELECTION });
			check("a directory that does not exist is refused (400)", missing.status === 400, `status=${missing.status}`);
			const notDir = await call("POST", `${http.url}/api/sessions`, { text: "x", cwd: join(elsewhere, "a-file"), ...BIRTH_SELECTION });
			check("a path that is not a directory is refused (400)", notDir.status === 400, `status=${notDir.status}`);
			const wrongType = await call("POST", `${http.url}/api/sessions`, { text: "x", cwd: 42, ...BIRTH_SELECTION });
			check("a non-string cwd is refused (400)", wrongType.status === 400, `status=${wrongType.status}`);
			const bodyless = await call("POST", `${http.url}/api/sessions`);
			check("an empty POST is refused (400)", bodyless.status === 400, `status=${bodyless.status}`);
			const textless = await call("POST", `${http.url}/api/sessions`, { cwd: elsewhere });
			check("a POST with no text is refused (400)", textless.status === 400, `status=${textless.status}`);
		} finally {
			await rm(elsewhere, { recursive: true, force: true });
		}

		process.stdout.write("the settings endpoint validates the default tool set\n");
		// Only refusals here: an accepted write lands in the real agent home's settings file, and this
		// script does not own that file. The accepted shape is proven on the seam above.
		const notArray = await call("PATCH", `${http.url}/api/settings`, { patch: { tools: "read" } });
		check("`tools` must be an array (400)", notArray.status === 400, `status=${notArray.status}`);
		const notNames = await call("PATCH", `${http.url}/api/settings`, { patch: { tools: [42] } });
		check("every entry must be a string (400)", notNames.status === 400, `status=${notNames.status}`);

		process.stdout.write("directories are listed, and survive what the client does to its own view\n");
		// Directory groups end to end. A directory is listed by making a session in it, which is the
		// only road one enters the sidebar by — and the reason this section can run against a directory
		// of its own instead of the server's root, whose name the sections after this one still refer
		// to. Renaming and putting a directory aside are view decisions the client stores for itself
		// now (ADR-0029); the server's part of the contract is only that listings stay honest and
		// folders are never touched.
		{
			const home = await mkdtemp(join(tmpdir(), "my-agent-agent-home-"));
			const host = await mkdtemp(join(tmpdir(), "my-agent-directories-"));
			const http = await start({ cwd: root, port: 0, settingsHome: home });
			// 服务器自己的 store（随 settingsHome 派生）：store 侧的断言读它，不再读全局 store——
			// 端口化后 store 与 settingsHome 一一对应（分层重构 §5.2）。
			const rigSessions = new SessionManager({ agentRepository: new AgentFileStore({ home, storeDir: join(home, "sessions") }) });
			const listed = async (cwd: string): Promise<string[]> =>
				(((await call("GET", `${http.url}/api/directories?cwd=${encodeURIComponent(cwd)}`)).payload.directories as { cwd: string }[]) ?? []).map(
					(group) => resolve(group.cwd),
				);
			const before = join(host, "before");
			const other = join(host, "other");
			try {
				for (const dir of [before, other]) await mkdir(dir, { recursive: true });

				const created = await call("POST", `${http.url}/api/sessions`, { text: "before", cwd: before, ...BIRTH_SELECTION });
				const id = String(created.payload.sessionId ?? "");
				const elsewhere = await call("POST", `${http.url}/api/sessions`, { text: "other", cwd: other, ...BIRTH_SELECTION });
			// Birth is the first message (ADR-0021): each of these arrives with its conversation already
			// spoken, which is what earns the directory its group in the sidebar. The listing is scoped
			// by the requested cwd, so each answer holds exactly its own directory.
			check("two new directories each answer their own listing", (await listed(before)).includes(resolve(before)) && (await listed(other)).includes(resolve(other)));
			check("and neither listing leaks the other", !(await listed(before)).includes(resolve(other)) && !(await listed(other)).includes(resolve(before)));

				// Nothing on disk moves, whichever way the client's own view turns: the directory, the
				// store keyed by it, and the header's cwd all stay put.
				check("the folder is exactly where it was", existsSync(before));
				const kept = await readCold(http.agent, id);
				check("the session still names its own directory", resolve(kept.session?.cwd ?? "") === resolve(before), kept.session?.cwd);
				check("and its session is still under that key", (await rigSessions.getSessionRowList(before)).some((session) => session.id === id));
				check("the listing draws the path, not any label", (await listed(before)).includes(resolve(before)));
				check("the other directory still answers its own listing", (await listed(other)).includes(resolve(other)));

				// A user can rename a folder behind this process's back. The sessions stay in the store,
				// so asking for that cwd still answers its group — but the program never creates a
				// directory on the user's behalf: a vanished project folder is refused until the user
				// puts it back (ADR-0068).
				await rm(before, { recursive: true, force: true });
				check("the directory itself is gone", !existsSync(before));
				check("its historical group still answers when asked for that cwd", (await listed(before)).includes(resolve(before)));
				const refused = await call("POST", `${http.url}/api/sessions`, { text: "x", cwd: before, ...BIRTH_SELECTION });
				check("a new session on the vanished directory is refused (400)", refused.status === 400, `status=${refused.status}`);
				check("and the folder is still gone", !existsSync(before));
				void elsewhere;
			} finally {
				for (const dir of [before, other]) await rm(dir, { recursive: true, force: true });
				await rm(host, { recursive: true, force: true });
				await http.close();
				await rm(home, { recursive: true, force: true });
			}
		}

		process.stdout.write("a rename stores a name and a delete removes the session\n");
		// The two row-menu actions the window offers, over the real route table: a rename lands as one
		// entry and answers 201, a blank one is refused before anything is written, and a delete takes
		// the file with it — answered 202 and accepted no matter who was using the session, veto-style.
		{
			const victim = await http.agent.createAndPrompt(root, "要删的会话", undefined, BIRTH_SELECTION);
			const blank = await call("POST", `${http.url}/api/sessions/${victim}/title`, { title: "   " });
			check("a blank name is refused (400)", blank.status === 400, `status=${blank.status}`);
			const wrongType = await call("POST", `${http.url}/api/sessions/${victim}/title`, { title: 42 });
			check("a non-string name is refused (400)", wrongType.status === 400, `status=${wrongType.status}`);
			const named = await call("POST", `${http.url}/api/sessions/${victim}/title`, { title: "新名字" });
			check("a rename is accepted (201)", named.status === 201, `status=${named.status}`);
			check("the answer carries the stored name", named.payload.title === "新名字", JSON.stringify(named.payload));
			const reread = await readCold(http.agent, victim);
			check("and the snapshot reports it", reread.session?.title === "新名字", reread.session?.title);

			// 否决式（票 03）：删除不再被「有人在用」拒绝——409 退场。空闲删除即 202，应答先到；
			// 读是 404；第二次删除也是 404；文件真消失。
			const removed = await call("DELETE", `${http.url}/api/sessions/${victim}`);
			check("an idle session is deleted (202)", removed.status === 202, `status=${removed.status}`);
			check("the answer says what happened", removed.payload.removed === true, JSON.stringify(removed.payload));
			const gone = await readCold(http.agent, victim);
			check("and then it is a 404", gone.status === 404, `status=${gone.status}`);
			const second = await call("DELETE", `${http.url}/api/sessions/${victim}`);
			check("a second delete is a 404 too", second.status === 404, `status=${second.status}`);
			// 文件对在闸内异步落盘：第二次删除已是 404（它不再撞闸等待），收尾的 rm 可能仍在途——
			// 最终断言轮询到它落地为止，不赌调度器的时机。
			check("and the file is really gone", await until(() => !store.hasSession(victim)));
		}
	} finally {
		await http.close();
	}

	process.stdout.write("the stateless form replays the ledger per request\n");
	// The session operations, called with a bare Session. A state is transient — built by
	// fillSession from the file, discarded when the request ends — so nothing here holds a state
	// between sections except where a check says otherwise.
	{
		const statelessRoot = await mkdtemp(join(tmpdir(), "my-agent-stateless-"));
		try {
			const s = store.createSession(statelessRoot);
			const sFile = sessionTranscriptPath(s.sessionId, storeRoot);
			check("a fresh session has no file yet", !existsSync(sFile));
			const one = store.appendMessage(s, userMessage("stateless first")).id;
			store.appendMessage(s, userMessage("stateless second"));
			check("the first message created the file", existsSync(sFile));
			check("and the context follows the leaf", viewOf(s).messages.length === 2);

			const replayed = fillSession(s.sessionId, settingsDefaults);
			check(
				"a replay lands on the same leaf",
				leafIdOf(replayed) === leafIdOf(s),
				`${leafIdOf(replayed)} vs ${leafIdOf(s)}`,
			);
			check(
				"and rebuilds the same session",
				JSON.stringify(viewOf(replayed).messages) === JSON.stringify(viewOf(s).messages),
			);
			check("and the same title", store.getTitle(replayed) === store.getTitle(s));

			store.branch(replayed, one);
			check("a stateless branch moves the leaf", leafIdOf(replayed) === one, String(leafIdOf(replayed)));
			check("while the state appended to stays put", leafIdOf(s) !== one, String(leafIdOf(s)));
			const rebranched = fillSession(s.sessionId, settingsDefaults);
			check("the branch move is replayed from the file", leafIdOf(rebranched) === one, String(leafIdOf(rebranched)));

			// The service's open: one replay per call, no registration, the caller drops the bag. Two
			// opens answer two bags on purpose — there is no cache to reuse, and anything that needed
			// "the same bag twice" is a held session's business, the orchestrator table's.
			const service = new SessionManager({ agentRepository: settingsDefaults });
			const cold = service.open(s.sessionId);
			check(
				"the service and the stateless form agree",
				JSON.stringify(viewOf(cold).messages) === JSON.stringify(viewOf(replayed).messages),
			);
			store.appendMessage(cold, userMessage("written through the cold session"));
			const throughCold = fillSession(s.sessionId, settingsDefaults);
			check(
				"a write through the cold session reaches the file",
				leafIdOf(throughCold) === leafIdOf(cold) &&
					JSON.stringify(viewOf(throughCold).messages) === JSON.stringify(viewOf(cold).messages),
			);
			let refused = false;
			try {
				service.open("no session has this id");
			} catch {
				refused = true;
			}
			check("open refuses an id with no file behind it", refused);
		} finally {
			await rm(statelessRoot, { recursive: true, force: true });
		}
	}

	process.stdout.write("the manager holds the file pairs it touches\n");
	// holds 迁入 SessionManager（票 01）：触碰文件对的公开方法在自己的长度内持闸，remove 是唯一跨
	// await 的持有者。断言全部走外部可观察面——开出来的袋、盘上的文件——不偷看 Manager 内部的计数
	// 表。会话直接经 bare service（store）驱动，文件落在 storeRoot，不起 HTTP。
	{
		const gateSession = store.createSession(root);
		store.appendMessage(gateSession, userMessage("born under the gate"));
		const gateId = gateSession.sessionId;

		// 两次 open 重放的是同一个 id：两条袋各自现读文件，没有缓存可复用——同一条目，就是同一把钥匙。
		const first = store.open(gateId);
		const second = store.open(gateId);
		check(
			"two opens answer the same session",
			first.sessionId === gateId && second.sessionId === gateId,
			`${first.sessionId} vs ${second.sessionId}`,
		);
		store.appendMessage(second, userMessage("written through the second open"));
		const reread = store.open(gateId);
		check(
			"and a write through one open reaches what both name",
			readFileSync(sessionTranscriptPath(gateSession.sessionId, storeRoot), "utf8").includes("written through the second open"),
		);

		// 无所指 id 在进闸之前就被拒绝：id → 文件的解析发生在闸前，解析不出就没有可保护的东西。
		let openRefusal: unknown;
		try {
			store.open("0123456789abcdef");
		} catch (error) {
			openRefusal = error;
		}
		check("open refuses an unknown id with UnknownSessionError", openRefusal instanceof UnknownSessionError, String(openRefusal));
		const removeRefusal = await store.remove("0123456789abcdef").then(() => "removed" as const, (error: unknown) => error);
		check("and so does remove, before the gate", removeRefusal instanceof UnknownSessionError, String(removeRefusal));

		// 删除闸内的写被拒：remove 在两步 rm 之间的可控 gate 里挂起，此刻对该会话的 state setter、
		// append 与冷 open 全部读作「没有这个会话」；放行后删除完成，盘上无任何残留文件。
		{
			const victim = store.open(gateId);
			let entered = false;
			let release!: () => void;
			const held = new Promise<void>((done) => {
				release = done;
			});
			setRemoveGate(async () => {
				entered = true;
				await held;
			});
			const removing = store.remove(gateId);
			try {
				check("the removal reaches the gate between the two rm steps", await until(() => entered));
				// 中间态的形状（票 04）：rm 刻意先删 `.json`（诞生的提交标记）后删 `.jsonl`（流），所以
				// 闸中此刻看到的正是半途夭折的诞生——提交标记已走、流还在，对一切查 state 的读者读作
				// 「没有这个会话」。
				const midJsonl = sessionTranscriptPath(victim.sessionId, storeRoot);
				check(
					"the commit marker goes first, the stream waits in the middle",
					!existsSync(snapshotPathOf(midJsonl)) && existsSync(midJsonl),
				);
				check("and the id reads as missing mid-removal", !store.hasSession(gateId));
				let titleRefusal: unknown;
				try {
					store.setTitle(victim, "闸内的名字");
				} catch (error) {
					titleRefusal = error;
				}
				check("a state setter inside the gate reads as missing", titleRefusal instanceof UnknownSessionError, String(titleRefusal));
				let appendRefusal: unknown;
				try {
					store.appendMessage(victim, userMessage("too late"));
				} catch (error) {
					appendRefusal = error;
				}
				check("an append inside the gate reads as missing too", appendRefusal instanceof UnknownSessionError, String(appendRefusal));
				let coldRefusal: unknown;
				try {
					store.open(gateId);
				} catch (error) {
					coldRefusal = error;
				}
				check("and a cold open during the removal is refused, not half-read", coldRefusal instanceof UnknownSessionError, String(coldRefusal));
			} finally {
				release();
				await removing;
				setRemoveGate(undefined);
			}
			check("the removal finished once the gate let go", !store.hasSession(gateId));
			check(
				"and no file of the session survived",
				readdirSync(storeRoot).every((name) => !name.startsWith(gateId)),
				JSON.stringify(readdirSync(storeRoot)),
			);
		}

		// 删除与在途写入撞车（票 04，User Story 4）：删除前就已开好的袋在删除途中到达的写入，一律读作
		// 「没有这个会话」；删除**完成之后**对同一只陈旧袋的写入也必须如此——`closing` 已随闸条目
		// 退场，撞不到闸，没有提交标记复核的话 appendMessage 会经 appendFileSync 把 `.jsonl` 造回来、
		// setTitle 会把 `.json` 造回去，被删的会话无声诈尸成半个会话。放行后删除完成——无孤儿文件，
		// 扫描也清不出任何诈尸的行。
		{
			const collideSession = store.createSession(root);
			store.appendMessage(collideSession, userMessage("撞车的会话"));
			const collideId = collideSession.sessionId;
			const stale = store.open(collideId);
			let entered = false;
			let release!: () => void;
			const held = new Promise<void>((done) => {
				release = done;
			});
			setRemoveGate(async () => {
				entered = true;
				await held;
			});
			const removing = store.remove(collideId);
			try {
				check("the colliding removal reaches the gate", await until(() => entered));
				let appendRefusal: unknown;
				try {
					store.appendMessage(stale, userMessage("删除之后才到的写入"));
				} catch (error) {
					appendRefusal = error;
				}
				check("an append from a bag opened before the deletion is refused", appendRefusal instanceof UnknownSessionError, String(appendRefusal));
				let titleRefusal: unknown;
				try {
					store.setTitle(stale, "删除之后才到的名字");
				} catch (error) {
					titleRefusal = error;
				}
				check("and so is a state setter from the same stale bag", titleRefusal instanceof UnknownSessionError, String(titleRefusal));
			} finally {
				release();
				await removing;
				setRemoveGate(undefined);
			}
			check("the deletion finished once the gate let go", !store.hasSession(collideId));
			// 复活守卫（主发现）：闸条目退场后撞不到 closing，写入被标记复核挡住——两个写法各验一次，
			// 因为它们复活的是不同的半边（appendFileSync 造流，state 重写造快照）。
			let lateAppendRefusal: unknown;
			try {
				store.appendMessage(stale, userMessage("删除完成后的写入"));
			} catch (error) {
				lateAppendRefusal = error;
			}
			check("an append on the stale bag after the deletion completed is refused too", lateAppendRefusal instanceof UnknownSessionError, String(lateAppendRefusal));
			let lateTitleRefusal: unknown;
			try {
				store.setTitle(stale, "删除完成后的名字");
			} catch (error) {
				lateTitleRefusal = error;
			}
			check("and so is a state setter on the same stale bag afterwards", lateTitleRefusal instanceof UnknownSessionError, String(lateTitleRefusal));
			check(
				"no orphan file survived the collision",
				readdirSync(storeRoot).every((name) => !name.startsWith(collideId)),
				JSON.stringify(readdirSync(storeRoot)),
			);
			check(
				"and no scan resurrects the deleted session",
				!(await store.getSessionRowList(root)).some((info) => info.id === collideId),
			);
		}

		// 半途夭折的诞生由扫描自愈（票 04）：先提交标记后流是刻意的 rm 顺序——rm 的两步之间到达的
		// 读者看到的正是未配对的流。这里手写这个状态（与闸中删除产出的形状一致，参照上面 v4 遗物的
		// 写法），看列表扫描把它清掉，而不是给中间态发明新的原子性。
		{
			const halfBornStem = join(storeRoot, "2026-01-01T00-00-04-000Z_halfborn");
			await writeFile(
				`${halfBornStem}.jsonl`,
				`${JSON.stringify({ type: "message", id: "hb-u1", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: [{ type: "text", text: "a half-born conversation" }] } })}\n`,
				"utf8",
			);
			check("the half-born pair looks exactly like the mid-removal state", existsSync(`${halfBornStem}.jsonl`) && !existsSync(`${halfBornStem}.json`));
			const listed = await store.getSessionRowList(root);
			check("the scan lists none of it", !listed.some((info) => info.id === "halfborn"), JSON.stringify(listed.map((info) => info.id)));
			check("and the scan swept the half-born stream", !existsSync(`${halfBornStem}.jsonl`));
		}

		// 宽容释放不随搬家消失：同一 id 先以未诞生的袋多次在闸外做选择（表上无条目、无进出），再以
		// 诞生袋连续多轮进/出闸，交错之后一切照常——没有泄漏的计数让任何一步失败。
		{
			const lenient = store.createSession(root);
			store.setTitle(lenient, "闸外的名字");
			store.setModel(lenient, "row-a", "model-a");
			check("an unborn bag takes choices with no file to protect", !existsSync(sessionTranscriptPath(lenient.sessionId, storeRoot)));
			store.appendMessage(lenient, userMessage("the birth"));
			const lenientId = lenient.sessionId;
			for (let cycle = 0; cycle < 3; cycle++) {
				store.appendMessage(store.open(lenientId), userMessage(`cycle ${cycle}`));
			}
			const settled = store.open(lenientId);
			check(
				"choices made outside the gate survive the birth",
				store.getTitle(settled) === "闸外的名字" && store.getState(settled).model?.name === "row-a",
				JSON.stringify(store.getState(settled)),
			);
			const settledFile = sessionTranscriptPath(settled.sessionId, storeRoot);
			check("and every gate cycle landed in the one file", ledgerLines(settledFile).length === 4, String(ledgerLines(settledFile).length));
		}
	}

	process.stdout.write("the orchestrator's table keys the live half by id\n");
	// ADR-0013: the table on the orchestrator holds exactly what cannot be rebuilt from disk — the
	// queues, the run in flight, the subscriber sets. `open` is its one way in, and it assembles
	// first-come: a state already there is kept, never replaced, because the one it would replace
	// holds the live half. The exits are two and deliberately different: the run's own end path
	// (idle states die with the run that carried them) and `deleteSessionBySessionId`, which does
	// not ask. There is no clear — the table lives and dies with the orchestrator itself.
	{
		// 设置归属重构（spec §8）：门面接缝退场；单端口之下模型目录与设置同住一只 AgentFileStore，
		// home 里从未写过 models.json，模型目录就是空的。
		const agent = createSessionAgent({ agentRepository: settingsDefaults, modelPort: spareModelPort });
		const session = store.createSession(tmpdir());
		// The door is class-private (`hold` / `createAndPrompt` are the verbs a caller spells);
		// this block exercises the table itself — first-come-wins, membership, the delete exit — so it
		// reaches in the same way `entryOf` does, the cast the one road across.
		const door = agent as unknown as { assembleSessionState(options: { session: Session }): Promise<SessionState> };
		const sessionState = await door.assembleSessionState({ session });
		check("open is the one way in, and the id answers it", entryOf(agent, session.sessionId) === sessionState);
		check("re-opening an id keeps the state already there", (await door.assembleSessionState({ session })) === sessionState);
		// No file behind it, so forgetting the state is the whole removal — and only that half, which
		// is why the second attempt refuses as an id nothing names.
		await agent.deleteSessionBySessionId(session.sessionId);
		check("an id no longer in the table answers nothing", entryOf(agent, session.sessionId) === undefined);
		check("deleting it again refuses", (await agent.deleteSessionBySessionId(session.sessionId).then(() => "deleted", () => "refused")) === "refused");
	}

	process.stdout.write("a delete vetoes a run in flight\n");
	// 票 02 的否决式：删除不再要求调用方先把会话安顿好——运行在飞则删除自己中止它、等引擎收尾，
	// 然后在文件闸内删掉文件对、出表。core 级断言（不经 HTTP）：可控 gate 把一次运行钉在流式
	// 半空，直接调 deleteSessionBySessionId，看删除赢。
	{
		const gate = vetoGate();
		const session = store.createSession(root);
		// 会话随第一条消息出生（ADR-0021）：对袋直接追加让文件落地，不跑引擎、不耗剧本。
		store.appendMessage(session, userMessage("删除动手时还在跑的会话"));
		const id = session.sessionId;
		// 设置归属重构（spec §8）：内存后端退场——行种进临时 home 的 models.json，homes 透传。
		const vetoHome = join(root, "agent-home-veto");
		await mkdir(vetoHome, { recursive: true });
		const vetoStore = new AgentFileStore({ home: vetoHome, storeDir: storeRoot });
		new ModelManager({ agentRepository: vetoStore }).replaceRows(vetoModelConfigList);
		const agent = await openAgent({
			session,
			modelPort: gate.modelPort,
			agentRepository: vetoStore,
		});

		const running = agent.prompt(id, "删除动手时我还在流式", { model: "anthropic" });
		check("the run reaches the transport gate", await until(() => gate.held()));
		check("and the file pair exists while it streams", store.hasSession(id));

		const removed = await agent.deleteSessionBySessionId(id).then(
			() => true,
			(error: unknown) => {
				void gate.release();
				void running.catch(() => undefined);
				return String(error);
			},
		);
		check("the delete of a running session succeeds (the veto wins)", removed === true, String(removed));
		check("the run received the abort", gate.sawAbort());
		check("the aborted run has settled", await until(() => !internalsOf(agent).isRunning(id)));
		void running.catch(() => undefined);
		check("the table no longer holds the live half", entryOf(agent, id) === undefined);
		check("the file pair is gone", !store.hasSession(id));
		check(
			"and no file of the session survived on disk",
			readdirSync(storeRoot).every((name) => !name.startsWith(id)),
			JSON.stringify(readdirSync(storeRoot)),
		);
	}

	process.stdout.write("a pair this build cannot open is deleted, not kept\n");
	// v5 keeps no migration and no quarantine: a v≤4 file (header-in-JSONL, no snapshot), an unpaired
	// half, and a wrong version are all sessions nothing can ever open again, so every reader that
	// proves a pair unopenable removes it. Both trigger points are driven here: the listing scan and
	// the open. Handwritten, because no build that writes v5 would ever produce one.
	{
		const legacyRoot = await mkdtemp(join(tmpdir(), "my-agent-legacy-"));
		try {
			const dir = storeRoot;
			const stamp = new Date().toISOString();
			const entries = [
				JSON.stringify({ type: "message", id: "lg-u1", parentId: null, timestamp: stamp, message: { role: "user", content: [{ type: "text", text: "a v4 conversation" }] } }),
			];

			// --- A v≤4 file: one JSONL, header line first, no snapshot --------------------------------
			const v4File = join(dir, "2026-01-01T00-00-00-000Z_v4session.jsonl");
			await writeFile(
				v4File,
				[JSON.stringify({ type: "SessionHeader", version: 4, id: "v4session", timestamp: stamp, workDir: legacyRoot }), ...entries].join("\n") + "\n",
				"utf8",
			);

			// --- An unpaired snapshot and a wrong-version pair -----------------------------------------
			const orphanJson = join(dir, "2026-01-01T00-00-01-000Z_orphan.json");
			await writeFile(orphanJson, JSON.stringify({ version: CURRENT_SESSION_VERSION, id: "orphan", timestamp: stamp, workDir: legacyRoot }), "utf8");
			const wrongStem = join(dir, "2026-01-01T00-00-02-000Z_wrong");
			await writeFile(`${wrongStem}.json`, JSON.stringify({ version: CURRENT_SESSION_VERSION + 1, id: "wrong", timestamp: stamp, workDir: legacyRoot }), "utf8");
			await writeFile(`${wrongStem}.jsonl`, `${entries.join("\n")}\n`, "utf8");

			const listed = await store.getSessionRowList(legacyRoot);
			check("the listing returns none of them", listed.length === 0, JSON.stringify(listed.map((info) => info.id)));
			check("the v4 file is gone", !existsSync(v4File));
			check("the unpaired snapshot is gone", !existsSync(orphanJson));
			check("the wrong-version pair is gone", !existsSync(`${wrongStem}.json`) && !existsSync(`${wrongStem}.jsonl`));

			// --- The open prunes too: an unpaired stream is refused and removed -----------------------
			const aloneStem = join(dir, "2026-01-01T00-00-03-000Z_alone");
			await writeFile(`${aloneStem}.jsonl`, `${entries.join("\n")}\n`, "utf8");
			let refused = false;
			try {
				fillSession("2026-01-01T00-00-03-000Z_alone", settingsDefaults);
			} catch {
				refused = true;
			}
			check("opening an unpaired stream throws", refused);
			check("and the open deleted it", !existsSync(`${aloneStem}.jsonl`));
		} finally {
			await rm(legacyRoot, { recursive: true, force: true });
		}
	}

	process.stdout.write("shutdown settles everything\n");
	await agent.closeAll();
	check("nothing is left running", !internalsOf(agent).hasSessionState(landing) && !internalsOf(agent).hasSessionState(created), "a live half survived shutdown");
} finally {
	// The store was pointed at a scratch directory, so removing it takes every session this run
	// wrote with it.
	await rm(storeRoot, { recursive: true, force: true });
	await rm(root, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nsessions ok\n" : `\n${failures} failure(s)\n`);
process.exit(failures === 0 ? 0 : 1);
