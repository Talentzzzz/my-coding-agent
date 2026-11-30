// 行存储 smoke test：证明侧栏行存储（住在传输面的事件总线里）无需任何人在看就能回答"每个 session 正在做什么"，
// 一行只有在关于它的东西变化时才移动，停在门口的 session 的冷行从快照标记上点亮（没有袋、
// 没有 replay），以及新的信封类型描述了一条复用连接携带的帧。
// 这里不接触任何模型，无需 provider key。
// 运行：node scripts/smoke-projection.ts
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Agent,
	type SessionRow,
	type Session,
	type SessionRecord,
	type ModelConfig,
} from "@my-agent/domain";
import { AgentFileStore, sessionRecordPath } from "@my-agent/infra";
import type { ClientFrame, ConnectionItem, ServerFrame, ServerMessage } from "@my-agent/domain";
import { createSessionAgent, isBusyPhase } from "@my-agent/domain";
import { createFakeTransport, fakeAssistantMessage, fakeToolCall } from "./fake-transport.ts";
import { internalsOf, rowOf } from "./agent-internals.ts";

const root = await mkdtemp(join(tmpdir(), "my-agent-projection-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-projection--store-"));
// 单端口装配（ADR-0036 的「一只 AgentRepository」）：表面只收一只组合实现，home 与 store
// 两个存储域的翻译在这里——模型行与设置落进本 smoke 自己的临时 home，不再是机器自己的。
const agentHome = join(root, "agent-home");
const store = new AgentFileStore({ home: agentHome, storeDir: storeRoot });
let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/** 轮询直到 `ready` 成立，任何检查都不猜测异步读取的时机。 */
async function until(ready: () => boolean, ms = 5_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (ready()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return ready();
}

/**
 * session 被持有的 bag，从 orchestrator 自己的私有表里探出来。
 *
 * 门面按 id 以纯数据作答——state 对象不是它的可给之物——所以本 smoke 对会话进行的
 * 唯一一处测试专用手术（leaf 重置）要与其他 smoke 的身份断言一样，经由 orchestrator 持有的
 * 那张表到达 bag。
 */
function heldBagOf(agent: Agent, id: string): Session {
	// 会话是文件，不是字段（ADR-0013）：下面的手术需要一个 bag，于是它打开自己的 replay，
	// 它做的写入也像任何其他写入一样是一次对 log 的写。
	return internalsOf(agent).sessionManager.open(id);
}

/** 排空微任务队列加一个宏任务，已 resolve 的探针因此落定。 */
async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * 本 smoke 里每个 session 都运行的那一行模型。
 *
 * 编排层从用户键入的 store 读行，所以一行就够——而且剧本化 transport 会应答它，这正是无需
 * provider key 就能驱动一个活 session 的行的原因。
 */
const ROW: ModelConfig = {
	name: "faux",
	baseUrl: "http://127.0.0.1:1/v1",
	apiKey: "unused-by-the-scripted-transport",
	id: "faux-1",
	contextWindow: 128_000,
	maxTokens: 16_384,
};

/** 出生必带的选择：名字与 wire id 两半都由调用方给全（出生不替它挑默认行）。 */
const SELECTION = { model: ROW.name, modelId: ROW.id };

const fake = createFakeTransport();
const agent = createSessionAgent({ modelPort: fake.modelPort, agentRepository: store });
agent.replaceModels([ROW]);

try {
	process.stdout.write("birth is what puts the session in the store\n");
	// ADR-0021：会话随第一条消息出生，所以「先创建、后开口」的两段式没有了——birth 落地的瞬间
	// 文件就在，行的冷读立刻答得出它，组也随之而来。store 与本机其他每次运行共享，所以本 smoke
	// 从不假设自己是唯一存在的 session——它只问自己创建的那些。
	const first = await agent.createAndPrompt(root, "the conversation starts here", undefined, SELECTION);

	// 从此以后每一处行变化，按监听器看到的样子——行的唯一出口是事件总线的全局通道。总线推的是
	// 增量（事件自带什么就带什么，ADR-0027），所以断言区自己按客户端的合并语义养一份合并表。
	const sessionRowList: SessionRow[] = [];
	const merged = new Map<string, SessionRow>();
	const listenOwner = {};
	void agent.subscribeGlobal(listenOwner, {
		cwd: root,
		// 首部是必填的，因为增量不带 `cwd`，订阅方要靠首部建立名单。本节只观察增量，所以这份
		// 整表刻意丢掉——它进的是 `rows`，不是下面那份记录。
		baseline: () => {},
		rows: (patch) => {
			sessionRowList.push(patch);
			const current = merged.get(patch.id);
			merged.set(patch.id, current === undefined ? ({ ...patch } as SessionRow) : { ...current, ...patch });
		},
	});

	const spokenRow = await rowOf(agent, first);
	check("a born session has a row", spokenRow !== undefined, String(spokenRow));
	check("with the working directory as its cwd", spokenRow?.cwd === root, spokenRow?.cwd);
	check("a row carries modifyTime, not only createTime", typeof spokenRow?.modifyTime === "number" && spokenRow.modifyTime > 0, String(spokenRow?.modifyTime));
	check("and the title is the message the branch starts with", spokenRow?.title === "the conversation starts here", spokenRow?.title);
	const groupsAtBirth = await agent.getSessionGroupList(root);
	check(
		"and a group names its directory at once",
		groupsAtBirth.some((group) => group.cwd === root),
		JSON.stringify(groupsAtBirth.map((group) => group.cwd)),
	);

	process.stdout.write("reads are computed, never stored\n");
	await settle();
	const quiet = sessionRowList.length;
	await settle();
	check("an idle session publishes nothing on a read", sessionRowList.length === quiet, `${sessionRowList.length - quiet} extra`);
	const [rows, groups] = await Promise.all([agent.getSessionRowList(root), agent.getSessionGroupList(root)]);
	const again = await agent.getSessionRowList(root);
	check("both callers see the same rows", JSON.stringify(rows) === JSON.stringify(again));
	check("the rows are the ones the scan found", rows.some((row) => row.id === first));
	const mine = groups.find((group) => group.cwd === root);
	check("this directory's group holds this session's row", mine?.sessions.some((row) => row.id === first) === true, JSON.stringify(mine?.cwd));
	check(
		"a group is ordered by activity, newest first",
		(mine?.sessions ?? []).every((row, index, all) => index === 0 || (all[index - 1]?.modifyTime ?? 0) >= (row.modifyTime ?? 0)),
		JSON.stringify(mine?.sessions.map((row) => row.modifyTime)),
	);
	check(
		"and every row appears in exactly one group",
		groups.reduce((total, group) => total + group.sessions.length, 0) === rows.length,
		`${groups.reduce((total, group) => total + group.sessions.length, 0)} vs ${rows.length}`,
	);

	process.stdout.write("a birth reaches the store through the creation signal\n");
	// birth 是第一条消息（ADR-0021）。生产中 controller 的 listener 触发整行重推；本 smoke
	// 没有接 controller，所以由它自己扮演那一拍：refresh 探测文件、发布行、开始跟随。
	const second = await agent.createAndPrompt(root, "now the row has something to say", undefined, SELECTION);
	await agent.refreshRow(second);
	check("a birth reaches a row through the creation signal", await until(() => sessionRowList.some((row) => row.id === second)), JSON.stringify(sessionRowList.map((row) => row.id)));

	process.stdout.write("a run moves the row even though nothing is watching it\n");
	// 无存储设计的全部意义：一个 session 运行，它的行随事件推进，在没有任何订阅者看内容流的
	// 地方说着这件事。在途时 `running` 的增量，落定时以 idle 的增量收尾。
	fake.setResponses([fakeAssistantMessage("answered")]);
	const run = agent.prompt(second, "the row is watching itself now");
	check("the row said running while the run was in flight", await until(() => sessionRowList.some((row) => row.id === second && row.phase !== undefined && isBusyPhase(row.phase))));
	await run;
	const landed = await rowOf(agent, second);
	check("and the run ended idle", landed?.phase === "idle", JSON.stringify(landed));
	check("the title is read from the branch, not the file", landed?.title === "now the row has something to say", landed?.title);

	// 再来一次，这次盯住发布计数：一次 run 至少移动两次行。
	const beforeSecondRun = sessionRowList.length;
	fake.setResponses([fakeAssistantMessage("answered again")]);
	const secondRun = agent.prompt(second, "the row is watching itself again");
	check("the row said running again while the run was in flight", await until(() => sessionRowList.some((row) => row.id === second && row.phase !== undefined && isBusyPhase(row.phase))));
	await secondRun;
	check("and the second run ended", (await rowOf(agent, second))?.phase === "idle", JSON.stringify(await rowOf(agent, second)));
	check("the row moved more than once for one run", sessionRowList.length > beforeSecondRun + 1, `${sessionRowList.length - beforeSecondRun} updates`);

	const moved = merged.get(second);
	check(
		"a message landing pushed modifyTime forward",
		(moved?.modifyTime ?? 0) > (landed?.modifyTime ?? 0),
		`${moved?.modifyTime} vs ${landed?.modifyTime}`,
	);
	// 标题指名分支的第一条用户消息（ADR-0008），所以第二个回合移动行的活跃度而不重命名对话。
	check("a later message does not rename the row", moved?.title === "now the row has something to say", moved?.title);

	const settled = sessionRowList.length;
	await settle();
	check("an idle session publishes nothing on its own", sessionRowList.length === settled, `${sessionRowList.length - settled} extra`);

	process.stdout.write("the row outlives the run\n");
	const reaped = await rowOf(agent, second);
	check("its row is still there", reaped !== undefined && reaped.id === second, String(reaped?.id));
	check("and says idle rather than claiming to run", reaped?.phase === "idle", JSON.stringify(reaped));
	check("with the title it had while running", reaped?.title === moved?.title, `${reaped?.title} vs ${moved?.title}`);

	process.stdout.write("a row's title follows the branch, not the file\n");
	// placeholder 规则现在住在 session 层——无人开口的 session 根本没有行，开头那节检查过。
	// 这里行必须做的是携带分支给它的标题，直到分支移动。
	const beforeBranch = await rowOf(agent, first);
	check("the row kept the title its branch gave it", beforeBranch?.title === "the conversation starts here", beforeBranch?.title);
	fake.setResponses([fakeAssistantMessage("one"), fakeAssistantMessage("two")]);
	await agent.prompt(first, "first turn");
	await settle();
	// 同一分支上的第二个回合不能重命名 session：回退标题是分支的第一条用户消息，而那条消息
	// 没有移动。
	check("a message landing does not rename the row", (await rowOf(agent, first))?.title === "the conversation starts here", (await rowOf(agent, first))?.title);
	check(
		"and a cold probe agrees with the live row",
		(await internalsOf(agent).sessionManager.getSessionRowById(first))?.title === "the conversation starts here",
		(await internalsOf(agent).sessionManager.getSessionRowById(first))?.title,
	);

	// leaf 在内存里，得知分支移动了的唯一办法是听 session 自己说——而标题要移动的唯一办法是
	// 丢掉给了它名字的那些消息，因为分支总是跑回根部。重置 leaf 再发问会开一个新根，文件把它
	// 替换的对话与新对话并排保留。这个重置是门面没有理由拼写的测试专用手术，所以 bag 从下面的
	// 私有表探针来。
	internalsOf(agent).sessionManager.resetLeaf(heldBagOf(agent, first));
	await agent.prompt(first, "a different opening");
	await settle();
	const reopened = await rowOf(agent, first);
	check("a new root is named from the message it started with", reopened?.title === "a different opening", reopened?.title);
	check(
		"and the cold probe agrees with the live row, which is the whole point of one derivation",
		(await internalsOf(agent).sessionManager.getSessionRowById(first))?.title === reopened?.title,
		`${(await internalsOf(agent).sessionManager.getSessionRowById(first))?.title} vs ${reopened?.title}`,
	);
	check("the row is still there after the runs", (await rowOf(agent, first)) !== undefined);

	process.stdout.write("a fork knows its parent without a listing beside it\n");
	// 出生消息就是 fork 挂点（ADR-0021）：birth 落地时账本里已有第一条 user entry，
	// 从它的 leaf fork 即可，无需再说什么。
	const source = await agent.createAndPrompt(root, "the conversation being forked", undefined, SELECTION);
	await settle();
	const forked = agent.forkFrom(source, agent.snapshot(source).leafId);
	await agent.refreshRow(forked);
	await until(() => sessionRowList.some((row) => row.id === forked));
	const forkRow = await rowOf(agent, forked);
	check("the fork reaches the store on its own", forkRow !== undefined, forked);
	check("and wears its own stored title", forkRow !== undefined && typeof forkRow.title === "string" && forkRow.title.length > 0, String(forkRow?.title));
	const sourceRow = await rowOf(agent, source);
	check("while the session it came from is listed as usual", sourceRow !== undefined && sourceRow.id === source, String(sourceRow?.id));

	process.stdout.write("watching a session is not the same as running it\n");
	const afterStop = await agent.createAndPrompt(root, "an unobserved birth", undefined, SELECTION);
	await agent.refreshRow(afterStop);
	let heard = 0;
	// 在 session 运行之前订阅：订阅元素在注册的同一拍就在表里，之后随运行自流入，无需任何重绑。
	// 装配走公开订阅原语 subscribe——这个 smoke 不关心 baseline，所以不声明它；它观看的
	// 只是事件流与「观看不拼装任何东西」本身。
	const watchOwner = {};
	agent.subscribe(watchOwner, afterStop, {
		event: () => {
			heard += 1;
		},
	});
	check("watching it did not assemble anything", !internalsOf(agent).hasSessionState(afterStop), String(internalsOf(agent).hasSessionState(afterStop)));
	fake.setResponses([fakeAssistantMessage("seen")]);
	await agent.prompt(afterStop, "does the watcher hear this");
	check("the watcher heard the run's events without any rebinding", heard > 0, `${heard} events`);
	check("nothing stays live after the run", !internalsOf(agent).hasSessionState(afterStop), String(internalsOf(agent).hasSessionState(afterStop)));
	// 行的诞生发布与 idle 重新发布都是异步读；等 idle 那次，而不是猜测运行结束时哪次已落地。
	check("and the row says idle", await until(() => sessionRowList.some((row) => row.id === afterStop && row.phase === "idle")), JSON.stringify(sessionRowList.filter((row) => row.id === afterStop)));
	agent.unsubscribe(watchOwner, afterStop);
	// 退订的可观察面在 scripts/smoke-subscribe.ts 的帧断言里：这里不再问观看表是否清空。

	process.stdout.write("a parked session's cold row lights up from the snapshot marker\n");
	// 两个被驱动到门口然后停下的 session：袋停驻审批时就住在编排层的表里，问题悬在原地——这正是
	// end-restart 语义下会话留在门口的样子。门是每个 session 自己的选择，机器的设置与此无关。
	const park = async (promptText: string): Promise<string> => {
		const id = await agent.createAndPrompt(root, promptText, undefined, SELECTION);
		agent.applySettings({ approval: { read: true } });
		fake.setResponses([
			fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })),
			fakeAssistantMessage("done"),
		]);
		await agent.prompt(id, promptText);
		if (agent.snapshot(id).pendingApprovals.length === 0) throw new Error("the session did not park, so the marker checks cannot run");
		return id;
	};
	const parkedId = await park("read the notes");
	const strippedId = await park("read the notes too");
	const statePathOf = (id: string): string => {
		const jsonl = store.locate(id);
		if (jsonl === undefined) throw new Error(`no session file for ${id}`);
		return sessionRecordPath(jsonl);
	};
	// 兼容情形：没有该字段的快照——一个旧文件，或被手工剥掉的标记——读作不可继续，即使
	// ledger 仍持有那个悬着的调用。
	const strippedState = JSON.parse(await readFile(statePathOf(strippedId), "utf8")) as SessionRecord;
	check("precondition: the second parked snapshot carries the resumable marker", strippedState.resumable === true, JSON.stringify(strippedState));
	delete strippedState.resumable;
	delete strippedState.pendingApproval;
	await writeFile(statePathOf(strippedId), `${JSON.stringify(strippedState, null, "\t")}\n`, "utf8");

	// 一个全新的编排层：它的表随进程而空——这正是重启的样子——停在门口的行的 `resumable` 只能
	// 来自快照的标记；审批只属于活进程，冷行一律 idle（ADR-0070）。
	const cold = createSessionAgent({ modelPort: fake.modelPort, agentRepository: store });
	const coldRows = await cold.getSessionRowList(root);
	const coldParked = coldRows.find((row) => row.id === parkedId);
	check("the parked session's cold row is idle", coldParked?.phase === "idle", JSON.stringify(coldParked));
	check("and offers continue", coldParked?.resumable === true, JSON.stringify(coldParked));
	const coldStripped = coldRows.find((row) => row.id === strippedId);
	check("a snapshot without the field reads as not resumable", coldStripped?.phase === "idle" && coldStripped?.resumable !== true, JSON.stringify(coldStripped));

	// 重命名闭包：一个没有 host、停在门口的 session 被改名，刷新重新发布探针行——标记必须在
	// 重读中存活，否则「可继续」会在一次改名时熄灭。
	agent.setTitle(parkedId, "parked and renamed");
	await cold.refreshRow(parkedId);
	const renamed = await rowOf(cold, parkedId);
	check("the rename reached the cold row", renamed?.title === "parked and renamed", JSON.stringify(renamed));
	check("and the continue marker stayed", renamed?.resumable === true, JSON.stringify(renamed));

	process.stdout.write("the envelope types describe a multiplexed connection\n");
	const serverMessage: ServerMessage = { type: "status", usage: { totalTokens: 2, cacheHitRate: 0, uncachedInput: 1, cacheRead: 0, output: 1, contextTokens: 2, contextWindow: 100 }, phase: "running", queued: [], retryAttempt: 0, pendingApprovals: [], resumable: false };
	const onAStream: ServerFrame = { streamId: "session-a", item: serverMessage };
	const connectionItem: ConnectionItem = { type: "heartbeat", everyMs: 5_000 };
	const onTheConnection: ServerFrame = { streamId: null, item: connectionItem };
	const rowsBaseline: ServerFrame = { streamId: null, item: { type: "sessions", sessions: [] satisfies SessionRow[] } };
	const oneRow: ServerFrame = { streamId: null, item: { type: "session_row", session: spokenRow as SessionRow } };
	const ended: ServerFrame = { streamId: "session-a", end: true };
	const failed: ServerFrame = { streamId: "session-a", error: { message: "that run could not start" } };

	check("content rides the session's own stream", onAStream.streamId === "session-a" && "item" in onAStream);
	check("a heartbeat rides the connection seat", onTheConnection.streamId === null);
	check("so does the whole table", rowsBaseline.streamId === null && "item" in rowsBaseline);
	check("and one row at a time", oneRow.streamId === null);
	check("a stream ends without saying why", "end" in ended && ended.end === true);
	check("a failure is not a terminal frame", "error" in failed && !("end" in failed));
	check("the three shapes are told apart by field name", ["item", "end", "error"].every((key) => key in onAStream || key in ended || key in failed));

	const open: ClientFrame = { type: "open", sessionId: "session-a" };
	const cancel: ClientFrame = { type: "cancel", sessionId: "session-a" };
	check("a client opens a stream by session id", open.type === "open" && open.sessionId === "session-a");
	check("and cancels one the same way", cancel.type === "cancel" && cancel.sessionId === "session-a");
	check("no frame carries a request id", !("requestId" in open) && !("subscriptionId" in open));

	agent.unsubscribeGlobal(listenOwner);
	await cold.closeAll();
	await agent.closeAll();
	check("nothing is left running", [first, second, parkedId, strippedId].every((id) => !internalsOf(agent).isRunning(id)));
} finally {
	// session 住在 agent home 之下、按工作目录路径作键，所以只删临时目录不够：没有这一步，
	// 每次运行都会留下一个孤儿目录。
	await rm(storeRoot, { recursive: true, force: true });
	await rm(root, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nprojection ok\n" : `\n${failures} failure(s)\n`);
process.exit(failures === 0 ? 0 : 1);