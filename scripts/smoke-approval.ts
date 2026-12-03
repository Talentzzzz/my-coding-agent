// Approval smoke test, in the shape the resident transport gave it. A run that stops for approval has
// to announce the request on the session's wire lane, and the answers endpoint has to let it continue:
// the request is published by the session as a change, the frame that shows the banner is the mux's
// job, and the answer arrives on a completely different request. No provider key is needed — the
// scripted transport makes the tool call.
//
//   node scripts/smoke-approval.ts
//
// Each section runs on its own graph, so one failure does not cascade into the next:
//
//   1. the round trip — the request reaches the lane, the answer arrives over REST, the settlement
//      comes back on the lane, and a refused answer (an unknown `toolCallId`) leaves no frame behind;
//   2. three *connections* on one session — every window hears the same answer (the ticket-13 defect:
//      the first reader used to take the answer and every later one reported a denial);
//   3. one id, two sessions — an answer reaches only the session it was given on (ticket 19);
//   4. a parked approval — it outlives its host: the reap closes the host once the last hold lets
//      go, and the question survives unanswered and undenied until someone answers it or the process
//      ends (issue 04); an abort only stops (ADR-0070) — the call stays in the ledger and the
//      ledger's tail stays resumable through its endings;
//   5. a restart — the cold overview leaves the session idle and the ledger tail resumable (the
//      window derives "continue" from the messages, ADR-0113); approval belongs to the live process,
//      so the new process shows a continue banner, and resuming re-runs the pass so the call goes
//      through the gate again before the question appears (ADR-0070).
//
// Two things pinned by `docs/notes.md` §一 and §二 are load-bearing here. The first section's
// `createSessionAgent(...)` names the composition root's storage port: that section
// drives a session it mounted itself, so the hub never has to open one of its own. And no section
// may hold a session open through a *subscription*:
// a subscription takes no hold, so wherever a check needs the host to outlive a request it takes a
// hold of its own (the bench hold), exactly as `smoke-stream` and `smoke-mux` do.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTcpServer } from "node:net";
import { spawn } from "node:child_process";
import { start } from "@my-agent/app";
import { muxUpgrade, sessionListeners } from "@my-agent/trigger";
import { createMuxServer, MuxController, type MuxServer } from "@my-agent/trigger";
import { createSessionAgent, resumableOf } from "@my-agent/domain";
import { SessionController, SystemController } from "@my-agent/trigger";
import { createRoutes } from "@my-agent/trigger";
import { Router } from "@my-agent/trigger";
import { createServer } from "@my-agent/trigger";
import { createFakeTransport, fakeAssistantMessage, fakeToolCall } from "./fake-transport.ts";
import { mountSession } from "./mount-session.ts";
import { connect, until, type WireClient } from "./wire/client.ts";
import type { AgentSessionEvent, PendingApproval, ServerFrame, ServerMessage, SessionPhase, SessionRow, Tool, ToolResultMessage } from "@my-agent/domain";
import { type Agent, createToolManager, type ModelConfig, ModelManager, type Session } from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";
import { internalsOf, messagesOf } from "./agent-internals.ts";

let failures = 0;

function check(label: string, ok: boolean, detail = ""): void {
	process.stdout.write(`${ok ? "  ok  " : "  FAIL"} ${label}${ok ? "" : ` ${detail}`}\n`);
	if (!ok) failures += 1;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A per-section deadline, so a hang names the section instead of the whole script. */
function deadline(label: string, ms: number): NodeJS.Timeout {
	return setTimeout(() => {
		process.stdout.write(`\nFAIL ${label} did not settle within ${Math.round(ms / 1000)} s\n`);
		process.exit(1);
	}, ms);
}

async function request(base: string, method: string, path: string, body?: unknown): Promise<{ status: number; payload: unknown }> {
	const headers: Record<string, string> = { accept: "application/json" };
	if (body !== undefined) headers["content-type"] = "application/json";
	const response = await fetch(`${base}${path}`, {
		method,
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	return { status: response.status, payload: text.length === 0 ? undefined : (JSON.parse(text) as unknown) };
}

/** Accept a prompt, which is answered before the run has done anything. */
async function prompt(base: string, sessionId: string, text: string): Promise<number> {
	return (await request(base, "POST", `/api/sessions/${encodeURIComponent(sessionId)}/messages`, { text })).status;
}

/** Where one graph's mux is reachable. */
function muxUrl(base: string): string {
	return `${base.replace("http", "ws")}/mux`;
}

/** 有运行在飞；`retrying` 是 `running` 的子状态。 */
function busy(sessionPhase: SessionPhase): boolean {
	return sessionPhase === "running" || sessionPhase === "retrying";
}

/** 一条通道上的 status 帧，按到达顺序。 */
function statusesOf(wireClient: WireClient, sessionId: string): Extract<ServerMessage, { type: "status" }>[] {
	return wireClient.items(sessionId).filter(
		(message): message is Extract<ServerMessage, { type: "status" }> => message.type === "status",
	);
}

/** 等到这条通道的 status 帧把待审批名单说成 `wanted` 个。 */
async function waitForApprovalCount(
	wireClient: WireClient,
	sessionId: string,
	wanted: number,
	ms = 10_000,
): Promise<Extract<ServerMessage, { type: "status" }> | undefined> {
	return (await wireClient.waitFor(
		sessionId,
		(message) => message.type === "status" && message.pendingApprovals.length === wanted,
		ms,
	)) as Extract<ServerMessage, { type: "status" }> | undefined;
}

/**
 * 从此刻起，等到一条**新的** status 帧满足 `wanted`。
 *
 * `waitFor` 会读已经收到的帧，所以"等到名单为空"必须锚定在当下——否则它立刻匹配上运行开始前
 * 那条空闲状态，断言就落在答案到达之前了。
 */
async function waitForNewStatus(
	wireClient: WireClient,
	sessionId: string,
	wanted: (message: Extract<ServerMessage, { type: "status" }>) => boolean,
	ms = 10_000,
): Promise<Extract<ServerMessage, { type: "status" }> | undefined> {
	const from = statusesOf(wireClient, sessionId).length;
	const matched = await until(() => statusesOf(wireClient, sessionId).slice(from).some(wanted), ms);
	return matched ? statusesOf(wireClient, sessionId).slice(from).find(wanted) : undefined;
}

/** 从此刻起，等到一条新的 status 帧把待审批名单说成 `wanted` 个。 */
function waitForNewApprovalCount(
	wireClient: WireClient,
	sessionId: string,
	wanted: number,
	ms = 10_000,
): Promise<Extract<ServerMessage, { type: "status" }> | undefined> {
	return waitForNewStatus(wireClient, sessionId, (message) => message.pendingApprovals.length === wanted, ms);
}

// The row every rig's session runs on. Each hub below is given a scratch agent home of its own and
// these rows, so nothing here depends on — or writes to — what the person running it has configured.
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
process.stdout.write(`model ${modelName} via the scripted transport\n`);

/**
 * Seed one temp home with the gate's approval map and the scripted rows, and name the home.
 *
 * The approval gate is a settings read the orchestrator makes per request, so the map and the rows
 * have to be on disk before the hub is built; a throwaway manager over a temp home writes them
 * through the real coercion, and the machine's own settings stay out of it. The caller removes the
 * home when its rig comes down.
 */
async function seedApprovalGate(root: string, modelRows: readonly ModelConfig[]): Promise<string> {
	const home = await mkdtemp(join(tmpdir(), "my-agent-approval-home-"));
	// 设置归属重构（spec §8）后门面退场：审批映射种进 tools.json，行种进 models.json，各持自己的
	// 文件——同一套持有者，hub 之后按同一套规则读回。单端口注入（ADR-0036）：两只构造各收一只
	// AgentFileStore，settings 半区落在这只临时 home 上（本站点没有会话文件对，storeDir 落到
	// home 之下的 sessions）。
	const settingsStore = new AgentFileStore({ home, storeDir: join(home, "sessions") });
	createToolManager({ agentRepository: settingsStore }).applyToolDefaults({ approval: { read: true } });
	new ModelManager({ agentRepository: settingsStore }).replaceRows(modelRows);
	return home;
}

// ---------------------------------------------------------------------------------------------------
// 1. The round trip, and a refused answer that leaves nothing behind.
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\na run parked at the gate is announced on the wire and answered over REST\n");

const roundTripWatchdog = deadline("the approval round trip", 60_000);

// 单端口注入（ADR-0036）：hub 只认一只 AgentRepository，home/storeDir → AgentFileStore 的翻译
// 在每个注入点就地做——各 rig 的 settings home 互不相同，不能共用一只。rigPorts 每次递一只新
// 店：会话文件对仍指向共享的 storeRoot，settings 半区随该 rig 的临时 home 落点。
const root = await mkdtemp(join(tmpdir(), "my-agent-approval-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-approval--store-"));
const rigPorts = (settingsHome: string) => new AgentFileStore({ home: settingsHome, storeDir: storeRoot });
const fake = createFakeTransport();
// One response per call: a tool call, then the text that ends the run. Both are assistant messages —
// `fakeToolCall` is a content block, not a response on its own.
fake.setResponses([
	fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })),
	fakeAssistantMessage("done"),
]);
// The hub's one orchestrator sends through the scripted transport, so every session it serves does;
// its gate is the map `seedApprovalGate` put on the temp home's files.
const settingsHome = await seedApprovalGate(root, modelConfigList);
const agent = createSessionAgent({
	modelPort: fake.modelPort,
	agentRepository: rigPorts(settingsHome),
});
// Mounted the way the smoke rigs mount one, so every request below goes through the real orchestrator.
const { id: sessionId } = await mountSession(agent, {
	root,
});

const roundTrip = await serve(agent, root);
try {
	const wire = await connect(muxUrl(roundTrip.url));

	const baseline = await wire.open(sessionId);
	check("the lane opened on the session's baseline", baseline.id === sessionId, `baseline=${baseline.id}`);
	check("and the session starts idle", baseline.phase === "idle", baseline.phase);

	check("the prompt was accepted", (await prompt(roundTrip.url, sessionId, "read the notes")) === 202);

	// The run starts and stops at the gate: wait for the frame whose list carries the question, and
	// fail if the lane ends first. Waiting on a frame that never comes is exactly the bug being
	// looked for.
	const asked = await waitForApprovalCount(wire, sessionId, 1);
	const askedList = asked?.pendingApprovals ?? [];
	check(
		"the approval request reached the lane",
		askedList.length === 1,
		JSON.stringify(wire.items(sessionId).map((message) => message.type)),
	);
	check(
		"the lane stayed open while it waited",
		!wire.endOf(sessionId).ended && wire.endOf(sessionId).errors.length === 0,
		JSON.stringify(wire.endOf(sessionId)),
	);
	if (askedList.length !== 1) throw new Error("no approval request, so the rest of this section cannot run");

	check("the list carries one request", askedList.length === 1, JSON.stringify(askedList));
	const pendingApproval: PendingApproval = askedList[0]!;
	check("the request names the tool that needs approval", pendingApproval.toolName === "read", JSON.stringify(pendingApproval));
	check("the request carries what the banner shows", (pendingApproval.summary ?? "").length > 0, JSON.stringify(pendingApproval));

	// The refused answer comes first. An id nothing is waiting on is a conflict, and the refusal must
	// put no frame on the lane: this is ticket 14's "the failed request does not pollute the
	// differences", the exact other side of ticket 13's `[true, false, false]` defect. It is also why
	// the settlement count below is asserted to be one rather than "at least one".
	const statusCountBeforeRefusal = statusesOf(wire, sessionId).length;
	const refused = await request(roundTrip.url, "POST", `/api/sessions/${sessionId}/approvals`, {
		answers: [{ toolCallId: "no-such-call", approved: true }],
	});
	check("an unknown toolCallId is a conflict", refused.status === 409, `status ${refused.status} ${JSON.stringify(refused.payload)}`);
	check(
		"and the refusal says what was refused",
		JSON.stringify(refused.payload).includes("not a pending approval"),
		JSON.stringify(refused.payload),
	);
	check(
		"and the refusal put no state frame on the lane",
		statusesOf(wire, sessionId).length === statusCountBeforeRefusal,
		JSON.stringify(wire.items(sessionId).map((message) => message.type)),
	);

	// The ids the browser sends back are opaque and may contain a colon, so this also pins that a path
	// parameter is percent-decoded before the controller sees it.
	const answered = await request(roundTrip.url, "POST", `/api/sessions/${sessionId}/approvals`, {
		answers: [{ toolCallId: pendingApproval.toolCallId, approved: true }],
	});
	check("the real answer was accepted", answered.status === 200, `status ${answered.status}`);

	// 答案之后的每一句都从这个下标之后算：名单清空与运行结束可以是同一帧。
	const answeredFrom = statusesOf(wire, sessionId).length;

	const settled = await waitForNewApprovalCount(wire, sessionId, 0);
	check(
		"the lane was told the approval was settled",
		settled !== undefined,
		JSON.stringify(wire.items(sessionId).map((message) => message.type)),
	);
	const statusList = statusesOf(wire, sessionId);
	const settledIndex = settled === undefined ? -1 : statusList.indexOf(settled);
	check(
		"and the waiting list never gets it back: the frame carries no verdict — the run's own events do",
		settledIndex >= 0 && statusList.slice(settledIndex).every((message) => message.pendingApprovals.length === 0),
		JSON.stringify(statusList.map((message) => message.pendingApprovals.length)),
	);
	// The verdict is not a flag on the frame or the event — it is the result's own text: a grant lets
	// the tool run (whatever its outcome, it is the tool's own result), a denial says so in words.
	check(
		"the outcome reached the lane as the granted call's own execution end",
		wire.items(sessionId).some(
			(message) =>
				message.type === "event" &&
				message.event.type === "tool_execution_end" &&
				message.event.toolCallId === pendingApproval.toolCallId &&
				!resultTextOf(message).includes("denied permission"),
		),
		JSON.stringify(wire.items(sessionId).filter((message) => message.type === "event").map((message) => (message as { event: { type: string } }).event.type)),
	);

	// The run continues, so the answer really did reach the waiting tool call.
	check(
		"the run finished after the answer",
		await until(() => statusesOf(wire, sessionId).slice(answeredFrom).some((message) => !busy(message.phase)), 10_000),
		JSON.stringify(wire.items(sessionId).map((message) => message.type)),
	);
	// The run continues, so the answer really did reach the waiting tool call.
	const sessionView = agent.snapshot(sessionId);
	check("the tool ran and its result is in the session", JSON.stringify(messagesOf(sessionView)).includes("notes.txt"));
	check("the model's closing answer is in the session", JSON.stringify(messagesOf(sessionView)).includes("done"));

	await wire.close();
} finally {
	clearTimeout(roundTripWatchdog);
	await roundTrip.close();
	await rm(settingsHome, { recursive: true, force: true });
	await rm(root, { recursive: true, force: true });
	await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
}

// ---------------------------------------------------------------------------------------------------
// 2. One answer, every window showing the question.
//
// The property this pins: an answer reaches every window on the session, not just the one that gave
// it. A subscription is a *connection × session* pair, so three windows are three connections; one
// connection carries one lane per session, not three. The settled frame tells each lane the question
// left the ledger; the outcome rides the run's own events, which every subscriber hears.
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\nevery window on a session hears how an approval was answered\n");

const sharedWatchdog = deadline("the shared-answer checks", 60_000);

const shared = await openRig();
try {
	// Every window is attached before anything runs, so the request is a difference frame on each of
	// them rather than part of a baseline — which is the path under test.
	const wireClientList: WireClient[] = [];
	for (let index = 0; index < 3; index += 1) {
		const window = await connect(muxUrl(shared.url));
		await window.open(shared.sessionId);
		wireClientList.push(window);
	}
	check("three connections are open on the one session", wireClientList.length === 3);

	check("the prompt was accepted", (await prompt(shared.url, shared.sessionId, "read the notes")) === 202);

	const shown = await Promise.all(
		wireClientList.map((window) => waitForApprovalCount(window, shared.sessionId, 1)),
	);
	const shownLists = shown.map((frame) => frame?.pendingApprovals);
	check(
		"every window was shown the approval",
		shownLists.every((list) => (list?.length ?? 0) === 1),
		JSON.stringify(shownLists.map((list) => list?.length ?? "none")),
	);
	if (shownLists.some((list) => (list?.length ?? 0) !== 1)) {
		throw new Error("the approval request never reached one of the windows");
	}
	const toolCallId = shownLists[0]?.[0]?.toolCallId ?? "";
	if (toolCallId.length === 0) throw new Error("the approval frame named no call");

	const answered = await request(shared.url, "POST", `/api/sessions/${shared.sessionId}/approvals`, {
		answers: [{ toolCallId, approved: true }],
	});
	check("the answer was accepted", answered.status === 200, `status ${answered.status}`);

	// The empty list is what the answer produced, and waiting for it is what puts it in hand: the
	// run's own last status is older than it (the gate's run already ended), so the status alone
	// cannot tell this wait when the answer has landed.
	await Promise.all(
		wireClientList.map((window) => waitForNewApprovalCount(window, shared.sessionId, 0)),
	);

	const reported = wireClientList.map((window) =>
		statusesOf(window, shared.sessionId).find((message) => message.pendingApprovals.length === 0),
	);
	check(
		"every window was told the approval was settled",
		reported.every((frame) => frame !== undefined),
		JSON.stringify(reported.map((frame) => (frame === undefined ? "none" : "settled"))),
	);
	// The verdict is not on the settled frame; it rides the run's own execution events, which every
	// subscriber hears. That is the replacement for the old per-connection answer tables: one fact,
	// one announcer, every reader.
	check(
		"and every window saw the granted call run to its own execution end — not a denial",
		wireClientList.every((window) =>
			window.items(shared.sessionId).some(
				(message) =>
					message.type === "event" &&
					message.event.type === "tool_execution_end" &&
					message.event.toolCallId === toolCallId &&
					!resultTextOf(message).includes("denied permission"),
			),
		),
		JSON.stringify(wireClientList.map((window) => window.items(shared.sessionId).filter((message) => message.type === "event").map((message) => (message as { event: { type: string } }).event.type))),
	);

	await Promise.all(wireClientList.map((window) => window.close().catch(() => {})));
} finally {
	clearTimeout(sharedWatchdog);
	await shared.close();
}

// ---------------------------------------------------------------------------------------------------
// 3. One id, two sessions: an outcome belongs to the session it belongs to.
//
// The case this pins: two sessions whose providers happen to number their calls the same way —
// several Anthropic-compatible endpoints do (`call_0`, `call_1`) — must never hear each other's
// outcomes. Frames are keyed to each session's own lane, and the outcome rides that session's own
// execution events, so one session's grant is structurally unable to arrive on the other's window.
// The scripted transports are told to hand both sessions the same id, which is the case the wire's
// random `toolu_…` ids only make improbable.
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\nan answer reaches only the session it was given on\n");

const crossWatchdog = deadline("the cross-session checks", 60_000);

const cross = await openCrossRig();
try {
	const [firstSession, secondSession] = cross.sessions;
	const first = firstSession!;
	const second = secondSession!;
	const firstWire = await connect(muxUrl(cross.url));
	const secondWire = await connect(muxUrl(cross.url));
	const [firstBaseline, secondBaseline] = await Promise.all([
		firstWire.open(first.id),
		secondWire.open(second.id),
	]);
	check(
		"two sessions on one hub are both watchable",
		firstBaseline.id === first.id && secondBaseline.id === second.id,
	);
	check("and both started idle", firstBaseline.phase === "idle" && secondBaseline.phase === "idle");

	for (const parked of cross.sessions) {
		const accepted = await prompt(cross.url, parked.id, "read the notes");
		if (accepted !== 202) throw new Error(`the prompt was not accepted: ${accepted}`);
	}

	const [firstAsked, secondAsked] = await Promise.all([
		waitForApprovalCount(firstWire, first.id, 1),
		waitForApprovalCount(secondWire, second.id, 1),
	]);
	const firstId = firstAsked?.pendingApprovals[0]?.toolCallId ?? "";
	const secondId = secondAsked?.pendingApprovals[0]?.toolCallId ?? "";
	check("and both approvals carry the same toolCallId", firstId.length > 0 && firstId === secondId, `${firstId} vs ${secondId}`);
	if (firstId.length === 0 || firstId !== secondId) {
		throw new Error("the two sessions did not park on the same id, so the rest of this section cannot run");
	}

	// The first session's answer is a grant; the second session's identical id leaves by a different
	// road — a stop, which no longer denies anything (ADR-0070). Each lane tells its own ending: the
	// grant's tool execution on one, and nothing at all on the other; the stop leaves the call in the
	// ledger as a resumable tail. The banner-taking-down frame is identical on both; the outcomes are
	// what must not cross.
	const granted = await request(cross.url, "POST", `/api/sessions/${first.id}/approvals`, {
		answers: [{ toolCallId: firstId, approved: true }],
	});
	check("the first session's answer was accepted", granted.status === 200, `status ${granted.status}`);

	const stopped = await request(cross.url, "POST", `/api/sessions/${second.id}/abort`);
	check("the second session was aborted", stopped.status === 200, `status ${stopped.status}`);

	await Promise.all([
		waitForNewApprovalCount(firstWire, first.id, 0),
		waitForNewApprovalCount(secondWire, second.id, 0),
	]);

	// The verdict is not on the settled frame — each session's lane tells its own story: the grant ran
	// the tool and wrote its execution events; the stop wrote nothing for the call at all, because
	// the call stays in the ledger for a later continue. Same id, two lanes, two different endings,
	// each on its own side.
	const eventsOf = (wireClient: WireClient, sessionId: string) =>
		wireClient.items(sessionId).filter((message): message is Extract<typeof message, { type: "event" }> => message.type === "event");
	const firstEnd = eventsOf(firstWire, first.id).find(
		(message) => message.event.type === "tool_execution_end" && message.event.toolCallId === firstId,
	);
	const secondEnd = eventsOf(secondWire, second.id).find(
		(message) => message.event.type === "tool_execution_end" && message.event.toolCallId === secondId,
	);
	check(
		"the granted session's lane heard its own call run — the tool's own result, not a denial",
		firstEnd?.event.type === "tool_execution_end" && !resultTextOf(firstEnd).includes("denied permission"),
		JSON.stringify(firstEnd),
	);
	check(
		"the stopped session's lane heard no denial for the other session's grant",
		secondEnd === undefined || !resultTextOf(secondEnd).includes("aborted"),
		JSON.stringify(secondEnd),
	);
	check(
		"and its ledger keeps the call as a resumable tail",
		resumableOf(messagesOf(second.agent.snapshot(second.id))) === true,
		JSON.stringify(second.agent.snapshot(second.id).pendingApprovals),
	);

	await Promise.all([firstWire.close().catch(() => {}), secondWire.close().catch(() => {})]);
} finally {
	clearTimeout(crossWatchdog);
	await cross.close();
}

// ---------------------------------------------------------------------------------------------------
// 4. A parked approval outlives everyone who was showing it.
//
// The phase this covers: a parked bag stays in the orchestrator's table, and with it the queues a
// recovery run must drain — so the question survives as the ledger's, to be answered later or
// carried to the next process. The sidebar row is part of that survival: it keeps reporting the
// question while the bag stands. The ledger's resumable tail is the disk half of the same survival
// (ADR-0113: derived, not stored): a park or an abort leaves it, the answer's recovery run closes
// it, and a fork copies it to a session nobody has opened.
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\na parked approval outlives its host, unanswered and undenied\n");

const parkedWatchdog = deadline("the parked-approval checks", 90_000);

try {
	// Left while parked: the viewer goes, and the question waits for whoever comes back.
	const patient = await openRig();
	try {
		const { wire } = await driveToApproval(patient);
		const parked = patient.sessionId;
		check("the run parked at the approval", patient.agent.snapshot(parked).pendingApprovals.length > 0);
		// 磁盘上的标记退场了（ADR-0113）：同一件事现在从账本尾部现算——与客户端画「继续」用的是
		// 同一个派生。
		check(
			"and its ledger tail is resumable",
			resumableOf(messagesOf(patient.agent.snapshot(parked))) === true,
			JSON.stringify(patient.agent.snapshot(parked).phase),
		);

		// The viewer switches away. Nothing marks the session as "in use" any more — the parked state
		// stays on its own, and the question stays.
		wire.cancel(patient.sessionId);
		check("and the state stayed: the parked bag refuses removal", internalsOf(patient.agent).hasSessionState(parked), String(internalsOf(patient.agent).hasSessionState(parked)));
		// The sidebar's own road: a fresh connection's overview is the hub's current truth.
		// The question outlives the host, so the row must still carry it — a hard zero at the reap
		// is the dot going out while the question stands. The connection stays open to hear the row
		// go quiet once the answer lands.
		const sidebar = await connect(muxUrl(patient.url));
		const overview = await sidebar.waitForConnection((envelope) => envelope.item?.type === "sessions", 8_000);
		const parkedRow = ((overview?.item?.sessions ?? []) as SessionRow[]).find((row) => row.id === parked);
		check(
			"the sidebar row still reports the question with nobody watching",
			parkedRow?.phase === "awaiting_approval",
			JSON.stringify(parkedRow),
		);
		check("the approval is still pending, undenied", patient.agent.snapshot(parked).pendingApprovals.length > 0, "it was denied");
		check(
			"and no denial reached the lane",
			(statusesOf(wire, patient.sessionId).at(-1)?.pendingApprovals.length ?? 0) > 0,
			JSON.stringify(statusesOf(wire, patient.sessionId).map((message) => message.pendingApprovals.length)),
		);

		// The person came back, and the state is the one the parked run left: the queues, the
		// parked flag, exactly what a recovery run must drain. Identity is the orchestrator's private
		// business, so the assertion probes the table the way the other smokes do; the facade answers
		// in pure data and never hands a bag out.
		const entryOf = (): { session?: unknown } | undefined =>
			(patient.agent as unknown as { sessionStateMap: Map<string, { session?: unknown }> }).sessionStateMap.get(parked);
		const liveHalf = entryOf();
		check("the state is still in the table for the returning window", entryOf() !== undefined && internalsOf(patient.agent).hasSessionState(parked), String(internalsOf(patient.agent).hasSessionState(parked)));
		check("whose live half is the same object the parked run left", liveHalf !== undefined && entryOf() === liveHalf);

		const returned = await wire.open(patient.sessionId);
		check(
			"the returning window is shown the approval it must answer",
			returned.pendingApprovals.length === 1,
			JSON.stringify(returned.pendingApprovals),
		);

		const toolCallId = pendingId(wire, patient.sessionId);
		const answered = await request(patient.url, "POST", `/api/sessions/${parked}/approvals`, {
			answers: [{ toolCallId, approved: true }],
		});
		check("the answer was accepted", answered.status === 200, `status ${answered.status}`);

		const settledFrom = statusesOf(wire, patient.sessionId).length;
		check(
			"the approval was settled",
			await until(
				() => statusesOf(wire, patient.sessionId).slice(settledFrom).some((message) => message.pendingApprovals.length === 0),
				8_000,
			),
			JSON.stringify(statusesOf(wire, patient.sessionId).map((message) => message.pendingApprovals.length)),
		);
		check(
			"and the grant reached the lane as the call's own execution end — the tool's result, not a denial",
			await until(
				() =>
					wire.items(patient.sessionId).some(
						(message) =>
							message.type === "event" &&
							message.event.type === "tool_execution_end" &&
							!resultTextOf(message).includes("denied permission"),
					),
				8_000,
			),
			JSON.stringify(wire.items(patient.sessionId).filter((message) => message.type === "event").map((message) => (message as { event: { type: string } }).event.type)),
		);
		check(
			"and the recovery run it started finished",
			await until(() => !busy(patient.agent.snapshot(parked).phase), 8_000),
		);
		check(
			"the tail is no longer resumable once the recovery run closed the call",
			resumableOf(messagesOf(patient.agent.snapshot(parked))) === false,
			JSON.stringify(patient.agent.snapshot(parked).phase),
		);
		check(
			"the row goes quiet on the wire once the answer lands",
			(await sidebar.waitForConnection((envelope) => {
				if (envelope.item?.type !== "session_row") return false;
				const row = envelope.item.session as SessionRow;
				return row.id === parked && row.phase === "idle";
			}, 8_000)) !== undefined,
			JSON.stringify(sidebar.connection().map((envelope) => envelope.item?.type)),
		);
		await sidebar.close().catch(() => {});

		await wire.close().catch(() => {});
		check(
			"the state dispersed once the recovery run finished",
			await until(() => !internalsOf(patient.agent).hasSessionState(parked), 8_000),
			String(internalsOf(patient.agent).hasSessionState(parked)),
		);
	} finally {
		await patient.close();
	}

	// Nobody ever comes back: no grace runs out and nothing is denied — the question hangs, in the
	// ledger and in the state the table keeps, until a later answer or the process itself. That is
	// the cost the grace's deletion was taken for (issue 04 §4), stated here rather than hidden.
	const abandoned = await openRig();
	try {
		const { wire } = await driveToApproval(abandoned);
		const parked = abandoned.sessionId;
		check("the run parked at the approval", abandoned.agent.snapshot(parked).pendingApprovals.length > 0);

		wire.cancel(abandoned.sessionId);
		check("and the state stayed parked", internalsOf(abandoned.agent).hasSessionState(parked), String(internalsOf(abandoned.agent).hasSessionState(parked)));
		// Read the way a returning window would — the in-process snapshot still parks on the question:
		// nobody came back, and nothing denied it.
		check(
			"an approval nobody came back to is never denied",
			await until(() => abandoned.agent.snapshot(parked).pendingApprovals.length === 1, 8_000),
			"the question is not showing",
		);
		const sidebar = await connect(muxUrl(abandoned.url));
		const overview = await sidebar.waitForConnection((envelope) => envelope.item?.type === "sessions", 8_000);
		const parkedRow = ((overview?.item?.sessions ?? []) as SessionRow[]).find((row) => row.id === parked);
		check(
			"and the row keeps reporting a question nobody came back to",
			parkedRow?.phase === "awaiting_approval",
			JSON.stringify(parkedRow),
		);
		await sidebar.close().catch(() => {});
		await wire.close().catch(() => {});
	} finally {
		await abandoned.close();
	}

	// The marker's second ending: an abort stops without abandoning (ADR-0070) — the dangling call
	// stays in the ledger and the marker stays set, but the bag is dispersed and the queue dropped.
	const aborted = await openRig();
	try {
		const { wire } = await driveToApproval(aborted);
		const parked = aborted.sessionId;
		check("the run parked at the approval", aborted.agent.snapshot(parked).pendingApprovals.length > 0);
		check("the tail is resumable", resumableOf(messagesOf(aborted.agent.snapshot(parked))) === true);

		const stopped = await request(aborted.url, "POST", `/api/sessions/${parked}/abort`);
		check("the abort was accepted", stopped.status === 200, String(stopped.status));
		check(
			"the stop leaves the tail resumable instead of denying it",
			resumableOf(messagesOf(aborted.agent.snapshot(parked))) === true,
			JSON.stringify(aborted.agent.snapshot(parked).phase),
		);
		check("and it dispersed the state with it", await until(() => !internalsOf(aborted.agent).hasSessionState(parked), 8_000), String(internalsOf(aborted.agent).hasSessionState(parked)));
		await wire.close().catch(() => {});
	} finally {
		await aborted.close();
	}

	// A fork of a parked session is parked itself: the ledger's dangling call is copied whole, so the
	// marker travels with it — and the fork's row lights up with no hold ever opening it.
	const forked = await openRig();
	try {
		const { wire } = await driveToApproval(forked);
		const parked = forked.sessionId;
		check("the run parked at the approval", forked.agent.snapshot(parked).pendingApprovals.length > 0);

		// Attached before the fork, so the row's first publish is heard rather than raced. The
		// overview is the registration proof: it is sent once the mux owns the connection, so a
		// publish after it cannot miss this connection.
		const sidebar = await connect(muxUrl(forked.url));
		await sidebar.waitForConnection((envelope) => envelope.item?.type === "sessions", 8_000);
		const created = await request(forked.url, "POST", `/api/sessions/${parked}/forks`, { entryId: null });
		const forkId = ((created.payload ?? {}) as { sessionId?: string }).sessionId ?? "";
		check("the fork was created", created.status === 201 && forkId.length > 0, String(created.status));
		if (forkId.length === 0) throw new Error("the fork was not created, so the rest of this rig cannot run");
		const forkSnapshot = forked.agent.snapshot(forkId);
		check(
			"the fork's ledger tail is resumable",
			resumableOf(messagesOf(forkSnapshot)) === true,
			JSON.stringify(forkSnapshot.phase),
		);
		const forkRowFrame = await sidebar.waitForConnection(
			(envelope) => envelope.item?.type === "session_row" && (envelope.item.session as SessionRow).id === forkId,
			8_000,
		);
		const forkRow = forkRowFrame?.item?.session as SessionRow | undefined;
		check(
			"the fork's row is idle, untouched by any host",
			forkRow?.phase === "idle",
			JSON.stringify(forkRow),
		);
		await sidebar.close().catch(() => {});
		await wire.close().catch(() => {});
	} finally {
		await forked.close();
	}
} finally {
	clearTimeout(parkedWatchdog);
}

// ---------------------------------------------------------------------------------------------------
// 5. A restart: the question survives, and so does the resumable tail.
//
// The property this pins under the end-restart architecture (ADR-0005 §5, ADR-0070): the session file
// is the only state, so the dangling call survives the restart — but approval belongs to the live
// process, so the new process shows a *continue* banner rather than an approval card. Resuming
// re-runs the pass, the call goes through the gate again, and only then does the question appear.
// The sidebar row says nothing about continuing (ADR-0113): the window derives it from the messages
// once it has the baseline, and the cold overview is left saying the session is idle. What must NOT
// survive is a memory-resident promise: the child is a real `serve.ts` over the same agent home and
// working directory, so it can only see what the first one left on disk.
// (The answer itself is not exercised: the child speaks to real providers.)
//
// The rig's one subtlety is the store: the in-process halves used to point their own store root
// while the child only knows `MY_AGENT_HOME/sessions`. With `setSessionsDir` gone the store derives
// from `settingsHome` (`<settingsHome>/sessions`, 分层重构 §5.2), so one scratch home names the same
// files for both roads: the parent passes it to `start`, the child's env points at the home. The
// switch is safe because the sections above are done with the store they shared.
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\nan approval survives a restart as the question it still is\n");

const restartWatchdog = deadline("the restart checks", 90_000);

const restartRoot = await mkdtemp(join(tmpdir(), "my-agent-approval-restart-"));
const restartHome = await mkdtemp(join(tmpdir(), "my-agent-approval-restart-home-"));
// One home for both processes: the rows the parent's prompt resolves are the rows the child reads.
// 单端口注入（ADR-0036）：本站点没有会话文件对，storeDir 落到 restartHome/sessions——正是子进程
// 经 MY_AGENT_HOME 读到的同一布局。
new ModelManager({ agentRepository: new AgentFileStore({ home: restartHome, storeDir: join(restartHome, "sessions") }) }).replaceRows(modelConfigList);
const restartFake = createFakeTransport();
const first = await start({ cwd: restartRoot, port: 0, modelPort: restartFake.modelPort, settingsHome: restartHome });
let restartSessionId = "";
try {
	// Startup selects nothing — there is no landing question at all — so the session this half drives
	// is the one an explicit creation returned.
	// Birth 即第一条消息（ADR-0021），这次 birth run 自己落定（剧本队列为空 → 一条瞬时错误消息，
	// 不耗剧本）；工具调用的剧本因此在 birth 之后、prompt 之前才上队。
	const created = await request(first.url, "POST", "/api/sessions", {
		text: "the restart conversation",
		model: "anthropic",
		modelId: "claude-sonnet-4-5",
	});
	restartSessionId = ((created.payload ?? {}) as { sessionId?: string }).sessionId ?? "";
	check("the restart session was created", created.status === 201 && restartSessionId.length > 0, String(created.status));

	const turned = await request(first.url, "PATCH", "/api/settings", {
		patch: { approval: { read: true } },
	});
	check("the read tool was put behind the gate", turned.status === 200, String(turned.status));
	restartFake.setResponses([
		fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })),
		fakeAssistantMessage("done"),
	]);
	check("the prompt was accepted", (await prompt(first.url, restartSessionId, "read the notes")) === 202);
	// 停驻要等运行真的结束：账本尾部的「可继续」在运行在飞时也成立（最后一条是 user），所以判据是
	// 阶段落到「本进程内停在闸门上」。窗口画「继续」时同样隔着 `streaming`（ADR-0113）。
	const parked = await until(() => first.agent.snapshot(restartSessionId).phase === "awaiting_approval", 15_000);
	check("the run parked on the gate", parked, JSON.stringify(first.agent.snapshot(restartSessionId).phase));
	check(
		"and the ledger tail is resumable",
		resumableOf(messagesOf(first.agent.snapshot(restartSessionId))) === true,
		JSON.stringify(first.agent.snapshot(restartSessionId).phase),
	);
} finally {
	await first.close();
}

// `serve.ts` refuses `--port 0`, so the child needs a real one; readiness is polled off `/api/health`,
// never parsed out of a child's stdout (its shutdown handler owns that stream).
const childPort = await freePort();
const child = spawn(
	process.execPath,
	[join("packages", "app", "scripts", "serve.ts"), "--workDir", restartRoot, "--port", String(childPort)],
	{
		stdio: "ignore",
		env: {
			...process.env,
			// Explicit, never inherited-by-luck: the child must read the same sessions the parent wrote.
			MY_AGENT_HOME: restartHome,
		},
	},
);
try {
	const childBase = `http://127.0.0.1:${childPort}`;
	let healthy = false;
	{
		const end = Date.now() + 15_000;
		while (Date.now() < end) {
			try {
				if ((await fetch(`${childBase}/api/health`)).ok) {
					healthy = true;
					break;
				}
			} catch {
				// not up yet
			}
			await sleep(100);
		}
	}
	check("the second process answered /api/health", healthy);

	if (healthy) {
		// The cold read comes first, on a connection that opens nothing: the overview is the seed's
		// own answer, and the parked row must light up from the snapshot's marker — no host, no
		// replay, no ledger pairing. This is the sidebar's first glance after a restart.
		const sidebar = await connect(muxUrl(childBase));
		const overview = await sidebar.waitForConnection((envelope) => envelope.item?.type === "sessions", 8_000);
		const coldRow = ((overview?.item?.sessions ?? []) as SessionRow[]).find((row) => row.id === restartSessionId);
		check(
			"the cold overview leaves the parked session idle",
			coldRow?.phase === "idle",
			JSON.stringify(coldRow),
		);
		check(
			"and the row reports no approval before a run exists to park on it",
			coldRow?.phase === "idle",
			JSON.stringify(coldRow),
		);
		await sidebar.close().catch(() => {});

		const wire = await connect(muxUrl(childBase));
		const baseline = await wire.open(restartSessionId);
		check(
			"the new process offers continue rather than an approval",
			baseline.pendingApprovals.length === 0 && resumableOf(messagesOf(baseline)) === true,
			JSON.stringify({ pending: baseline.pendingApprovals, resumable: resumableOf(messagesOf(baseline)) }),
		);
		check(
			"and the session still holds the call that was parked",
			JSON.stringify(messagesOf(baseline)).includes("notes.txt"),
			String(JSON.stringify(messagesOf(baseline)).length),
		);
		// 「继续」重新过闸门：审批这时才出现，因为它是本进程内运行停在闸门上这件事。
		const resumed = await request(childBase, "POST", `/api/sessions/${restartSessionId}/resume`);
		check("continue is accepted", resumed.status === 202, String(resumed.status));
		const asked = await waitForApprovalCount(wire, restartSessionId, 1);
		check(
			"and only then does the question appear",
			(asked?.pendingApprovals.length ?? 0) === 1,
			JSON.stringify(asked?.pendingApprovals),
		);
		await wire.close().catch(() => {});
	}
} finally {
	const exited = new Promise<boolean>((resolve) => child.once("exit", () => resolve(true)));
	// On POSIX this rides into `serve.ts`'s own SIGTERM handler; on Windows the request terminates the
	// child outright. Either way the exit must arrive, which is the part a shell depends on.
	child.kill("SIGTERM");
	await Promise.race([exited, sleep(5_000)]);
	clearTimeout(restartWatchdog);
	await rm(restartRoot, { recursive: true, force: true });
	await rm(restartHome, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------------
// 6. Three questions from one response are one frame down and one request up.
//
// The property this pins: a response that parks on three gated calls must reach the window as one
// approval frame, and its three answers must leave as one request. Anything less either makes the
// window stitch the same batch out of three frames or lets the recovery pass orphan two of the calls.
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\nthree gated calls travel as one batch\n");

const batchWatchdog = deadline("the batch approval checks", 60_000);
const batchRig = await openBatchRig();
try {
	const wire = await connect(muxUrl(batchRig.url));
	await wire.open(batchRig.sessionId);
	check("the prompt was accepted", (await prompt(batchRig.url, batchRig.sessionId, "read three notes")) === 202);

	const asked = await waitForApprovalCount(wire, batchRig.sessionId, 3);
	const askedList = asked?.pendingApprovals ?? [];
	check(
		"one frame carried the whole batch",
		askedList.length === 3,
		JSON.stringify(asked),
	);
	if (askedList.length !== 3) {
		throw new Error("the three calls did not arrive as one frame, so the rest of this section cannot run");
	}
	const ids = askedList.map((request) => request.toolCallId);
	check("the frame names three distinct calls", new Set(ids).size === 3, JSON.stringify(ids));
	check(
		"and the batch was announced once, as one list",
		statusesOf(wire, batchRig.sessionId).filter((message) => message.pendingApprovals.length === 3).length === 1,
		JSON.stringify(wire.items(batchRig.sessionId).map((message) => message.type)),
	);

	const answered = await request(batchRig.url, "POST", `/api/sessions/${batchRig.sessionId}/approvals`, {
		answers: askedList.map((request) => ({ toolCallId: request.toolCallId, approved: true })),
	});
	check("one request answered all three", answered.status === 200, `status ${answered.status}`);

	const settled = await waitForNewApprovalCount(wire, batchRig.sessionId, 0);
	check(
		"one state frame took all three out of the list",
		settled !== undefined && settled.pendingApprovals.length === 0,
		JSON.stringify(settled),
	);

	const batchEnd = Date.now() + 10_000;
	let messages = "";
	for (;;) {
		messages = JSON.stringify(messagesOf(batchRig.agent.snapshot(batchRig.sessionId)));
		if (messages.includes("all three closed") || Date.now() > batchEnd) break;
		await sleep(50);
	}
	check("all three tools ran", ["one.txt", "two.txt", "three.txt"].every((path) => messages.includes(path)), messages);
	check("none was closed as an unanswered orphan", !messages.includes("left unanswered"), messages);
	check("and the model answered after the three results", messages.includes("all three closed"), "");
	await wire.close();
} finally {
	clearTimeout(batchWatchdog);
	await batchRig.close();
}

// ---------------------------------------------------------------------------------------------------
// 7. 一批里只要有一条受闸，整批停驻：一个结果都不写，问题只有受闸的那条。
//
// 停驻是原子的（ADR-0090 决定 3）：悬空的是整批，问题集合 = 悬空 ∩ 受闸，所以停在闸门上时账本里
// 一条 `toolResult` 都没有——不存在「不受闸的兄弟已经跑掉」这种中间态。批了之后整批一起跑，模型
// 拿到三条结果再作答。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\na batch with one gated call parks whole and asks once\n");

const suspendedWatchdog = deadline("the suspended batch checks", 60_000);
const suspendedRig = await openSuspendedBatchRig();
try {
	const wire = await connect(muxUrl(suspendedRig.url));
	await wire.open(suspendedRig.sessionId);
	check(
		"the prompt was accepted",
		(await prompt(suspendedRig.url, suspendedRig.sessionId, "read, glob, and grep")) === 202,
	);

	const asked = await waitForApprovalCount(wire, suspendedRig.sessionId, 1);
	const askedList = asked?.pendingApprovals ?? [];
	check(
		"one question, and it is the gated call",
		askedList.length === 1 &&
			askedList[0]?.toolName === "read" &&
			JSON.stringify(askedList[0]?.args).includes("gated.txt"),
		JSON.stringify(askedList),
	);

	// 停在闸门上那一刻的账本：整批一条结果都没有。兄弟调用不是「先跑了」，而是与受闸那条一起悬着。
	const parked = messagesOf(suspendedRig.agent.snapshot(suspendedRig.sessionId));
	const parkedResults = parked.filter((message) => message.role === "toolResult");
	check(
		"and nothing in the batch has a result while it is parked",
		parkedResults.length === 0,
		JSON.stringify(parkedResults.map((message) => ({ toolName: message.toolName, content: message.content }))),
	);

	const answered = await request(suspendedRig.url, "POST", `/api/sessions/${suspendedRig.sessionId}/approvals`, {
		answers: askedList.map((question) => ({ toolCallId: question.toolCallId, approved: true })),
	});
	check("the one answer was accepted", answered.status === 200, `status ${answered.status}`);

	await waitForNewApprovalCount(wire, suspendedRig.sessionId, 0);
	const closedEnd = Date.now() + 10_000;
	let closed = "";
	for (;;) {
		closed = JSON.stringify(messagesOf(suspendedRig.agent.snapshot(suspendedRig.sessionId)));
		if (closed.includes("the suspended batch closed") || Date.now() > closedEnd) break;
		await sleep(50);
	}
	const afterAnswer = messagesOf(suspendedRig.agent.snapshot(suspendedRig.sessionId)).filter(
		(message): message is ToolResultMessage => message.role === "toolResult",
	);
	check(
		"all three calls were closed after the answer",
		afterAnswer.length === 3,
		JSON.stringify(afterAnswer.map((message) => ({ toolName: message.toolName, isError: message.isError }))),
	);
	check(
		"and every one of them succeeded",
		afterAnswer.length === 3 && afterAnswer.every((message) => message.isError !== true),
		JSON.stringify(
			afterAnswer.map((message) => ({ toolName: message.toolName, isError: message.isError, content: message.content })),
		),
	);
	// 顺序按调用顺序（spec「一批的结果按调用顺序落地」）：read(gated) → glob → grep。
	const answerOrder = JSON.stringify(afterAnswer.map((message) => message.toolName));
	check(
		"and they landed in call order",
		answerOrder === JSON.stringify(["read", "glob", "grep"]),
		JSON.stringify(afterAnswer.map((message) => ({ toolName: message.toolName, content: message.content }))),
	);
	check("and the model answered after the three results", closed.includes("the suspended batch closed"), "");
	await wire.close();
} finally {
	clearTimeout(suspendedWatchdog);
	await suspendedRig.close();
}

// ---------------------------------------------------------------------------------------------------
// 8. 拒绝即作废：只要有一条被拒，整批关闭，已允许的也不执行（ADR-0090 决定 4）。
//
// 批是一个决定：停驻时一个结果都不写（上一节的前提）；答案里出现一条 `approved: false`，整批关闭
// ——被拒那条得到用户/默认拒绝理由，其余写「同批被否决」。兄弟调用本来会跑，现在它们的真实内容
// 一个字都不该出现：下面用真文件与真匹配断言「没读到」，而不是只读错误标志。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\none denial vetoes the whole batch\n");

const vetoWatchdog = deadline("the vetoed-batch checks", 60_000);
const vetoRig = await openSuspendedBatchRig();
try {
	const wire = await connect(muxUrl(vetoRig.url));
	await wire.open(vetoRig.sessionId);
	check(
		"the prompt was accepted",
		(await prompt(vetoRig.url, vetoRig.sessionId, "read, glob, and grep")) === 202,
	);

	const asked = await waitForApprovalCount(wire, vetoRig.sessionId, 1);
	const askedList = asked?.pendingApprovals ?? [];
	check(
		"the batch parked on its one gated call",
		askedList.length === 1 && askedList[0]?.toolName === "read",
		JSON.stringify(askedList),
	);

	// 前提（上一节已断言，这里保留一句）：停驻时整批一个结果都没有。
	const parkedResults = messagesOf(vetoRig.agent.snapshot(vetoRig.sessionId)).filter((message) => message.role === "toolResult");
	check(
		"and nothing in the batch has a result while it is parked",
		parkedResults.length === 0,
		JSON.stringify(parkedResults.map((message) => ({ toolName: message.toolName, content: message.content }))),
	);

	const answered = await request(vetoRig.url, "POST", `/api/sessions/${vetoRig.sessionId}/approvals`, {
		answers: askedList.map((question) => ({ toolCallId: question.toolCallId, approved: false })),
	});
	check("the deny was accepted", answered.status === 200, `status ${answered.status}`);

	await waitForNewApprovalCount(wire, vetoRig.sessionId, 0);
	const vetoEnd = Date.now() + 10_000;
	let vetoMessages = "";
	for (;;) {
		vetoMessages = JSON.stringify(messagesOf(vetoRig.agent.snapshot(vetoRig.sessionId)));
		if (vetoMessages.includes("the suspended batch closed") || Date.now() > vetoEnd) break;
		await sleep(50);
	}
	const vetoResults = messagesOf(vetoRig.agent.snapshot(vetoRig.sessionId)).filter(
		(message): message is ToolResultMessage => message.role === "toolResult",
	);
	const vetoTextOf = (message: ToolResultMessage): string => JSON.stringify(message.content);
	const deniedResult = vetoResults.find((message) => message.toolName === "read");
	const vetoedResults = vetoResults.filter((message) => message.toolName !== "read");
	check(
		"the whole batch was closed",
		vetoResults.length === 3,
		JSON.stringify(vetoResults.map((message) => ({ toolName: message.toolName, isError: message.isError }))),
	);
	check(
		"the denied call got the refusal as its result",
		deniedResult?.isError === true &&
			JSON.stringify(deniedResult.content).includes("denied permission to run read"),
		JSON.stringify(deniedResult?.content),
	);
	check(
		"and the two siblings were vetoed rather than run",
		vetoedResults.length === 2 &&
			vetoedResults.every((message) => message.isError === true && vetoTextOf(message).includes("vetoed")),
		JSON.stringify(vetoedResults.map((message) => vetoTextOf(message))),
	);
	// 「一条都不执行」读作「真实内容一个字都没出现」：glob 本来会匹配到 note.md，grep 本来会读到它的
	// 内容——被否决之后这两件都没有发生。
	check(
		"nothing ran: the glob never saw the real match",
		!vetoedResults.some((message) => vetoTextOf(message).includes("note.md")),
		JSON.stringify(vetoedResults.map((message) => vetoTextOf(message))),
	);
	check(
		"and the grep never searched the real file",
		!vetoedResults.some((message) => vetoTextOf(message).includes("note")),
		JSON.stringify(vetoedResults.map((message) => vetoTextOf(message))),
	);
	check(
		"nothing is left pending after the veto",
		vetoRig.agent.snapshot(vetoRig.sessionId).pendingApprovals.length === 0,
		JSON.stringify(vetoRig.agent.snapshot(vetoRig.sessionId).pendingApprovals),
	);
	check("and the model answered after the three results", vetoMessages.includes("the suspended batch closed"), "");
	await wire.close();
} finally {
	clearTimeout(vetoWatchdog);
	await vetoRig.close();
}

// ---------------------------------------------------------------------------------------------------
// 9. 坏参数批不弹卡片：一条准备不出来，整批作废，运行照常继续。
//
// 准备阶段的失败是数据而不是问题（ADR-0087）：整批一条都不执行，每条都写错误结果——坏那条写它自己
// 的校验错误，其余写「同批没跑」——而且**从不**变成审批卡片。模型在同一轮里拿到结果后继续，运行
// 没有停。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\na batch with bad arguments asks nothing\n");

const badArgsWatchdog = deadline("the bad-arguments batch checks", 60_000);
const badArgsRig = await openMixedBatchRig();
try {
	const wire = await connect(muxUrl(badArgsRig.url));
	await wire.open(badArgsRig.sessionId);
	check(
		"the prompt was accepted",
		(await prompt(badArgsRig.url, badArgsRig.sessionId, "read, glob, and a broken read")) === 202,
	);

	const runEnd = Date.now() + 10_000;
	let messages = "";
	for (;;) {
		messages = JSON.stringify(messagesOf(badArgsRig.agent.snapshot(badArgsRig.sessionId)));
		if (messages.includes("the mixed batch closed") || Date.now() > runEnd) break;
		await sleep(50);
	}
	await until(() => badArgsRig.agent.snapshot(badArgsRig.sessionId).phase === "idle", 10_000);

	// 不是一次快照：这一轮里通道上的**每一帧**都不得报出待审批，整轮结束后也没有留下问题。
	// 先等这一轮的收尾状态帧（phase 回到 idle）：快照说 idle 只代表服务端写完了，帧到客户端还有一个
	// 排空的距离；把「读得太早」当成「一帧都没有」，这条断言就会在更快的运行上随机失败。
	await wire.waitFor(badArgsRig.sessionId, (message) => message.type === "status" && message.phase === "idle", 5_000);
	const laneStatusList = statusesOf(wire, badArgsRig.sessionId);
	check(
		"no approval question ever appeared on the lane",
		laneStatusList.length > 0 && laneStatusList.every((message) => message.pendingApprovals.length === 0),
		JSON.stringify(laneStatusList.map((message) => message.pendingApprovals)),
	);
	check(
		"and the snapshot holds no pending approval",
		badArgsRig.agent.snapshot(badArgsRig.sessionId).pendingApprovals.length === 0,
		JSON.stringify(badArgsRig.agent.snapshot(badArgsRig.sessionId).pendingApprovals),
	);

	const results = messagesOf(badArgsRig.agent.snapshot(badArgsRig.sessionId)).filter(
		(message): message is ToolResultMessage => message.role === "toolResult",
	);
	const textOfResult = (message: ToolResultMessage): string => JSON.stringify(message.content);
	const validationResults = results.filter((message) => textOfResult(message).includes("Validation failed for tool"));
	check(
		"all three calls were closed",
		results.length === 3,
		JSON.stringify(results.map((message) => ({ toolName: message.toolName, isError: message.isError }))),
	);
	check(
		"the bad-argument call got its validation error",
		validationResults.length === 1 && validationResults[0]?.isError === true,
		JSON.stringify(validationResults.map((message) => textOfResult(message))),
	);
	check(
		"and the other two say the batch did not run",
		results.length === 3 &&
			results
				.filter((message) => !textOfResult(message).includes("Validation failed for tool"))
				.every((message) => message.isError === true && textOfResult(message).includes("another call in the same batch")),
		JSON.stringify(results.map((message) => textOfResult(message))),
	);
	check("the run carried on: the model answered after the aborted batch", messages.includes("the mixed batch closed"), "");
	await wire.close();
} finally {
	clearTimeout(badArgsWatchdog);
	await badArgsRig.close();
}

// ---------------------------------------------------------------------------------------------------
// 10. 批准备中途中止：一条结果都不写、一条事件都不发、一个工具都不跑。
//
// 准备是同步的，中间没有可插入的 await，所以这里直接驱动工具服务，用两种入口把「中止落在准备中」
// 造出来：signal 已中止时进入，以及第一件在准备时（参数校验读取参数那一刻）同步中止。后一种是本票
// 改变的语义——旧实现会给已准备好的那件写下 `Operation aborted`，新实现一条结果都不写，悬空调用
// 留给下一次运行的恢复遍（ADR-0005 §5 的「只停不弃」）。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\nan aborted batch writes nothing\n");

const abortedBatchWatchdog = deadline("the aborted-batch checks", 60_000);
const abortedBatchRig = await openMixedBatchRig();
try {
	let fixtureRuns = 0;
	// 一只会让「跑过没有」可观察的工具：它进了自己的代码就计数，所以「没跑」是零而不是猜。
	const fixture: Tool = {
		name: "abort_fixture",
		label: "abort_fixture",
		description: "counts the runs it is entered for",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		execute: async () => {
			fixtureRuns += 1;
			return { content: [{ type: "text", text: "ran" }], details: {} };
		},
	};
	const internals = internalsOf(abortedBatchRig.agent);
	internals.toolManager.register(fixture);
	const eventList: AgentSessionEvent[] = [];
	abortedBatchRig.agent.subscribe({}, abortedBatchRig.sessionId, { event: (event) => eventList.push(event) });
	const sessionState = internals.sessionStateOf(abortedBatchRig.session);

	// (a) 已经中止的 signal 进入：一件都不准备，判定段两个标志都是假。
	const preAbortedController = new AbortController();
	preAbortedController.abort();
	const preAbortedToolCallList = [fakeToolCall("abort_fixture", { path: "first" }, { id: "call_pre_aborted" })];
	const preAborted = await internals.toolManager.beforeExecuteToolCalls(
		preAbortedToolCallList,
		[fixture],
		internals.approvalsOf(abortedBatchRig.session),
		preAbortedController.signal,
	);
	check(
		"a batch entered with an aborted signal is neither suspended nor failed",
		!preAborted.suspended && !preAborted.hasArgumentError,
		JSON.stringify(preAborted),
	);
	const preAbortedRun = await internals.toolManager.executeToolCalls(
		preAbortedToolCallList,
		[fixture],
		abortedBatchRig.session.cwd,
		preAbortedController.signal,
		sessionState,
		abortedBatchRig.session,
		internals.handleEvent,
	);
	check(
		"a batch entered with an aborted signal writes nothing",
		preAbortedRun.messages.length === 0,
		JSON.stringify(preAbortedRun.messages),
	);

	// (b) 中止落在准备中：第一件的参数读取触发中止，第二件根本没被准备。
	const midPrepController = new AbortController();
	const abortingArguments: Record<string, string> = {};
	Object.defineProperty(abortingArguments, "path", {
		enumerable: true,
		get: () => {
			midPrepController.abort();
			return "first";
		},
	});
	const midPrepToolCallList = [
		fakeToolCall("abort_fixture", abortingArguments, { id: "call_aborted_first" }),
		fakeToolCall("abort_fixture", { path: "second" }, { id: "call_aborted_second" }),
	];
	const midPrep = await internals.toolManager.beforeExecuteToolCalls(
		midPrepToolCallList,
		[fixture],
		internals.approvalsOf(abortedBatchRig.session),
		midPrepController.signal,
	);
	check(
		"an abort landing during preparation is reported as an argument error",
		midPrep.hasArgumentError,
		JSON.stringify(midPrep),
	);
	const midPrepRun = await internals.toolManager.abortToolCallBatch(
		midPrepToolCallList,
		[fixture],
		midPrepController.signal,
		sessionState,
		abortedBatchRig.session,
		internals.handleEvent,
	);
	const midPrepMessageList = midPrepRun.messages;
	check(
		"an abort landing during preparation writes nothing either",
		midPrepMessageList.length === 0,
		JSON.stringify(midPrepMessageList.map((message) => ({ toolName: message.toolName, content: message.content }))),
	);
	check(
		"so the prepared call is not closed as 'Operation aborted'",
		!JSON.stringify(midPrepMessageList).includes("Operation aborted"),
		JSON.stringify(midPrepMessageList.map((message) => message.content)),
	);
	check(
		"no tool execution was announced",
		eventList.every((event) => event.type !== "tool_execution_start"),
		JSON.stringify(eventList.map((event) => event.type)),
	);
	check("the fixture was never entered", fixtureRuns === 0, String(fixtureRuns));
	check(
		"and the ledger gained no tool result",
		messagesOf(abortedBatchRig.agent.snapshot(abortedBatchRig.sessionId)).every((message) => message.role !== "toolResult"),
		JSON.stringify(
			messagesOf(abortedBatchRig.agent
				.snapshot(abortedBatchRig.sessionId)).filter((message) => message.role === "toolResult"),
		),
	);
} finally {
	clearTimeout(abortedBatchWatchdog);
	await abortedBatchRig.close();
}

// ---------------------------------------------------------------------------------------------------
// 11. 停驻期间把闸打开：卡片消失，而「继续」仍可达（ADR-0090 后果 · E4）。
//
// 「继续」的拒绝条件必须与**真的有问题在等**同源，而不是与停驻标志同源：停驻时标志为真，改模式
// 之后问题集（悬空 ∩ 受闸）已空、`phase` 回到 idle、卡片消失——这时再点「继续」不能 409，否则
// 界面给的那条路是死的。恢复遍按新规则把这些悬空调用当非受闸自动放行，所以「继续」等于**不经过
// 审批就执行了它们**，与「停驻期间把闸打开」的语义一致（ADR-0090 后果）。
//
// 旧 `toolCallId` 的答案仍被端点 409 拒绝：没有卡片就没有可答的东西。这条断言放在「继续」之前
// ——那之后它命中的是「调用已经关闭」，钉不住端点对问题集的覆盖校验。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\nungating a parked batch leaves continue the way through\n");

const ungatedResumeWatchdog = deadline("the un-gated resume checks", 60_000);
const ungatedResumeRig = await openSuspendedBatchRig();
try {
	const wire = await connect(muxUrl(ungatedResumeRig.url));
	await wire.open(ungatedResumeRig.sessionId);
	check(
		"the prompt was accepted",
		(await prompt(ungatedResumeRig.url, ungatedResumeRig.sessionId, "read, glob, and grep")) === 202,
	);

	// 第一步：停驻。一个问题、一个结果都没有——「真的有问题在等」的前提。
	const asked = await waitForApprovalCount(wire, ungatedResumeRig.sessionId, 1);
	const askedList = asked?.pendingApprovals ?? [];
	check(
		"the batch parked on its one gated call",
		askedList.length === 1 && askedList[0]?.toolName === "read",
		JSON.stringify(askedList),
	);
	const parkedResults = messagesOf(ungatedResumeRig.agent
		.snapshot(ungatedResumeRig.sessionId)).filter((message) => message.role === "toolResult");
	check(
		"and nothing in the batch has a result while it is parked",
		parkedResults.length === 0,
		JSON.stringify(parkedResults.map((message) => ({ toolName: message.toolName, content: message.content }))),
	);

	// 第二步：问题还在等时「继续」是 409——这条不变，本票不放松它。
	const refused = await request(ungatedResumeRig.url, "POST", `/api/sessions/${ungatedResumeRig.sessionId}/resume`);
	check("while the question stands, continue is refused", refused.status === 409, `status ${refused.status}`);

	// 第三步：把闸打开。派生立刻变：卡片消失、阶段回 idle、账本尾部仍可继续。
	internalsOf(ungatedResumeRig.agent).toolManager.applyToolDefaults({ approval: { read: false } });
	const ungated = ungatedResumeRig.agent.snapshot(ungatedResumeRig.sessionId);
	check(
		"the card is gone once the call is no longer gated",
		ungated.pendingApprovals.length === 0,
		JSON.stringify(ungated.pendingApprovals),
	);
	check("and the phase is back to idle", ungated.phase === "idle", ungated.phase);
	check("and the tail is still resumable", resumableOf(messagesOf(ungated)) === true, String(resumableOf(messagesOf(ungated))));

	const lateAnswer = await request(ungatedResumeRig.url, "POST", `/api/sessions/${ungatedResumeRig.sessionId}/approvals`, {
		answers: askedList.map((question) => ({ toolCallId: question.toolCallId, approved: true })),
	});
	check("an answer for the un-gated call is still refused", lateAnswer.status === 409, `status ${lateAnswer.status}`);

	const continued = await request(ungatedResumeRig.url, "POST", `/api/sessions/${ungatedResumeRig.sessionId}/resume`);
	check("continue is accepted once the question is gone", continued.status === 202, `status ${continued.status}`);

	// 恢复遍把三条当成非受闸的悬空调用一并放行：三条结果齐全、全部成功、没有一条被当孤儿关闭，
	// 模型拿到它们之后再作答（第二段剧本）。
	const settledEnd = Date.now() + 10_000;
	let closedLedger = "";
	for (;;) {
		closedLedger = JSON.stringify(messagesOf(ungatedResumeRig.agent.snapshot(ungatedResumeRig.sessionId)));
		if (closedLedger.includes("the suspended batch closed") || Date.now() > settledEnd) break;
		await sleep(50);
	}
	const resumedResults = messagesOf(ungatedResumeRig.agent
		.snapshot(ungatedResumeRig.sessionId)).filter((message): message is ToolResultMessage => message.role === "toolResult");
	check(
		"the resumed pass closed all three calls",
		resumedResults.length === 3,
		JSON.stringify(resumedResults.map((message) => ({ toolName: message.toolName, isError: message.isError }))),
	);
	check(
		"and every one of them succeeded",
		resumedResults.length === 3 && resumedResults.every((message) => message.isError !== true),
		JSON.stringify(
			resumedResults.map((message) => ({ toolName: message.toolName, isError: message.isError, content: message.content })),
		),
	);
	check(
		"none of them was closed as an unanswered orphan",
		!closedLedger.includes("was left unanswered"),
		closedLedger,
	);
	check("and the model answered after the three results", closedLedger.includes("the suspended batch closed"), "");
	await wire.close();
} finally {
	clearTimeout(ungatedResumeWatchdog);
	await ungatedResumeRig.close();
}

process.stdout.write(failures === 0 ? "\napproval ok\n" : `\n${failures} FAILED\n`);
process.exitCode = failures === 0 ? 0 : 1;

// ---------------------------------------------------------------------------------------------------
// The apparatus: one graph per section, and the rigs built on it.
// ---------------------------------------------------------------------------------------------------

/** One server over an orchestrator: the real routes and the mux in front of them, the way `start` wires it. */
interface Graph {
	url: string;
	muxServer: MuxServer;
	agent: Agent;
	close(): Promise<void>;
}

async function serve(agent: Agent, cwd: string): Promise<Graph> {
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
		muxServer,
		agent,
		close: async () => {
			muxServer.close();
			await agent.closeAll();
			await httpServerHandle.close();
		},
	};
}

interface Rig {
	root: string;
	agent: Agent;
	/** The id the mount created — what every id-keyed call below names. */
	sessionId: string;
	/** The session the mount created — the one the orchestrator's table should hold. */
	session: Session;
	url: string;
	close(): Promise<void>;
}

/**
 * One isolated server: a hub over a session it runs on a scripted transport, and the real routes and
 * mux in front of it.
 *
 * Only the transport is a stand-in. The session is mounted the way the real process mounts one, so
 * that every hold below — the viewer's and the ones the parked-approval sections drive — is a real hold through the hub.
 */
async function openRig(): Promise<Rig> {
	const root = await mkdtemp(join(tmpdir(), "my-agent-approval-"));
	const transport = createFakeTransport();
	transport.setResponses([
		fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })),
		fakeAssistantMessage("done"),
	]);
	// The hub's one orchestrator sends through the scripted transport, so the session it is about to
	// serve is answered by it. The gate is a settings read the orchestrator makes per request, so the
	// approval map and the rows are seeded onto temp-home files first — the machine's own settings
	// stay out of it.
	const settingsHome = await seedApprovalGate(root, modelConfigList);
	const agent = createSessionAgent({
		modelPort: transport.modelPort,
		agentRepository: rigPorts(settingsHome),
	});
	// The graph first, the mount second: the row learns the mounted session the way the real
	// process learns a birth — through the refresh the controller's listener would drive. A mount
	// nobody hears about is a row never followed, and the row would never wear the live fields.
	const graph = await serve(agent, root);
	const { id: sessionId, session } = await mountSession(agent, {
		root,
	});
	await agent.refreshRow(sessionId);

	return {
		root,
		agent,
		sessionId,
		session,
		url: graph.url,
		close: async () => {
			await graph.close();
			await rm(settingsHome, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
		},
	};
}

/**
 * One isolated server whose first scripted response is three gated calls in the same assistant
 * message. The second step is the text the recovery run answers with.
 *
 * This is the shape the batch frames exist for: one response, three questions, one answer.
 */
async function openBatchRig(): Promise<Rig> {
	const root = await mkdtemp(join(tmpdir(), "my-agent-approval-batch-"));
	// 三个文件真实存在，三条 read 才真的是「跑掉了」——伪装的成功比失败更难看出问题。
	await Promise.all(
		["one.txt", "two.txt", "three.txt"].map((name) => writeFile(join(root, name), `${name}\n`, "utf8")),
	);
	const transport = createFakeTransport();
	transport.setResponses([
		fakeAssistantMessage([
			fakeToolCall("read", { path: "one.txt" }),
			fakeToolCall("read", { path: "two.txt" }),
			fakeToolCall("read", { path: "three.txt" }),
		]),
		fakeAssistantMessage("all three closed"),
	]);
	const settingsHome = await seedApprovalGate(root, modelConfigList);
	const agent = createSessionAgent({
		modelPort: transport.modelPort,
		agentRepository: rigPorts(settingsHome),
	});
	const graph = await serve(agent, root);
	const { id: sessionId, session } = await mountSession(agent, {
		root,
	});
	await agent.refreshRow(sessionId);

	return {
		root,
		agent,
		sessionId,
		session,
		url: graph.url,
		close: async () => {
			await graph.close();
			await rm(settingsHome, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
		},
	};
}

/**
 * 一批三件事：一件受闸（`read` 的 `gated.txt`）、一件不受闸（`glob`）、一件过不了校验（`read` 的
 * `path` 是数字）。
 *
 * 这正是「整批先校验、再过闸门」要处分的形状：问题只有一件，跑掉的那件与坏掉的那件都不该占名单里
 * 的位置（ADR-0086）。第二段剧本是恢复运行作答之后的那句话。
 */
async function openMixedBatchRig(): Promise<Rig> {
	const root = await mkdtemp(join(tmpdir(), "my-agent-approval-mixed-"));
	// 受闸的那个调用有一个真文件可读，不受闸的 glob 有一个真匹配：三件的结局各自可辨。
	await writeFile(join(root, "gated.txt"), "gated\n", "utf8");
	await writeFile(join(root, "note.md"), "# note\n", "utf8");
	const transport = createFakeTransport();
	transport.setResponses([
		fakeAssistantMessage([
			fakeToolCall("read", { path: "gated.txt" }),
			fakeToolCall("glob", { pattern: "*.md" }),
			fakeToolCall("read", { path: 42 }),
		]),
		fakeAssistantMessage("the mixed batch closed"),
	]);
	const settingsHome = await seedApprovalGate(root, modelConfigList);
	const agent = createSessionAgent({
		modelPort: transport.modelPort,
		agentRepository: rigPorts(settingsHome),
	});
	const graph = await serve(agent, root);
	const { id: sessionId, session } = await mountSession(agent, {
		root,
	});
	await agent.refreshRow(sessionId);

	return {
		root,
		agent,
		sessionId,
		session,
		url: graph.url,
		close: async () => {
			await graph.close();
			await rm(settingsHome, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
		},
	};
}

/**
 * 一批三件事，三件都准备得出来，只有一件受闸：`read` 读 `gated.txt`（受闸）、`glob`（不受闸）、
 * `grep`（不受闸，搜 `note.md` 的内容）。
 *
 * 这是「停驻整批」最纯的形状：任何一件都不该在用户作答之前留下结果，而问题只有受闸那一件。审批
 * 映射按**工具名**闸门，所以同名的两次 `read` 不可能一件受闸、一件不受闸——第三件因此是 `grep`：
 * 名字不同才让「只有一件受闸」成立，而三个真文件让三条结局各自可辨。第二段剧本是作答之后的那句话。
 */
async function openSuspendedBatchRig(): Promise<Rig> {
	const root = await mkdtemp(join(tmpdir(), "my-agent-approval-suspended-"));
	await writeFile(join(root, "gated.txt"), "gated\n", "utf8");
	await writeFile(join(root, "note.md"), "# note\n", "utf8");
	const transport = createFakeTransport();
	transport.setResponses([
		fakeAssistantMessage([
			fakeToolCall("read", { path: "gated.txt" }),
			fakeToolCall("glob", { pattern: "*.md" }),
			fakeToolCall("grep", { pattern: "note" }),
		]),
		fakeAssistantMessage("the suspended batch closed"),
	]);
	const settingsHome = await seedApprovalGate(root, modelConfigList);
	const agent = createSessionAgent({
		modelPort: transport.modelPort,
		agentRepository: rigPorts(settingsHome),
	});
	const graph = await serve(agent, root);
	const { id: sessionId, session } = await mountSession(agent, {
		root,
	});
	await agent.refreshRow(sessionId);

	return {
		root,
		agent,
		sessionId,
		session,
		url: graph.url,
		close: async () => {
			await graph.close();
			await rm(settingsHome, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
		},
	};
}

/** One opened session and the id it is keyed by — an `Agent` answers only by id now. */
interface Mounted {
	id: string;
	agent: Agent;
}

interface CrossRig {
	agent: Agent;
	/** Two sessions, each parked on the same scripted toolCallId once prompted. */
	sessions: Mounted[];
	url: string;
	close(): Promise<void>;
}

/**
 * One server, two sessions, one answers table between them: the shape under test.
 *
 * Both sessions park on the same toolCallId — the collision a random-id provider only makes
 * improbable — and they share the one transport a process has, as the second half of the same point:
 * an answer is keyed by its session, not by the call. Both are mounted the way the real process
 * mounts one, so the answers table they share is the real one.
 */
async function openCrossRig(): Promise<CrossRig> {
	const root = await mkdtemp(join(tmpdir(), "my-agent-approval-cross-"));
	// One transport for both sessions, as the process has one: the scripted queue holds two identical
	// tool calls — the same id both sessions park on, which is what a provider that numbers its calls
	// does, and what the wire's random ids only make improbable — and the two closing answers.
	const transport = createFakeTransport();
	transport.setResponses([
		fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" }, { id: "call_shared" })),
		fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" }, { id: "call_shared" })),
		fakeAssistantMessage("done"),
		fakeAssistantMessage("done"),
	]);
	// The gate both sessions park on is a settings read the orchestrator makes per request, so the
	// approval map and the rows are seeded onto temp-home files first, the same way openRig's are.
	const settingsHome = await seedApprovalGate(root, modelConfigList);
	const agent = createSessionAgent({
		modelPort: transport.modelPort,
		agentRepository: rigPorts(settingsHome),
	});
	const mountedList: Mounted[] = [];
	for (let index = 0; index < 2; index += 1) {
		const { id } = await mountSession(agent, {
			root,
			});
		mountedList.push({ id, agent });
	}

	const graph = await serve(agent, root);
	return {
		agent,
		sessions: mountedList,
		url: graph.url,
		close: async () => {
			await graph.close();
			await rm(settingsHome, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
			await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
		},
	};
}

/**
 * Attach a viewer, start a run, and bring it to the approval gate — the state every parked-approval
 * check begins from.
 */
async function driveToApproval(rig: Rig): Promise<{ wire: WireClient }> {
	const wire = await connect(muxUrl(rig.url));
	await wire.open(rig.sessionId);

	if ((await prompt(rig.url, rig.sessionId, "read the notes")) !== 202) {
		throw new Error("the prompt was not accepted");
	}
	const asked = await waitForApprovalCount(wire, rig.sessionId, 1);
	if (asked === undefined) throw new Error("the run never asked for approval");
	return { wire };
}

/** The id of the approval one lane is showing. */
function pendingId(wireClient: WireClient, sessionId: string): string {
	const list = statusesOf(wireClient, sessionId).find((message) => message.pendingApprovals.length > 0)?.pendingApprovals;
	return list?.[0]?.toolCallId ?? "";
}

/**
 * The text a tool execution end event closed its call with — the verdict's only home now.
 *
 * The answer is not a flag anywhere on the wire: a grant's end event carries whatever the tool
 * itself produced, and a denial carries the sentence the close wrote. Distinguishing them reads
 * the words, which is exactly what the window does.
 */
function resultTextOf(message: { type: "event" } & { event: { type: string; result?: unknown } }): string {
	if (message.event.type !== "tool_execution_end") return "";
	const content = (message.event.result as { content?: { text?: string }[] } | undefined)?.content ?? [];
	return content.map((block) => block.text ?? "").join("");
}

/** One free port, taken and released: `serve.ts` refuses `--port 0`, so the child needs a real one. */
async function freePort(): Promise<number> {
	const probe = createTcpServer();
	await new Promise<void>((listen) => probe.listen(0, "127.0.0.1", listen));
	const port = (probe.address() as { port: number }).port;
	await new Promise<void>((close) => probe.close(() => close()));
	return port;
}
