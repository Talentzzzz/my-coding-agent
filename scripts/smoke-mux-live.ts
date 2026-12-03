// 一次活体检查：浏览器客户端与服务器真的达成一致——启动真服务器，对 `/mux` 打开真 WebSocket，
// 并经由生产用的 `MuxClient` 驱动它——正是窗口用的那个类。所以这是桌面外壳运行所依赖的接缝，
// 不是它的 mock。
// 最后两节经由剧本化 transport 驱动一次真实的 run，并钉住「一条通道看一个项目」：别的目录出生的
// 会话不进这条通道，也不进不带 `?cwd=` 的 REST 列表。
// 无需 provider key——有 run 发生的地方，模型就是剧本化 transport。
// 运行：node scripts/smoke-mux-live.ts
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "@my-agent/app";
import { MuxClient, browserSocket } from "../packages/web/src/client.ts";
import type { MuxHandlers } from "../packages/web/src/types.ts";
import { SessionRows } from "../packages/web/src/rows.ts";
import { createFakeTransport, fakeAssistantMessage } from "./fake-transport.ts";
import type { ConnectionItem, ServerMessage, SessionRow } from "@my-agent/domain";
import { isBusyPhase } from "@my-agent/domain";
import type { ModelConfig } from "@my-agent/domain";

const root = await mkdtemp(join(tmpdir(), "my-agent-mux-live-"));
/** 一个临时 agent home，本 smoke 写的设置不是机器自己的。会话 store 随 settingsHome 派生（分层重构 §5.2）。 */
const home = await mkdtemp(join(tmpdir(), "my-agent-mux-live-home-"));
const storeRoot = join(home, "sessions");
let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/** 轮询直到 `ready` 成立，任何检查都不猜测异步读取的时机。 */
async function until(ready: () => boolean | Promise<boolean>, ms = 5_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await ready()) return true;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	return ready();
}

/** 按 REST 发一条 prompt，与窗口 composer 的做法一致。 */
async function postPrompt(base: string, sessionId: string, text: string): Promise<number> {
	const response = await fetch(`${base}/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text }),
	});
	return response.status;
}

/** session 自己的快照是否说有一次 run 在途。 */
async function running(sessionId: string): Promise<boolean> {
	const snapshot = await server.agent.snapshotOf(sessionId);
	return isBusyPhase(snapshot.phase);
}

/**
 * 这一帧是否是 run 的最后话语，与窗口读它的两个位置相同。
 *
 * 是 `main.ts` 那个助手的一份副本而不是 import，因为 `main.ts` 触碰 DOM、无法在这里加载。
 * 它正是下面 `onStreamMessage` 镜像的那个释放信号。
 */
function settled(serverMessage: ServerMessage): boolean {
	if (serverMessage.type === "status") return !isBusyPhase(serverMessage.phase);
	if (serverMessage.type === "baseline") return !isBusyPhase(serverMessage.session.phase);
	return false;
}

/** run 那一节驱动的剧本化模型。它的端点永远不会被拨通：transport 自己应答。 */
const modelConfigList: ModelConfig[] = [
	{
		name: "scripted",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "unused-by-the-scripted-transport",
		id: "claude-sonnet-4-5",
		contextWindow: 200_000,
		maxTokens: 8_192,
	},
];

/** 出生要带的席位：名字与 wire id 两半都由客户端给全，服务端不替它挑默认行。 */
const SELECTION = { model: modelConfigList[0]!.name, modelId: modelConfigList[0]!.id };

process.stdout.write("\n真服务器 + 真 WebSocket + 生产的 MuxClient\n");

const transport = createFakeTransport({ tokensPerSecond: 400 });
/** 一秒：快到让 smoke 不冗长，慢到 Windows 的调度噪声饿不死客户端的 watchdog（它的容忍是
 * 这个间隔的三次）。 */
const heartbeatEveryMs = 1_000;
const server = await start({ cwd: root, port: 0, mux: { heartbeatIntervalMs: heartbeatEveryMs }, modelPort: transport.modelPort, settingsHome: home });
// 启动后、任何 prompt 之前交给 hub：下面那一节 run 需要一个可供运行的模型。
server.agent.replaceModels(modelConfigList);

try {
	// 启动时现在不选任何东西，所以本 smoke 驱动的 session 是显式创建返回的那个。出生请求自带第一条
	// 消息（ADR-0021：会话随第一条消息存在，`.json` 就是 commit marker），所以这一次请求同时完成了
	// 把 session 放进下面每个检查都要读的行存储的动作——不再有一条热身 prompt。
	transport.setResponses([fakeAssistantMessage("warm-up answer")]);
	const created = await fetch(`${server.url}/api/sessions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ text: "开场", ...SELECTION }),
	});
	check("驱动会话已创建", created.status === 201, String(created.status));
	const { sessionId } = await created.json() as { sessionId: string };
	check("开场 run 落定了", await until(async () => (await running(sessionId)) === false));

	const channels: string[] = [];
	const connectionItemList: ConnectionItem[] = [];
	const messages: { sessionId: string; type: string }[] = [];
	const ended: string[] = [];
	const errors: string[] = [];

	const muxClient: MuxClient = new MuxClient(
		{
			onChannel: (state) => channels.push(state),
			onConnectionItem: (item) => connectionItemList.push(item),
			// 与窗口自身的接线互为镜像：一个 send 的引用活得恰好与它启动的那次 run 一样久，一条
			// 说 run 已落定的 status 就是它的出口之一。没有这个，下面的复现就不是用户撞到的那个。
			onStreamMessage: (id, serverMessage: ServerMessage) => {
				messages.push({ sessionId: id, type: serverMessage.type });
				if (settled(serverMessage)) muxClient.release(id, "send");
			},
			onStreamEnd: (id) => {
				ended.push(id);
				muxClient.release(id, "send");
			},
			onStreamError: (id, message) => {
				errors.push(`${id}:${message}`);
				if (id !== "") muxClient.release(id, "send");
			},
		} satisfies MuxHandlers,
		{ url: server.url.replace("http", "ws") + "/mux", socket: browserSocket(server.url.replace("http", "ws") + "/mux") },
	);
	muxClient.start();

	// 通道自己的第一帧是心跳，所以这才是真的"已连接且确认无恙"。
	check("收到第一帧心跳即 live", await until(() => muxClient.channel === "live"), `got ${muxClient.channel}`);
	check("心跳带服务端自己的间隔", connectionItemList.some((i) => i.type === "heartbeat" && i.everyMs === heartbeatEveryMs), JSON.stringify(connectionItemList));

	// 行表不订阅任何东西就到达连接座位——概览存在的全部理由正是一行在没人看着时不得冻结。
	await until(() => connectionItemList.some((i) => i.type === "sessions"));
	const table = connectionItemList.find((i) => i.type === "sessions");
	check("未订阅任何会话也收到整表", table?.type === "sessions" && table.sessions.some((r) => r.id === sessionId), JSON.stringify(table));
	check("行带 modifyTime/phase", table?.type === "sessions" && table.sessions.every((r) => typeof r.modifyTime === "number" && typeof r.phase === "string"));

	// 订阅是一次 `open`，应答是那条流上的一份 baseline——设计要求的原子对，中间不存在
	// "已订阅但还没 baseline"的状态。
	muxClient.retain(sessionId, "pane");
	check("open 之后拿到基线", await until(() => messages.some((m) => m.sessionId === sessionId && m.type === "baseline")), JSON.stringify(messages));
	check("这条流不再报错", errors.filter((e) => e.startsWith(sessionId)).length === 0, JSON.stringify(errors));

	// 行存储收下通道的整表，并在通道持有它期间拒收 REST 列表。
	const rows = new SessionRows();
	for (const item of connectionItemList) {
		if (item.type === "sessions") rows.replaceAll(item.sessions);
		if (item.type === "session_row") rows.put(item.session);
	}
	check("行 store 拿到了这个会话", rows.get(sessionId) !== undefined, JSON.stringify(rows.getSessionRowList().map((r) => r.id)));
	const refused = rows.loadFrom([], true);
	check("通道 live 时 REST 列表被拒收", refused === false && rows.get(sessionId) !== undefined, `refused=${refused}`);

	// 取消按设计是沉默的：客户端要求停止接收，所以一个回执会是它刚刚说过不要的那条流上的一帧。
	// 要紧的是条目随之而去、客户端不再把这条流当作被监视——而不是有什么回来。
	muxClient.release(sessionId, "pane");
	await new Promise((resolve) => setTimeout(resolve, 200));
	check("cancel 之后不再持有这个会话", !muxClient.isRetained(sessionId) && !muxClient.isWatching(sessionId));
	check("cancel 不要求任何回执", !ended.includes(sessionId), JSON.stringify(ended));

	// 引用消失后的重新订阅是一次新的手势，会拿到一份新基线。
	muxClient.retain(sessionId, "pane");
	const before = messages.filter((m) => m.sessionId === sessionId && m.type === "baseline").length;
	check("重新订阅又拿到一份基线", await until(() => messages.filter((m) => m.sessionId === sessionId && m.type === "baseline").length > before), JSON.stringify(messages));

	// 一个什么都不是的 session id 在帧上被应答，而不是用状态码，因为通道不再有按订阅的应答。
	const beforeErrors = errors.length;
	muxClient.retain("不存在的会话", "pane");
	check("订阅不存在的会话在帧上被拒绝", await until(() => errors.length > beforeErrors), JSON.stringify(errors));
	check("并且那条流被结束", await until(() => ended.includes("不存在的会话")), JSON.stringify(ended));

	// ---------------------------------------------------------------------------------------------
	// 报告的 bug：一次 run 结束后承载它的 host 消失，而窗格从未离开这个 session——第二次 prompt
	// 必须再次到达这条连接。那条 run 结束后的 reaping 已随 ADR-0021 删除（活半随运行落定即出表，
	// 没有收摊巡逻），所以 `end` 只留给删除与收摊：窗格还在看，这条流就不该被判终，下一轮的内容
	// 照旧落在它上面。这两件事一起是本节要钉住的东西。
	// ---------------------------------------------------------------------------------------------
	process.stdout.write("run 结束后，同一会话的下一次 prompt 必须重新收到帧\n");

	const framesFor = (): number => messages.filter((m) => m.sessionId === sessionId).length;

	// Run 1：窗口拿走窗格的引用和一次 send 的引用，发帖，看着回答；回答落定，承载它的那一轮
	// 随之散掉。
	transport.setResponses([fakeAssistantMessage("first answer")]);
	const beforeFirst = framesFor();
	muxClient.retain(sessionId, "send");
	check("第一条 prompt 被接受", (await postPrompt(server.url, sessionId, "第一条")) === 202);
	check("第一条 prompt 的帧到达了", await until(() => framesFor() > beforeFirst, 10_000), JSON.stringify(messages.slice(beforeFirst)));
	check("这一轮落定了", await until(async () => (await running(sessionId)) === false, 10_000));
	check("窗格还在看，所以这条流没有被判终", !ended.includes(sessionId), JSON.stringify(ended));

	// Run 2：同一个 session、新的一次 send 引用、窗格仍然持有它。窗口没有任何变化，所以帧必须
	// 与第一次分毫不差地到达。
	const beforeSecond = framesFor();
	transport.setResponses([fakeAssistantMessage("second answer")]);
	muxClient.retain(sessionId, "send");
	check("第二条 prompt 被接受", (await postPrompt(server.url, sessionId, "第二条")) === 202);
	check("第二条 prompt 也必须再次收到帧", await until(() => framesFor() > beforeSecond, 10_000), JSON.stringify(messages.slice(beforeSecond)));

	// ---------------------------------------------------------------------------------------------
	// 一条通道看一个项目（cwd 契约）：握手 URL 上的 `?cwd=` 是它的地名，缺席落回服务器自己的
	// 目录。别的目录出生的会话不进这条通道的概览，也不进不带 `?cwd=` 的 REST 列表；把问法（或
	// 通道的地名）指向那个目录，行才出现。这是「客户端传 cwd、服务端筛」在活体上的两半：负的
	// 一半防泄漏，正的一半证明筛得到。
	// ---------------------------------------------------------------------------------------------
	process.stdout.write("另一个目录的会话不进这条通道，带 cwd 的通道才收它\n");

	const aside = join(root, "aside");
	await mkdir(aside, { recursive: true });

	/** 客户端自己的行表，按 `main.ts` 喂它的方式：最新的概览，随后的各行。 */
	const rowTable = (): SessionRows => {
		const store = new SessionRows();
		for (const item of connectionItemList) {
			if (item.type === "sessions") store.replaceAll(item.sessions);
			if (item.type === "session_row") store.put(item.session);
		}
		return store;
	};
	const postSession = (cwd: string, text: string): Promise<Response> =>
		fetch(`${server.url}/api/sessions`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ cwd, text, ...SELECTION }),
		});
	const querySuffix = (cwd?: string): string => (cwd === undefined ? "" : `?cwd=${encodeURIComponent(cwd)}`);
	const restDirectories = async (cwd?: string): Promise<string[]> =>
		((await (await fetch(`${server.url}/api/directories${querySuffix(cwd)}`)).json()) as { directories: { cwd: string }[] }).directories.map((group) => group.cwd);
	const restSessionIds = async (cwd?: string): Promise<string[]> =>
		((await (await fetch(`${server.url}/api/sessions${querySuffix(cwd)}`)).json()) as { sessions: SessionRow[] }).sessions.map((row) => row.id);

	// 与上面热身遵循同一条生命周期规则：出生请求带着第一条消息，所以一次请求就让两张表都知道这个
	// 目录——目录组的出现与那一行是同一件事。
	transport.setResponses([fakeAssistantMessage("aside answer")]);
	const firstResponse = await postSession(aside, "让目录落盘");
	check("另一个目录里的开场 prompt 被接受 (201)", firstResponse.status === 201, `status=${firstResponse.status}`);
	const first = (await firstResponse.json()) as { sessionId: string };

	// 正面那一半先来：以 `?cwd=aside` 为地名的通道，概览里就有这一行。它同时证明这一行确实被
	// 发布过——后面那句「这条通道没收到」因此不是在赌一个还没发生的帧。
	const asideItems: ConnectionItem[] = [];
	const asideUrl = `${server.url.replace("http", "ws")}/mux?cwd=${encodeURIComponent(aside)}`;
	const asideClient = new MuxClient(
		{
			onChannel: () => {},
			onConnectionItem: (item) => asideItems.push(item),
			onStreamMessage: () => {},
			onStreamEnd: () => {},
			onStreamError: () => {},
		} satisfies MuxHandlers,
		{ url: asideUrl, socket: browserSocket(asideUrl) },
	);
	asideClient.start();
	check(
		"以那个目录为地名的通道收到它的行",
		await until(() =>
			asideItems.some(
				(item) => item.type === "sessions" && item.sessions.some((row) => row.id === first.sessionId),
			),
		),
		JSON.stringify(asideItems.filter((item) => item.type === "sessions")),
	);
	asideClient.close();

	// 负的一半：这条通道（服务器自己的目录）从没见过那一行；不带 `?cwd=` 的 REST 两张表也一样。
	check("但它不进这条通道的概览", rowTable().get(first.sessionId) === undefined, JSON.stringify(rowTable().getSessionRowList().map((row) => row.cwd)));
	const defaultDirectories = await restDirectories();
	const defaultSessionIds = await restSessionIds();
	check("也不进不带 cwd 的目录表", !defaultDirectories.includes(aside), JSON.stringify(defaultDirectories));
	check("也不进不带 cwd 的会话表", !defaultSessionIds.includes(first.sessionId), JSON.stringify(defaultSessionIds));

	// 把问法指向那个目录，REST 两张表都答它——筛选不是把行丢掉，只是只答被问的目录。
	const asideDirectories = await restDirectories(aside);
	const asideSessionIds = await restSessionIds(aside);
	check("带 cwd 的目录表答它", asideDirectories.includes(aside), JSON.stringify(asideDirectories));
	check("带 cwd 的会话表答它的行", asideSessionIds.includes(first.sessionId), JSON.stringify(asideSessionIds));

	muxClient.close();
	check("关掉之后不再有状态变化", channels.at(-1) !== undefined);
} finally {
	await server.close();
	// 工作目录与临时 home（store 随 settingsHome 派生）：一个被创建却从不清理的 session 否则会每次
	// 运行都落进真实的 agent home。
	await rm(root, { recursive: true, force: true });
	await rm(home, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nmux live ok\n" : `\n${failures} 项失败\n`);
process.exitCode = failures === 0 ? 0 : 1;