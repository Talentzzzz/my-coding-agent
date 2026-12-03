// 「继续」作为正式运行入口（ADR-0070）：不发用户消息，拿账本重放出的上下文接着跑。
//
//   1. 冷会话的尾部有悬空调用（重启后停在闸门的形状）：快照报 idle，审批列表为空，账本尾部可继续；
//      resume 让调用重新过闸门、审批这时才出现；grant 之后工具执行、运行完成，账本里没有新增
//      用户消息。
//   2. 非闸门的悬空调用：resume 直接执行工具并继续模型请求。
//   3. 流式中被 abort：尾部以 aborted 的 assistant 收尾，resumable 为真；resume 不写用户消息，
//      再发一次请求。
//   4. 自然收尾的会话 resume 被拒绝；未知 id 是 UnknownSessionError；REST 的 202 / 409 / 404。
//
//   node scripts/smoke-resume.ts
//
// 无需 provider key：剧本化 transport 发出工具调用，持门包装器把「流式中」变成可观察的。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAssistantMessageEventStream,
	ModelManager,
	UnknownSessionError,
	createToolManager,
	openAgent,
	resumableOf,
	SessionManager,
	type Agent,
	type Message,
	type ModelConfig,
	type ModelPort,
	type Session,
} from "@my-agent/domain";
import {
	MuxController,
	Router,
	SessionController,
	SystemController,
	createMuxServer,
	createRoutes,
	createServer,
	muxUpgrade,
	sessionListeners,
} from "@my-agent/trigger";
import { AgentFileStore } from "@my-agent/infra";
import { createFakeTransport, fakeAssistantMessage, fakeToolCall } from "./fake-transport.ts";
import { internalsOf, messagesOf } from "./agent-internals.ts";

const root = await mkdtemp(join(tmpdir(), "my-agent-resume-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-resume--store-"));
let failures = 0;

function check(label: string, ok: boolean, detail = ""): void {
	process.stdout.write(`${ok ? "  ok  " : "  FAIL"} ${label}${ok ? "" : ` ${detail}`}\n`);
	if (!ok) failures += 1;
}

const watchdog = setTimeout(() => {
	process.stdout.write("\nFAIL the resume checks did not settle within 60 s\n");
	process.exit(1);
}, 60_000);

const modelConfigList: ModelConfig[] = [
	{
		name: "anthropic",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "unused-by-the-scripted-transport",
		id: "claude-sonnet-4-5",
		contextWindow: 200_000,
		maxTokens: 8_192,
	},
];
const modelName = "anthropic";
const promptOptions = { model: modelName };

const fake = createFakeTransport();

function textOf(message: Message): string {
	if (!Array.isArray(message.content)) return "";
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** 会话此刻那条链折成的消息：与窗口客户端同一条投影（ADR-0113，快照以行交付）。 */
function sessionMessagesOf(agent: Agent): Message[] {
	return messagesOf(agent.snapshot(sidOf(agent)));
}

function userTexts(agent: Agent): string[] {
	return sessionMessagesOf(agent).filter((message) => message.role === "user").map((message) => textOf(message));
}

function toolResultTexts(agent: Agent): string[] {
	return sessionMessagesOf(agent).filter((message) => message.role === "toolResult").map((message) => textOf(message));
}

/**
 * 调用会停在请求内部、直到被放行的 transport，每次调用一个 hold。
 *
 * 剧本化 transport 在循环一问就答，run 不留任何可被 abort 的窗口；持住第 N 次调用才让「流式中」
 * 可观察。abort 会结束 hold：signal 正是真 transport 尊重的东西。
 */
function gatedApi(holds: number[]): { modelPort: ModelPort; release(index: number): void; held(index: number): boolean } {
	const inner = fake.modelPort.request.bind(fake.modelPort);
	let calls = 0;
	const pending = new Map<number, () => void>();
	const released = new Set<number>();
	const modelPort: ModelPort = {
		request: (model, context, options) => {
			calls += 1;
			const nth = calls;
			if (holds.includes(nth) && !released.has(nth)) {
				const outer = createAssistantMessageEventStream();
				void (async () => {
					await new Promise<void>((resolve) => {
						pending.set(nth, resolve);
						options?.signal?.addEventListener("abort", () => resolve(), { once: true });
					});
					pending.delete(nth);
					const answer = inner(model, context, options);
					for await (const event of answer) outer.push(event);
					outer.end(await answer.result());
				})();
				return outer;
			}
			return inner(model, context, options);
		},
	};
	return {
		modelPort,
		release: (index) => {
			released.add(index);
			pending.get(index)?.();
			pending.delete(index);
		},
		held: (index) => pending.has(index) && !released.has(index),
	};
}

/** 每个打开的 session 的 id 与袋，保存在各检查持有的 agent 旁边。 */
const opened = new WeakMap<Agent, { id: string; session: Session }>();

/**
 * 数一次运行折 prompt 时读了几次盘（ADR-0095）：项目指示与技能清单各是一条端口调用，`prepareContext`
 * 一次运行最多各调一次。停在闸门上的「继续」一笔都不该读——那是这篇 ADR 唯一的可观察断言。
 */
class CountingStore extends AgentFileStore {
	instructionReads = 0;
	skillReads = 0;

	override async collect(cwd: string) {
		this.instructionReads += 1;
		return super.collect(cwd);
	}

	override async collectSkills(cwd: string) {
		this.skillReads += 1;
		return super.collectSkills(cwd);
	}
}

/** 每个打开的 agent 的计数端口，与 `opened` 同一时机登记。 */
const countedStores = new WeakMap<Agent, CountingStore>();

function readsOf(agent: Agent): CountingStore {
	return countedStores.get(agent)!;
}

function bagOf(agent: Agent): Session {
	return opened.get(agent)!.session;
}

function sidOf(agent: Agent): string {
	return opened.get(agent)!.id;
}

const BIRTH_TEXT = "the smoke's birth message";
let homeSeq = 0;

async function openSession(overrides: { approval?: Record<string, boolean>; modelPort?: ModelPort } = {}): Promise<Agent> {
	const home = join(root, `agent-home-${homeSeq++}`);
	const agentStore = new CountingStore({ home, storeDir: storeRoot });
	const session = new SessionManager({ agentRepository: agentStore }).createSession(root);
	const toolManager = createToolManager({ agentRepository: agentStore });
	if (overrides.approval !== undefined) toolManager.applyToolDefaults({ approval: overrides.approval });
	const modelManager = new ModelManager({ agentRepository: agentStore });
	modelManager.replaceRows(modelConfigList);
	const agent = await openAgent({
		session,
		modelPort: overrides.modelPort ?? fake.modelPort,
		agentRepository: agentStore,
	});
	// 会话随第一条消息出生（ADR-0021）：直接对袋追加，让文件落地、不耗剧本。
	internalsOf(agent).sessionManager.appendMessage(session, {
		role: "user",
		content: [{ type: "text", text: BIRTH_TEXT }],
		timestamp: 1,
	});
	opened.set(agent, { id: session.sessionId, session });
	countedStores.set(agent, agentStore);
	return agent;
}

/** 崩在结果落地之前的形状：一条带工具调用、身后没有结果的 assistant 消息。 */
function appendDanglingCall(agent: Agent, path: string): void {
	internalsOf(agent).sessionManager.appendMessage(
		bagOf(agent),
		fakeAssistantMessage(fakeToolCall("read", { path })),
	);
}

/** 一个真实的服务器壳：路由与 mux 都在，供 REST 的 202 / 409 / 404 断言。 */
async function serve(agent: Agent): Promise<{ url: string; close(): Promise<void> }> {
	const cwd = root;
	const muxServer = createMuxServer(new MuxController(agent), { heartbeatIntervalMs: 150 }, cwd);
	const listeners = sessionListeners(agent);
	const router = new Router(
		createRoutes({
			systemController: new SystemController(agent, cwd),
			sessionController: new SessionController(agent, cwd, listeners),
		}),
	);
	const httpServerHandle = await createServer({ router, clientDir: "packages/web/dist", onUpgrade: muxUpgrade(muxServer) });
	await new Promise<void>((listen) => httpServerHandle.server.listen(0, "127.0.0.1", listen));
	const url = `http://127.0.0.1:${(httpServerHandle.server.address() as { port: number }).port}`;
	return {
		url,
		close: async () => {
			muxServer.close();
			await agent.closeAll();
			await httpServerHandle.close();
		},
	};
}

async function resumeOverRest(base: string, sessionId: string): Promise<number> {
	const response = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/resume`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: "{}",
	});
	return response.status;
}

/** 轮询到条件成立为止；所有谓词都是落地后的事实，不是猜测。 */
async function until(predicate: () => boolean, ms = 5_000): Promise<boolean> {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (predicate()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return predicate();
}

try {
	// ---------------------------------------------------------------------------------------------
	// 1. 冷会话停在闸门上：resume 让调用重新过闸门，grant 后工具执行、运行完成。
	// ---------------------------------------------------------------------------------------------
	process.stdout.write("\na cold gate tail is idle + resumable, and continue re-gates it\n");
	{
		const agent = await openSession({ approval: { read: true } });
		appendDanglingCall(agent, "notes.txt");
		const before = sessionMessagesOf(agent);
		const userBefore = userTexts(agent).length;
		check("the tail is resumable", resumableOf(sessionMessagesOf(agent)) === true);
		check("but no approval is claimed before a live run parks", agent.snapshot(sidOf(agent)).pendingApprovals.length === 0, JSON.stringify(agent.snapshot(sidOf(agent)).pendingApprovals));
		check("the phase is idle", agent.snapshot(sidOf(agent)).phase === "idle", agent.snapshot(sidOf(agent)).phase);

		fake.setResponses([fakeAssistantMessage("after the resume")]);
		agent.resume(sidOf(agent));
		await internalsOf(agent).settle(sidOf(agent));

		check("continue parks on the gate again", agent.snapshot(sidOf(agent)).pendingApprovals.length === 1, JSON.stringify(agent.snapshot(sidOf(agent)).pendingApprovals));
		check("the phase says the question is live", agent.snapshot(sidOf(agent)).phase === "awaiting_approval", agent.snapshot(sidOf(agent)).phase);
		check("continue wrote no user message", userTexts(agent).length === userBefore, JSON.stringify(userTexts(agent)));
		check("and the ledger grew only the approved call's result later", sessionMessagesOf(agent).length >= before.length);
		// ADR-0095：停驻在闸门上的这次运行一个请求都不发，所以技能清单与项目指示一笔都不该读。
		check(
			"a continue that parks never folds the prompt",
			readsOf(agent).skillReads === 0 && readsOf(agent).instructionReads === 0,
			JSON.stringify({ skillReads: readsOf(agent).skillReads, instructionReads: readsOf(agent).instructionReads }),
		);

		const callId = agent.snapshot(sidOf(agent)).pendingApprovals[0]?.toolCallId ?? "";
		await agent.respondApproval(sidOf(agent), callId, true);
		await internalsOf(agent).settle(sidOf(agent));

		check("the granted tool ran", toolResultTexts(agent).some((text) => text.includes("notes.txt")), JSON.stringify(toolResultTexts(agent)));
		check("the model carried on", sessionMessagesOf(agent).some((message) => message.role === "assistant" && textOf(message) === "after the resume"));
		// 这次运行走到请求了，所以折叠恰好发生一次——停驻的那次一次都没有。
		check(
			"a run that reaches a request folds the prompt exactly once",
			readsOf(agent).skillReads === 1 && readsOf(agent).instructionReads === 1,
			JSON.stringify({ skillReads: readsOf(agent).skillReads, instructionReads: readsOf(agent).instructionReads }),
		);
		check("the run finished clean", agent.snapshot(sidOf(agent)).phase === "idle" && resumableOf(sessionMessagesOf(agent)) === false, JSON.stringify({ phase: agent.snapshot(sidOf(agent)).phase, resumable: resumableOf(sessionMessagesOf(agent)) }));
		check("and still no user message was added by continue", userTexts(agent).length === userBefore, JSON.stringify(userTexts(agent)));
		await internalsOf(agent).close(sidOf(agent));
	}

	// ---------------------------------------------------------------------------------------------
	// 2. 非闸门的悬空调用：resume 直接执行工具并继续模型请求。
	// ---------------------------------------------------------------------------------------------
	process.stdout.write("\na non-gated dangling call runs on continue\n");
	{
		const agent = await openSession();
		appendDanglingCall(agent, "notes.txt");
		const userBefore = userTexts(agent).length;
		check("the tail is resumable", resumableOf(sessionMessagesOf(agent)) === true);

		fake.setResponses([fakeAssistantMessage("after the orphan")]);
		agent.resume(sidOf(agent));
		await internalsOf(agent).settle(sidOf(agent));

		check("the dangling call ran without a gate", toolResultTexts(agent).some((text) => text.includes("notes.txt")), JSON.stringify(toolResultTexts(agent)));
		check("and the model was asked again", sessionMessagesOf(agent).some((message) => message.role === "assistant" && textOf(message) === "after the orphan"));
		check("continue wrote no user message", userTexts(agent).length === userBefore, JSON.stringify(userTexts(agent)));
		check("the tail is finished", resumableOf(sessionMessagesOf(agent)) === false);
		await internalsOf(agent).close(sidOf(agent));
	}

	// ---------------------------------------------------------------------------------------------
	// 3. 流式中被 abort：尾部以 aborted 收尾，resume 不发用户消息、再发一次请求。
	// ---------------------------------------------------------------------------------------------
	process.stdout.write("\nan aborted stream is resumable and continue asks again\n");
	{
		const gate = gatedApi([1]);
		const agent = await openSession({ modelPort: gate.modelPort });
		fake.setResponses([fakeAssistantMessage("the interrupted answer")]);
		void agent.prompt(sidOf(agent), "start something", promptOptions);
		check("the request is held in flight", await until(() => gate.held(1)));
		const userBefore = userTexts(agent).length;

		await agent.abort(sidOf(agent));
		check("the stop settled without denying anything", agent.snapshot(sidOf(agent)).pendingApprovals.length === 0);
		check("the aborted tail is resumable", resumableOf(sessionMessagesOf(agent)) === true, agent.snapshot(sidOf(agent)).phase);
		check("and the phase is idle", agent.snapshot(sidOf(agent)).phase === "idle", agent.snapshot(sidOf(agent)).phase);

		fake.setResponses([fakeAssistantMessage("the resumed answer")]);
		agent.resume(sidOf(agent));
		await internalsOf(agent).settle(sidOf(agent));

		check("continue wrote no user message", userTexts(agent).length === userBefore, JSON.stringify(userTexts(agent)));
		check("and the model was asked again", sessionMessagesOf(agent).some((message) => message.role === "assistant" && textOf(message) === "the resumed answer"), JSON.stringify(sessionMessagesOf(agent).map((message) => `${message.role}:${textOf(message)}`)));
		check("the run finished clean", agent.snapshot(sidOf(agent)).phase === "idle" && resumableOf(sessionMessagesOf(agent)) === false);
		await internalsOf(agent).close(sidOf(agent));
	}

	// ---------------------------------------------------------------------------------------------
	// 4. 拒绝：自然收尾的会话不是「继续」的题目；未知 id 是 404 的那一类；REST 的三种 status。
	// ---------------------------------------------------------------------------------------------
	process.stdout.write("\ncontinue refuses what has nothing to continue, over the API too\n");
	{
		const finished = await openSession();
		fake.setResponses([fakeAssistantMessage("all done")]);
		await finished.prompt(sidOf(finished), "finish this", promptOptions);
		await internalsOf(finished).settle(sidOf(finished));
		check("a naturally finished session is not resumable", resumableOf(sessionMessagesOf(finished)) === false);
		let refused = "";
		try {
			finished.resume(sidOf(finished));
		} catch (error) {
			refused = error instanceof Error ? error.message : String(error);
		}
		check("and continue refuses it", refused.includes("nothing to resume"), refused);

		let unknown = false;
		try {
			finished.resume("no-such-session");
		} catch (error) {
			unknown = error instanceof UnknownSessionError;
		}
		check("an unknown id is an UnknownSessionError", unknown);

		const resumable = await openSession();
		appendDanglingCall(resumable, "notes.txt");
		const server = await serve(resumable);
		try {
			const accepted = await resumeOverRest(server.url, sidOf(resumable));
			check("REST continue is 202", accepted === 202, String(accepted));
			await internalsOf(resumable).settle(sidOf(resumable));

			const conflict = await resumeOverRest(server.url, sidOf(finished));
			check("REST continue on a finished session is 409", conflict === 409, String(conflict));

			const missing = await resumeOverRest(server.url, "no-such-session");
			check("REST continue on an unknown id is 404", missing === 404, String(missing));
		} finally {
			await server.close();
		}
		await internalsOf(finished).close(sidOf(finished));
	}

	process.stdout.write(failures === 0 ? "\nresume ok\n" : `\n${failures} FAILED\n`);
	process.exitCode = failures === 0 ? 0 : 1;
	clearTimeout(watchdog);
	await rm(root, { recursive: true, force: true });
	await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
} catch (error) {
	clearTimeout(watchdog);
	process.stdout.write(`\nFAIL ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
	process.exitCode = 1;
	await rm(root, { recursive: true, force: true }).catch(() => {});
	await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
}
