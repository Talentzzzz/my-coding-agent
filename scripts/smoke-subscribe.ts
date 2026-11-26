// 订阅的帧面 smoke：把「一个窗口连上来之后收到了什么帧」当成唯一判据——帧的类型、顺序、次数。
// 它不读 hub 的任何内部表（没有按会话的订阅表、没有全局通道），所以这套断言在订阅
// 实现被拆成 wire 与 session stream 前后应当一字不改地通过。
//
// 断言与装配分离：造 hub / mux、造假 socket、把上行帧喂进连接，全部收在
// openRig() 里；openRig 返回的 View 只提供「开、关、取消、看帧」这几个驱动动作，断言区不出现
// 任何构造调用。后续拆分只允许改 openRig。
//
// 这里不接触任何模型，无需 provider key：会话跑在剧本化 transport 上。
// 运行：node scripts/smoke-subscribe.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Agent, type ModelConfig } from "@my-agent/domain";
import { createSessionAgent, isBusyPhase } from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";
import type { ServerFrame, SessionRow } from "@my-agent/domain";
import { MuxController, WebSocketConnection, createMuxServer, resolveMuxOptions, type MuxConnection } from "@my-agent/trigger";
import { SessionController } from "@my-agent/trigger";
import { sessionListeners } from "@my-agent/trigger";
import type { SocketLike } from "@my-agent/trigger";
import { SessionRows } from "../packages/web/src/rows.ts";
import { createFakeTransport, fakeAssistantMessage, fakeToolCall, type FakeTransport } from "./fake-transport.ts";
import { internalsOf } from "./agent-internals.ts";

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/**
 * 假 socket 收到的是 `WebSocketConnection` 已编码的服务器帧：只解文本帧，控制帧（ping / close）
 * 对这里的断言没有意义，直接跳过。服务器帧从不掩码，所以没有掩码段要剥。
 */
function decodeServerFrame(chunk: Buffer | string): ServerFrame | undefined {
	const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
	if ((buffer[0]! & 0x0f) !== 0x1) return undefined;
	let length = buffer[1]! & 0x7f;
	let offset = 2;
	if (length === 126) {
		length = buffer.readUInt16BE(2);
		offset = 4;
	} else if (length === 127) {
		length = Number(buffer.readBigUInt64BE(2));
		offset = 10;
	}
	return JSON.parse(buffer.subarray(offset, offset + length).toString("utf8")) as ServerFrame;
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

/** 排空微任务队列加一个宏任务，已 resolve 的探针因此落定。 */
async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 20));
}

/** 一帧里条目类型的简写；流级失败 / 结束读作 `"?"`，断言只比较类型。 */
function itemTypeOf(frame: ServerFrame): string {
	return "item" in frame ? frame.item.type : "?";
}

/** 这条流上所有 `entry` 帧点名的 entryId，按到达顺序。 */
function entryIdListOf(frames: readonly ServerFrame[]): string[] {
	return frames.flatMap((frame) => ("item" in frame && frame.item.type === "entry" ? [frame.item.entryId] : []));
}

/** 本 smoke 的每个会话都运行在这一行上——剧本化 transport 应答它，所以活得起来。 */
const ROW: ModelConfig = {
	name: "faux",
	baseUrl: "http://127.0.0.1:1/v1",
	apiKey: "unused-by-the-scripted-transport",
	id: "faux-1",
	contextWindow: 128_000,
	maxTokens: 16_384,
};

/** 一条连接的驱动面：只有上行动作与「收到了哪些帧」。 */
interface View {
	/** 这条连接上某条流（`null` 是连接级座位）收到的帧，按到达顺序。 */
	frames(streamId: string | null): ServerFrame[];
	/** 这条连接收到的全部帧，按到达顺序、不分流——删除顺序要读两条流之间的先后。 */
	sequence(): ServerFrame[];
	/** 上行 `{type:"open"}`。 */
	open(sessionId: string): void;
	/** 上行 `{type:"cancel"}`。 */
	cancel(sessionId: string): void;
	/** 断线：这条连接不再被服务器持有。 */
	closeConnection(): void;
	/** 假 sink 上累计收到的帧数，事后比较用。 */
	frameCount(): number;
	/** 服务器此刻持有的连接数（测试读它；生产中无用，`MuxServer.size` 的只读映射）。 */
	connectionCount(): number;
}

/** 装置给出的驱动面——断言区只碰这些，不碰任何构造。 */
interface Rig {
	/** 造会话、跑一轮、读快照用；不用来断言。 */
	agent: Agent;
	/** 剧本化 transport：给下一轮排回答。 */
	transport: FakeTransport;
	/** 生一个会话，并做生产里 controller 那一拍：让行被重读一遍。 */
	birth(input: { text: string; workDirAbsPath?: string }): Promise<string>;
	/** 建一条新连接并等它收到开场帧。 */
	connect(): Promise<View>;
	/**
	 * 删除一个会话，走生产链：controller 的 `remove` 先让订阅者告别（流 end），listener 的
	 * `onRemoved` 随后丢掉这一行（`session_gone`）。
	 */
	deleteSession(sessionId: string): Promise<void>;
	/** 作答一个审批：记下答案并恢复运行（名单变空随后由状态帧说出）。 */
	approve(sessionId: string, toolCallId: string, approved: boolean): void;
	close(): Promise<void>;
}

/**
 * 本 smoke 的唯一装配处。
 *
 * 后续四张票会替换这里的内部件（wire、session stream、hub 的合表、行的推法），而外面
 * 每一行断言都必须原样通过——所以任何「怎么做」都锁在这个函数里。
 */
async function openRig(): Promise<Rig> {
	const root = await mkdtemp(join(tmpdir(), "my-agent-subscribe-"));
	const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-subscribe--store-"));
	// 单端口装配（ADR-0036 的「一只 AgentRepository」）：表面只收一只组合实现，home 与 store
	// 两个存储域的翻译在这里。
	const transport = createFakeTransport();
	const agent = createSessionAgent({
		modelPort: transport.modelPort,
		agentRepository: new AgentFileStore({ home: join(root, "agent-home"), storeDir: storeRoot }),
	});
	agent.replaceModels([ROW]);
	const muxServer = createMuxServer(new MuxController(agent), {});
	// 与 start 的同一套接线：controller 的删除经 sessionListeners 落到事件总线的行发布口上。
	const sessionController = new SessionController(agent, root, sessionListeners(agent));

	return {
		agent,
		transport,
		async birth(input): Promise<string> {
			const id = await agent.createAndPrompt(input.workDirAbsPath ?? root, input.text);
			// 生产中这由 controller 的 onCreated 触发；没有它，出生之后的会话永远进不了行表。
			await agent.refreshRow(id);
			return id;
		},
		async connect(): Promise<View> {
			const serverFrameList: ServerFrame[] = [];
			let closed = false;
			const socket: SocketLike = {
				write(chunk) {
					const frame = decodeServerFrame(chunk);
					if (frame !== undefined) serverFrameList.push(frame);
					// 恒为 true：本 smoke 不演练写侧背压，帧总是被收下。
					return true;
				},
				on() {},
				end() {
					closed = true;
				},
				destroy() {
					closed = true;
				},
				get destroyed() {
					return closed;
				},
			};
			const muxConnection: MuxConnection = await muxServer.accept(
				new WebSocketConnection(socket, resolveMuxOptions({})),
			);
			return {
				frames: (streamId) => serverFrameList.filter((frame) => frame.streamId === streamId),
				sequence: () => [...serverFrameList],
				open: (sessionId) => muxServer.handle(muxConnection, JSON.stringify({ type: "open", sessionId })),
				cancel: (sessionId) => muxServer.handle(muxConnection, JSON.stringify({ type: "cancel", sessionId })),
				closeConnection: () => muxServer.forget(muxConnection),
				frameCount: () => serverFrameList.length,
				connectionCount: () => muxServer.size,
			};
		},
		async deleteSession(sessionId: string): Promise<void> {
			await sessionController.remove(sessionId);
		},
		approve(sessionId, toolCallId, approved) {
			// 与审批端点同一顺序：恢复运行（它会让待审批集合变空，随后的一帧状态与结果事件随之而来）。
			void agent.respondApproval(sessionId, toolCallId, approved);
		},
		async close(): Promise<void> {
			muxServer.close();
			await agent.closeAll();
			await rm(storeRoot, { recursive: true, force: true });
			await rm(root, { recursive: true, force: true });
		},
	};
}

const rig = await openRig();
/** 收尾时先放行每个可能还在门口等着的运行，再做各自的清场。 */
const releases: (() => void | Promise<void>)[] = [];

/** 让会话出生并等它的第一轮落地——落地之后活半散场，会话在任何连接眼里都是冷的。 */
async function born(text: string, workDirAbsPath?: string): Promise<string> {
	rig.transport.setResponses([fakeAssistantMessage(`answered: ${text}`)]);
	const id = await rig.birth({ text, ...(workDirAbsPath === undefined ? {} : { workDirAbsPath }) });
	await until(() => !internalsOf(rig.agent).hasLiveHalf(id));
	return id;
}

try {
	process.stdout.write("开场：先心跳，再 overview\n");
	// 客户端把先到的心跳当作「这条连接活着」，所以顺序是契约而不是巧合。
	const view = await rig.connect();
	const opening = view.frames(null).map((frame) => ("item" in frame ? frame.item.type : "?"));
	check("开场第一帧是应用心跳，第二帧是 overview", opening[0] === "heartbeat" && opening[1] === "sessions", opening.join("|"));

	process.stdout.write("全局首部：overview 先于其后的行增量，且由 owner 撤销\n");
	// 票 02 的最小守卫（完整用例集归票 03）：整表首部由 domain 交付，其后的行增量排在它之后；
	// 全局订阅以 owner 为地址，撤销之后不再有任何交付。协议与帧形状不变。
	const overviewAt = view.sequence().findIndex((frame) => "item" in frame && frame.item.type === "sessions");
	check("开场恰好一份 overview", view.sequence().filter((frame) => "item" in frame && frame.item.type === "sessions").length === 1);
	const firstRowId = await born("全局首部之后出生的一行");
	const firstRowAt = view.sequence().findIndex(
		(frame) => "item" in frame && frame.item.type === "session_row" && frame.item.session.id === firstRowId,
	);
	check("其后的行增量排在 overview 之后", overviewAt >= 0 && firstRowAt > overviewAt, `${overviewAt} -> ${firstRowAt}`);
	const anyRowAt = view.sequence().findIndex((frame) => "item" in frame && frame.item.type === "session_row");
	check("开场 overview 先于任何 session_row", overviewAt >= 0 && anyRowAt > overviewAt, `${overviewAt} -> ${anyRowAt}`);

	const branchEntry = (await rig.agent.snapshotOf(firstRowId)).messageEntryIds.find((id): id is string => typeof id === "string");
	check("前置：有一行可以挪分支，用来在扫盘途中同步发布行增量", branchEntry !== undefined);
	const globalOwner = {};
	const deliveries: string[] = [];
	let deliveredTable: SessionRow[] | undefined;
	const subscribed = rig.agent.subscribeGlobal(globalOwner, {
		baseline: (rows) => {
			deliveries.push("baseline");
			deliveredTable = rows;
		},
		rows: (row) => deliveries.push(`row:${row.id}`),
		gone: (sessionId) => deliveries.push(`gone:${sessionId}`),
	});
	// 扫盘在途的同一拍里同步发布一行（branch_changed 的行增量）：它必须被扣住，直到首部交付。
	rig.agent.branchTo(firstRowId, branchEntry as string, false);
	await subscribed;
	check(
		"首部恰好一份，且是整表",
		deliveries.filter((entry) => entry === "baseline").length === 1 &&
			deliveredTable !== undefined &&
			deliveredTable.some((row) => row.id === firstRowId),
		deliveries.join("|"),
	);
	check(
		"首部之前到达的行增量被扣住、排在首部之后",
		deliveries[0] === "baseline" && deliveries.findIndex((entry) => entry.startsWith("row:")) > 0,
		deliveries.join("|"),
	);
	await rig.agent.refreshRow(firstRowId);
	check("首部之后的行增量照常到达", deliveries.includes(`row:${firstRowId}`), deliveries.join("|"));
	rig.agent.unsubscribeGlobal(globalOwner);
	const deliveredBeforeCancel = deliveries.length;
	await rig.agent.refreshRow(firstRowId);
	check("撤销之后不再交付", deliveries.length === deliveredBeforeCancel, deliveries.slice(deliveredBeforeCancel).join("|"));

	process.stdout.write("活半：open 之后第一帧就是 baseline，且是在飞状态\n");
	// 一个停在 transport 门口的会话：剧本的下一步等放行，所以 running 一直为真。
	const inFlightId = await born("一个停在门口的会话");
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	rig.transport.setResponses([
		async () => {
			await gate;
			return fakeAssistantMessage("放行之后的回答");
		},
	]);
	const run = rig.agent.prompt(inFlightId, "门口的下一轮");
	void run;
	releases.push(release);
	await until(() => internalsOf(rig.agent).hasLiveHalf(inFlightId) && isBusyPhase(rig.agent.snapshot(inFlightId).phase));
	view.open(inFlightId);
	// 活半的订阅与快照在同一个同步块里，open 返回时帧已经在 sink 上。
	const liveFirst = view.frames(inFlightId)[0];
	check(
		"第一个流帧是 baseline，且带着袋里的在飞状态",
		liveFirst !== undefined && "item" in liveFirst && liveFirst.item.type === "baseline" && isBusyPhase(liveFirst.item.session.phase),
		JSON.stringify(liveFirst),
	);

	process.stdout.write("冷半：baseline 异步到达、恰好一次，期间的事件排在它之后\n");
	// 冷会话只存在于盘上：baseline 要读盘，读的这段时间里发布的事件不得抢到它前面。
	const coldId = await born("一个只活在盘上的会话");
	view.open(coldId);
	check("冷会话的 open 返回时还没有 baseline（读盘是异步的）", view.frames(coldId).length === 0, `${view.frames(coldId).length} frames`);
	rig.transport.setResponses([fakeAssistantMessage("读盘期间落地的回答")]);
	await rig.agent.prompt(coldId, "读盘期间发出的消息");
	check("冷半的 baseline 恰好一份", await until(() => view.frames(coldId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === 1), JSON.stringify(view.frames(coldId)));
	const coldFrames = view.frames(coldId);
	const coldFirst = coldFrames[0];
	const coldEvents = coldFrames.filter((frame) => "item" in frame && frame.item.type === "event");
	check(
		"第一帧是 baseline，期间发布的事件全部排在它之后",
		coldFirst !== undefined && "item" in coldFirst && coldFirst.item.type === "baseline" && coldEvents.length > 0 && coldFrames.indexOf(coldEvents[0] as ServerFrame) > 0,
		coldFrames.map((frame) => ("item" in frame ? frame.item.type : "?")).join("|"),
	);
	const coldBaselineAt = coldFrames.findIndex((frame) => "item" in frame && frame.item.type === "baseline");
	const coldStatusIndices = coldFrames.flatMap((frame, index) => ("item" in frame && frame.item.type === "status" ? [index] : []));
	check(
		"读盘期间发布的状态帧也排在 baseline 之后",
		coldBaselineAt >= 0 && coldStatusIndices.length > 0 && coldStatusIndices.every((index) => index > coldBaselineAt),
		`baseline@${coldBaselineAt} status@${coldStatusIndices.join(",")} | ${coldFrames.map(itemTypeOf).join("|")}`,
	);
	await settle();
	check("等够时间也没有第二份 baseline", view.frames(coldId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === 1, JSON.stringify(view.frames(coldId)));

	process.stdout.write("冷读在途时的第二次 open：不再要第二份 baseline\n");
	// 幂等的另一半（票 01 起归编排层）：已经欠着一份 baseline 时，第二个 open 只被认出、不再要一份，
	// 否则同一条流上会出现两份未交付的 baseline，冷半还会多读一次盘。
	const inFlightOpenId = await born("一个冷读在途时被开两次的会话");
	view.open(inFlightOpenId);
	view.open(inFlightOpenId);
	check(
		"冷读在途时第二次 open 不产生第二份 baseline",
		await until(() => view.frames(inFlightOpenId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === 1),
		JSON.stringify(view.frames(inFlightOpenId)),
	);
	await settle();
	check(
		"等够时间仍然只有一份 baseline",
		view.frames(inFlightOpenId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === 1,
		JSON.stringify(view.frames(inFlightOpenId)),
	);

	process.stdout.write("重复 open：再送一份 baseline，不报错、不结束，原流继续可用\n");
	const baselinesBeforeDuplicate = view.frames(coldId).filter((frame) => "item" in frame && frame.item.type === "baseline").length;
	const eventsBeforeDuplicate = view.frames(coldId).filter((frame) => "item" in frame && frame.item.type === "event").length;
	view.open(coldId);
	check(
		"第二次 open 在同一流上再给一份 baseline",
		await until(() => view.frames(coldId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === baselinesBeforeDuplicate + 1),
		JSON.stringify(view.frames(coldId)),
	);
	const duplicateFrames = view.frames(coldId);
	check(
		"没有 error、没有 end",
		duplicateFrames.every((frame) => !("error" in frame) && !("end" in frame)),
		JSON.stringify(duplicateFrames),
	);
	rig.transport.setResponses([fakeAssistantMessage("重复 open 之后仍然照常到达")]);
	await rig.agent.prompt(coldId, "重复 open 之后再发一条");
	check(
		"原有的流继续可用：其后的事件照常到达",
		await until(() => view.frames(coldId).filter((frame) => "item" in frame && frame.item.type === "event").length > eventsBeforeDuplicate),
		JSON.stringify(view.frames(coldId)),
	);

	process.stdout.write("重复 open：两次 open 之间写入的条目只出现一次\n");
	// 第二次 open 只重发 baseline，不重放事件流：两次 open 之间落下的条目在该流上必须恰好一帧。
	// 这一条与上一条互补——上一条看 baseline 计数，这条看「已经交付过的条目没有因重开而翻倍」。
	const betweenOpenId = await born("一个在两次 open 之间说话的会话");
	view.open(betweenOpenId);
	check(
		"前置：第一次 open 得到 baseline",
		await until(() => view.frames(betweenOpenId).some((frame) => "item" in frame && frame.item.type === "baseline")),
		JSON.stringify(view.frames(betweenOpenId)),
	);
	rig.transport.setResponses([fakeAssistantMessage("两次 open 之间落地的回答")]);
	await rig.agent.prompt(betweenOpenId, "两次 open 之间发出的一条消息");
	const betweenEntryIds = entryIdListOf(view.frames(betweenOpenId));
	check("前置：中间那一轮产生了条目帧", betweenEntryIds.length > 0, JSON.stringify(betweenEntryIds));
	const baselinesBeforeSecondOpen = view.frames(betweenOpenId).filter((frame) => "item" in frame && frame.item.type === "baseline").length;
	view.open(betweenOpenId);
	check(
		"第二次 open 只多一份 baseline",
		await until(() => view.frames(betweenOpenId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === baselinesBeforeSecondOpen + 1),
		JSON.stringify(view.frames(betweenOpenId)),
	);
	await settle();
	check(
		"等够时间 baseline 不再增长",
		view.frames(betweenOpenId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === baselinesBeforeSecondOpen + 1,
		JSON.stringify(view.frames(betweenOpenId)),
	);
	const betweenEntryIdsAfter = entryIdListOf(view.frames(betweenOpenId));
	check(
		"两次 open 之间落下的条目帧各恰好出现一次（不因第二次 open 而重复）",
		betweenEntryIds.every((entryId) => betweenEntryIdsAfter.filter((id) => id === entryId).length === 1),
		JSON.stringify(betweenEntryIdsAfter),
	);

	process.stdout.write("取消：在途冷读被作废，重开得到新 baseline\n");
	// 冷读在飞时同一拍取消：迟到的 baseline 不得写进这条流；再 open 得到一份新的 baseline，
	// 旧订阅既没有留下迟到帧、也没有留下第二个监听者。
	const cancelledId = await born("一个冷读在途时被取消的会话");
	view.open(cancelledId);
	view.cancel(cancelledId);
	await settle();
	check("取消之后该流上零帧", view.frames(cancelledId).length === 0, JSON.stringify(view.frames(cancelledId)));
	view.open(cancelledId);
	check(
		"重开得到恰好一份 baseline",
		await until(() => view.frames(cancelledId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === 1),
		JSON.stringify(view.frames(cancelledId)),
	);
	await settle();
	check(
		"旧订阅的迟到交付没有写进新流：仍然只有一份 baseline",
		view.frames(cancelledId).filter((frame) => "item" in frame && frame.item.type === "baseline").length === 1,
		JSON.stringify(view.frames(cancelledId)),
	);
	rig.transport.setResponses([fakeAssistantMessage("重开之后照常应答")]);
	await rig.agent.prompt(cancelledId, "重开之后再发一条");
	check(
		"重开之后新流照常收到事件",
		await until(() => view.frames(cancelledId).some((frame) => "item" in frame && frame.item.type === "event")),
		JSON.stringify(view.frames(cancelledId)),
	);
	const cancelledEntryIds = entryIdListOf(view.frames(cancelledId));
	check(
		"没有重复的监听者：每条条目帧恰好一次",
		cancelledEntryIds.length > 0 && cancelledEntryIds.every((entryId) => cancelledEntryIds.filter((id) => id === entryId).length === 1),
		JSON.stringify(cancelledEntryIds),
	);

	process.stdout.write("未知会话：先 error 再 end，连接本身不受影响\n");
	const unknownId = "no-such-session-0000";
	view.open(unknownId);
	check("未知会话等到 error 与 end", await until(() => {
		const frames = view.frames(unknownId);
		return frames.some((frame) => "error" in frame) && frames.some((frame) => "end" in frame);
	}), JSON.stringify(view.frames(unknownId)));
	const unknownFrames = view.frames(unknownId);
	const errorAt = unknownFrames.findIndex((frame) => "error" in frame);
	const endAt = unknownFrames.findIndex((frame) => "end" in frame);
	const unknownError = unknownFrames[errorAt];
	check(
		"error 带 message，且排在 end 之前",
		errorAt >= 0 && endAt > errorAt && unknownError !== undefined && "error" in unknownError && (unknownError.error?.message ?? "").length > 0,
		JSON.stringify(unknownFrames),
	);
	// 连接还活着：紧接着在同一连接上开另一个会话，它照常作答。
	const afterUnknownId = await born("未知会话之后仍然能开的会话");
	view.open(afterUnknownId);
	check(
		"随后还能正常 open 另一个会话",
		await until(() => view.frames(afterUnknownId).some((frame) => "item" in frame && frame.item.type === "baseline")),
		JSON.stringify(view.frames(afterUnknownId)),
	);

	process.stdout.write("删除：观看中的流先 end，之后该流再无帧\n");
	const removedId = await born("一个即将被删除的会话");
	view.open(removedId);
	await until(() => view.frames(removedId).some((frame) => "item" in frame && frame.item.type === "baseline"));
	await rig.deleteSession(removedId);
	check("删除让该流收到 end", await until(() => view.frames(removedId).some((frame) => "end" in frame)), JSON.stringify(view.frames(removedId)));
	const removedFrames = view.frames(removedId);
	const removedEnd = removedFrames.findIndex((frame) => "end" in frame);
	check("end 是这条流上的最后一帧", removedEnd === removedFrames.length - 1, removedFrames.map((frame) => ("item" in frame ? frame.item.type : "?")).join("|"));
	await settle();
	check("此后不再有任何该 streamId 的帧", view.frames(removedId).length === removedEnd + 1, `${view.frames(removedId).length} vs ${removedEnd + 1}`);

	process.stdout.write("删除顺序：流先 end、行后 session_gone\n");
	// 生产链在同一次调用里走完两拍：hub.remove 同步让订阅者告别（流 end），controller 的 onRemoved
	// 随后才让行消失。先后因此从帧的到达顺序读：end 必须先于 session_gone——反过来就是窗口先丢掉行、
	// 再收到一条来自已不存在会话的帧。
	const orderedId = await born("一条用来验证删除顺序的会话");
	const viewG = await rig.connect();
	viewG.open(orderedId);
	await until(() => viewG.frames(orderedId).some((frame) => "item" in frame && frame.item.type === "baseline"));
	const goneFramesOf = (target: View): ServerFrame[] =>
		target.frames(null).filter((frame) => "item" in frame && frame.item.type === "session_gone" && frame.item.sessionId === orderedId);
	await rig.deleteSession(orderedId);
	const orderedFrames = viewG.sequence();
	const orderEndAt = orderedFrames.findIndex((frame) => frame.streamId === orderedId && "end" in frame);
	const orderGoneAt = orderedFrames.findIndex((frame) => "item" in frame && frame.item.type === "session_gone" && frame.item.sessionId === orderedId);
	check("该流先 end，随后的 session_gone 才到", orderEndAt >= 0 && orderGoneAt > orderEndAt, JSON.stringify({ endAt: orderEndAt, goneAt: orderGoneAt }));
	check("行随后以 session_gone 消失", await until(() => goneFramesOf(viewG).length === 1), JSON.stringify(viewG.frames(null)));

	process.stdout.write("分支移动：同一流上再送一份指向新叶子的 baseline\n");
	const branchId = await born("一条会被挪分支的会话");
	view.open(branchId);
	await until(() => view.frames(branchId).some((frame) => "item" in frame && frame.item.type === "baseline"));
	const branchSnapshot = await rig.agent.snapshotOf(branchId);
	const branchEntryId = branchSnapshot.messageEntryIds.find((id): id is string => typeof id === "string");
	check("前置：会话里有一个 entry 可以挪到", branchEntryId !== undefined, JSON.stringify(branchSnapshot.messageEntryIds));
	const branchBaselinesBefore = view.frames(branchId).filter((frame) => "item" in frame && frame.item.type === "baseline").length;
	const newLeaf = rig.agent.branchTo(branchId, branchEntryId as string, false);
	check(
		"branch 之后该流再收到一份 baseline，内容是新叶子所指向的状态",
		await until(() => {
			const baselines = view.frames(branchId).filter((frame) => "item" in frame && frame.item.type === "baseline");
			const last = baselines.at(-1);
			return baselines.length === branchBaselinesBefore + 1 && last !== undefined && "item" in last && last.item.type === "baseline" && last.item.session.leafId === newLeaf;
		}),
		JSON.stringify(view.frames(branchId)),
	);

	process.stdout.write("审批横幅：两个窗口都收到 request 与同一份 settled，别的会话收不到\n");
	// 先订阅、再让会话停在审批上——横幅是「订阅自己看到的差量」，所以读者必须在它出现之前就在。
	const approvalId = await born("一个会停在审批上的会话");
	const viewA = await rig.connect();
	const viewB = await rig.connect();
	viewA.open(approvalId);
	viewB.open(approvalId);
	await until(() => viewA.frames(approvalId).some((frame) => "item" in frame && frame.item.type === "baseline"));
	await until(() => viewB.frames(approvalId).some((frame) => "item" in frame && frame.item.type === "baseline"));
	const otherId = await born("另一个无关的会话");
	const viewC = await rig.connect();
	viewC.open(otherId);
	await until(() => viewC.frames(otherId).some((frame) => "item" in frame && frame.item.type === "baseline"));

	rig.agent.applySettings({ approval: { read: true } });
	rig.transport.setResponses([
		fakeAssistantMessage(fakeToolCall("read", { path: "notes.txt" })),
		fakeAssistantMessage("审批之后完成"),
	]);
	await rig.agent.prompt(approvalId, "读一下 notes.txt");

	// 审批随状态帧整份到达：一条通道上每份名单就是那一拍的全部待审批。
	const pendingLists = (target: View): string[][] =>
		target.frames(approvalId).flatMap((frame) =>
			"item" in frame && frame.item.type === "status"
				? [frame.item.pendingApprovals.map((approval) => approval.toolCallId)]
				: [],
		);
	check("两个窗口都在状态帧里看到了那个待审批", await until(() => pendingLists(viewA).some((ids) => ids.length > 0) && pendingLists(viewB).some((ids) => ids.length > 0)), JSON.stringify({ a: pendingLists(viewA), b: pendingLists(viewB) }));
	const toolCallId = pendingLists(viewA).find((ids) => ids.length > 0)?.[0] ?? "";
	rig.approve(approvalId, toolCallId, true);
	check(
		"作答之后两边都看到名单清空，且各自都看到恢复运行关闭这个调用的执行结束事件",
		await until(() => {
			const settled = (target: View): boolean => pendingLists(target).some((ids) => ids.length === 0);
			// verdict 不在状态帧上：结果由那次关闭自己的执行事件说——grant 是恢复运行重发
			// 调用的执行，它的 tool_execution_end 就是两边共同听到的那句"批准了、跑完了"。
			const ran = (target: View): boolean =>
				target.frames(approvalId).some(
					(frame) =>
						"item" in frame &&
						frame.item.type === "event" &&
						frame.item.event.type === "tool_execution_end" &&
						frame.item.event.toolCallId === toolCallId,
				);
			return settled(viewA) && settled(viewB) && ran(viewA) && ran(viewB);
		}),
		JSON.stringify({ a: pendingLists(viewA), b: pendingLists(viewB) }),
	);
	check(
		"另一个会话的窗口收不到任何待审批名单",
		viewC.frames(otherId).every((frame) => !("item" in frame) || frame.item.type !== "status" || frame.item.pendingApprovals.length === 0),
		JSON.stringify(viewC.frames(otherId)),
	);
	// 恢复的那一轮跑完后会话离开活半，收尾时不会留下一个还在写文件的袋。
	await until(() => !internalsOf(rig.agent).hasLiveHalf(approvalId));

	process.stdout.write("断线：此后跑一轮、再删除，假 sink 上不再出现新帧\n");
	const goneId = await born("一条断线之后还在跑的会话");
	const viewD = await rig.connect();
	viewD.open(goneId);
	await until(() => viewD.frames(goneId).some((frame) => "item" in frame && frame.item.type === "baseline"));
	const framesAtDisconnect = viewD.frameCount();
	const connectionsAtDisconnect = viewD.connectionCount();
	viewD.closeConnection();
	check(
		"断线之后服务器的连接数恰好少一",
		viewD.connectionCount() === connectionsAtDisconnect - 1,
		`${connectionsAtDisconnect} -> ${viewD.connectionCount()}`,
	);
	rig.transport.setResponses([fakeAssistantMessage("断线之后仍然跑完的一轮")]);
	await rig.agent.prompt(goneId, "断线之后再发一条");
	await rig.deleteSession(goneId);
	await settle();
	check("断线之后不再造帧", viewD.frameCount() === framesAtDisconnect, `${framesAtDisconnect} -> ${viewD.frameCount()}`);
	const afterDisconnectId = await born("断线之后出生的另一条会话");
	await settle();
	check(
		"断线之后全局行变化也不再产生帧（全局订阅随 unsubscribeAll 撤销）",
		viewD.frameCount() === framesAtDisconnect,
		`${framesAtDisconnect} -> ${viewD.frameCount()} (${afterDisconnectId})`,
	);

	// 目录的隐藏/领回随 UI 簇迁往客户端存储（ADR-0029）：服务端不再按设置过滤 overview，也不再
	// 广播整表重发——两个场景随之退场。这里保留的最后一句话记录那条契约的归宿。
	process.stdout.write("目录视图已归客户端：overview 不再按服务端设置过滤\n");

	process.stdout.write("连接集合：全部断开之后服务器一条都不持有\n");
	// 存活判断只有一个来源（服务器的连接集合）：每个 View 自己关一次，集合必须归零。
	for (const openView of [view, viewA, viewB, viewC, viewG, viewD]) openView.closeConnection();
	check("全部连接断开之后 connectionCount 归零", view.connectionCount() === 0, `${view.connectionCount()}`);
} finally {
	for (const release of releases) await release();
	await rig.close();
}

process.stdout.write(failures === 0 ? "\nsubscribe ok\n" : `\n${failures} failure(s)\n`);
process.exitCode = failures === 0 ? 0 : 1;
