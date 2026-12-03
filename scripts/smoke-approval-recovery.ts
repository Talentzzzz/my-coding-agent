// session 面上的恢复机器（ADR-0005 §5，ticket 15）：审批门让 run 以调用悬在 ledger 里的状态
// 结束，那个调用之后会遇到什么，正是本文件钉住的契约——
//
//   1. grant 即恢复：应答启动一次 run，其恢复趟让点名的调用直接重跑（grant 即授权，不再过门，
//      ADR-0072），run 在同一个回合循环里继续；
//   2. denial 即关闭：悬着的调用得到应答理由指名的结果，模型对它作答；
//   3. 孤儿关闭与自动放行：被提示的运行在下一次 run 的入口把账本尾部的悬空调用整批**补上结果**
//      ——一条都不重跑（ADR-0094），受闸与否不影响这条判据；「继续」则让非受闸的悬空兄弟自动放行、
//      受闸的再次挂起（ADR-0090）；半套答案的批按「未答」关闭；
//   4. 恢复期间的 abort：run 像任何 run 一样停下，被恢复的调用保留自己的结果，没有任何 denial
//      骑在 abort 上——abort 的拒绝不走审批链；
//   5. 信箱也是恢复 run 的：被 steer 进恢复 run 的消息在取用点被排干并应答，与从 prompt 开始的
//      run 完全一致。
//
//   node scripts/smoke-approval-recovery.ts
//
// 无需 provider key：剧本化 transport 发出工具调用，持门包装器把"恢复 run 流式中"变成可观察的。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, isBusyPhase, resumableOf, type Message, type ModelPort } from "@my-agent/domain";
import { createFakeTransport, fakeAssistantMessage, fakeToolCall } from "./fake-transport.ts";
import {
	createToolManager,
	danglingToolCallsOf,
	ModelManager,
	openAgent,
	SessionManager,
	type Agent,
	type Tool,
	type Session,
	type SessionState,
	type ModelConfig,
	type ToolManager,
} from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";
import { approvalsOf, internalsOf, messagesOf } from "./agent-internals.ts";

const root = await mkdtemp(join(tmpdir(), "my-agent-approval-recovery-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-approval-recovery--store-"));
let failures = 0;

function check(label: string, ok: boolean, detail = ""): void {
	process.stdout.write(`${ok ? "  ok  " : "  FAIL"} ${label}${ok ? "" : ` ${detail}`}\n`);
	if (!ok) failures += 1;
}

const watchdog = setTimeout(() => {
	process.stdout.write("\nFAIL the recovery checks did not settle within 60 s\n");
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

function textOf(message: Message | undefined): string {
	if (message === undefined || !Array.isArray(message.content)) return "";
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** 会话记录里的每一个工具结果，从旧到新。 */
function toolResultTexts(agent: Agent): string[] {
	return messagesOf(agent.snapshot(sidOf(agent))).filter((message) => message.role === "toolResult").map((message) => textOf(message));
}

/** 一次请求的 prompt 侧视图：被发给 provider 的角色，按序。 */
function requestRoles(context: { messages: readonly Message[] }): string[] {
	return context.messages.map((message) => message.role);
}

/**
 * 调用会停在请求内部、直到被放行的 transport，每次调用一个 hold。
 *
 * 剧本化 transport 在循环一问就答，run 不留任何可被 steer 或 abort 的窗口。持住第 N 次调用才
 * 让"run 中"可观察；`holds` 说出哪些次序的调用（从 1 起，跨 transport 生命周期）要停下。abort
 * 会结束 hold：signal 正是真 transport 尊重的东西，让剧本回答随它放行正是让 run 以被中止消息
 * 落定、如同经由真网络一样的办法。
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

/**
 * 每个打开的 session 运行时所用的 id，保存在各检查持有的 agent 旁边。
 *
 * agent 的方法现在按 id 指名它——orchestrator 不持有任何 session 状态——所以打开助手在这里
 * 记录它创建的东西，每个检查经由 {@link sidOf} 读回。
 */
const opened = new WeakMap<Agent, { id: string; session: Session }>();

function bagOf(agent: Agent): Session {
	return opened.get(agent)!.session;
}

function sidOf(agent: Agent): string {
	return opened.get(agent)!.id;
}

/** ADR-0021：出生消息。openSession 先落它，之后的 prompt / snapshot 才有文件可开。 */
const BIRTH_TEXT = "the smoke's birth message";

/** 每个 openSession 递自己的临时 home：各持有者的文件都落在这里，随 root 一起清理。 */
let homeSeq = 0;

async function openSession(
	overrides: { approval?: Record<string, boolean>; modelPort?: ModelPort; toolManager?: ToolManager } = {},
): Promise<Agent> {
	// 设置归属重构（spec §8）后内存后端退场，分层重构步 5 后 home 也不在 domain 的知识里：审批映射
	// 与模型行先种进临时 home 的真实文件，一只 AgentRepository（ADR-0036）就地造好、注入给
	// openAgent——与生产同一条构造路，只是实现指到了无人问津的目录（会话文件对仍指 storeRoot）。
	const home = join(root, `agent-home-${homeSeq++}`);
	const agentStore = new AgentFileStore({ home, storeDir: storeRoot });
	const session = new SessionManager({ agentRepository: agentStore }).createSession(root);
	const toolManager = overrides.toolManager ?? createToolManager({ agentRepository: agentStore });
	if (overrides.approval !== undefined) toolManager.applyToolDefaults({ approval: overrides.approval });
	const modelManager = new ModelManager({ agentRepository: agentStore });
	modelManager.replaceRows(modelConfigList);
	const agent = await openAgent({
		session,
		modelPort: overrides.modelPort ?? fake.modelPort,
		agentRepository: agentStore,
		toolManager,
	});
	// 会话随第一条消息出生（ADR-0021），而编排层按 id 现开文件：这里直接对袋追加一条 user
	// 消息让文件落地——不跑引擎、不耗剧本。模型选择随每条 prompt 的 model 字段抵达，与生产一致。
	internalsOf(agent).sessionManager.appendMessage(session, {
		role: "user",
		content: [{ type: "text", text: BIRTH_TEXT }],
		timestamp: 1,
	});
	opened.set(agent, { id: session.sessionId, session });
	return agent;
}

// ---------------------------------------------------------------------------------------------------
// 1 + 2. 两种应答，各自启动收掉它所指名调用的那次 run。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\na grant resumes the run and re-runs the call; a denial closes it with its reason\n");

{
	const agent = await openSession({ approval: { read: true } });
	fake.setResponses([fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })), fakeAssistantMessage("after the grant")]);
	await agent.prompt(sidOf(agent), "read the notes", promptOptions);
	await internalsOf(agent).settle(sidOf(agent));
	check("the gate ended the run with the call dangling", agent.snapshot(sidOf(agent)).pendingApprovals.length > 0, JSON.stringify(agent.snapshot(sidOf(agent)).pendingApprovals));
	const callId = agent.snapshot(sidOf(agent)).pendingApprovals[0]?.toolCallId ?? "";
	check("the dangling call has no result yet", toolResultTexts(agent).length === 0, JSON.stringify(toolResultTexts(agent)));

	await agent.respondApproval(sidOf(agent), callId, true);
	await internalsOf(agent).settle(sidOf(agent));
	const grantResults = toolResultTexts(agent);
	check("the recovery pass re-ran the call through the tool", grantResults.some((text) => text.includes("notes.txt")), JSON.stringify(grantResults));
	check("the granted call is no longer waiting", !agent.hasPendingApproval(sidOf(agent), callId));
	check("a grant is one-shot: the effective map still follows the baseline", approvalsOf(agent, sidOf(agent)).read === true);
	check(
		"and the model carried on in the same run",
		messagesOf(agent.snapshot(sidOf(agent))).some((message) => message.role === "assistant" && textOf(message) === "after the grant"),
	);
	await internalsOf(agent).close(sidOf(agent));
}

{
	const agent = await openSession({ approval: { read: true } });
	fake.setResponses([fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })), fakeAssistantMessage("after the denial")]);
	await agent.prompt(sidOf(agent), "read the notes", promptOptions);
	await internalsOf(agent).settle(sidOf(agent));
	const callId = agent.snapshot(sidOf(agent)).pendingApprovals[0]?.toolCallId ?? "";

	await agent.respondApproval(sidOf(agent), callId, false);
	await internalsOf(agent).settle(sidOf(agent));
	const denialResults = toolResultTexts(agent);
	check("the recovery pass closed the call with the deny's sentence", denialResults.some((text) => text.includes("The user denied permission to run read.")), JSON.stringify(denialResults));
	check("the denied call is no longer waiting", !agent.hasPendingApproval(sidOf(agent), callId));
	check(
		"and the model answered the denial",
		messagesOf(agent.snapshot(sidOf(agent))).some((message) => message.role === "assistant" && textOf(message) === "after the denial"),
	);
	await internalsOf(agent).close(sidOf(agent));
}

// ---------------------------------------------------------------------------------------------------
// 3. 孤儿：崩溃留下的受闸调用在下一次 run 的入口（prompt 或 resume）被整批关闭。
//
// 这里必须先把 `read` 放进审批映射：新规则让**非受闸**的悬空兄弟在恢复遍里自动放行（ADR-0090），
// 所以「无答案就叫孤儿」只对受闸调用成立——它们停在闸门上时兄弟也没跑，答案因此不可能存在。两个
// 不受闸的悬空调用现在会被下一次运行直接执行掉，那是自动放行，不是清扫。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\ndangling gated calls no answer names are closed before the first request\n");

{
	const agent = await openSession({ approval: { read: true } });
	// 崩溃形状：一条回答里两个调用，身后都没有结果——一个死于批次中途的进程就这么留下它们。
	// 两条连续的无结果 assistant 消息不是可造的夹具：合法请求过不去传输层，视图里长不出那个形状。
	internalsOf(agent).sessionManager.appendMessage(
		bagOf(agent),
		fakeAssistantMessage([
			fakeToolCall("read", { path: "a.txt" }, { id: "call_a" }),
			fakeToolCall("read", { path: "b.txt" }, { id: "call_b" }),
		]),
	);
	check("both dangling calls are derived from the ledger", resumableOf(messagesOf(agent.snapshot(sidOf(agent)))) === true, JSON.stringify(agent.snapshot(sidOf(agent)).pendingApprovals));

	const prompts: { roles: string[] }[] = [];
	fake.setResponses([
		(context) => {
			prompts.push({ roles: requestRoles(context) });
			return fakeAssistantMessage("carried on");
		},
	]);
	await agent.prompt(sidOf(agent), "continue", promptOptions);
	await internalsOf(agent).settle(sidOf(agent));

	const orphanResults = toolResultTexts(agent);
	check(
		"both orphans were closed with the sentence that says what happened",
		orphanResults.filter((text) => text.includes("was left unanswered")).length === 2,
		JSON.stringify(orphanResults),
	);
	check("the sweep cleared the waiting", agent.snapshot(sidOf(agent)).pendingApprovals.length === 0);
	check(
		"and the first request was provider-legal: each result beside its own call, the prompt after them",
		// 出生消息（ADR-0021）是上下文里的第一条 user 消息，排在 system 之后。
		JSON.stringify(prompts[0]?.roles) === JSON.stringify(["system", "user", "assistant", "toolResult", "toolResult", "user"]),
		JSON.stringify(prompts[0]?.roles),
	);
	await internalsOf(agent).close(sidOf(agent));
}

// ---------------------------------------------------------------------------------------------------
// 3b. 被提示的运行：账本尾部那条悬空调用被**补上结果**，工具不被重跑（ADR-0094）。
//
// 中断与崩溃留下的是同一形状：一条 assistant 的调用身后没有结果。区别在于下一条消息——用户按了
// 停止、又敲了一条新指令时，那次没跑完的调用不该抢在新指令之前悄悄重跑；「继续」才重跑（ADR-0070）。
// 所以这条路的判据不是「受闸与否」，而是「这次运行是被提示的」。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\na prompted run closes the dangling call instead of running it again\n");

{
	/** fixture 的代码被进入了几次——「被关闭」读作「没有重跑」。 */
	let ranDangling = 0;
	const danglingTool: Tool = {
		name: "dangling_fixture",
		label: "dangling_fixture",
		description: "counts its own executions",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		execute: async () => {
			ranDangling += 1;
			return { content: [{ type: "text", text: "ran" }], details: {} };
		},
	};
	const fixtureHome = join(root, "agent-home-dangling");
	const toolManager = createToolManager({ agentRepository: new AgentFileStore({ home: fixtureHome, storeDir: storeRoot }) });
	toolManager.register(danglingTool);
	// 不受闸：拦住旧行为的那道筛子（「非受闸的悬空调用自动放行」，ADR-0090）正是本条要收窄的那条。
	const agent = await openSession({ toolManager });
	internalsOf(agent).sessionManager.appendMessage(
		bagOf(agent),
		fakeAssistantMessage(fakeToolCall("dangling_fixture", { path: "a.txt" }, { id: "call_dangling" })),
	);
	check("the dangling call is derived from the ledger", resumableOf(messagesOf(agent.snapshot(sidOf(agent)))) === true);

	const rolesSeen: string[] = [];
	fake.setResponses([
		(context) => {
			rolesSeen.push(...requestRoles(context));
			return fakeAssistantMessage("carried on");
		},
	]);
	await agent.prompt(sidOf(agent), "never mind, do this instead", promptOptions);
	await internalsOf(agent).settle(sidOf(agent));

	check("the tool was never run again", ranDangling === 0, String(ranDangling));
	check(
		"its result says the run ended before it landed",
		toolResultTexts(agent).filter((text) => text.includes("was left unanswered")).length === 1,
		JSON.stringify(toolResultTexts(agent)),
	);
	check(
		"and the first request is provider-legal: the result beside its call, the new prompt last",
		JSON.stringify(rolesSeen) === JSON.stringify(["system", "user", "assistant", "toolResult", "user"]),
		JSON.stringify(rolesSeen),
	);
	await internalsOf(agent).close(sidOf(agent));
}

// 恢复机器自己的面：每个 run 第一次请求之前都会调用它（ADR-0089 起归 `ToolManager`），这里经
// agent-internals 的探针直接驱动——不经过编排层、也不开一次 run。
process.stdout.write("\nthe recovery pass on its own: orphans closed, continues re-gated, grants run\n");

{
	const dangling = fakeAssistantMessage(fakeToolCall("read_fixture", { path: "a.txt" }, { id: "call_x" }));
	// 一条回答里两个调用：受闸的那件与它的非受闸兄弟。恢复遍面对的正是一整批悬空调用，所以
	// 「挂起」「作废」「放行」三个结局都在这一整批上断言。
	const siblingDangling = fakeAssistantMessage([
		fakeToolCall("read_fixture", { path: "a.txt" }, { id: "call_x" }),
		fakeToolCall("sibling_fixture", { path: "b.txt" }, { id: "call_y" }),
	]);
	// 一个恢复趟能解析的工具，所以拦住它的是审批——而不是一个缺失的工具，那种机器在审批之前就
	// 应答了。恢复机器执行读工具服务持有的表、审批读引擎递进来的映射（ADR-0087、ADR-0089），所以
	// 工具以 fixture 而不是 `read` 命名（六个内置工具已经应答的名字会被表本身
	// 拒绝）、经 openSession 的 test-only 表缝递入；受闸与否则按用例改那份映射。
	/** fixture 自己的代码被进入了多少次——"被拒"读作"没有运行"。 */
	let ranFixture = 0;
	let ranSibling = 0;
	const tool: Tool = {
		name: "read_fixture",
		label: "read_fixture",
		description: "reads a file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		execute: async () => {
			ranFixture += 1;
			return { content: [{ type: "text", text: "ran" }], details: {} };
		},
	};
	/** 同批的非受闸兄弟：停驻时它也不跑（所以没有答案），恢复遍里它自动放行。 */
	const siblingTool: Tool = {
		name: "sibling_fixture",
		label: "sibling_fixture",
		description: "reads another file",
		parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } as never,
		execute: async () => {
			ranSibling += 1;
			return { content: [{ type: "text", text: "ran sibling" }], details: {} };
		},
	};
	// fixture 站点只有 settings 一半要落盘：storeDir 落到 home 之下的 sessions，无人问津。
	const fixtureHome = join(root, "agent-home-fixture");
	const toolManager = createToolManager({ agentRepository: new AgentFileStore({ home: fixtureHome, storeDir: join(fixtureHome, "sessions") }) });
	toolManager.register(tool);
	toolManager.register(siblingTool);
	const agent = await openSession({ toolManager });
	const internals = internalsOf(agent);
	// 恢复遍收会话状态、运行账本与这次恢复的纯数据（ADR-0083、ADR-0084）：id、cwd 与事件出口都从
	// 账本上现取，所以探针自己造一只不进表的 live 半，把这次练习的账本作为实参递进来——恢复遍照生产
	// 写事件与结果，只是没有编排层、也没有一次 run。练习只断言落下的结果消息，不观察事件流。
	const recoverState = internals.sessionStateOf(bagOf(agent));
	// 恢复遍本身归工具服务（ADR-0089）：声明面、cwd、审批映射、signal、会话状态与账本，再加
	// `handleEvent` 本身，都由探针就地拼出来——与生产调用点同一组实参。事件仍经 `handleEvent`
	// 落账，只是没有一次 run。
	type RecoverArgs = Parameters<ToolManager["recoverPendingToolCalls"]>;
	const recover = (
		sessionState: SessionState,
		session: Session,
		dangling: RecoverArgs[0],
		recovery: RecoverArgs[1],
		tools: readonly Tool<any>[],
		signal: AbortSignal | undefined,
	) =>
		toolManager.recoverPendingToolCalls(
			dangling,
			recovery,
			tools,
			session.cwd,
			internals.approvalsOf(session),
			signal,
			sessionState,
			session,
			internals.handleEvent,
		);

	// 一次 run 会声明的工具面：这里只有那两个 fixture——解析对着本请求声明过的数组按名查
	// （ADR-0016），调用只能落到声明过的名字上。所以每个用例供给自己的声明面，而不是一张表加
	// 一份名单。
	const tools = [tool, siblingTool];

	/**
	 * 夹具的受闸与否就写在审批映射里：改它等于开关这道闸门，而审批读的是同一份活视图。
	 *
	 * 两个名字都写，兄弟默认与主夹具同色；用例只在要造「批里只有一条受闸」时才让兄弟单独不受闸。
	 */
	const gateFixture = (gated: boolean, siblingGated = gated): void =>
		toolManager.applyToolDefaults({ approval: { read_fixture: gated, sibling_fixture: siblingGated } });

	// 受闸孤儿：被提示的运行（没有答案、也没有「继续」的授权）遇到崩溃留下的形状。恢复遍把整批按
	// 「未答」关闭，一条都不执行。非受闸的兄弟不是孤儿（ADR-0090 的自动放行），但这里要的是「清扫」
	// 这个词有一个对象，所以先把它也闸上。
	gateFixture(true);
	const on = await recover(recoverState, bagOf(agent), danglingToolCallsOf([dangling]), { prompted: true }, tools, undefined);
	check(
		"an unanswered gated orphan is closed with the sweep's sentence",
		on.messages.length === 1 &&
			on.messages[0]?.isError === true &&
			textOf(on.messages[0]).includes("was left unanswered"),
		JSON.stringify(on.messages.map((message) => `${message.role}:${textOf(message)}`)),
	);
	check("and the fixture's own code never saw it", ranFixture === 0, String(ranFixture));

	// 同一条路在**不受闸**的批上：被提示的运行照样整批补结果，一条都不执行（ADR-0094）。这道筛子是
	// 「这次运行是被提示的」，不是「调用受不受闸」——被砍断的调用不该抢在新消息之前悄悄重跑。
	gateFixture(false);
	const swept = await recover(recoverState, bagOf(agent), danglingToolCallsOf([dangling]), { prompted: true }, tools, undefined);
	check(
		"a prompted run closes a non-gated dangling call instead of running it",
		swept.messages.length === 1 &&
			swept.messages[0]?.isError === true &&
			textOf(swept.messages[0]).includes("was left unanswered") &&
			ranFixture === 0,
		JSON.stringify({ messages: swept.messages.map((message) => textOf(message)), ran: ranFixture }),
	);

	// 纯「继续」没有答案：悬空调用重新过审批（ADR-0070），受闸就整批再次挂起——一个结果都不写，
	// run 在自己的请求之前结束，与活批次被挂起时一模一样。同批的非受闸兄弟也一行不动：挂起是整批
	// 的，它没有答案，也不该被提前放行。能走到审批的前提是调用先解析到了实例：fixture 在声明面上，
	// 所以拦住它的是审批，而不是"未知工具"——那条错误在审批之前就应答了。
	gateFixture(true, false);
	const resuspended = await recover(
		recoverState,
		bagOf(agent),
		danglingToolCallsOf([siblingDangling]),
		{ resume: true },
		tools,
		undefined,
	);
	check(
		"re-suspended: the continued gated call stayed a question and nothing was written",
		resuspended.suspended === true && resuspended.messages.length === 0,
		JSON.stringify({
			suspended: resuspended.suspended,
			messages: resuspended.messages.map((message) => message.role),
		}),
	);
	check("and the non-gated sibling was not run ahead of the answer", ranSibling === 0, String(ranSibling));

	// 一个这次 run 未曾声明的名字的 grant：只有声明面不同——调用被以未知名字得到的那句话关闭，
	// fixture 自己的代码从未被进入。这正是声明面回答的那一半：表持有工具，而拒绝 run 的是本请求
	// 声明过什么；解析在审批之前，所以这一趟连审批都走不到，grant 的旁路也轮不到它。
	gateFixture(true, false);
	const outside = await recover(
		recoverState,
		bagOf(agent),
		danglingToolCallsOf([dangling]),
		{ answers: { call_x: { approved: true } } },
		[],
		undefined,
	);
	const closedOutside = outside.messages[0];
	check(
		"a granted call outside the run's list is refused, not run",
		outside.messages.length === 1 && closedOutside?.isError === true && textOf(closedOutside).includes("Tool read_fixture not found"),
		JSON.stringify(outside.messages.map((message) => textOf(message))),
	);
	check("and it was never a question", outside.suspended !== true, JSON.stringify({ suspended: outside.suspended }));
	check("with the fixture's own code never entered", ranFixture === 0, String(ranFixture));

	// grant 即授权（ADR-0087 的旁路）：答案点名的调用不进审批那一步——用户已经对这次调用做出了
	// 裁决，再问一遍只会让恢复遍原地打转（审批映射仍闸着它，而 grant 只对这一次）。fixture 得以
	// 真的运行，结果照常落账。
	gateFixture(true, false);
	const granted = await recover(
		recoverState,
		bagOf(agent),
		danglingToolCallsOf([dangling]),
		{ answers: { call_x: { approved: true } } },
		tools,
		undefined,
	);
	check(
		"a granted call runs without being asked again, even with the gate on",
		granted.messages.length === 1 &&
			granted.messages[0]?.isError !== true &&
			textOf(granted.messages[0]).includes("ran"),
		JSON.stringify(granted.messages.map((message) => textOf(message))),
	);
	check("and the fixture's own code ran", ranFixture === 1, String(ranFixture));

	// 否决整批（ADR-0090 决定 4）：答案里只要有一条 deny，整批关闭——已 grant 的兄弟也不执行。被拒
	// 那条写它自己的理由，其余写「同批被否决」并点名被拒的工具。
	const vetoed = await recover(
		recoverState,
		bagOf(agent),
		danglingToolCallsOf([siblingDangling]),
		{ answers: { call_x: { approved: false, reason: "the operator said no" }, call_y: { approved: true } } },
		tools,
		undefined,
	);
	const vetoedTextOf = (toolCallId: string): string => {
		const found = vetoed.messages.find((message) => message.role === "toolResult" && message.toolCallId === toolCallId);
		return textOf(found);
	};
	check(
		"one denial closes every call in the batch",
		vetoed.messages.length === 2 && vetoed.messages.every((message) => message.isError === true),
		JSON.stringify(vetoed.messages.map((message) => textOf(message))),
	);
	check(
		"the denied call got the user's own reason",
		vetoedTextOf("call_x").includes("the operator said no"),
		vetoedTextOf("call_x"),
	);
	check(
		"and the granted sibling was vetoed rather than run",
		vetoedTextOf("call_y").includes("vetoed") && vetoedTextOf("call_y").includes("read_fixture"),
		vetoedTextOf("call_y"),
	);
	check(
		"with neither fixture's code entered",
		ranFixture === 1 && ranSibling === 0,
		`read=${ranFixture} sibling=${ranSibling}`,
	);

	// 非受闸的悬空调用在「继续」里自动放行（ADR-0090）：停驻时兄弟也没跑，所以它们不可能有答案；
	// 「继续」不是一次清扫，它们与受闸的 grant 一样整批执行。answer 表只装用户真的答过的，所以 grant
	// 记账没有被这一次隐式伪造。
	gateFixture(false, false);
	const released = await recover(
		recoverState,
		bagOf(agent),
		danglingToolCallsOf([siblingDangling]),
		{ resume: true },
		tools,
		undefined,
	);
	check(
		"a batch of non-gated dangling calls is released, not closed as orphans",
		released.messages.length === 2 && released.messages.every((message) => message.isError !== true),
		JSON.stringify(released.messages.map((message) => textOf(message))),
	);
	check(
		"and both fixtures really ran",
		ranFixture === 2 && ranSibling === 1,
		`read=${ranFixture} sibling=${ranSibling}`,
	);

	// 半套答案（E3）：崩溃在两个受闸调用之间留下——只有一个拿到 grant。整批按「未答」关闭，grant
	// 的那一条也不执行：半个应答的批不是可执行的批。
	gateFixture(true, true);
	const halfAnswered = await recover(
		recoverState,
		bagOf(agent),
		danglingToolCallsOf([siblingDangling]),
		{ answers: { call_x: { approved: true } } },
		tools,
		undefined,
	);
	check(
		"half an answer closes the whole batch as unanswered",
		halfAnswered.messages.length === 2 && halfAnswered.messages.every((message) => textOf(message).includes("was left unanswered")),
		JSON.stringify(halfAnswered.messages.map((message) => textOf(message))),
	);
	check(
		"and the granted call was not run either",
		ranFixture === 2 && ranSibling === 1,
		`read=${ranFixture} sibling=${ranSibling}`,
	);

	// 恢复遍的准备失败（E5）：停驻期间工具从声明面消失。grant 的那件准备不出来，整批作废——同批
	// 已能准备的那件写「同批没跑」，一件都不执行，也没有卡片。
	gateFixture(false, false);
	const prepareFailed = await recover(
		recoverState,
		bagOf(agent),
		danglingToolCallsOf([siblingDangling]),
		{ answers: { call_x: { approved: true } } },
		[siblingTool],
		undefined,
	);
	const prepareFailedTextOf = (toolCallId: string): string => {
		const found = prepareFailed.messages.find((message) => message.role === "toolResult" && message.toolCallId === toolCallId);
		return textOf(found);
	};
	check(
		"a batch that cannot be prepared is aborted whole",
		prepareFailed.messages.length === 2 && prepareFailed.messages.every((message) => message.isError === true),
		JSON.stringify(prepareFailed.messages.map((message) => textOf(message))),
	);
	check(
		"the call that could not be prepared got its own reason",
		prepareFailedTextOf("call_x").includes("Tool read_fixture not found"),
		prepareFailedTextOf("call_x"),
	);
	check(
		"and the prepared sibling says the batch did not run",
		prepareFailedTextOf("call_y").includes("another call in the same batch"),
		prepareFailedTextOf("call_y"),
	);
	check(
		"with the sibling's code never entered",
		ranFixture === 2 && ranSibling === 1,
		`read=${ranFixture} sibling=${ranSibling}`,
	);

	await internals.close(sidOf(agent));
}

// ---------------------------------------------------------------------------------------------------
// 4. 恢复期间的 abort：run 像任何 run 一样停下，没有任何 denial 骑在 abort 上。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\naborting a recovery run leaves the recovered call with its own result\n");

{
	// 持住恢复 run 的请求——第二次调用，在被提示的 run 自己那次之后。
	const gate = gatedApi([2]);
	const agent = await openSession({ approval: { read: true }, modelPort: gate.modelPort });
	fake.setResponses([fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })), fakeAssistantMessage("after the grant")]);
	await agent.prompt(sidOf(agent), "read the notes", promptOptions);
	await internalsOf(agent).settle(sidOf(agent));
	const callId = agent.snapshot(sidOf(agent)).pendingApprovals[0]?.toolCallId ?? "";
	check("the run parked at the gate", callId.length > 0);

	// grant 启动恢复 run；被持住的 provider 调用正是 abort 落下的地方。
	void agent.respondApproval(sidOf(agent), callId, true);
	const started = Date.now();
	while (!gate.held(2) && Date.now() - started < 5_000) await new Promise((resolve) => setTimeout(resolve, 10));
	check("the recovery run reached its request", gate.held(2));

	await agent.abort(sidOf(agent));
	await internalsOf(agent).settle(sidOf(agent));
	check("the abort settled the recovery run", !isBusyPhase(agent.snapshot(sidOf(agent)).phase));
	const results = toolResultTexts(agent);
	check("the recovered call kept its own result", results.some((text) => text.includes("notes.txt")), JSON.stringify(results));
	check(
		"and no denial rode the abort: the gate's sentences are nowhere",
		results.every((text) => !text.includes("denied permission") && !text.includes("The run was aborted")),
		JSON.stringify(results),
	);
	check("the aborted session has nothing waiting", agent.snapshot(sidOf(agent)).pendingApprovals.length === 0);
	await internalsOf(agent).close(sidOf(agent));
}

// ---------------------------------------------------------------------------------------------------
// 5. 信箱也是恢复 run 的：被 steer 的消息在取用点被排干并应答，与从 prompt 开始的 run 完全
// 一致（0002 未变）。
// ---------------------------------------------------------------------------------------------------

process.stdout.write("\na message steered into a recovery run is taken at the take point\n");

{
	// 持住恢复 run 的请求——第二次调用，在被提示的 run 自己那次之后。
	const gate = gatedApi([2]);
	const agent = await openSession({ approval: { read: true }, modelPort: gate.modelPort });
	fake.setResponses([fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })), fakeAssistantMessage("answered both")]);
	await agent.prompt(sidOf(agent), "read the notes", promptOptions);
	await internalsOf(agent).settle(sidOf(agent));
	const callId = agent.snapshot(sidOf(agent)).pendingApprovals[0]?.toolCallId ?? "";

	void agent.respondApproval(sidOf(agent), callId, true);
	const started = Date.now();
	while (!gate.held(2) && Date.now() - started < 5_000) await new Promise((resolve) => setTimeout(resolve, 10));
	// steer 在恢复中途被收下——run 正在流式，所以它入队而不是自己开 prompt。
	await agent.prompt(sidOf(agent), "and also this", { behavior: "steer", model: modelName });

	gate.release(2);
	await internalsOf(agent).settle(sidOf(agent));
	check(
		"the recovery run drained the mailbox and answered it",
		messagesOf(agent.snapshot(sidOf(agent))).some((message) => message.role === "assistant" && textOf(message) === "answered both"),
	);
	check("and the steered message is in the session once", messagesOf(agent.snapshot(sidOf(agent))).filter((message) => message.role === "user" && textOf(message) === "and also this").length === 1);
	await internalsOf(agent).close(sidOf(agent));
}

process.stdout.write(failures === 0 ? "\napproval recovery ok\n" : `\n${failures} FAILED\n`);
process.exitCode = failures === 0 ? 0 : 1;

clearTimeout(watchdog);
await rm(root, { recursive: true, force: true });
await rm(storeRoot, { recursive: true, force: true }).catch(() => {});
