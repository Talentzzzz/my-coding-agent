// Session-level smoke test: drives a real Agent against the scripted transport, so streaming,
// queueing, and steering are testable without a provider key.
// Run with: node scripts/smoke-session.ts
import { readFileSync } from "node:fs";
import { mkdtemp, rm, access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakeTransport, fakeAssistantMessage, fakeToolCall, type FakeResponseStep } from "./fake-transport.ts";
import {
	createAssistantMessageEventStream,
	compactionThresholdFor,
	CURRENT_SESSION_VERSION,
	createToolManager,
	fillSession,
	estimateTokens,
	MAX_TOOL_RESULT_BYTES,
	ModelManager,
	openAgent,
	isBusyPhase,
	leafIdOf,
	SessionManager,
	narrowToKnown,
	SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_PROMPT,
	type Agent,
	type AgentSessionEvent,
	type SessionEventListener,
	type Tool,
	type ToolDefinition,
	type FileDiff,
	type Message,
	type GlobalSettings,
	type Session,
	type ToolManager,
	type ModelConfig,
	type AssistantMessage,
	type CacheRetention,
	type ModelPort,
	type Context,
	type SessionLedgerView,
	type ToolResultMessage,
} from "@my-agent/domain";
import { AgentFileStore, sessionTranscriptPath } from "@my-agent/infra";
import type { SimpleStreamOptions } from "@my-agent/infra/llm";
import { approvalsOf, internalsOf, messagesOf } from "./agent-internals.ts";

// 单端口构造（ADR-0036）：一只 AgentFileStore 满足全部六份存储声明，账本操作与设置种入同住一
// 个对象，各消费方各取自己用到的那几行。
const root = await mkdtemp(join(tmpdir(), "my-agent-session-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-session--store-"));
const sessionStore = new AgentFileStore({ home: join(root, "agent-home-defaults"), storeDir: storeRoot });
/** The ledger's operations are the service's methods, so a script holds one to call them on. */
const sessionManager = new SessionManager({
	agentRepository: new AgentFileStore({ home: join(root, "agent-home-defaults"), storeDir: storeRoot }),
});
let failures = 0;

// A hung step must fail loudly rather than leave the script running: every exercise prints a heading,
// so the last heading printed names the step that hung.
const watchdog = setTimeout(() => {
	process.stdout.write("\nFAIL the run did not settle within 60 s\n");
	process.exit(1);
}, 60_000);

/**
 * The row every session in this smoke runs on.
 *
 * One row and one scripted transport, because that is what the app has: a model is a row the user
 * typed, and the only thing standing between it and a request is the key in that row. A check that
 * needs a second model adds a second row.
 */
const ROW: ModelConfig = {
	name: "faux",
	baseUrl: "http://127.0.0.1:1/v1",
	apiKey: "unused-by-the-scripted-transport",
	id: "faux-1",
	contextWindow: 128_000,
	maxTokens: 16_384,
};

/** The rows the sessions read. Shared, so every check counts responses from one queue. */
const modelConfigList: ModelConfig[] = [ROW];
const fake = createFakeTransport();

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/**
 * Run a promise with a deadline that records a failure when it is exceeded.
 *
 * `ok: false` means the timeout fired, which is why callers assert on `ok` rather than the value:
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

interface Gate {
	/** Let the held provider call answer. Safe to call more than once. */
	release(): void;
	/** How many provider calls have been held so far. */
	readonly held: number;
	/** How many provider calls have reached this transport. */
	readonly calls: number;
}

/**
 * A transport whose first `hold` calls stop inside the request.
 *
 * The scripted transport answers as soon as the engine asks, which leaves no window in which to send a
 * message mid-run. Delaying the first call is what makes "while streaming" observable at all. The
 * gate is applied before the session is built, because `Agent` captures the transport when it is
 * constructed.
 */
function gatedTransport(hold = 1): { modelPort: ModelPort; gate: Gate } {
	const call = fake.modelPort.request.bind(fake.modelPort);
	let held = 0;
	let calls = 0;
	const releases: (() => void)[] = [];

	// The gate holds the call before the fake stream is built. The port contract returns a stream
	// synchronously (once a stream is handed back, failure travels inside it), so the delay moves
	// inside the stream: the wrapper returns immediately, and the fake stream is only built once the
	// gate releases — the run sees no events until then, exactly like a held call.
	const request = (model: Parameters<typeof call>[0], context: Parameters<typeof call>[1], options: Parameters<typeof call>[2]) => {
		calls += 1;
		const outer = createAssistantMessageEventStream();
		void (async () => {
			if (held < hold) {
				held += 1;
				await new Promise<void>((resolve) => releases.push(resolve));
			}
			const inner = call(model, context, options);
			for await (const event of inner) outer.push(event);
			outer.end(await inner.result());
		})();
		return outer;
	};

	return {
		modelPort: { request },
		gate: {
			release: () => {
				for (const resolve of releases.splice(0)) resolve();
			},
			get held() {
				return held;
			},
			get calls() {
				return calls;
			},
		},
	};
}

/**
 * The shared rows, with the one row reporting a different context window.
 *
 * Compaction's trigger is the model's own window minus a fixed 33k reserve, so a session-level check
 * of it moves the window rather than a setting. Only the row is copied: the scripted responses and
 * `fake.state` stay the shared ones every check counts on.
 */
function windowedRows(contextWindow: number): ModelConfig[] {
	return modelConfigList.map((row) => ({ ...row, contextWindow }));
}

/**
 * Wait until a run has actually reached the provider, or record a failure.
 *
 * Waiting for `running` alone is not enough: the snapshot reports it before `prepareRequest` runs, so
 * a test that released the gate on that signal could release it before the call arrived, and the call
 * would then wait for a release that already happened.
 */
async function whenStreaming(agent: Agent, gate: Gate, ms = 5_000): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < ms) {
		if (isBusyPhase(agent.snapshot(sidOf(agent)).phase) && gate.held >= 1) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	check("a run reached the provider", false, `streaming=${agent.snapshot(sidOf(agent)).phase} held=${gate.held} after ${ms} ms`);
}

/** Poll until `ready` holds, so a check reads a state the loop reaches asynchronously. */
async function until(ready: () => boolean, ms = 5_000): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < ms) {
		if (ready()) return true;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	return ready();
}

/**
 * The retry policy these checks run with.
 *
 * The backoff is 10 ms because these are assertions about *whether* an attempt is retried, not about
 * how long the package sleeps; the policy's own arithmetic is the dependency's to test.
 */
function retryPolicy(overrides: Partial<GlobalSettings["retry"]> = {}): GlobalSettings["retry"] {
	return { enabled: true, maxRetries: 3, baseDelayMs: 10, maxAgentDelayMs: 60_000, ...overrides };
}

function settings(overrides: Partial<GlobalSettings> = {}): GlobalSettings {
	// The cast is the spread talking, not the data: every key here is present, and spreading a
	// Partial over it only makes the checker doubt the optionals it could not see.
	return {
		approval: { read: false, write: false, edit: false, glob: false, grep: false, bash: false },
		steeringMode: "one-at-a-time",
		followUpMode: "one-at-a-time",
		retry: retryPolicy(),
		...overrides,
	} as GlobalSettings;
}

/**
 * The approval map the mode fixtures carry: nothing gated.
 *
 * A mode's map is normalized over the settings defaults (`modesOr`), so an empty literal would
 * inherit the factory gates (write/edit/bash) — these presets narrow tools, and the exercises that
 * check the approval clause need the map to say exactly what they mean.
 */
const NO_GATES: Record<string, boolean> = { read: false, write: false, edit: false, glob: false, grep: false, bash: false };

/** What one run is driven through: which rows a session reads, and which transport it sends over. */
interface RunOptions {
	models?: readonly ModelConfig[];
	modelPort?: ModelPort;
}

/**
 * ADR-0021：会话随第一条消息出生，而编排层的每个动词（prompt、applyConfig、snapshot……）都按 id
 * 现开文件——文件不存在的 id 一律拒绝。所以 `openSession` 在装配之前先落一条出生消息，让每个
 * 练习拿到的是一个已经出生的会话；这条消息不跑引擎、不耗剧本，读取 helper
 * （{@link entriesOf} / {@link textsOf}）把它滤掉，各练习的消息断言因此保持原义。
 */
const BIRTH_TEXT = "the smoke's birth message";

function userMessage(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

/**
 * The bag and id each opened session runs on, kept beside the agent the checks hold.
 *
 * The agent's methods name it by id now — the orchestrator holds no session state — so the
 * opening helpers record what they created here and every check reads the pair back through
 * {@link sidOf} and {@link bagOf}.
 */
const opened = new WeakMap<Agent, { id: string; session: Session; home: string; birthEntryId: string }>();

function sidOf(agent: Agent): string {
	return opened.get(agent)!.id;
}

function bagOf(agent: Agent): Session {
	// A session is a file, not a field (ADR-0013 and ADR-0021): every session this smoke opens was
	// born in `openSession`, so the orchestrator replays it per operation and a check that wants to
	// look at what it wrote replays too — there is no unborn bag to fall back on.
	return internalsOf(agent).sessionManager.open(opened.get(agent)!.id);
}

/** A bag's projection (ADR-0106): messages, usage and the loaded-instruction list are computed from the ledger. */
function viewOf(agent: Agent): SessionLedgerView {
	return internalsOf(agent).sessionManager.viewOf(bagOf(agent));
}

/** The temp home each opened session's holders read, keyed by that agent. */
function homeOf(agent: Agent): string {
	return opened.get(agent)!.home;
}

/**
 * 订阅这个会话自己的事件流。
 *
 * 分发现在住在编排层自己身上（ADR-0047）：订阅以 owner 为地址（票 01），构造时不必捕获任何东西
 * 就能听到会话的事件。`Agent.subscribe` 收 owner 与 sub；每次调用用一个新 owner，保持「每次订阅
 * 都是独立监听者」的旧语义；没有调用点拿退订句柄。
 */
function onSessionEvent(agent: Agent, sessionEventListener: SessionEventListener): void {
	agent.subscribe({}, sidOf(agent), { event: sessionEventListener });
}

/**
 * One session over its own session record, with settings that live in a throwaway home.
 *
 * `inMemorySettingManager` 的内存后端已随设置归属重构退场（spec §8）：各持有者先在临时 home 里
 * 预种自己的文件——工具簇（审批/模式）经 ToolManager，队列模式与默认模型经 SessionManager，重试与
 * 模型行经 ModelManager——home 透传给 `openAgent`，走与生产同一条构造路。机器自己的文件永远不被碰。
 */
let homeSeq = 0;

async function openSession(
	overrides: Partial<GlobalSettings> = {},
	runOptions: RunOptions = {},
	customToolManager?: ToolManager,
	cwd: string = root,
): Promise<Agent> {
	const session = sessionManager.createSession(cwd);
	// 出生（ADR-0021）：一条 user 消息落盘，文件与快照同时诞生。经本脚本自己的 store 追加——
	// 文件是共享状态，编排层随后按 id 重放的就是它。不跑引擎、不耗剧本回答。
	const birthEntryId = sessionManager.appendMessage(session, userMessage(BIRTH_TEXT)).id;
	const desired = settings(overrides);
	const home = join(root, `agent-home-${homeSeq++}`);
	await mkdir(home, { recursive: true });
	// 单端口构造（ADR-0036）：一只 AgentFileStore 同时服务工具簇、会话默认值与模型行——各消费方
	// 各取自己用到的那几行，home 是它们的唯一住址。
	const homeJson = new AgentFileStore({ home, storeDir: storeRoot });
	// 调用方递入自己的表时，工具簇就种进那张表自己的文件；否则本脚本造一张。
	const toolManager = customToolManager ?? createToolManager({ agentRepository: homeJson });
	toolManager.applyToolDefaults({
		approval: desired.approval,
		...(desired.tools === undefined ? {} : { tools: desired.tools }),
		...(desired.modes === undefined ? {} : { modes: desired.modes }),
		...(desired.bash === undefined ? {} : { bash: desired.bash }),
	});
	const sessionsManager = new SessionManager({ agentRepository: homeJson });
	sessionsManager.applySessionDefaults({ steeringMode: desired.steeringMode, followUpMode: desired.followUpMode });
	const modelManager = new ModelManager({ agentRepository: homeJson });
	modelManager.applyRetry(desired.retry);
	modelManager.replaceRows(runOptions.models ?? modelConfigList);
	// ADR-0044：默认模型归会话簇（sessions.json 的 model 键），seeded 标记留在模型簇。
	if (desired.model !== undefined) sessionsManager.applySessionDefaults({ model: desired.model });
	if (desired.defaultModelSeeded !== undefined) {
		modelManager.applyModelSettings({ defaultModelSeeded: desired.defaultModelSeeded });
	}
	const agent = await openAgent({
		session,
		modelPort: runOptions.modelPort ?? fake.modelPort,
		agentRepository: homeJson,
		toolManager,
	});
	opened.set(agent, { id: session.sessionId, session, home, birthEntryId });
	return agent;
}

function textsOf(agent: Agent): string[] {
	return messagesOf(agent.snapshot(sidOf(agent)))
		.filter((message) => message.role === "user" && textOf(message) !== BIRTH_TEXT)
		.map((message) => textOf(message));
}

/**
 * The ledger's raw lines, birth aside, including branches the session is no longer on.
 *
 * ADR-0106 之后行词汇是 domain 的（`Session.entries`），但行级断言仍直接读盘上的 JSONL：要钉的
 * 正是「盘上的行原样」，每行按原样解析，带 id 与 kind（消息行另带 message）。The birth message is
 * filtered out: the exercises below speak of the messages *they* sent, and the one `openSession` wrote
 * to make the session exist is not theirs.
 */
function entriesOf(agent: Agent): { id: string; type: string; message?: Message }[] {
	const birth = opened.get(agent)!.birthEntryId;
	const file = sessionTranscriptPath(sidOf(agent), storeRoot);
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as { id: string; type: string; message?: Message })
		.filter((line) => line.id !== birth);
}

/**
 * Every message ever written, not just the ones still in context.
 *
 * A compaction removes messages from the model's view, never from the file, so "the store kept it" is
 * always a question about this list rather than about the session record.
 */
function allMessages(agent: Agent): Message[] {
	return entriesOf(agent).flatMap((line) => (line.type === "message" && line.message ? [line.message] : []));
}

/** Each stored message as "role:text", in store order — the shape most ordering assertions compare. */
function orderOf(agent: Agent): string[] {
	return allMessages(agent).map((message) => `${message.role}:${textOf(message)}`);
}

/** Ids of the message entries whose text matches, in log order. */
function entryIdsFor(agent: Agent, text: string): string[] {
	return entriesOf(agent)
		.filter((entry) => entry.type === "message" && entry.message !== undefined && textOf(entry.message) === text)
		.map((entry) => entry.id);
}

function textOf(message: Message): string {
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			const typed = block as { type?: unknown; text?: unknown };
			return typed.type === "text" ? String(typed.text ?? "") : "";
		})
		.join("");
}

interface SentRequest {
	/** System text the provider was handed: the prompt the model actually received. */
	prompt: string;
	/** Tool names that request declared available. */
	tools: string[];
	/**
	 * 请求携带的工具定义，按端口收到的原样记下来：请求只带声明半（ADR-0108），执行按名字回表解析。
	 */
	definitions: readonly ToolDefinition[];
	/** Every message's text, in the order the provider was handed them. */
	texts: string[];
	/** Every message's role, in the same order. */
	roles: string[];
	/** 请求携带的消息：记录时做的克隆。 */
	messages: readonly Message[];
	/** 请求携带的工具定义序列化后的样子，供两条请求逐字节比较。 */
	toolEntries: string;
	/** 请求点名的 prompt cache 保留偏好；`undefined` 即实现的缺省。 */
	cacheRetention: CacheRetention | undefined;
	/** The key the request would have authenticated with, as the transport was handed it. */
	apiKey: string | undefined;
}

/**
 * 把端口收到的 `(context, options)` 折成记录下来的请求面（`recordRequests` 与「请求时账本」的
 * 练习共用）。
 */
function recordedRequestOf(context: Context, simpleStreamOptions?: SimpleStreamOptions): SentRequest {
	return {
		prompt: context.messages
			.filter((message) => (message as { role?: string }).role === "system")
			.map((message) => textOf(message as Message))
			.join("\n\n"),
		tools: declaredTools(context),
		definitions: context.toolDefinitions,
		texts: context.messages.map((message) => textOf(message as Message)),
		roles: context.messages.map((message) => String((message as { role?: string }).role ?? "")),
		messages: structuredClone(context.messages),
		toolEntries: JSON.stringify(context.toolDefinitions),
		cacheRetention: simpleStreamOptions?.cacheRetention,
		apiKey: simpleStreamOptions?.apiKey,
	};
}

/**
 * Script the next provider calls and record what each request carried.
 *
 * The response factory is handed the conversation the provider was sent, and that is the only place the
 * prompt the model received can be read back: `snapshot` reports the conversation, not the prompt. The
 * same is true of the tool results: only the request says what the model was shown.
 */
function recordRequests(seen: SentRequest[], responses: AssistantMessage[]): void {
	fake.setResponses(
		responses.map((response) => (
			context: Context,
			simpleStreamOptions?: SimpleStreamOptions,
		) => {
			seen.push(recordedRequestOf(context, simpleStreamOptions));
			return response;
		}),
	);
}

/** Tool names the request declares. They travel on the context, not inside a message. */
function declaredTools(context: { toolDefinitions?: readonly { name?: string }[] }): string[] {
	return (context.toolDefinitions ?? []).map((tool) => String(tool.name));
}

/** The tools line of the prompt, which is the part of it the active set decides. */
function availableTools(prompt: string): string {
	return prompt.match(/## Tools\nAvailable: ([^\n]*)/)?.[1] ?? "";
}

/** The tools the prompt says ask for approval, which is the part of it the approval set decides. */
function approvalTools(prompt: string): string {
	return prompt.match(/ask the user for approval before running: ([^.]*)\./)?.[1] ?? "";
}

/** The text of the session record's tool results, oldest first. */
function toolResultTexts(agent: Agent): string[] {
	return allMessages(agent)
		.filter((message) => message.role === "toolResult")
		.map((message) => textOf(message));
}

/**
 * A follow-up sent mid-run is accepted, queued, and drained when the turn ends.
 *
 * The session must hold both user messages exactly once, and in the order the loop took them: the
 * queued message is written when the loop drains it — behind the answer it interrupted — rather than
 * when it was accepted.
 */
async function exerciseFollowUp(): Promise<void> {
	process.stdout.write("followUp\n");
	fake.setResponses([fakeAssistantMessage("first answer"), fakeAssistantMessage("second answer")]);
	const { modelPort: modelPort, gate } = gatedTransport();
	const agent = await openSession({}, { modelPort: modelPort });
	// Counted from here rather than asserted absolutely: the queue is shared by every exercise, so
	// what this check is about is the calls this run made.
	const base = fake.fakeState.callCount;

	const echoed: string[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "message_end" && event.message.role === "user") echoed.push(textOf(event.message));
	});

	const running = agent.prompt(sidOf(agent), "first question");
	await whenStreaming(agent, gate);
	check("the first run is streaming", isBusyPhase(agent.snapshot(sidOf(agent)).phase));
	check("the provider call is held open", gate.held === 1, String(gate.held));
	check("nothing is queued yet", agent.snapshot(sidOf(agent)).queued.length === 0, String(agent.snapshot(sidOf(agent)).queued.length));

	const queued = await within("followUp prompt", 5_000, agent.prompt(sidOf(agent), "second question", { behavior: "followUp" }));
	check("followUp resolves mid-run instead of throwing", queued.ok);
	check("snapshot.queued is 1 before the turn ends", agent.snapshot(sidOf(agent)).queued.length === 1, String(agent.snapshot(sidOf(agent)).queued.length));

	gate.release();
	await within("the run", 10_000, running);
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const users = textsOf(agent);
	check("the session holds both user messages", users.length === 2, JSON.stringify(users));
	check("the first exactly once", users.filter((text) => text === "first question").length === 1, JSON.stringify(users));
	check("the second exactly once", users.filter((text) => text === "second question").length === 1, JSON.stringify(users));
	// The drain wrote the queued message the moment it took it — nothing wrote it at acceptance — so
	// "once" here means the drain's write landed, not that a duplicate was deduplicated away.
	check("the drain point injected the queued message", echoed.includes("second question"), JSON.stringify(echoed));
	check("two provider calls were made", fake.fakeState.callCount - base === 2, String(fake.fakeState.callCount - base));
	check("nothing is queued after settling", agent.snapshot(sidOf(agent)).queued.length === 0, String(agent.snapshot(sidOf(agent)).queued.length));

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * `steer` is taken without waiting for the turn; `followUp` waits for it to end.
 *
 * One held provider call gives the injection a window, and what the two queues do in it is what
 * separates them: a steered message goes into the running turn, so the depth a composer shows stays
 * zero, while a follow-up is still waiting and counted. Neither is written yet — the write waits for
 * the drain — so the entry lands behind the answer it interrupted, and once.
 */
async function exerciseSteerVersusFollowUp(): Promise<void> {
	process.stdout.write("steer versus followUp\n");
	const scenarios = [
		{ behavior: "steer" as const, counted: false },
		{ behavior: "followUp" as const, counted: true },
	];

	for (const scenario of scenarios) {
		fake.setResponses([fakeAssistantMessage("first answer"), fakeAssistantMessage("second answer")]);
		const { modelPort: modelPort, gate } = gatedTransport();
		const agent = await openSession({}, { modelPort: modelPort });

		const running = agent.prompt(sidOf(agent), "question one");
		await whenStreaming(agent, gate);
		await agent.prompt(sidOf(agent), "queued now", { behavior: scenario.behavior });

		const duringStreaming = entryIdsFor(agent, "queued now");
		check(
			`${scenario.behavior} is not written while the run is streaming`,
			duringStreaming.length === 0,
			JSON.stringify(duringStreaming),
		);
		check(
			scenario.counted ? "and the queue counts it" : "and the queue does not count it",
			agent.snapshot(sidOf(agent)).queued.length === (scenario.counted ? 1 : 0),
			String(agent.snapshot(sidOf(agent)).queued.length),
		);

		gate.release();
		await within("the run", 10_000, running);
		await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

		const after = entryIdsFor(agent, "queued now");
		check(`${scenario.behavior} is in the store exactly once`, after.length === 1, JSON.stringify(after));
		// The order is the reason the write waits for the drain: the store's order is the order the loop
		// replayed, which is what the next request is built from and what a baseline replays.
		const order = orderOf(agent);
		check(
			`${scenario.behavior} is filed behind the answer it interrupted`,
			JSON.stringify(order) ===
				JSON.stringify(["user:question one", "assistant:first answer", "user:queued now", "assistant:second answer"]),
			JSON.stringify(order),
		);
		await internalsOf(agent).close(sidOf(agent));
	}
}

/**
 * A message accepted mid-run is filed behind the answer it interrupted, and the next request reads it
 * there.
 *
 * This is what the deferred write buys, and it is two facts rather than one: the store's order, and
 * the provider's view of it. `prepareRequest` builds the second out of the first, so a session whose
 * file puts the follow-up in front of the answer would send the model exactly that.
 */
async function exerciseAcceptedOrder(): Promise<void> {
	process.stdout.write("accepted message order\n");
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [fakeAssistantMessage("first answer"), fakeAssistantMessage("second answer")]);
	const { modelPort: modelPort, gate } = gatedTransport();
	const agent = await openSession({}, { modelPort: modelPort });

	const running = agent.prompt(sidOf(agent), "question one");
	await whenStreaming(agent, gate);
	await agent.prompt(sidOf(agent), "asked while it was answering", { behavior: "followUp" });
	check(
		"nothing is written at acceptance",
		entryIdsFor(agent, "asked while it was answering").length === 0,
		JSON.stringify(entryIdsFor(agent, "asked while it was answering")),
	);

	gate.release();
	await within("the run", 10_000, running);
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const order = orderOf(agent);
	check(
		"the store reads the way the loop replayed it",
		JSON.stringify(order) ===
			JSON.stringify(["user:question one", "assistant:first answer", "user:asked while it was answering", "assistant:second answer"]),
		JSON.stringify(order),
	);
	check(
		"the first request carried the question alone",
		JSON.stringify(sentRequestList[0]?.texts.slice(2)) === JSON.stringify(["question one"]),
		JSON.stringify(sentRequestList[0]?.texts),
	);
	check(
		"the request the follow-up opened carried it behind that answer",
		JSON.stringify(sentRequestList[1]?.roles.slice(2)) === JSON.stringify(["user", "assistant", "user"]),
		JSON.stringify(sentRequestList[1]?.roles),
	);
	check(
		"with the texts in the same order",
		JSON.stringify(sentRequestList[1]?.texts.slice(2)) ===
			JSON.stringify(["question one", "first answer", "asked while it was answering"]),
		JSON.stringify(sentRequestList[1]?.texts),
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * A message accepted mid-run that the run never reaches is dropped with the run.
 *
 * An abort is the ordinary way this happens: the loop stops before its next drain point, so nothing
 * will ever take the message off the queue. The send contract is fire-and-forget — a message that
 * was never drained is never stored — and the queues are emptied so the depth falls to zero, which
 * is what `settle()` waits on.
 */
async function exerciseAbortDropsUnconsumed(): Promise<void> {
	process.stdout.write("abort drops the unconsumed queue\n");
	fake.setResponses([fakeAssistantMessage("an answer that never lands")]);
	const { modelPort: modelPort, gate } = gatedTransport();
	const agent = await openSession({}, { modelPort: modelPort });

	const running = agent.prompt(sidOf(agent), "question before the abort");
	await whenStreaming(agent, gate);
	await agent.prompt(sidOf(agent), "typed while it was answering", { behavior: "followUp" });
	check("the run is streaming with one message queued", isBusyPhase(agent.snapshot(sidOf(agent)).phase) && agent.snapshot(sidOf(agent)).queued.length === 1, String(agent.snapshot(sidOf(agent)).queued.length));

	const aborting = agent.abort(sidOf(agent));
	// The held call has to answer before the aborted run can end; the abort's own signal is what turns
	// that answer into the end.
	gate.release();
	await within("the run", 10_000, running);
	await within("abort()", 10_000, aborting);
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const order = orderOf(agent);
	check("the message the run never drained is not in the store", !order.includes("user:typed while it was answering"), JSON.stringify(order));
	check("and the queue is empty, which is what settle() waits on", agent.snapshot(sidOf(agent)).queued.length === 0, String(agent.snapshot(sidOf(agent)).queued.length));

	await internalsOf(agent).close(sidOf(agent));
}

/** `followUpMode: "one-at-a-time"` drains one queued message per turn, not the whole queue. */
async function exerciseQueueMode(): Promise<void> {
	process.stdout.write("one-at-a-time\n");
	const base = fake.fakeState.callCount;
	fake.setResponses([fakeAssistantMessage("answer one"), fakeAssistantMessage("answer two"), fakeAssistantMessage("answer three")]);
	const { modelPort: modelPort, gate } = gatedTransport(2);
	const agent = await openSession({ followUpMode: "one-at-a-time" }, { modelPort: modelPort });

	const running = agent.prompt(sidOf(agent), "turn one");
	await whenStreaming(agent, gate);
	await agent.prompt(sidOf(agent), "turn two", { behavior: "followUp" });
	await agent.prompt(sidOf(agent), "turn three", { behavior: "followUp" });
	check("two messages are queued", agent.snapshot(sidOf(agent)).queued.length === 2, String(agent.snapshot(sidOf(agent)).queued.length));

	// Release the first turn. The loop then starts exactly one queued turn and stops inside that
	// request, which is the hold that makes the drain count observable.
	gate.release();
	await gateHeld(gate);
	check("exactly one queued message was drained", agent.snapshot(sidOf(agent)).queued.length === 1, String(agent.snapshot(sidOf(agent)).queued.length));
	check("and the loop has started its second request", gate.calls === 2, String(gate.calls));
	// The drained message is in the session, the waiting one is still only on a queue — the depth is
	// what reports it, and since the write waits for the drain the session shows it too.
	const soFar = orderOf(agent);
	check(
		"the session holds the drained message and not the waiting one",
		JSON.stringify(soFar) === JSON.stringify(["user:turn one", "assistant:answer one", "user:turn two"]),
		JSON.stringify(soFar),
	);

	gate.release();
	await within("the run", 10_000, running);
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));
	check("the rest drained once the run ended", agent.snapshot(sidOf(agent)).queued.length === 0, String(agent.snapshot(sidOf(agent)).queued.length));
	check("all three user messages are present", textsOf(agent).length === 3, JSON.stringify(textsOf(agent)));
	check("three provider calls were made", fake.fakeState.callCount - base === 3, `${fake.fakeState.callCount - base}`);

	await internalsOf(agent).close(sidOf(agent));
}

/** Wait until the gate has held the call it was waiting for and the provider has actually been asked. */
async function gateHeld(gate: Gate, held = 2, ms = 5_000): Promise<void> {
	const started = Date.now();
	while (Date.now() - started < ms) {
		if (gate.held >= held && gate.calls >= held) return;
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	check("the next provider call was reached", false, `held=${gate.held} calls=${gate.calls} after ${ms} ms`);
}

/** A listener can read the live queue depth and streaming state while the run is in flight. */
async function exerciseLiveStates(): Promise<void> {
	process.stdout.write("live states\n");
	fake.setResponses([fakeAssistantMessage("only answer"), fakeAssistantMessage("queued answer")]);
	const { modelPort: modelPort, gate } = gatedTransport();
	const agent = await openSession({}, { modelPort: modelPort });

	const queuedSeen: number[] = [];
	const streamingSeen: boolean[] = [];
	onSessionEvent(agent, () => {
		queuedSeen.push(agent.snapshot(sidOf(agent)).queued.length);
		streamingSeen.push(isBusyPhase(agent.snapshot(sidOf(agent)).phase));
	});

	const running = agent.prompt(sidOf(agent), "live question");
	await whenStreaming(agent, gate);
	await agent.prompt(sidOf(agent), "live follow-up", { behavior: "followUp" });
	check("the snapshot reports the queue while the run is live", agent.snapshot(sidOf(agent)).queued.length === 1, String(agent.snapshot(sidOf(agent)).queued.length));

	gate.release();
	await within("the run", 10_000, running);
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("a listener saw the streaming window", streamingSeen.includes(true), JSON.stringify(streamingSeen));
	check("and the queued count went from 0 to 1 to 0", queuedSeen.includes(0) && queuedSeen.includes(1), JSON.stringify(queuedSeen));
	check("the session kept both messages", textsOf(agent).length === 2, JSON.stringify(textsOf(agent)));

	await internalsOf(agent).close(sidOf(agent));
}

/** A short name for an event, for the failure details when an order assertion breaks. */
function labelOf(agentSessionEvent: AgentSessionEvent): string {
	if (agentSessionEvent.type === "message_start" || agentSessionEvent.type === "message_end") return `${agentSessionEvent.type}:${agentSessionEvent.message.role}`;
	return agentSessionEvent.type;
}

/**
 * One listener sees the whole session vocabulary: the loop's own agent_start and
 * message_start/message_end, the entry writes, the queue depth, and every entry as it lands.
 *
 * Flattening is what makes this readable from one subscription: the loop's events and the session's
 * own members arrive in one stream, ordered by what actually happened. The run's own prompt is
 * written by the entry before the loop starts, so its entry lands ahead of the loop's own echo of
 * it; a drained message lands at its drain — the queue reports the acceptance first, then the
 * entry lands, then the loop's own echo follows.
 */
async function exerciseEventStream(): Promise<void> {
	process.stdout.write("session events\n");
	fake.setResponses([fakeAssistantMessage("first answer"), fakeAssistantMessage("second answer")]);
	const { modelPort: modelPort, gate } = gatedTransport();
	const agent = await openSession({}, { modelPort: modelPort });

	const agentSessionEventList: AgentSessionEvent[] = [];
	onSessionEvent(agent, (event) => agentSessionEventList.push(event));

	const running = agent.prompt(sidOf(agent), "event question one");
	await whenStreaming(agent, gate);
	await agent.prompt(sidOf(agent), "event question two", { behavior: "followUp" });

	gate.release();
	await within("the run", 10_000, running);
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const persisted = entriesOf(agent).filter((entry) => entry.type === "message").map((entry) => entry.id);
	// Only the message entries: the state values the request wrote go to the `.json` snapshot, not to
	// the entry stream, so there is nothing else to announce.
	const appended = agentSessionEventList.flatMap((event) =>
		event.type === "entry_appended" && event.kind === "message" ? [event.entryId] : [],
	);
	const trace = JSON.stringify(agentSessionEventList.map(labelOf));

	const first = agentSessionEventList[0];
	check(
		"the run announces agent_start before anything is written",
		first !== undefined && first.type === "agent_start",
		trace,
	);
	check(
		"every persisted message entry was announced, in store order",
		JSON.stringify(appended) === JSON.stringify(persisted),
		`appended=${JSON.stringify(appended)} store=${JSON.stringify(persisted)}`,
	);

	const asked = agentSessionEventList.findIndex((event) => event.type === "message_start" && event.message.role === "user");
	const promptWrite = agentSessionEventList.findIndex(
		(event) => event.type === "entry_appended" && event.entryId === persisted[0],
	);
	check(
		"the prompt is written before the loop starts, ahead of the echo it precedes",
		promptWrite > 0 && asked > promptWrite,
		`write=${promptWrite} start=${asked}`,
	);
	const firstTurnStart = agentSessionEventList.findIndex((event) => event.type === "turn_start");
	check(
		"the prompt entry lands before the first turn_start",
		firstTurnStart > promptWrite,
		`write=${promptWrite} turn=${firstTurnStart} ${trace}`,
	);
	const answered = agentSessionEventList.findIndex((event) => event.type === "message_end" && event.message.role === "assistant");
	check("the loop's own message_start reaches the same listener", asked > 0, trace);
	check("and so does its message_end", answered > asked, trace);

	const queuedEntry = entryIdsFor(agent, "event question two")[0];
	const written = agentSessionEventList.findIndex((event) => event.type === "entry_appended" && event.entryId === queuedEntry);
	const queuedUpdate = agentSessionEventList.findIndex((event) => event.type === "queue_update" && event.queued.length === 1);
	const drainedStart = agentSessionEventList.findIndex(
		(event) => event.type === "message_start" && event.message.role === "user" && textOf(event.message) === "event question two",
	);
	const drainedEnd = agentSessionEventList.findIndex(
		(event) => event.type === "message_end" && event.message.role === "user" && textOf(event.message) === "event question two",
	);
	check(
		"the queue reports the message while nothing is written yet",
		queuedUpdate >= 0 && written > queuedUpdate && queuedUpdate < drainedStart,
		`queue=${queuedUpdate} write=${written} start=${drainedStart}`,
	);
	check(
		"the write is the drain itself, ahead of the echo it precedes",
		written < drainedStart && drainedEnd === drainedStart + 1,
		`start=${drainedStart} write=${written} end=${drainedEnd}`,
	);
	check("and the queue returns to empty once drained", agentSessionEventList.some((event) => event.type === "queue_update" && event.queued.length === 0), trace);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * 压缩夹具：问题短（检查点的用户原话份额装得下两问）、回答长（被摘要段确实缩小上下文，闸门才放行）。
 *
 * 窗口取 39_500 → 触发线 6_500：第三问的请求（约 6.1k 消息 + 一千 token 的 prompt/工具/项目指示）
 * 越线，第二问的（约 3.2k + 一千）在线下。消息量必须留出余量，因为「消息本身仍在线下」也是断言。
 */
function compactionFixture(): { questions: string[]; answers: string[]; summary: string } {
	return {
		questions: ["one", "two", "three"].map(
			(nth) => `question ${nth} with enough words to estimate tokens ${"x".repeat(750)}`,
		),
		answers: ["one", "two"].map(
			(nth) => `answer ${nth} with enough words to estimate tokens ${"y".repeat(11_000)}`,
		),
		summary: "SUMMARY: the user asked two questions and both were answered.",
	};
}

/**
 * 把一段已结束的「读技能 + 读文件」工具轮写进账本（ADR-0100 的夹具）。
 *
 * 检查点的选取只扫账本视图（decisions §4），所以不必真的跑工具：一条带两个 `read` 调用的 assistant
 * 消息加两条结果，就足以让 `<loaded-skills>` / `<recent-reads>` 两块都出现。
 */
function seedCompactionHistory(agent: Agent, body: { skill: string; file: string }): void {
	const session = bagOf(agent);
	const at = Date.now();
	sessionManager.appendMessage(session, {
		role: "assistant",
		content: [
			{ type: "toolCall", id: `call-skill-${at}`, name: "read", arguments: { path: "skills/deploy/SKILL.md" } },
			{ type: "toolCall", id: `call-file-${at}`, name: "read", arguments: { path: "src/a.ts" } },
		],
		api: "t",
		model: "fake",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: at,
	});
	sessionManager.appendMessage(session, {
		role: "toolResult",
		toolCallId: `call-skill-${at}`,
		toolName: "read",
		content: [{ type: "text", text: body.skill }],
		isError: false,
		timestamp: at + 1,
	});
	sessionManager.appendMessage(session, {
		role: "toolResult",
		toolCallId: `call-file-${at}`,
		toolName: "read",
		content: [{ type: "text", text: body.file }],
		isError: false,
		timestamp: at + 2,
	});
}

/**
 * 压缩用检查点替换历史，并宣告它。
 *
 * 摘要是一次额外的 provider 调用，所以剧本按请求发生的顺序排回答：答、答、摘要、然后是被触发了压缩
 * 的那一问的回答。ADR-0100 之后检查点正文是「模型摘要 + 各块」：用户原话逐字来自账本、技能与文件正文来自
 * 账本里的工具结果；项目指示仍打头、且不进账本；事件里的 summary 与模型看到的是同一份。
 */
async function exerciseCompactionEvent(): Promise<void> {
	process.stdout.write("compaction event\n");
	const base = fake.fakeState.callCount;
	const { questions, answers, summary } = compactionFixture();
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [
		fakeAssistantMessage(answers[0]!),
		fakeAssistantMessage(answers[1]!),
		fakeAssistantMessage(summary),
		fakeAssistantMessage("answer three"),
	]);
	// 项目指示不变式（ADR-0096）：这条 user 消息每请求前置、压缩够不着它，也永远不进账本。
	const cwd = join(root, "compaction-project");
	await mkdir(cwd, { recursive: true });
	const projectInstructionText = "When you deploy, run scripts/deploy.ts twice and never touch theme.css.";
	await writeFile(join(cwd, "AGENTS.md"), projectInstructionText, "utf8");
	// 触发线是 `窗口 − 33k`，而它量的是**整个请求**（ADR-0051）：消息之外还有 prompt、工具声明与
	// 项目指示，这份夹具里约一千 token。所以窗口取在「33k + 6.5k」——第二问的请求（约 3.2k 消息 +
	// 一千）在线下，第三问的（约 6.1k + 一千）在上，而**消息本身**仍在线下：这一问之外没有别的东西
	// 变过，所以这次压缩确实是被整份请求推过去的。
	const agent = await openSession({}, { models: windowedRows(39_500) }, undefined, cwd);

	const announced: Extract<AgentSessionEvent, { type: "compaction" }>[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "compaction") announced.push(event);
	});

	// 第三个问题在请求准备之前就写进了账本（ADR-0093），所以摘要请求是「这一轮本来要发的那只
	// 请求 + 末尾一条指令」；这一份账本快照是那只请求的对话部分，用来把末尾那一条单挑出来。
	const beforeThirdQuestion: Message[] = [];
	const skillBody = "# deploy\n先读 scripts/deploy.ts，再跑两遍。";
	const fileBody = 'export const deployScript = "scripts/deploy.ts";';
	for (const [index, text] of questions.entries()) {
		if (index === 2) {
			// ADR-0100 的夹具：一段已结束的「读技能 + 读文件」工具轮直接写进账本——四块才有来源
			// （选取只扫账本视图，decisions §4）。
			seedCompactionHistory(agent, { skill: skillBody, file: fileBody });
			beforeThirdQuestion.push(...allMessages(agent).map((message) => structuredClone(message)));
		}
		const run = await within("a run", 10_000, agent.prompt(sidOf(agent), text));
		check(`"${text.slice(0, 12)}..." completes`, run.ok);
	}
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("exactly one compaction was announced", announced.length === 1, JSON.stringify(announced.length));
	const event = announced[0];
	const checkpointBody = event?.summary ?? "";
	check(
		"carrying the checkpoint body the model saw",
		checkpointBody.includes("<compaction-summary>") &&
			checkpointBody.includes(summary) &&
			checkpointBody.includes("<user-messages>") &&
			checkpointBody.includes("<loaded-skills>") &&
			checkpointBody.includes("<recent-reads>"),
		JSON.stringify(checkpointBody.slice(0, 300)),
	);
	check(
		"the checkpoint quotes the loaded skill and the recently read file",
		checkpointBody.includes('<skill name="deploy" path="skills/deploy/SKILL.md">') &&
			checkpointBody.includes(skillBody) &&
			checkpointBody.includes('<file path="src/a.ts">') &&
			checkpointBody.includes(fileBody),
		JSON.stringify(checkpointBody),
	);
	// 用户原话逐字来自账本：检查点里的每一条都能在账本里逐字找到，两问都在，进行中的那一问不在。
	const quotedUserMessages = [
		...(
			/<user-messages>([\s\S]*?)<\/user-messages>/.exec(checkpointBody)?.[1] ?? ""
		).matchAll(/<user-message>\n([\s\S]*?)\n<\/user-message>/g),
	].map((match) => match[1] ?? "");
	const ledgerUserTexts = allMessages(agent)
		.filter((message) => message.role === "user")
		.map((message) => textOf(message));
	check(
		"every quoted user message is a ledger message verbatim",
		quotedUserMessages.length > 0 &&
			quotedUserMessages.every((text) => text === BIRTH_TEXT || ledgerUserTexts.includes(text)),
		JSON.stringify(quotedUserMessages.map((text) => text.slice(0, 24))),
	);
	check(
		"including both questions, and not the request in progress",
		quotedUserMessages.includes(questions[0]!) &&
			quotedUserMessages.includes(questions[1]!) &&
			!quotedUserMessages.includes(questions[2]!),
		JSON.stringify(quotedUserMessages.map((text) => text.slice(0, 24))),
	);
	// 对话本身还在触发线下：越线的是整份请求——system prompt（ADR-0108 起它在窗口里）、工具声明与项目
	// 指示也跟着进来了（ADR-0051）。所以先把 system 消息从窗口估算里去掉，剩下的对话仍在线下。
	check(
		"the conversation alone was still under the trigger",
		estimateTokens(beforeThirdQuestion.filter((message) => message.role !== "system")) <
			compactionThresholdFor(39_500),
		String(estimateTokens(beforeThirdQuestion.filter((message) => message.role !== "system"))),
	);
	check(
		"while the window including the prompt crossed it",
		(event?.tokensBefore ?? 0) >= compactionThresholdFor(39_500),
		String(event?.tokensBefore),
	);
	// 第三问在请求准备之前就写进了账本，所以切口落在它的 turn start，被摘要代表的是那些已结束的轮次
	// ——再加上 `openSession` 给会话的出生消息（ADR-0021）与预置的那一轮工具调用。
	check("with the messages it stands for", event?.summarized === 8, JSON.stringify(event?.summarized));	check("and a live estimate of what is still in context", (event?.contextTokens ?? 0) > 0, JSON.stringify(event?.contextTokens));
	check("four provider calls were made: three answers and one summary", fake.fakeState.callCount - base === 4, String(fake.fakeState.callCount - base));
	// The summary is a request like any other, so it authenticates like one: the key rides on the model
	// the summary is made with, which is what makes compaction work on a session whose row has a key and
	// whose key the loop is not there to copy in — this call never travels through the loop.
	check("and the summary carried the row's key", sentRequestList[2]?.apiKey === ROW.apiKey, String(sentRequestList[2]?.apiKey));

	// 压缩不再另起一只请求（ADR-0100）：摘要请求就是这一轮本来要发的那只请求，只在末尾追加一条
	// 指令。上一条普通请求共享同一份 system、工具声明与账本前缀，是这条前缀的独立参照。
	const previousRequest = sentRequestList[1];
	const summaryRequest = sentRequestList[2];
	const summaryMessageList: readonly Message[] = summaryRequest?.messages ?? [];
	check(
		"the summary request opens with the previous request's messages",
		JSON.stringify(summaryMessageList.slice(0, previousRequest?.messages.length ?? 0)) ===
			JSON.stringify(previousRequest?.messages ?? []),
		JSON.stringify(summaryMessageList.map((message) => textOf(message as Message))),
	);
	check(
		"and carries the same system text, tool entries and cache retention",
		summaryRequest?.prompt === previousRequest?.prompt &&
			summaryRequest?.toolEntries === previousRequest?.toolEntries &&
			summaryRequest?.cacheRetention === undefined &&
			previousRequest?.cacheRetention === undefined,
		JSON.stringify([summaryRequest?.prompt, summaryRequest?.toolEntries, summaryRequest?.cacheRetention]),
	);
	// 骨架现在是 system + 项目指示两条（ADR-0096），前缀之后的对话从第 3 条开始。
	const headerLength = 2;
	check(
		"so it is this round's request plus exactly one trailing instruction",
		JSON.stringify(summaryMessageList.slice(headerLength, -1).map((message) => textOf(message as Message))) ===
			JSON.stringify([BIRTH_TEXT, ...beforeThirdQuestion.map((message) => textOf(message)), questions[2]]),
		JSON.stringify(summaryMessageList.map((message) => message.role)),
	);
	check(
		"whose text is the shipped summary instruction",
		summaryMessageList.length > 0 && textOf(summaryMessageList[summaryMessageList.length - 1] as Message) === SUMMARIZATION_PROMPT,
	);

	// 项目指示不变式（ADR-0096）：压缩前、压缩请求、压缩之后的那一轮请求都以同一条项目指示 user
	// 消息打头；文本逐字不变，且它不在账本里。
	const instructionOf = (request: SentRequest | undefined): Message | undefined =>
		(request?.messages ?? []).find((message) => message.role === "user" && textOf(message).includes("<system-reminder>")) as Message | undefined;
	const beforeInstruction = instructionOf(previousRequest);
	const duringInstruction = instructionOf(summaryRequest);
	const afterInstruction = instructionOf(sentRequestList[3]);
	check(
		"every request still opens with the project instructions",
		beforeInstruction !== undefined && duringInstruction !== undefined && afterInstruction !== undefined,
		JSON.stringify([beforeInstruction !== undefined, duringInstruction !== undefined, afterInstruction !== undefined]),
	);
	check(
		"with the same text before and after compaction",
		JSON.stringify(duringInstruction) === JSON.stringify(beforeInstruction) &&
			JSON.stringify(afterInstruction) === JSON.stringify(beforeInstruction) &&
			textOf(duringInstruction as Message).includes(projectInstructionText),
		JSON.stringify(duringInstruction),
	);
	check(
		"and it is the first user message of each request",
		JSON.stringify((summaryRequest?.messages ?? []).find((message) => message.role === "user")) === JSON.stringify(beforeInstruction) &&
			JSON.stringify((sentRequestList[3]?.messages ?? []).find((message) => message.role === "user")) === JSON.stringify(beforeInstruction),
		JSON.stringify((summaryRequest?.messages ?? []).map((message) => message.role)),
	);
	check(
		"while the ledger never carries it",
		allMessages(agent).every((message) => !textOf(message).includes("<system-reminder>")),
		JSON.stringify(allMessages(agent).map((message) => textOf(message).slice(0, 24))),
	);

	// 第三问的 provider 请求就是压缩显形的地方：用户原话逐字回到检查点里，被替换掉的答案不在了。
	const last = sentRequestList[3];
	check(
		"the next request carries the user's own words again",
		(last?.texts ?? []).some((text) => text.includes(questions[0]!)) &&
			(last?.texts ?? []).some((text) => text.includes(questions[1]!)),
		JSON.stringify((last?.texts ?? []).map((text) => text.slice(0, 24))),
	);
	check(
		"and no longer carries the answers it replaced",
		(last?.texts ?? []).every((text) => !text.includes(answers[0]!) && !text.includes(answers[1]!)),
		JSON.stringify((last?.texts ?? []).map((text) => text.slice(0, 24))),
	);
	check(
		"the prompt it was asked still is",
		(last?.texts ?? []).some((text) => text === questions[2]),
		JSON.stringify((last?.texts ?? []).map((text) => text.slice(0, 24))),
	);

	// The file is the record of everything: the summarized messages are still entries, and the
	// compaction is one entry of its own naming where the model picks up again.
	const entryTypes = entriesOf(agent).map((entry) => entry.type);
	check("the session still holds every message", allMessages(agent).length === 9, JSON.stringify(allMessages(agent).length));
	check("and one compaction entry", entryTypes.filter((type) => type === "compaction").length === 1, JSON.stringify(entryTypes));
	const kept = entriesOf(agent).find((entry) => entry.type === "message" && entry.message !== undefined && textOf(entry.message) === questions[2]);
	check("whose first kept entry is the surviving turn", event?.firstKeptEntryId === kept?.id, `${event?.firstKeptEntryId} vs ${kept?.id}`);

	await internalsOf(agent).close(sidOf(agent));
}

/**
/**
 * 压缩期间排队中的 steer / followUp 不丢（03 之前的既有行为，ADR-0100 加断言钉住）。
 *
 * 摘要调用是一次真实的 provider 调用，所以它也是「运行中」的一个窗口：压缩正在飞时排队的消息，
 * 压缩完成后照常注入、照常落账一次。第三次 provider 调用就是摘要（前两次是前两问的回答）。
 */
async function exerciseCompactionQueue(): Promise<void> {
	process.stdout.write("queue across compaction\n");
	const { questions, answers } = compactionFixture();
	for (const behavior of ["steer", "followUp"] as const) {
		fake.setResponses([
			fakeAssistantMessage(answers[0]!),
			fakeAssistantMessage(answers[1]!),
			fakeAssistantMessage("compact summary"),
			fakeAssistantMessage("answer three"),
			fakeAssistantMessage("answer queued"),
		]);
		const { modelPort, gate } = gatedTransport(3);
		const agent = await openSession({}, { modelPort, models: windowedRows(39_500) });
		const base = fake.fakeState.callCount;
		const announced: Extract<AgentSessionEvent, { type: "compaction" }>[] = [];
		onSessionEvent(agent, (event) => {
			if (event.type === "compaction") announced.push(event);
		});
		// `gate.held` 是累计值（释放后不回落），所以每一问都要等自己那一次调用到达，而不能用
		// `whenStreaming` 的「至少一次」判据。
		const waitForHeldCall = async (count: number): Promise<void> => {
			await until(() => gate.held >= count, 10_000);
			check(`provider call ${count} is held open`, gate.held === count, String(gate.held));
		};

		const first = agent.prompt(sidOf(agent), questions[0]!);
		await waitForHeldCall(1);
		gate.release();
		await within("the first run", 10_000, first);

		const second = agent.prompt(sidOf(agent), questions[1]!);
		await waitForHeldCall(2);
		gate.release();
		await within("the second run", 10_000, second);

		const third = agent.prompt(sidOf(agent), questions[2]!);
		// 第三次调用被闸门拦住的那一刻，压缩正在飞。
		await waitForHeldCall(3);
		await agent.prompt(sidOf(agent), "queued while compacting", { behavior });
		check(
			`${behavior} is accepted while the summary is in flight`,
			agent.snapshot(sidOf(agent)).queued.length === (behavior === "followUp" ? 1 : 0),
			String(agent.snapshot(sidOf(agent)).queued.length),
		);
		gate.release();
		await within("the third run", 10_000, third);
		await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

		check("one compaction was announced", announced.length === 1, JSON.stringify(announced.length));
		check(
			"and its checkpoint still carries the first questions",
			(announced[0]?.summary ?? "").includes(questions[0]!) && (announced[0]?.summary ?? "").includes(questions[1]!),
			JSON.stringify(announced[0]?.summary).slice(0, 160),
		);
		check(
			`${behavior} is written exactly once after compaction`,
			entryIdsFor(agent, "queued while compacting").length === 1,
			JSON.stringify(entryIdsFor(agent, "queued while compacting")),
		);
		const order = orderOf(agent);
		check(
			`${behavior} is filed behind the answer compaction kept`,
			JSON.stringify(order.slice(-2)) === JSON.stringify(["user:queued while compacting", "assistant:answer queued"]),
			JSON.stringify(order.slice(-4)),
		);
		check("and all five scripted calls were used", fake.fakeState.callCount - base === 5, String(fake.fakeState.callCount - base));

		await internalsOf(agent).close(sidOf(agent));
	}
}

/**
 * ADR-0099：触发线可以由 provider 报的 usage 推过去，哪怕对话本身还很小。
 *
 * 第一问的回答自报 96k input——窗口 128k、触发线 95k——第二问的请求只剩这一条路会压：
 * `tokensBefore` 是消息自己的估算，仍在千位以下。
 */
async function exerciseMeasuredTrigger(): Promise<void> {
	process.stdout.write("measured trigger\n");
	const base = fake.fakeState.callCount;
	const summary = "SUMMARY: folded before the window filled.";
	// 剧本在请求到达时才落戳：预构建的回答带着构建那一刻的时间，比会话的出生消息还早，会被
	// 「锚之前有更新的消息」那条规则当成压缩前的旧读数。
	fake.setResponses([
		() =>
			fakeAssistantMessage(`answer one ${"y".repeat(2_400)}`, {
				usage: {
					input: 96_000,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 96_010,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			}),
		() => fakeAssistantMessage(summary),
		() => fakeAssistantMessage("answer two"),
	]);
	const agent = await openSession({}, { models: windowedRows(128_000) });
	const announced: Extract<AgentSessionEvent, { type: "compaction" }>[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "compaction") announced.push(event);
	});

	for (const text of ["question one", "question two"]) {
		const run = await within("a run", 10_000, agent.prompt(sidOf(agent), text));
		check(`"${text}" completes`, run.ok);
	}
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("the measured anchor alone tripped the trigger", announced.length === 1, JSON.stringify(announced.length));
	check(
		"while the messages' own estimate stayed far below it",
		(announced[0]?.tokensBefore ?? Number.POSITIVE_INFINITY) < 1_000,
		String(announced[0]?.tokensBefore),
	);
	check("three provider calls were made: two answers and one summary", fake.fakeState.callCount - base === 3, String(fake.fakeState.callCount - base));

	await internalsOf(agent).close(sidOf(agent));
}

/** `applyConfig` says what moved and nothing else: unchanged fields stay out of the event. */
async function exerciseConfigChanged(): Promise<void> {
	process.stdout.write("config changed\n");
	// A second row gives the source a second model, so a model change is observable at all. Both are
	// answered by the same scripted transport: nothing here sends a request.
	const twoModelConfigList: ModelConfig[] = [ROW, { ...ROW, name: "faux2" }];
	// The in-force model is the fallback answer (the first row), so moving to the second row is a
	// change the composer's event can name.
	const agent = await openSession({ modes: [{ name: "reader", tools: ["read"], approval: { bash: true } }] }, { models: twoModelConfigList });

	const seen: Extract<AgentSessionEvent, { type: "config_changed" }>[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "config_changed") seen.push(event);
	});

	agent.applyConfig(sidOf(agent), { mode: "reader" });
	check("one config_changed for the mode", seen.length === 1, JSON.stringify(seen));
	check(
		"carrying the new seat alone",
		JSON.stringify(seen[0]) === JSON.stringify({ type: "config_changed", mode: "reader" }),
		JSON.stringify(seen[0]),
	);

	agent.applyConfig(sidOf(agent), { mode: "reader" });
	check("re-applying the same mode says nothing", seen.length === 1, JSON.stringify(seen));
	agent.applyConfig(sidOf(agent), {});
	check("an empty patch says nothing", seen.length === 1, JSON.stringify(seen));

	agent.applyConfig(sidOf(agent), { mode: null });
	check(
		"returning to the default carries the explicit null",
		seen.length === 2 && JSON.stringify(seen[1]) === JSON.stringify({ type: "config_changed", mode: null }),
		JSON.stringify(seen[1]),
	);

	// The composer's choice, which is not a config patch: it moves the session and nothing else.
	internalsOf(agent).applyModelSelection(sidOf(agent), { model: "faux2" });
	check(
		"a model change carries the model alone",
		seen.length === 3 && JSON.stringify(seen[2]) === JSON.stringify({ type: "config_changed", model: "faux2" }),
		JSON.stringify(seen[2]),
	);
	internalsOf(agent).applyModelSelection(sidOf(agent), { model: "faux2" });
	check("re-selecting the current model says nothing", seen.length === 3, JSON.stringify(seen));

	internalsOf(agent).applyModelSelection(sidOf(agent), { thinkingLevel: "off" });
	check("so re-applying it says nothing", seen.length === 3, JSON.stringify(seen));

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * The write boundary's backstop bounds a result nothing else bounded: it is archived whole under the
 * working directory and the ledger keeps the head-and-tail view that names the file.
 *
 * The tool is registered by this test because every built-in bounds its own output; a tool that forgets
 * is exactly what the backstop at the write is for.
 */
async function exerciseOutputBackstop(): Promise<void> {
	process.stdout.write("output backstop\n");
	const huge = `HEAD-${"A".repeat(MAX_TOOL_RESULT_BYTES)}-TAIL-MARKER`;
	// home 递临时目录：openSession 经这张表预种工具簇，不得落在机器的 tools.json 上。
	const unboundedHome = join(root, "agent-home-unbounded");
	const toolManager = createToolManager({ agentRepository: new AgentFileStore({ home: unboundedHome, storeDir: join(unboundedHome, "sessions") }) });
	toolManager.register({
		name: "unbounded",
		label: "unbounded",
		description: "Returns more than the session's budget; registered by the smoke test.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: huge }], details: undefined }),
	});

	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [
		fakeAssistantMessage(fakeToolCall("unbounded", {})),
		fakeAssistantMessage("clipped"),
		fakeAssistantMessage("again"),
	]);
	const agent = await openSession({}, {}, toolManager);

	await within("the run", 10_000, agent.prompt(sidOf(agent), "run the unbounded tool"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const shown = (sentRequestList[1]?.texts ?? []).find((text) => text.includes("HEAD-")) ?? "";
	check("so the request the model received is inside the budget", Buffer.byteLength(shown) <= MAX_TOOL_RESULT_BYTES, `${Buffer.byteLength(shown)} bytes`);
	check("with a notice that it was clipped", shown.includes("characters omitted"), shown.slice(0, 80));
	check("and it is shorter than what the tool returned", shown.length < huge.length, `${shown.length} of ${huge.length}`);
	check(
		"the ledger keeps the bounded version, not the tool's whole output",
		toolResultTexts(agent).some((text) => text.includes("characters omitted")) &&
			toolResultTexts(agent).every((text) => text.length < huge.length),
		JSON.stringify(toolResultTexts(agent).map((text) => text.length)),
	);
	check(
		"the stored result is not an error",
		allMessages(agent).every((message) => (message as { isError?: boolean }).isError !== true),
		JSON.stringify(allMessages(agent).map((message) => message.role)),
	);

	// The archive is the full text, under the working directory the session ran in.
	const archiveDir = join(root, ".my-agent", "tool-results", sidOf(agent));
	const archived = (await readdir(archiveDir)).find((name) => name.endsWith(".txt"));
	check("the full output was archived", archived !== undefined, archiveDir);
	const archivedText = archived === undefined ? "" : await readFile(join(archiveDir, archived), "utf8");
	check(
		"and the archive holds the tool's whole output",
		archivedText.length === huge.length && archivedText.includes("-TAIL-MARKER"),
		`${archivedText.length} of ${huge.length}`,
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * The prompt is rebuilt every request, so an approval change reaches the model on the next one.
 *
 * Asserted from the request the provider received: the leading system message is the only place the
 * prompt exists, because the loop holds no prompt of its own and the store holds no prompt.
 */
async function exerciseApprovalPrompt(): Promise<void> {
	process.stdout.write("approval prompt\n");
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [fakeAssistantMessage("first answer"), fakeAssistantMessage("second answer")]);
	const agent = await openSession();

	await within("the first run", 10_000, agent.prompt(sidOf(agent), "what needs approval"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));
	check("no tool asks for approval yet", approvalTools(sentRequestList[0]?.prompt ?? "") === "", JSON.stringify(approvalTools(sentRequestList[0]?.prompt ?? "")));

	agent.applySettings({ approval: { bash: true } });
	await within("the second run", 10_000, agent.prompt(sidOf(agent), "and now"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check(
		"the next request's leading system message names bash",
		approvalTools(sentRequestList[1]?.prompt ?? "") === "bash",
		JSON.stringify(approvalTools(sentRequestList[1]?.prompt ?? "")),
	);
	check("and that message still leads the request", sentRequestList[1]?.roles[0] === "system", JSON.stringify(sentRequestList[1]?.roles));
	check(
		"carrying the tool declarations as well",
		JSON.stringify(sentRequestList[1]?.tools) === JSON.stringify(["read", "write", "edit", "glob", "grep", "bash"]),
		JSON.stringify(sentRequestList[1]?.tools),
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * The approval gate suspends the run, and the answer starts the run that closes the call.
 *
 * Under the end-restart semantics (ADR-0005 §5) the gate does not park the run in memory and does
	 * not write a result: the run ends with the call dangling in the session — that dangling call is
 * what the banner is derived from — and the answer arrives over REST to start the recovery run,
 * whose first act is to pair the answer with the call and continue. A denial closes the call with
 * the sentence a pressed deny writes; a grant re-runs the call through the gate and the tool itself.
 */
async function exerciseApprovalDenial(): Promise<void> {
	process.stdout.write("approval denial reason\n");

	// The gate suspends the run instead of parking it: no memory wait, and the call dangles with no
	// result at all — that absence is the question the window answers.
	const gated = await openSession({ approval: { read: true } });
	fake.setResponses([fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })), fakeAssistantMessage("done")]);
	const ended = await within("the run to the gate", 10_000, gated.prompt(sidOf(gated), "read the notes"));
	check("the run ended at the gate rather than parking", ended.ok);
	check("and the waiting call is derived from the ledger", gated.snapshot(sidOf(gated)).pendingApprovals.length > 0);
	check("the snapshot names exactly the call the gate stopped on", gated.snapshot(sidOf(gated)).pendingApprovals.length === 1, JSON.stringify(gated.snapshot(sidOf(gated)).pendingApprovals));
	await within("settle()", 10_000, internalsOf(gated).settle(sidOf(gated)));

	const gatedResults = toolResultTexts(gated);
	check(
		"the suspended call has no result in the session",
		gatedResults.every((text) => !text.includes("needs approval") && !text.includes("denied permission")),
		JSON.stringify(gatedResults),
	);
	// The suspend ends the run without another request: the model is not shown the gate and cannot
	// re-issue the call into it.
	check("the run never reached the scripted answer", !messagesOf(gated.snapshot(sidOf(gated))).some((message) => message.role === "assistant" && textOf(message) === "done"));

	// Denied: the answer starts the recovery run, the pass pairs it with the dangling call, and the
	// model is shown the denial and carries on.
	const callId = gated.snapshot(sidOf(gated)).pendingApprovals[0]?.toolCallId ?? "";
	check("the suspended call is the one the predicate answers", gated.hasPendingApproval(sidOf(gated), callId), callId);
	await within("the deny's recovery run", 10_000, gated.respondApproval(sidOf(gated), callId, false));
	await within("settle() after the deny", 10_000, internalsOf(gated).settle(sidOf(gated)));

	const deniedResults = toolResultTexts(gated);
	check(
		"the recovery pass closed the call with the deny's own sentence",
		deniedResults.some((text) => text.includes("The user denied permission to run read.")),
		JSON.stringify(deniedResults),
	);
	check("the answered call is no longer waiting", !gated.hasPendingApproval(sidOf(gated), callId));
	check("and the model answered the denial", messagesOf(gated.snapshot(sidOf(gated))).some((message) => message.role === "assistant" && textOf(message) === "done"));

	await internalsOf(gated).close(sidOf(gated));

	// Granted: the recovery run re-runs the call through the gate and the tool itself — the gate
	// lets it through because the grant recorded the session's own approval choice.
	const granted = await openSession({ approval: { read: true } });
	fake.setResponses([fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })), fakeAssistantMessage("done")]);
	await within("the grant's run to the gate", 10_000, granted.prompt(sidOf(granted), "read the notes"));
	check("the grant starts from a tool the map gates", approvalsOf(granted, sidOf(granted)).read === true);
	const grantedId = granted.snapshot(sidOf(granted)).pendingApprovals[0]?.toolCallId ?? "";
	await within("the grant's recovery run", 10_000, granted.respondApproval(sidOf(granted), grantedId, true));
	await within("settle() after the grant", 10_000, internalsOf(granted).settle(sidOf(granted)));

	check("a grant is one-shot: the effective map still follows the baseline", approvalsOf(granted, sidOf(granted)).read === true);
	check("the granted call ran and its result is in the session", toolResultTexts(granted).some((text) => text.includes("notes.txt")), JSON.stringify(toolResultTexts(granted)));
	check("the answered call is no longer waiting", !granted.hasPendingApproval(sidOf(granted), grantedId));
	check("and the model carried on after the granted call", messagesOf(granted.snapshot(sidOf(granted))).some((message) => message.role === "assistant" && textOf(message) === "done"));

	await internalsOf(granted).close(sidOf(granted));
}

/**
 * Every tool change is resent with the request, never declared as a later system message.
 *
 * The leading system message is rebuilt from the live active set before each request, so a tool
 * switched off between two requests is absent from the second one's tool list and no extra system
 * message is appended to carry the change.
 */
async function exerciseToolChangeResend(): Promise<void> {
	process.stdout.write("tool change resend\n");
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [fakeAssistantMessage("first answer"), fakeAssistantMessage("second answer")]);
	const narrowed = ["read", "edit", "glob", "grep", "bash"];
	const agent = await openSession({ modes: [{ name: "narrow", tools: narrowed, approval: NO_GATES }] });

	await within("the first run", 10_000, agent.prompt(sidOf(agent), "which tools do you have"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const dropped = "bash";
	agent.applyConfig(sidOf(agent), { mode: "narrow" });
	await within("the second run", 10_000, agent.prompt(sidOf(agent), "and now"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("the first request declared the tool", sentRequestList[0]?.tools.includes(dropped) === true, JSON.stringify(sentRequestList[0]?.tools));
	check(
		"the change was resent as the complete list on the next request",
		JSON.stringify(sentRequestList[1]?.tools) === JSON.stringify(narrowed),
		JSON.stringify(sentRequestList[1]?.tools),
	);
	check(
		"the request still opens with one system message",
		sentRequestList[1]?.roles.filter((role) => role === "system").length === 1,
		JSON.stringify(sentRequestList[1]?.roles),
	);
	check(
		"and no system message was recorded for the change",
		messagesOf(agent.snapshot(sidOf(agent))).every((message) => message.role !== "system"),
		JSON.stringify(messagesOf(agent.snapshot(sidOf(agent))).map((message) => message.role)),
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * The table on its own: one `Map` of instances, and the rule that keeps its contents from the choice —
 * which arrives as data with every read, derived from the ledger by the session, never held here.
 *
 * `executionMode` is checked here because it is the reason the table holds no such choice: it is a
 * field on each instance, so narrowing the active set cannot change how a tool runs. What the table
 * does hold is the instances themselves, so `get(name)` answers the same object every time — and the
 * request declares that same object, which is the identity half of ADR-0011. The array is still
 * rebuilt per request; only the elements are invariant.
 */
async function exerciseToolManager(): Promise<void> {
	process.stdout.write("tool manager\n");
	// home 递临时目录：这张表也会被递给 openSession 预种工具簇，不得落在机器的 tools.json 上。
	const tableHome = join(root, "agent-home-table");
	const toolManager = createToolManager({ agentRepository: new AgentFileStore({ home: tableHome, storeDir: join(tableHome, "sessions") }) });
	const builtIns = ["read", "write", "edit", "glob", "grep", "bash"];

	check("getToolNameList() holds the six built-ins in registration order", JSON.stringify(toolManager.getToolNameList()) === JSON.stringify(builtIns), JSON.stringify(toolManager.getToolNameList()));
	check("get() returns the named tool", toolManager.get("bash")?.name === "bash");
	check("get() returns undefined for a name nobody knows", toolManager.get("nope") === undefined);
	check("executionMode is a field on the instance", toolManager.get("bash")?.executionMode === "sequential", String(toolManager.get("bash")?.executionMode));
	check("get() answers the same instance every time", toolManager.get("bash") === toolManager.get("bash"));
	check("while getToolNameList() keeps every tool", toolManager.getToolNameList().length === 6, String(toolManager.getToolNameList().length));
	check("and a name this build does not know is dropped by the read, not thrown at", JSON.stringify(narrowToKnown(["read", "nope"], toolManager.getToolNameList())) === JSON.stringify(["read"]), JSON.stringify(narrowToKnown(["read", "nope"], toolManager.getToolNameList())));

	const noop: Tool<any> = {
		name: "noop",
		label: "noop",
		description: "Does nothing; registered by the smoke test.",
		parameters: { type: "object", properties: {} },
		execute: async () => ({ content: [{ type: "text", text: "noop" }], details: undefined }),
	};
	toolManager.register(noop);
	check("register() adds the tool to the table", toolManager.get("noop") === noop && toolManager.getToolNameList().includes("noop"), JSON.stringify(toolManager.getToolNameList()));
	let duplicate = "";
	try {
		toolManager.register(noop);
	} catch (error) {
		duplicate = error instanceof Error ? error.message : String(error);
	}
	check("and a second registration of one name is refused", duplicate === "Tool already registered: noop", duplicate);
	let collision = "";
	try {
		toolManager.register({ ...noop, name: "read" });
	} catch (error) {
		collision = error instanceof Error ? error.message : String(error);
	}
	check("and so is one that would overwrite a built-in", collision === "Tool already registered: read", collision);

	// 执行仍然落在工具表自己的实例上（ADR-0011）：请求只携带声明半（ADR-0108），`ToolManager` 按名字
	// 回表解析实例。每请求新建的声明数组能证明的是「除了名字以外什么都不共享」；实例本身在
	// `execute` 里记下 `this`。
	const ran: Tool<any>[] = [];
	const probe: Tool<any> = {
		name: "probe",
		label: "probe",
		description: "Records the instance the engine ran; registered by the smoke test.",
		parameters: { type: "object", properties: {} },
		async execute() {
			ran.push(this);
			return { content: [{ type: "text", text: "probed" }], details: undefined };
		},
	};
	toolManager.register(probe);

	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [
		fakeAssistantMessage(fakeToolCall("probe", {})),
		fakeAssistantMessage("first done"),
		fakeAssistantMessage(fakeToolCall("probe", {})),
		fakeAssistantMessage("second done"),
	]);
	const agent = await openSession({ modes: [{ name: "probe-only", tools: ["read", "probe"], approval: NO_GATES }] }, {}, toolManager);
	await within("the run", 10_000, agent.prompt(sidOf(agent), "probe once"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));
	// A narrowing between the two requests: `read` and `probe` stay, `noop` and the rest go.
	agent.applyConfig(sidOf(agent), { mode: "probe-only" });
	await within("the run", 10_000, agent.prompt(sidOf(agent), "probe once more"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("the request ran the table's own instance", ran[0] === toolManager.get("probe"));
	check("and the next request ran that same one", ran[0] === ran[1]);
	check("while the request's tool list itself is new per request", sentRequestList[0]?.definitions !== sentRequestList[1]?.definitions);
	check(
		"the choice, not the table, decides what a request declares",
		JSON.stringify(sentRequestList[2]?.tools) === JSON.stringify(["read", "probe"]) && sentRequestList[2]?.tools.includes("noop") === false,
		JSON.stringify(sentRequestList[2]?.tools),
	);

	const otherSentRequestList: SentRequest[] = [];
	recordRequests(otherSentRequestList, [fakeAssistantMessage(fakeToolCall("probe", {})), fakeAssistantMessage("third done")]);
	const secondSession = await openSession({}, {}, toolManager);
	await within("the run", 10_000, secondSession.prompt(sidOf(secondSession), "probe from elsewhere"));
	await within("settle()", 10_000, internalsOf(secondSession).settle(sidOf(secondSession)));
	check("another session ran that same instance too", ran[2] === toolManager.get("probe"));

	await internalsOf(agent).close(sidOf(agent));
	await internalsOf(secondSession).close(sidOf(secondSession));
}

/**
 * A mode without a tool leaves it out of the resolved active set, the prompt, and the declarations
 * the model gets.
 *
 * The prompt is read back from the provider request rather than from the registry: a prompt that still
 * named `write` would advertise a tool the loop then refuses to run.
 */
async function exerciseActiveTools(): Promise<void> {
	process.stdout.write("active tools\n");
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [fakeAssistantMessage("first answer"), fakeAssistantMessage("second answer")]);
	const narrowed = ["read", "edit", "glob", "grep", "bash"];
	const agent = await openSession({ modes: [{ name: "narrow", tools: narrowed, approval: NO_GATES }] });

	const seats: (string | null)[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "config_changed" && event.mode !== undefined) seats.push(event.mode);
	});

	await within("the run", 10_000, agent.prompt(sidOf(agent), "what can you do"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));
	check("the registry reports the built-ins", JSON.stringify(agent.getToolNameList()) === JSON.stringify(["read", "write", "edit", "glob", "grep", "bash"]), JSON.stringify(agent.getToolNameList()));
	check("and the model was offered write", availableTools(sentRequestList[0]?.prompt ?? "").includes("write"), JSON.stringify(availableTools(sentRequestList[0]?.prompt ?? "")));
	check("which the request also declared", sentRequestList[0]?.tools.includes("write") === true, JSON.stringify(sentRequestList[0]?.tools));

	agent.applyConfig(sidOf(agent), { mode: "narrow" });
	check("snapshot.mode names the applied mode", agent.snapshot(sidOf(agent)).mode === "narrow", agent.snapshot(sidOf(agent)).mode);
	check("getToolNameList still reports every registered tool", agent.getToolNameList().length === 6, JSON.stringify(agent.getToolNameList()));
	check("the change is announced, so a client needs no new snapshot", JSON.stringify(seats) === JSON.stringify(["narrow"]), JSON.stringify(seats));

	await within("the run", 10_000, agent.prompt(sidOf(agent), "and now"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));
	check("the next prompt no longer offers write", availableTools(sentRequestList[1]?.prompt ?? "").includes("write") === false, JSON.stringify(availableTools(sentRequestList[1]?.prompt ?? "")));
	check("while keeping the other tools", availableTools(sentRequestList[1]?.prompt ?? "").includes("read") && availableTools(sentRequestList[1]?.prompt ?? "").includes("bash"), JSON.stringify(availableTools(sentRequestList[1]?.prompt ?? "")));
	check("and the request declares the narrower set", JSON.stringify(sentRequestList[1]?.tools) === JSON.stringify(narrowed), JSON.stringify(sentRequestList[1]?.tools));
	check("both asks are in the session", textsOf(agent).length === 2, JSON.stringify(textsOf(agent)));

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * A scripted call to a tool that is not active is a tool error, and the tool never runs.
 *
 * Deactivating a tool takes it out of the snapshot, the prompt, and the declarations the model gets
 * — that half is asserted by `exerciseActiveTools`, and the narrowing below is the other half of it:
 * a model that asks anyway names a tool this request no longer offers. The table still holds it
 * (ADR-0011), so "the name exists" and "this run may call it" are two answers, and the run's own
 * list is the one that refuses: the same name runs again, unchanged, once it is switched back on.
 */
async function exerciseDeactivatedToolCall(): Promise<void> {
	process.stdout.write("deactivated tool call\n");
	const agent = await openSession({ modes: [{ name: "no-write", tools: ["read", "edit", "glob", "grep", "bash"], approval: NO_GATES }] });
	agent.applyConfig(sidOf(agent), { mode: "no-write" });

	const ends: { toolName: string; isError: boolean; text: string }[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "tool_execution_end") {
			ends.push({ toolName: event.toolName, isError: event.isError, text: textOf({ content: event.result?.content } as Message) });
		}
	});

	recordRequests([], [fakeAssistantMessage(fakeToolCall("write", { path: "blocked.txt", content: "nope" })), fakeAssistantMessage("done")]);
	await within("the run", 10_000, agent.prompt(sidOf(agent), "write blocked.txt"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("the deactivated call ran and failed", ends.length === 1 && ends[0]?.toolName === "write" && ends[0]?.isError === true, JSON.stringify(ends));
	check("with a not-found error rather than a result", ends[0]?.text.includes("not found") === true, JSON.stringify(ends[0]?.text));
	check("the tool did not touch the directory", (await access(join(root, "blocked.txt")).then(() => true, () => false)) === false);
	check(
		"the session records it as an errored tool result",
		allMessages(agent).some((message) => (message as { role?: string; isError?: boolean }).role === "toolResult" && (message as { isError?: boolean }).isError === true),
		JSON.stringify(allMessages(agent).map((message) => message.role)),
	);
	check("the run carried on to an answer", messagesOf(agent.snapshot(sidOf(agent))).some((message) => message.role === "assistant" && textOf(message) === "done"));

	// The refusal is the list's, not the table's: the same call, the same table, the tool switched
	// back on — and it writes. A refusal that came from `get` finding nothing could not be undone
	// without a restart.
	agent.applyConfig(sidOf(agent), { mode: null });
	recordRequests([], [fakeAssistantMessage(fakeToolCall("write", { path: "allowed.txt", content: "yes" })), fakeAssistantMessage("written")]);
	await within("the run", 10_000, agent.prompt(sidOf(agent), "write allowed.txt"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));
	check("switched back on, the same call runs", ends[1]?.toolName === "write" && ends[1]?.isError === false, JSON.stringify(ends[1]));
	check("and reaches the directory", (await access(join(root, "allowed.txt")).then(() => true, () => false)) === true);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * A batch that mentions a deactivated tool is aborted whole.
 *
 * The mode is a property of the instance, and the declared face is what this run may call — so a
 * batch that mentions a tool this run may not call cannot be prepared. The abort is the batch's,
 * not the call's: both calls are closed with error results and neither runs, so the `read`
 * beside a switched-off `bash` never touches the directory either. The old scheduling assertion
 * ("all starts before any end") no longer holds — nothing executes — so this pins the outcome the
 * abort leaves instead: two results, both errors, and the model answering afterwards.
 */
	async function exerciseDeactivatedToolBatch(): Promise<void> {
	process.stdout.write("deactivated tool in a batch\n");
	await writeFile(join(root, "batch.txt"), "batch\n");
	const agent = await openSession({ modes: [{ name: "no-bash", tools: ["read", "glob", "grep", "edit"], approval: NO_GATES }] });
	agent.applyConfig(sidOf(agent), { mode: "no-bash" });

	recordRequests([], [
		fakeAssistantMessage([fakeToolCall("read", { path: "batch.txt" }), fakeToolCall("bash", { command: "echo hi" })]),
		fakeAssistantMessage("done"),
	]);
	await within("the run", 10_000, agent.prompt(sidOf(agent), "read the file and run echo"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const results = allMessages(agent).filter((message): message is ToolResultMessage => message.role === "toolResult");
	const readResult = results.find((message) => message.toolName === "read");
	const bashResult = results.find((message) => message.toolName === "bash");
	check(
		"both calls were closed, though neither ran",
		results.length === 2 && readResult?.isError === true && bashResult?.isError === true,
		JSON.stringify(results.map((message) => ({ toolName: message.toolName, isError: message.isError, text: textOf(message) }))),
	);
	check(
		"and the runnable read was settled as unexecuted because its sibling could not run",
		readResult !== undefined && textOf(readResult).includes("another call in the same batch"),
		readResult === undefined ? "no read result" : textOf(readResult),
	);
	check(
		"and the deactivated bash ended as a not-found error, not a run",
		bashResult !== undefined && textOf(bashResult).includes("not found"),
		bashResult === undefined ? "no bash result" : textOf(bashResult),
	);
	check(
		"and the run carried on to the model's answer",
		allMessages(agent).some((message) => message.role === "assistant" && textOf(message) === "done"),
		JSON.stringify(allMessages(agent).map((message) => `${message.role}:${textOf(message)}`)),
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * A clean parallel batch announces every start before the first end.
 *
 * This is the scheduling assertion the atomic-batch rewrite dropped when the batch it used to pin
 * became an abort: a batch that can run is announced whole first and then executed concurrently, so
 * a client can show every card before any of them resolves. Two `parallel` tools (`read`, `glob`)
 * keep it a legal batch — nothing is gated, nothing fails to prepare, nothing aborts.
 */
async function exerciseParallelBatchScheduling(): Promise<void> {
	process.stdout.write("parallel batch scheduling\n");
	await writeFile(join(root, "scheduled.txt"), "scheduled\n");
	const agent = await openSession();

	const eventTypes: string[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
			eventTypes.push(`${event.type}:${event.toolName}`);
		}
	});

	recordRequests([], [
		fakeAssistantMessage([fakeToolCall("read", { path: "scheduled.txt" }), fakeToolCall("glob", { pattern: "*.txt" })]),
		fakeAssistantMessage("done"),
	]);
	await within("the run", 10_000, agent.prompt(sidOf(agent), "read and glob"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const startCount = eventTypes.filter((entry) => entry.startsWith("tool_execution_start")).length;
	const firstEnd = eventTypes.findIndex((entry) => entry.startsWith("tool_execution_end"));
	check(
		"a clean parallel batch announces both starts before the first end",
		startCount === 2 && firstEnd === 2,
		JSON.stringify(eventTypes),
	);

	await internalsOf(agent).close(sidOf(agent));
}

/** An unknown mode name is refused before anything moves, so the session keeps the pointer it had. */
async function exerciseUnknownTool(): Promise<void> {
	process.stdout.write("unknown tool\n");
	const agent = await openSession({ modes: [{ name: "reader", tools: ["read"], approval: NO_GATES }] });
	const before = JSON.stringify(internalsOf(agent).sessionManager.getRecordedToolConfig(bagOf(agent)));

	const agentSessionEventList: AgentSessionEvent[] = [];
	onSessionEvent(agent, (event) => agentSessionEventList.push(event));

	let threw = false;
	try {
		agent.applyConfig(sidOf(agent), { mode: "no-such-mode" });
	} catch {
		threw = true;
	}
	check("applyConfig throws on an unknown mode name", threw);
	check("the session keeps its previous pointer", JSON.stringify(internalsOf(agent).sessionManager.getRecordedToolConfig(bagOf(agent))) === before, `${before} -> ${JSON.stringify(internalsOf(agent).sessionManager.getRecordedToolConfig(bagOf(agent)))}`);
	check("and no change was announced", agentSessionEventList.every((event) => event.type !== "config_changed"), JSON.stringify(agentSessionEventList.map(labelOf)));

	fake.setResponses([fakeAssistantMessage("still here")]);
	const run = await within("the run", 10_000, agent.prompt(sidOf(agent), "still working?"));
	check("the session still runs after the refusal", run.ok);
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));
	check("and answers", messagesOf(agent.snapshot(sidOf(agent))).some((message) => message.role === "assistant" && textOf(message) === "still here"));

	await internalsOf(agent).close(sidOf(agent));
}

/** A mode whose list is empty is a conversation without tools, not a broken session. */
async function exerciseEmptyToolSet(): Promise<void> {
	process.stdout.write("empty tool set\n");
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [fakeAssistantMessage("a conversation it is")]);
	const agent = await openSession({ modes: [{ name: "silent", tools: [], approval: NO_GATES }] });

	agent.applyConfig(sidOf(agent), { mode: "silent" });
	check("an empty active set is allowed", agent.snapshot(sidOf(agent)).mode === "silent", agent.snapshot(sidOf(agent)).mode);
	check("with nothing active and everything still registered", agent.getToolNameList().length === 6, JSON.stringify(agent.getToolNameList()));

	const run = await within("the run", 10_000, agent.prompt(sidOf(agent), "hello without tools"));
	check("a session with no tools still holds a conversation", run.ok);
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("the model was told there are none", availableTools(sentRequestList[0]?.prompt ?? "") === "none.", JSON.stringify(availableTools(sentRequestList[0]?.prompt ?? "")));
	check("and was offered no declarations at all", JSON.stringify(sentRequestList[0]?.tools) === "[]", JSON.stringify(sentRequestList[0]?.tools));
	check("the question is in the session", textsOf(agent).includes("hello without tools"), JSON.stringify(textsOf(agent)));
	check("and so is the answer", messagesOf(agent.snapshot(sidOf(agent))).some((message) => message.role === "assistant" && textOf(message) === "a conversation it is"));

	await internalsOf(agent).close(sidOf(agent));
}

/** One failed provider call, in the shape the scripted transport streams: an error with no content. */
function failedAttempt(errorMessage: string): AssistantMessage {
	return fakeAssistantMessage("", { stopReason: "error", errorMessage });
}

/** A retry event, flattened to the fields these checks assert on. */
interface RetryTrace {
	type: string;
	attempt?: number;
	maxAttempts?: number;
	delayMs?: number;
	errorMessage?: string;
	success?: boolean;
	finalError?: string;
}

/**
 * Two retryable failures and then a success: one turn, three calls, one assistant message.
 *
 * The failed attempts must be invisible everywhere the conversation is read: the session record, the
 * context the model is sent next, and the user's own text, which `prompt` persisted before the
 * first attempt and which no retry may write again.
 */
async function exerciseRetry(): Promise<void> {
	process.stdout.write("retry\n");
	const base = fake.fakeState.callCount;
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [
		failedAttempt("503 service unavailable"),
		failedAttempt("overloaded"),
		fakeAssistantMessage("recovered"),
		fakeAssistantMessage("second answer"),
	]);
	const agent = await openSession();

	const retryTraceList: RetryTrace[] = [];
	const live: { retrying: boolean; attempt: number }[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "retry_scheduled") {
			retryTraceList.push({
				type: event.type,
				attempt: event.attempt,
				maxAttempts: event.maxAttempts,
				delayMs: event.delayMs,
				errorMessage: event.errorMessage,
			});
			live.push({ retrying: agent.snapshot(sidOf(agent)).phase === "retrying", attempt: agent.snapshot(sidOf(agent)).retryAttempt });
			return;
		}
		if (event.type === "retry_start") {
			retryTraceList.push({ type: event.type, attempt: event.attempt, maxAttempts: event.maxAttempts });
			return;
		}
		if (event.type === "retry_end") {
			retryTraceList.push({ type: event.type, attempt: event.attempt, success: event.success, finalError: event.finalError });
		}
	});

	await within("the run", 10_000, agent.prompt(sidOf(agent), "retry question"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check(
		"each failure is announced, waited out, and closed once",
		JSON.stringify(retryTraceList.map((event) => event.type)) ===
			JSON.stringify(["retry_scheduled", "retry_start", "retry_scheduled", "retry_start", "retry_end"]),
		JSON.stringify(retryTraceList),
	);
	check(
		"the first retry carries its attempt, budget, backoff and error",
		JSON.stringify(retryTraceList[0]) ===
			JSON.stringify({ type: "retry_scheduled", attempt: 1, maxAttempts: 3, delayMs: 10, errorMessage: "503 service unavailable" }),
		JSON.stringify(retryTraceList[0]),
	);
	check("the backoff doubles per attempt", retryTraceList[2]?.delayMs === 20, JSON.stringify(retryTraceList[2]));
	check(
		"and the loop ends on the successful retry",
		JSON.stringify(retryTraceList[4]) === JSON.stringify({ type: "retry_end", attempt: 2, success: true }),
		JSON.stringify(retryTraceList[4]),
	);
	check(
		"the snapshot reports the attempt while it waits",
		JSON.stringify(live) === JSON.stringify([{ retrying: true, attempt: 1 }, { retrying: true, attempt: 2 }]),
		JSON.stringify(live),
	);

	check("three provider calls answered one question", fake.fakeState.callCount - base === 3, String(fake.fakeState.callCount - base));
	check(
		"the session holds one user turn",
		JSON.stringify(textsOf(agent)) === JSON.stringify(["retry question"]),
		JSON.stringify(textsOf(agent)),
	);
	const assistants = messagesOf(agent.snapshot(sidOf(agent))).filter((message) => message.role === "assistant");
	check(
		"and one assistant message, the answer that came back",
		assistants.length === 1 && textOf(assistants[0]!) === "recovered",
		JSON.stringify(assistants.map(textOf)),
	);
	check(
		"no failed attempt reached the session",
		allMessages(agent).every(
			(message) => !textOf(message).includes("503") && !textOf(message).includes("overloaded"),
		),
		JSON.stringify(allMessages(agent).map((message) => [message.role, textOf(message)])),
	);
	check(
		"and nothing is retrying once it answered",
		agent.snapshot(sidOf(agent)).phase !== "retrying" && agent.snapshot(sidOf(agent)).retryAttempt === 0 && agent.snapshot(sidOf(agent)).phase !== "retrying",
		`phase=${agent.snapshot(sidOf(agent)).phase} attempt=${agent.snapshot(sidOf(agent)).retryAttempt}`,
	);

	await within("the second run", 10_000, agent.prompt(sidOf(agent), "second question"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const next = sentRequestList[3];
	check(
		"the next request carries the question exactly once",
		(next?.texts ?? []).filter((text) => text === "retry question").length === 1,
		JSON.stringify(next?.texts),
	);
	check(
		"and no leftover error message",
		(next?.texts ?? []).every((text) => !text.includes("503") && !text.includes("overloaded")),
		JSON.stringify(next?.texts),
	);
	check(
		"with one assistant message in front of it",
		(next?.roles ?? []).filter((role) => role === "assistant").length === 1,
		JSON.stringify(next?.roles),
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * A failure the classifier calls deterministic is not retried, and the run ends as it always did.
 *
 * A quota or billing error is the case that matters: retrying it costs the user more failures and the
 * same message, and only delays the error they have to act on.
 */
async function exerciseNonRetryableError(): Promise<void> {
	process.stdout.write("non-retryable error\n");
	const base = fake.fakeState.callCount;
	fake.setResponses([failedAttempt("insufficient_quota: billing hard limit reached")]);
	const agent = await openSession();

	const trace: string[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type.startsWith("retry_")) trace.push(event.type);
	});

	await within("the run", 10_000, agent.prompt(sidOf(agent), "quota question"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("the provider was asked once", fake.fakeState.callCount - base === 1, String(fake.fakeState.callCount - base));
	check("nothing was retried", trace.length === 0, JSON.stringify(trace));
	check(
		"the error is what the run ends on",
		messagesOf(agent.snapshot(sidOf(agent))).some(
			(message) =>
				message.role === "assistant" &&
				`${(message as { errorMessage?: string }).errorMessage ?? ""}`.includes("insufficient_quota"),
		),
		JSON.stringify(messagesOf(agent.snapshot(sidOf(agent))).map((message) => [message.role, textOf(message)])),
	);
	check(
		"and nothing claims to be retrying",
		agent.snapshot(sidOf(agent)).phase !== "retrying" && agent.snapshot(sidOf(agent)).retryAttempt === 0,
		`phase=${agent.snapshot(sidOf(agent)).phase} attempt=${agent.snapshot(sidOf(agent)).retryAttempt}`,
	);

	await internalsOf(agent).close(sidOf(agent));
}

/** The budget runs out: the last error is the session record's, and the session stops retrying. */
async function exerciseRetryExhaustion(): Promise<void> {
	process.stdout.write("retry exhausted\n");
	const base = fake.fakeState.callCount;
	fake.setResponses([
		failedAttempt("503 first"),
		failedAttempt("503 second"),
		failedAttempt("503 third"),
		fakeAssistantMessage("never reached"),
	]);
	const agent = await openSession({ retry: retryPolicy({ maxRetries: 2 }) });

	const retryTraceList: RetryTrace[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "retry_scheduled") {
			retryTraceList.push({ type: event.type, attempt: event.attempt, maxAttempts: event.maxAttempts });
		}
		if (event.type === "retry_end") {
			retryTraceList.push({ type: event.type, attempt: event.attempt, success: event.success, finalError: event.finalError });
		}
	});

	await within("the run", 10_000, agent.prompt(sidOf(agent), "doomed question"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("the budget is the first call plus maxRetries", fake.fakeState.callCount - base === 3, String(fake.fakeState.callCount - base));
	check(
		"two retries were scheduled and closed",
		JSON.stringify(retryTraceList) ===
			JSON.stringify([
				{ type: "retry_scheduled", attempt: 1, maxAttempts: 2 },
				{ type: "retry_scheduled", attempt: 2, maxAttempts: 2 },
				{ type: "retry_end", attempt: 2, success: false, finalError: "503 third" },
			]),
		JSON.stringify(retryTraceList),
	);
	check(
		"the last error is the one the session shows",
		messagesOf(agent.snapshot(sidOf(agent))).some(
			(message) => message.role === "assistant" && (message as { errorMessage?: string }).errorMessage === "503 third",
		),
		JSON.stringify(messagesOf(agent.snapshot(sidOf(agent))).map((message) => [message.role, textOf(message)])),
	);
	check(
		"and the session stopped retrying",
		agent.snapshot(sidOf(agent)).phase !== "retrying" &&
			agent.snapshot(sidOf(agent)).retryAttempt === 0 &&
			agent.snapshot(sidOf(agent)).phase !== "retrying" &&
			agent.snapshot(sidOf(agent)).retryAttempt === 0,
		`phase=${agent.snapshot(sidOf(agent)).phase} attempt=${agent.snapshot(sidOf(agent)).retryAttempt}`,
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * `abort()` during the backoff cancels the retry, not just a live call.
 *
 * The session does not implement the cancellation: the run's abort signal is the one the retry sleeps
 * on, so the sleep ends, the package normalizes the attempt to an aborted message, and the run
 * finishes. What has to hold is that `settle()` returns long before the backoff would have.
 */
async function exerciseRetryAbort(): Promise<void> {
	process.stdout.write("retry abort\n");
	const base = fake.fakeState.callCount;
	fake.setResponses([failedAttempt("503 while aborted"), fakeAssistantMessage("never reached")]);
	// A backoff long enough to be cancelled inside it, and short enough to fail fast if it is not.
	const agent = await openSession({ retry: retryPolicy({ baseDelayMs: 1_000 }) });

	const scheduled = new Promise<void>((resolve) => {
		onSessionEvent(agent, (event) => {
			if (event.type === "retry_scheduled") resolve();
		});
	});

	const running = agent.prompt(sidOf(agent), "abort question");
	await within("the backoff", 5_000, scheduled);
	check(
		"the retry is pending, not the provider",
		agent.snapshot(sidOf(agent)).phase === "retrying" && agent.snapshot(sidOf(agent)).retryAttempt === 1,
		String(agent.snapshot(sidOf(agent)).retryAttempt),
	);

	const aborted = await within("abort()", 5_000, agent.abort(sidOf(agent)));
	check("abort() returns", aborted.ok);
	const settled = await within("settle()", 2_000, internalsOf(agent).settle(sidOf(agent)));
	check("settle() resolves instead of waiting out the backoff", settled.ok);
	check("the retry is over", agent.snapshot(sidOf(agent)).phase !== "retrying" && agent.snapshot(sidOf(agent)).retryAttempt === 0, `phase=${agent.snapshot(sidOf(agent)).phase}`);
	check("the provider was asked once", fake.fakeState.callCount - base === 1, String(fake.fakeState.callCount - base));
	check(
		"the partial turn is on disk",
		entryIdsFor(agent, "abort question").length === 1,
		JSON.stringify(entriesOf(agent).map((entry) => entry.type)),
	);

	await within("the run", 5_000, running);
	await internalsOf(agent).close(sidOf(agent));
}

/** `retry.enabled: false` is the behaviour before retries existed, failure for failure. */
async function exerciseRetryDisabled(): Promise<void> {
	process.stdout.write("retry disabled\n");
	const base = fake.fakeState.callCount;
	fake.setResponses([failedAttempt("503 no retries for me"), fakeAssistantMessage("plain answer")]);
	const agent = await openSession({ retry: retryPolicy({ enabled: false }) });

	const trace: string[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type.startsWith("retry_")) trace.push(event.type);
	});

	await within("the failed run", 10_000, agent.prompt(sidOf(agent), "no retry question"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("one call, as before", fake.fakeState.callCount - base === 1, String(fake.fakeState.callCount - base));
	check("no retry was announced", trace.length === 0, JSON.stringify(trace));
	check(
		"the error ends the run, as before",
		messagesOf(agent.snapshot(sidOf(agent))).some(
			(message) =>
				message.role === "assistant" &&
				(message as { errorMessage?: string }).errorMessage === "503 no retries for me",
		),
		JSON.stringify(messagesOf(agent.snapshot(sidOf(agent))).map((message) => [message.role, textOf(message)])),
	);

	fake.setResponses([fakeAssistantMessage("plain answer")]);
	await within("the healthy run", 10_000, agent.prompt(sidOf(agent), "and now normally"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check(
		"a healthy call still streams through untouched",
		messagesOf(agent.snapshot(sidOf(agent))).some((message) => message.role === "assistant" && textOf(message) === "plain answer"),
		JSON.stringify(messagesOf(agent.snapshot(sidOf(agent))).map((message) => [message.role, textOf(message)])),
	);
	check(
		"and the snapshot never claims to be retrying",
		agent.snapshot(sidOf(agent)).phase !== "retrying" && agent.snapshot(sidOf(agent)).retryAttempt === 0,
		`phase=${agent.snapshot(sidOf(agent)).phase}`,
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * Context overflow is not transient, so the retry budget is not spent on it.
 *
 * It stays compaction's problem: `prepareRequest` compacts before every request, and an overflow that
 * still reaches the provider is reported as the failure it is. The message here deliberately reads
 * like a transient one, so what keeps it out of the retry loop is the overflow check and not the
 * classifier's word list.
 */
async function exerciseContextOverflow(): Promise<void> {
	process.stdout.write("context overflow is not transient\n");
	const base = fake.fakeState.callCount;
	fake.setResponses([
		failedAttempt("503 prompt is too long: 250000 tokens > 200000 maximum"),
		fakeAssistantMessage("never reached"),
	]);
	const agent = await openSession();

	const trace: string[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type.startsWith("retry_")) trace.push(event.type);
	});

	await within("the run", 10_000, agent.prompt(sidOf(agent), "overflow question"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("an overflow is asked once", fake.fakeState.callCount - base === 1, String(fake.fakeState.callCount - base));
	check("no retry was scheduled for it", trace.length === 0, JSON.stringify(trace));
	check(
		"and the overflow is what the run ends on",
		messagesOf(agent.snapshot(sidOf(agent))).some(
			(message) =>
				message.role === "assistant" &&
				`${(message as { errorMessage?: string }).errorMessage ?? ""}`.includes("prompt is too long"),
		),
		JSON.stringify(messagesOf(agent.snapshot(sidOf(agent))).map((message) => [message.role, textOf(message)])),
	);
	check(
		"with nothing left retrying",
		agent.snapshot(sidOf(agent)).phase !== "retrying" && agent.snapshot(sidOf(agent)).retryAttempt === 0,
		`phase=${agent.snapshot(sidOf(agent)).phase}`,
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * A summarization that fails leaves the session exactly as it was and says so.
 *
 * This is the case that matters most about summary-based compaction: the summary is what replaces the
 * history, so a partial or failed one must never become the checkpoint. The third request is where the
 * failure shows —it still carries both earlier exchanges, because nothing was folded away.
 */
async function exerciseCompactionFailure(): Promise<void> {
	process.stdout.write("compaction failure\n");
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [
		fakeAssistantMessage("answer one"),
		fakeAssistantMessage("answer two"),
		failedAttempt("summarization blew up"),
		fakeAssistantMessage("answer three"),
	]);
	const agent = await openSession({}, { models: windowedRows(39_500) });

	const announced: string[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type === "compaction" || event.type === "compaction_failed") announced.push(event.type);
	});

	// 与成功的那份夹具同一个窗口（33k 保留 + 6.5k 触发点）：第三问的请求越线，摘要因此被请求、
	// 然后失败。
	const questions = ["one", "two", "three"].map(
		(nth) => `question ${nth} with enough words to estimate tokens ${"x".repeat(8_000)}`,
	);
	for (const text of questions) {
		const run = await within("a run", 10_000, agent.prompt(sidOf(agent), text));
		check(`"${text.slice(0, 12)}..." completes`, run.ok);
	}
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	check("the failure is announced and no compaction is", JSON.stringify(announced) === JSON.stringify(["compaction_failed"]), JSON.stringify(announced));
	check(
		"nothing was written as a checkpoint",
		entriesOf(agent).every((entry) => entry.type !== "compaction"),
		JSON.stringify(entriesOf(agent).map((entry) => entry.type)),
	);
	check(
		"so the next request still carries what it would have replaced",
		(sentRequestList[3]?.texts ?? []).some((text) => text.includes("question one")) &&
			(sentRequestList[3]?.texts ?? []).some((text) => text.includes("answer one")),
		JSON.stringify(sentRequestList[3]?.texts),
	);
	check("and the run carried on to an answer", messagesOf(agent.snapshot(sidOf(agent))).some((message) => message.role === "assistant" && textOf(message) === "answer three"));

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * The model a request is made with is derived from the live row, key and all.
 *
 * This is the whole of what the provider registry used to do, and the reason the key can ride on the
 * model at all: the row is read before every request and turned into a model there, so nothing about
 * it — not the key, not the endpoint, not the window, not the wire id — is captured when the session
 * is assembled. The second half is the case that only works because of it: editing a row while a
 * session is open, which must reach the very next message without reopening anything.
 */
async function exerciseModelFromRow(): Promise<void> {
	process.stdout.write("the model comes from the row\n");

	const sent: { key: string | undefined; baseUrl: string; id: string; alsoInOptions: string | undefined }[] = [];
	const modelPort: ModelPort = {
		request: (model, context, options) => {
			sent.push({
				key: model.apiKey,
				baseUrl: model.baseUrl,
				id: model.id,
				alsoInOptions: options?.apiKey,
			});
			return fake.modelPort.request(model, context, options);
		},
	};

	const keyedModelConfigList: ModelConfig[] = [{ ...ROW, name: "keyed", apiKey: "first-key", baseUrl: "http://127.0.0.1:1/v1" }];
	fake.setResponses([fakeAssistantMessage("answered")]);
	const agent = await openSession({}, { models: keyedModelConfigList, modelPort: modelPort });
	await within("the run", 10_000, agent.prompt(sidOf(agent), "hello"));
	check("the model carries the row's key", sent[0]?.key === "first-key", String(sent[0]?.key));
	check(
		"and the transport is handed the same key",
		sent[0]?.alsoInOptions === "first-key",
		String(sent[0]?.alsoInOptions),
	);
	check("the model names the row it came from", agent.snapshot(sidOf(agent)).model === "keyed", agent.snapshot(sidOf(agent)).model);

	// No catalog is rebuilt and no session reopened: the row is read again before the next request, so
	// every field of it is as fresh as the file was — not just the key.
	const recordedOf = (): string => JSON.stringify(internalsOf(agent).sessionManager.getRecordedSettings(bagOf(agent)).model);
	const recordedBefore = recordedOf();
	keyedModelConfigList[0]!.apiKey = "corrected-key";
	keyedModelConfigList[0]!.baseUrl = "http://127.0.0.1:2/v1";
	// 行编辑落盘（设置归属重构 §5）：目录是 ModelManager 每次现读的文件，内存数组的改动不再被隔着
	// 持有者看见——把改好的行整表写回，下一请求才读得到。
	new ModelManager({ agentRepository: new AgentFileStore({ home: homeOf(agent), storeDir: join(homeOf(agent), "sessions") }) }).replaceRows(keyedModelConfigList);
	fake.setResponses([fakeAssistantMessage("answered again")]);
	await within("the second run", 10_000, agent.prompt(sidOf(agent), "again"));
	check("a corrected key is used by the next message", sent[1]?.key === "corrected-key", String(sent[1]?.key));
	check("and so is a moved endpoint", sent[1]?.baseUrl === "http://127.0.0.1:2/v1", String(sent[1]?.baseUrl));
	// Neither of those is part of what the session claims about the model, so neither may rewrite the
	// snapshot: a session that had its key corrected is not a session that changed model.
	check("and neither rewrites the recorded model", recordedOf() === recordedBefore, `${recordedOf()} vs ${recordedBefore}`);

	// A wire id that moves is a different model answering, and the session says so.
	keyedModelConfigList[0]!.id = "faux-2";
	new ModelManager({ agentRepository: new AgentFileStore({ home: homeOf(agent), storeDir: join(homeOf(agent), "sessions") }) }).replaceRows(keyedModelConfigList);
	fake.setResponses([fakeAssistantMessage("answered a third time")]);
	await within("the third run", 10_000, agent.prompt(sidOf(agent), "and again"));
	check("a renamed wire id reaches the request", sent[2]?.id === "faux-2", String(sent[2]?.id));
	check("and the session stays on the row it came from", agent.snapshot(sidOf(agent)).model === "keyed", agent.snapshot(sidOf(agent)).model);
	check("and records the id it now answers to", recordedOf() === JSON.stringify({ name: "keyed", modelId: "faux-2" }), recordedOf());
	fake.setResponses([fakeAssistantMessage("answered a fourth time")]);
	await within("the fourth run", 10_000, agent.prompt(sidOf(agent), "once more"));
	check("while a request on the same id records nothing new", recordedOf() === JSON.stringify({ name: "keyed", modelId: "faux-2" }), recordedOf());

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * The composer's model and level travel with the message, and are recorded when the gesture lands.
 *
 * Both halves are one selection, and neither is a config change of its own: the session's account of
 * what answered a turn is built from what a request actually carried, and the session's own record
 * holds the choice from the moment it is made (ADR-0021: every session this smoke opens is born, so
 * the write has a snapshot to land on).
 */
async function exerciseModelSelection(): Promise<void> {
	process.stdout.write("the composer's choice travels with the message\n");

	// A row no longer carries a default level or a claim about whether it reasons: the strength is the
	// composer's, so a session nobody has spoken to opens at "off" — the request that asks for nothing.
	const thinkerModelConfigList: ModelConfig[] = [{ ...ROW, name: "thinker", id: "claude-sonnet-4-5" }];
	const scripted = createFakeTransport();
	scripted.setResponses([fakeAssistantMessage("first")]);
	const agent = await openSession({}, { models: thinkerModelConfigList, modelPort: scripted.modelPort });

	check("a session opens at off, because nothing has been asked for", agent.snapshot(sidOf(agent)).thinkingLevel === "off", agent.snapshot(sidOf(agent)).thinkingLevel);

	const levelsOf = (): string | undefined => internalsOf(agent).sessionManager.getRecordedSettings(bagOf(agent)).thinkingLevel;
	internalsOf(agent).applyModelSelection(sidOf(agent), { thinkingLevel: "high" });
	check("choosing a level moves the session", agent.snapshot(sidOf(agent)).thinkingLevel === "high", agent.snapshot(sidOf(agent)).thinkingLevel);

	await within("the run", 10_000, agent.prompt(sidOf(agent), "hello", { thinkingLevel: "high" }));
	check("the request is asked at that level", scripted.fakeState.thinkingLevels.at(-1) === "high", String(scripted.fakeState.thinkingLevels.at(-1)));
	check("and the session records it once", levelsOf() === "high", String(levelsOf()));

	scripted.setResponses([fakeAssistantMessage("second")]);
	await within("the second run", 10_000, agent.prompt(sidOf(agent), "again"));
	check("a later turn on the same level records nothing new", levelsOf() === "high", String(levelsOf()));
	check("while still being asked at it", scripted.fakeState.thinkingLevels.at(-1) === "high", String(scripted.fakeState.thinkingLevels.at(-1)));

	// Every row takes the same four, so there is nothing left for the session to refuse: `max` is a
	// level like the rest, and the only string that is not one is a name the app has never had.
	internalsOf(agent).applyModelSelection(sidOf(agent), { thinkingLevel: "max" });
	check("a level the row used to lack is accepted now", agent.snapshot(sidOf(agent)).thinkingLevel === "max", agent.snapshot(sidOf(agent)).thinkingLevel);

	internalsOf(agent).applyModelSelection(sidOf(agent), { thinkingLevel: "turbo" });
	check("a level nobody has lands on off", agent.snapshot(sidOf(agent)).thinkingLevel === "off", agent.snapshot(sidOf(agent)).thinkingLevel);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * 没有触发压缩的会话，请求与今天逐字节相同（ADR-0100）。
 *
 * 这条锁的是「形状与字节都没被压缩路径碰过」：每个请求的消息逐条等于这一请求的骨架 + 那一刻的账本
 * 投影（`structuredClone` 深比较），工具数组逐项是工具表里的同一个实例，`cacheRetention` 仍是
 * `undefined`，且没有任何一条消息带检查点标签或摘要指令。
 */
async function exerciseUncompactedRequest(): Promise<void> {
	process.stdout.write("uncompacted request\n");
	const sentRequestList: SentRequest[] = [];
	const ledgerAtRequest: Message[][] = [];
	const agent = await openSession({}, { models: windowedRows(128_000) });
	const announced: AgentSessionEvent[] = [];
	onSessionEvent(agent, (event) => announced.push(event));
	// 请求发生的那一刻从盘上重放账本：这就是 `prepareRequest` 组装请求时用的那只投影。
	const answerList = [fakeAssistantMessage("first answer"), fakeAssistantMessage("second answer")];
	fake.setResponses(
		answerList.map((response) => (context: Context, options?: SimpleStreamOptions) => {
			sentRequestList.push(recordedRequestOf(context, options));
			ledgerAtRequest.push(structuredClone(viewOf(agent).messages));
			return response;
		}),
	);

	await within("the first turn", 10_000, agent.prompt(sidOf(agent), "a question below the trigger"));
	await within("the second turn", 10_000, agent.prompt(sidOf(agent), "a follow-up below the trigger"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	// 这个会话的工作目录里没有项目指示文件，所以骨架恰好只有开头那条 system 消息；其余逐条来自账本。
	check(
		"every request is its header plus the ledger projection as it stood then",
		sentRequestList.length === 2 &&
			sentRequestList.every((request, index) =>
				request.messages[0]?.role === "system" &&
				JSON.stringify(structuredClone(request.messages.slice(1))) === JSON.stringify(ledgerAtRequest[index]),
			),
		JSON.stringify(sentRequestList.map((request) => request.messages.length)),
	);
	check(
		"with no checkpoint tag and no summary instruction anywhere",
		sentRequestList.every((request) =>
			request.messages.every((message) => {
				const text = textOf(message);
				return (
					!text.includes("<compaction-summary>") &&
					!text.includes("<user-messages>") &&
					!text.includes("<loaded-skills>") &&
					!text.includes("<recent-reads>") &&
					!text.includes(SUMMARIZATION_PROMPT) &&
					!text.includes(UPDATE_SUMMARIZATION_PROMPT)
				);
			}),
		),
	);
	check(
		"the request carries the tool table's declarations, the same definitions in both requests",
		sentRequestList.length === 2 &&
			sentRequestList.every(
				(request) =>
					request.tools.length > 0 &&
					request.definitions.every((definition) => {
						const tool = internalsOf(agent).toolManager.get(definition.name);
						return tool !== undefined && tool.description === definition.description;
					}),
			) &&
			JSON.stringify(sentRequestList[0]!.definitions) === JSON.stringify(sentRequestList[1]!.definitions),
		JSON.stringify(sentRequestList.map((request) => request.tools)),
	);
	check(
		"and cache retention is left to the implementation default",
		sentRequestList.every((request) => request.cacheRetention === undefined),
		JSON.stringify(sentRequestList.map((request) => request.cacheRetention)),
	);
	check(
		"no compaction was announced",
		announced.every((event) => event.type !== "compaction" && event.type !== "compaction_failed"),
		JSON.stringify(announced.map((event) => event.type)),
	);
	await internalsOf(agent).close(sidOf(agent));
}

try {
	await exerciseModelFromRow();
	await exerciseModelSelection();
	await exerciseFollowUp();
	await exerciseSteerVersusFollowUp();
	await exerciseAcceptedOrder();
	await exerciseUncompactedRequest();
	await exerciseAbortDropsUnconsumed();
	await exerciseQueueMode();
	await exerciseLiveStates();
	await exerciseEventStream();
	await exerciseCompactionEvent();
	await exerciseCompactionQueue();
	await exerciseMeasuredTrigger();
	await exerciseCompactionFailure();
	await exerciseConfigChanged();
	await exerciseOutputBackstop();
	await exerciseApprovalPrompt();
	await exerciseToolChangeResend();
	await exerciseToolManager();
	await exerciseActiveTools();
	await exerciseDeactivatedToolCall();
	await exerciseDeactivatedToolBatch();
	await exerciseParallelBatchScheduling();
	await exerciseFileDiffReport();
	await exerciseBranching();
	await exerciseBranchToolConfig();
	await exerciseLeafDurability();

/**
 * The diff a file-changing tool reports reaches the event stream.
 *
 * That is the whole path the window depends on: the tool puts the report in its result's `details`, the
 * loop carries the result through the tool batch, and the session emits it on
 * `tool_execution_end` like any other event —which is the frame the server forwards verbatim. Nothing
 * stores it, so this is the only place it can be checked end to end.
 */
async function exerciseFileDiffReport(): Promise<void> {
	process.stdout.write("tool diff report\n");
	recordRequests([], [
		fakeAssistantMessage(fakeToolCall("write", { path: "report.txt", content: "one\ntwo\n" })),
		fakeAssistantMessage(fakeToolCall("edit", { path: "report.txt", old_string: "two", new_string: "three" })),
		fakeAssistantMessage("done"),
	]);
	const agent = await openSession();

	const reports: { toolName: string; diff?: FileDiff }[] = [];
	onSessionEvent(agent, (event) => {
		if (event.type !== "tool_execution_end") return;
		reports.push({ toolName: event.toolName, diff: (event.result?.details as { diff?: FileDiff } | undefined)?.diff });
	});

	await within("the run", 10_000, agent.prompt(sidOf(agent), "write report.txt and then edit it"));
	await within("settle()", 10_000, internalsOf(agent).settle(sidOf(agent)));

	const written = reports.find((report) => report.toolName === "write")?.diff;
	check("a new file's report arrives with the tool result", written?.created === true && written.added === 2, JSON.stringify(written));
	check(
		"numbered in the file it created",
		written?.lines.map((line) => `${line.kind}${line.newLine ?? "-"}:${line.text}`).join("|") === "add1:one|add2:two",
		JSON.stringify(written?.lines),
	);

	const edited = reports.find((report) => report.toolName === "edit")?.diff;
	check("and so does an edit's", edited?.added === 1 && edited.removed === 1, JSON.stringify(edited));
	check(
		"with the line it replaced and the line it wrote",
		edited?.lines.map((line) => `${line.kind}${line.oldLine ?? "-"}${line.newLine ?? "-"}:${line.text}`).join("|") ===
			"context11:one|remove2-:two|add-2:three",
		JSON.stringify(edited?.lines),
	);
	check(
		"while the session keeps the tool's text beside the report",
		toolResultTexts(agent).some((text) => text.includes("Created report.txt")) &&
			JSON.stringify(allMessages(agent)).includes('"created":true'),
		JSON.stringify(toolResultTexts(agent)),
	);

	await internalsOf(agent).close(sidOf(agent));
}

/**
 * Branching inside one session: an entry may have several children, and this is the conversation
 * moving between them.
 *
 * The check that matters is the *request*. After a move, what the provider is handed has to be the
 * branch the window is showing and not the tail that was abandoned, because the store is what every
 * request is built from —the loop keeps a copy of the conversation, and it must not win.
 */
async function exerciseBranching(): Promise<void> {
	process.stdout.write("branching inside a session\n");
	const agent = await openSession();
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [
		fakeAssistantMessage("answer one"),
		fakeAssistantMessage("second answer"),
		fakeAssistantMessage("third answer"),
		fakeAssistantMessage("fourth answer"),
	]);

	await within("the first turn", 15_000, agent.prompt(sidOf(agent), "question one"));
	const firstId = entryIdsFor(agent, "question one")[0] ?? "";
	await within("the second turn", 15_000, agent.prompt(sidOf(agent), "question two"));
	const openingGraph = agent.getBranchGraph(sidOf(agent));
	check(
		"a message the conversation carried on from one way is not a branch point",
		openingGraph.branches.length === 0,
		JSON.stringify(openingGraph),
	);

	const agentSessionEventList: AgentSessionEvent[] = [];
	onSessionEvent(agent, (event) => agentSessionEventList.push(event));

	// --- Rewinding to a message and asking again is what makes a second alternative ---------------
	const landed = agent.branchTo(sidOf(agent), firstId, false);
	check("rewinding lands on the entry itself", landed === firstId, `${landed} vs ${firstId}`);
	check("and the session is the chain through it", textsOf(agent).join(",") === "question one", textsOf(agent).join(","));
	check("while the abandoned turn stays in the store", allMessages(agent).some((message) => textOf(message) === "question two"));
	// 事件不再自带落点（ADR-0112）：位置在随后那条链上，`branchTo` 的返回值与 `textsOf` 已经
	// 把它钉住，这里只断言「收到了一次移动」。
	check(
		"the move is announced as a change to the tree",
		agentSessionEventList.some((event) => event.type === "branch_changed"),
		JSON.stringify(agentSessionEventList.map((event) => event.type)),
	);

	await within("the third turn", 15_000, agent.prompt(sidOf(agent), "question three"));
	const asked = (sentRequestList[2]?.texts ?? []).join("|");
	check("the next request carries the rewound branch", asked.includes("question three") && asked.includes("question one"), JSON.stringify(sentRequestList[2]?.texts));
	check("and none of the tail that was left behind", asked.includes("question two") === false && asked.includes("second answer") === false, JSON.stringify(sentRequestList[2]?.texts));
	check(
		"the append behind a message that was carried on from is announced as a change to the tree",
		agentSessionEventList.filter((event) => event.type === "branch_changed").length === 2,
		JSON.stringify(agentSessionEventList.filter((event) => event.type === "branch_changed")),
	);

	const graph = agent.getBranchGraph(sidOf(agent));
	const main = graph.main.map((node) => node.preview);
	check("the first message forked into the main line and one way", graph.branches.length === 1 && graph.branches[0]?.attachTo === firstId, JSON.stringify(graph));
	// 主链头上还有出生的那条消息（ADR-0021），所以比对链尾。
	check(
		"the main line is the chain the leaf is on",
		JSON.stringify(main.slice(-2)) === JSON.stringify(["question one", "question three"]),
		JSON.stringify(main),
	);
	check(
		"the way off it is named by its own first user message",
		graph.branches[0]?.nodes.length === 1 && graph.branches[0]?.nodes[0]?.preview === "question two",
		JSON.stringify(graph.branches[0]?.nodes),
	);

	// --- Choosing the other alternative lands on where *it* stopped ------------------------------
	const alternative = graph.branches[0]?.nodes[0]?.entryId ?? "";
	agent.branchTo(sidOf(agent), alternative, true);
	check(
		"choosing an alternative restores its own tip",
		textsOf(agent).join(",") === "question one,question two",
		textsOf(agent).join(","),
	);
	await within("the fourth turn", 15_000, agent.prompt(sidOf(agent), "question four"));
	const resumed = (sentRequestList[3]?.texts ?? []).join("|");
	check("and the request continues on that branch", resumed.includes("question four") && resumed.includes("second answer"), JSON.stringify(sentRequestList[3]?.texts));
	check("without the alternative that was left", resumed.includes("question three") === false && resumed.includes("third answer") === false, JSON.stringify(sentRequestList[3]?.texts));
	const settledGraph = agent.getBranchGraph(sidOf(agent));
	check(
		"both alternatives are still one fork",
		settledGraph.branches.length === 1 && settledGraph.branches[0]?.nodes[0]?.preview === "question three",
		JSON.stringify(settledGraph),
	);
	check(
		"nothing was deleted on the way",
		["question three", "third answer", "question four", "fourth answer"].every((text) =>
			allMessages(agent).some((message) => textOf(message) === text),
		),
		JSON.stringify(allMessages(agent).map(textOf)),
	);

	await internalsOf(agent).close(sidOf(agent));

	// --- A move while a run is in flight would file the turn under the wrong branch ---------------
	const { modelPort: modelPort, gate } = gatedTransport(1);
	const busy = await openSession({}, { modelPort: modelPort });
	recordRequests([], [fakeAssistantMessage("slow answer")]);
	const running = busy.prompt(sidOf(busy), "hold the turn");
	await whenStreaming(busy, gate);
	const heldId = entryIdsFor(busy, "hold the turn")[0] ?? "";
	const refused = ((): unknown => {
		try {
			busy.branchTo(sidOf(busy), heldId, true);
			return undefined;
		} catch (error) {
			return error;
		}
	})();
	check("moving the branch mid-run is refused", refused instanceof Error, String(refused));
	check("and says the run is what refuses it", refused instanceof Error && refused.message.includes("in flight"), String(refused));
	gate.release();
	await within("the held turn", 15_000, running);
	await within("settle()", 10_000, internalsOf(busy).settle(sidOf(busy)));
	const refusedGraph = busy.getBranchGraph(sidOf(busy));
	check("the refused move left the leaf where the turn put it", refusedGraph.branches.length === 0, JSON.stringify(refusedGraph));
	await internalsOf(busy).close(sidOf(busy));
}

/**
 * The tool choices belong to the session, not to a branch.
 *
 * The two-file split made the recorded choices session-level current values — the `.json` snapshot's
 * — so moving the leaf no longer switches them: the session keeps exactly what it last chose,
 * whichever way its leaf points. This drives a move across a choice and reads the live maps, the
 * snapshot, and the events every other window sees; then reopens the files to check the snapshot
 * carried the choice out.
 */
async function exerciseBranchToolConfig(): Promise<void> {
	process.stdout.write("tool config is the session's, not a branch's\n");
	const agent = await openSession({ modes: [{ name: "narrow", tools: ["read", "edit", "glob", "grep"], approval: { ...NO_GATES, bash: true } }] });
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [
		fakeAssistantMessage("first answer"),
		fakeAssistantMessage("second answer"),
		fakeAssistantMessage("third answer"),
	]);

	await within("the first turn", 15_000, agent.prompt(sidOf(agent), "config branch question one"));
	const firstId = entryIdsFor(agent, "config branch question one")[0] ?? "";
	await within("the second turn", 15_000, agent.prompt(sidOf(agent), "config branch question two"));

	const agentSessionEventList: AgentSessionEvent[] = [];
	onSessionEvent(agent, (event) => agentSessionEventList.push(event));

	// --- The session narrows and gates `bash` ---------------------------------------------------
	agent.applyConfig(sidOf(agent), { mode: "narrow" });
	check("the narrow mode is in force", agent.snapshot(sidOf(agent)).mode === "narrow", agent.snapshot(sidOf(agent)).mode);
	check("with the approval the preset chose", approvalsOf(agent, sidOf(agent)).bash === true, JSON.stringify(approvalsOf(agent, sidOf(agent))));
	check("which is the map the gate reads", approvalsOf(agent, sidOf(agent)).bash === true, JSON.stringify(approvalsOf(agent, sidOf(agent))));
	check(
		"leaving the settings file alone",
		createToolManager({ agentRepository: new AgentFileStore({ home: homeOf(agent), storeDir: join(homeOf(agent), "sessions") }) }).toolDefaults().approval.bash === false,
		JSON.stringify(createToolManager({ agentRepository: new AgentFileStore({ home: homeOf(agent), storeDir: join(homeOf(agent), "sessions") }) }).toolDefaults().approval),
	);

	// --- Moving the leaf changes the branch, not the choices ------------------------------------
	const before = agentSessionEventList.length;
	agent.branchTo(sidOf(agent), firstId, false);
	check("the move lands before both turns", textsOf(agent).join(",") === "config branch question one", textsOf(agent).join(","));
	check("and the choices stay what the session chose", agent.snapshot(sidOf(agent)).mode === "narrow" && approvalsOf(agent, sidOf(agent)).bash === true, agent.snapshot(sidOf(agent)).mode ?? "");	check("the gate reads the same map on the new branch", approvalsOf(agent, sidOf(agent)).bash === true, JSON.stringify(approvalsOf(agent, sidOf(agent))));
	check(
		"and no config_changed rides the move",
		agentSessionEventList.slice(before).every((event) => event.type !== "config_changed"),
		JSON.stringify(agentSessionEventList.slice(before).map((event) => event.type)),
	);

	// The request on the rewound branch is narrowed with the same session-level choice.
	await within("the third turn", 15_000, agent.prompt(sidOf(agent), "config branch question three"));
	const asked = sentRequestList[2];
	check(
		"the next request is narrowed with it",
		(asked?.tools ?? []).includes("bash") === false && (asked?.tools ?? []).length > 0,
		JSON.stringify(asked?.tools),
	);
	check(
		// The prompt carries the approval clause when the map gates something, and the tools line is
		// the part the active set decides —so "off the list but named as gated" is the promised pair.
		"and the prompt promises the approval the gate will ask for",
		availableTools(asked?.prompt ?? "").includes("bash") === false &&
			(asked?.prompt ?? "").includes("ask the user for approval before running: bash"),
		asked?.prompt,
	);

	await internalsOf(agent).close(sidOf(agent));

	// --- The choice is on the snapshot, so the reopen answers with it ----------------------------
	const reopened = fillSession(bagOf(agent).sessionId, sessionStore);
	check("the reopen restores the session's mode pointer", sessionManager.getRecordedToolConfig(reopened).mode === "narrow", sessionManager.getRecordedToolConfig(reopened).mode);
}

/**
 * A branch move outlives the session that made it.
 *
 * A move that actually changes the position writes one `leaf` entry, and `buildIndex` replays it on
 * load, so close → reopen restores where the conversation went rather than the file's last entry.
 * Also checked on the way: a move to the position already held writes nothing, the record reaches no
 * message, and `resetLeaf`'s "before the first entry" survives a reopen too. A session with no such
 * record — one no move was ever taken in — reads exactly as it always did.
 */
async function exerciseLeafDurability(): Promise<void> {
	process.stdout.write("leaf durability\n");
	const agent = await openSession();
	const sentRequestList: SentRequest[] = [];
	recordRequests(sentRequestList, [fakeAssistantMessage("answer one"), fakeAssistantMessage("answer two")]);

	await within("the first turn", 15_000, agent.prompt(sidOf(agent), "durable question one"));
	await within("the second turn", 15_000, agent.prompt(sidOf(agent), "durable question two"));
	const firstId = entryIdsFor(agent, "durable question one")[0] ?? "";

	// --- A real move writes one record; a no-op move writes none ---------------------------------
	const entriesBefore = entriesOf(agent).length;
	agent.branchTo(sidOf(agent), firstId, false);
	check("a real move writes exactly one entry", entriesOf(agent).length === entriesBefore + 1, String(entriesOf(agent).length - entriesBefore));
	check("and that entry is a leaf record", entriesOf(agent).at(-1)?.type === "leaf", String(entriesOf(agent).at(-1)?.type));
	agent.branchTo(sidOf(agent), firstId, false);
	check("moving to the position already held writes nothing", entriesOf(agent).length === entriesBefore + 1, String(entriesOf(agent).length - entriesBefore));

	const durableId = bagOf(agent).sessionId;
	await internalsOf(agent).close(sidOf(agent));

	// --- The move is where the file says it is, not where the file ends --------------------------
	const reopened = fillSession(durableId, sessionStore);
	const reopenedView = sessionManager.viewOf(reopened);
	check("the move survived close", leafIdOf(reopened) === firstId, `${leafIdOf(reopened)} vs ${firstId}`);
	check(
		"and the reopened context is the branch through it, the record reaching no message",
		JSON.stringify(reopenedView.messages.map(textOf).filter((text) => text !== BIRTH_TEXT)) ===
			JSON.stringify(["durable question one"]),
		JSON.stringify(reopenedView.messages.map(textOf)),
	);

	// The next append is a child of the recorded position, which is what turns it into a fork.
	sessionManager.appendMessage(reopened, { role: "user", content: [{ type: "text", text: "carried on" }], timestamp: Date.now() } as Message);
	const graph = sessionManager.getBranchGraph(reopened);
	check(
		"the next append continued from the moved leaf",
		graph.main.at(-2)?.entryId === firstId &&
			graph.main.at(-1)?.preview === "carried on" &&
			graph.branches.length === 1 &&
			graph.branches[0]?.attachTo === firstId,
		JSON.stringify(graph),
	);

	// --- "Before the first entry" is a position like any other ----------------------------------
	sessionManager.resetLeaf(reopened);
	check("resetLeaf moved the leaf before the first entry", leafIdOf(reopened) === null, String(leafIdOf(reopened)));
	const rereopened = fillSession(durableId, sessionStore);
	check("and that position survived the reopen too", leafIdOf(rereopened) === null, String(leafIdOf(rereopened)));

	// --- A session with no leaf record reads as it always did: the last entry is the position -------
	// Handwritten as a bare pair, because no branch was ever taken in it — the leaf record is what a
	// move writes, and a session that never moved has none.
	const fixtureStem = join(storeRoot, "fixture-no-leaf");
	const fixtureStamp = new Date().toISOString();
	const fixtureMeta = { version: CURRENT_SESSION_VERSION, id: "fixture-no-leaf", timestamp: fixtureStamp, cwd: root };
	const fixtureLines = [
		{ type: "message", id: "fx-u1", parentId: null, timestamp: fixtureStamp, message: { role: "user", content: [{ type: "text", text: "fixture one" }] } },
		{ type: "message", id: "fx-a1", parentId: "fx-u1", timestamp: fixtureStamp, message: { role: "assistant", content: [{ type: "text", text: "fixture answer" }] } },
		{ type: "message", id: "fx-u2", parentId: "fx-u1", timestamp: fixtureStamp, message: { role: "user", content: [{ type: "text", text: "fixture two" }] } },
	];
	await writeFile(`${fixtureStem}.json`, `${JSON.stringify(fixtureMeta, null, "\t")}\n`);
	await writeFile(`${fixtureStem}.jsonl`, fixtureLines.map((line) => `${JSON.stringify(line)}\n`).join(""));
	const legacy = fillSession("fixture-no-leaf", sessionStore);
	check("a file without a leaf record reads its last entry", leafIdOf(legacy) === "fx-u2", String(leafIdOf(legacy)));
	check(
		"and its tree is read whole: the second child on the main line, the first one off it",
		(() => {
			const graph = sessionManager.getBranchGraph(legacy);
			return (
				graph.main.length === 2 &&
				graph.main[0]?.entryId === "fx-u1" &&
				graph.main[1]?.entryId === "fx-u2" &&
				graph.branches.length === 0
			);
		})(),
		JSON.stringify(sessionManager.getBranchGraph(legacy)),
	);
	// The abandoned first child leads only to an assistant answer, so it has no user message to
	// become a node: a way without a question is deliberately invisible in the graph.
	const abandonedTip = sessionManager.getBranchTip(legacy, "fx-a1");
	check("the off-line answer is still reachable for a switch", abandonedTip === "fx-a1", abandonedTip);
}

	await exerciseApprovalDenial();
	await exerciseUnknownTool();
	await exerciseEmptyToolSet();
	await exerciseRetry();
	await exerciseNonRetryableError();
	await exerciseRetryExhaustion();
	await exerciseRetryAbort();
	await exerciseRetryDisabled();
	await exerciseContextOverflow();
} finally {
	clearTimeout(watchdog);
	// Both the working directory and the agent home's directory for it, or every run leaves one behind.
	await rm(root, { recursive: true, force: true });
	await rm(storeRoot, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nsession ok\n" : `\n${failures} session checks failed\n`);
process.exit(failures === 0 ? 0 : 1);
