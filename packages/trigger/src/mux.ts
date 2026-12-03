import type { MuxOptions, ResolvedMuxOptions } from "./types.ts";
import type { MuxController } from "./controllers/mux.ts";
import * as frame from "./frames.ts";
import { resolvePath } from "@my-agent/domain";
import {
	CLOSE_GOING_AWAY,
	REASON_SHUTTING_DOWN,
	WebSocketConnection,
	resolveMuxOptions,
} from "./http/websocket.ts";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

/** mux 所在的路径。只有这一个，且不在 `/api` 之下：它不是 REST 资源。 */
const MUX_PATH = "/mux";

/**
 * 所有连接，以及评判它们的两个定时器。
 *
 * 它只管传输面的寿命：socket 升级之后的连接集合、ping 与心跳两个定时器、关停。会话语义一概不在
 * 这里——上行帧解析成参数之后交给 `MuxController`，连接的状态随参数递过去（ADR-0061）。它与 controller
 * 只在构造和三个委派点（`accept` / `handle` / `forget`）相遇，自己不认识 `Agent`。
 *
 * 整个进程各一个定时器，而不是每条连接一个：一百个空闲窗口不应该是一百个 interval，而按连接计
 * 的定时器会让"这个服务器多久 ping 一次"变成一个有一百个答案的问题。连接集合是存活的唯一来源：
 * `handle` 先查成员资格，`pingAll` / `heartbeatAll` / 关停遍历它；它不参与帧的分发——一条上行帧
 * 直接进它所属的连接。
 */
export class MuxServer {
	private readonly connections = new Set<WebSocketConnection>();
	private readonly pingTimer: NodeJS.Timeout;
	private readonly heartbeatTimer: NodeJS.Timeout;
	private shuttingDown = false;

	private readonly controller: MuxController;
	/** 解析后的定时器与预算：每条连接按同一份初值造，`muxUpgrade` 也用它做握手。 */
	readonly options: ResolvedMuxOptions;
	/** 握手没带 `?cwd=` 时用的目录：服务器自己启动时的目录。 */
	readonly defaultCwd: string;

	constructor(muxController: MuxController, resolvedMuxOptions: ResolvedMuxOptions, defaultCwd: string) {
		this.controller = muxController;
		this.options = resolvedMuxOptions;
		this.defaultCwd = defaultCwd;
		this.pingTimer = setInterval(() => this.pingAll(), resolvedMuxOptions.pingIntervalMs);
		// 永远不是进程保持存活的理由：一个没有窗口开着的服务器仍然必须退出。
		this.pingTimer.unref();

		this.heartbeatTimer = setInterval(() => this.heartbeatAll(), resolvedMuxOptions.heartbeatIntervalMs);
		this.heartbeatTimer.unref();
	}

	/**
	 * 收下一条刚完成握手的连接，开始为它服务。
	 *
	 * overview baseline 在任何订阅能被 open 之前发出，所以 `begin()` 必须 await：在它返回之前
	 * 到达的上行帧仍在 socket 的缓冲里（`start` 还没挂监听器），等 `muxUpgrade` 调 `start` 之后
	 * 才作为 `data` 事件到达——先看到整表，再看到其后的每个变更。
	 *
	 * 返回的 promise 在开场完成（或被撤销）时落地；连接对象本身由调用者持有，上行帧交给 `handle`。
	 */
	async accept(webSocketConnection: WebSocketConnection, cwd?: string): Promise<void> {
		if (this.shuttingDown) {
			webSocketConnection.close(CLOSE_GOING_AWAY, REASON_SHUTTING_DOWN);
			throw new Error("The server is shutting down");
		}

		this.connections.add(webSocketConnection);
		// 连接自己关掉时（停滞期限、ping 容忍度耗尽）立即收尾：不等下一次 `pingAll` / `heartbeatAll`
		// 撞见 `isClosed`，否则那条流还在为一个不再有读者的连接翻译帧。自关与外部 `close()` 因此走
		// 同一条路径；`forget` 幂等。
		webSocketConnection.onClose(() => this.forget(webSocketConnection));

		await this.controller.begin(webSocketConnection, cwd);

		// `begin` 隔着一次扫盘 await，这期间连接可能已经关闭并从集合里消失：那就不再探测它。
		if (this.connections.has(webSocketConnection) && !webSocketConnection.isClosed) webSocketConnection.ping();
	}

	/**
	 * 一个上行帧：解析一次，然后按参数分派。
	 *
	 * 这一层就是 ws 面的 router——REST 由 `Router` 解释 URL、把参数交给 controller，这里由它解释
	 * 帧、把参数交给 controller。读不懂的帧丢弃并记日志，而不是关掉连接：两个动作没有一个能被滥用
	 * 成什么，而手写 smoke 里一个拼错的动作让窗口再也打不开，代价高于一行日志（见
	 * `parseClientFrame`）。
	 */
	handle(webSocketConnection: WebSocketConnection, text: string): void {
		// 存活判断只有一个来源：服务器的连接集合。被忘记的连接不再处理任何上行帧。
		if (!this.connections.has(webSocketConnection)) return;
		const incoming = frame.parseClientFrame(text);
		if (incoming === undefined) {
			webSocketConnection.log(`mux: 丢弃一帧看不懂的上行帧（${text.length} 字节）`);
			return;
		}
		if (incoming.type === "open") this.controller.open(webSocketConnection, incoming.sessionId);
		else this.controller.cancel(webSocketConnection, incoming.sessionId);
	}

	/** 忘记一条已结束的连接：先出集合，再让它放下所有观看，最后关掉 socket。 */
	forget(webSocketConnection: WebSocketConnection): void {
		if (!this.connections.delete(webSocketConnection)) return;
		this.controller.unsubscribeAll(webSocketConnection);
		webSocketConnection.close();
	}

	/** 有多少连接开着。测试读它；生产中没有任何东西用。 */
	get size(): number {
		return this.connections.size;
	}

	/** 协议层存活问题的一轮。 */
	private pingAll(): void {
		for (const connection of [...this.connections]) connection.tick();
	}

	/**
	 * 应用层心跳的一轮。
	 *
	 * 它兼任写入尝试的下限，这正是它走普通发送路径而不是绕过队列的原因：当没有别的东西在写时，
	 * 它是唯一仍会被做出的尝试，一条恢复的连接靠它把积压冲出去。
	 */
	private heartbeatAll(): void {
		for (const connection of [...this.connections]) connection.heartbeat();
	}

	/** 结束每条连接，让关闭进程不被一个从不离开的窗口吊着。 */
	close(): void {
		this.shuttingDown = true;
		clearInterval(this.pingTimer);
		clearInterval(this.heartbeatTimer);
		for (const connection of [...this.connections]) this.forget(connection);
	}
}

/** 构建一个带默认值的服务器，或带上测试驱动它们加速所需的任何选项。 */
export function createMuxServer(muxController: MuxController, muxOptions: MuxOptions = {}, defaultCwd: string = process.cwd()): MuxServer {
	return new MuxServer(muxController, resolveMuxOptions(muxOptions), resolvePath(defaultCwd));
}

/** 请求 URL 的路径，不含 query。 */
function pathOf(url: string | undefined): string {
	const raw = url ?? "/";
	const end = raw.indexOf("?");
	return end < 0 ? raw : raw.slice(0, end);
}

/**
 * mux 的 `upgrade` handler，作为它所服务服务器的一个函数。
 *
 * 这段 wiring 不是 boot 期的秘密：自建对象图的 smoke（用脚本化模型替代 provider、用自己的 agent）恰恰需要在自己的 mux 前面接上这段 wiring，复制它会让微妙的部分——在 `begin()` 返回之前到达的 frame、作为本侧唯一存活证据的 Pong——散落成三份各自漂移的拷贝。handler 对每个服务器都相同；不同的只是站在它背后的 mux。
 */
export function muxUpgrade(
	muxServer: MuxServer,
): (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean {
	return (request, socket, head) => {
		if (pathOf(request.url) !== MUX_PATH) {
			// 在这里销毁而不是拒绝，因为拒绝不是本服务器能做的事：只要存在任何 `upgrade` 监听器，Node 就已经把 socket 交出且永远不会再碰它。不销毁就返回会让它永远开着——而只要有一个开着，`server.close()` 就永远不回调，所以任何一个打到别的路径上的 `Upgrade:` 头都会把 shutdown 永久卡死。
			socket.destroy();
			return true;
		}

		const webSocket = WebSocketConnection.accept(request, socket, muxServer.options);
		if (webSocket === undefined) return true;

		// 客户端在握手 URL 上说它正在看哪个项目（`/mux?cwd=`）；没说的连接收服务器默认目录。
		// `?scope=all` 是工作区视图：整台机器的行，不按目录收窄。
		const searchParams = new URL(request.url ?? "/", "http://localhost").searchParams;
		const requestedCwd = searchParams.get("cwd")?.trim();
		const cwd =
			searchParams.get("scope") === "all"
				? undefined
				: resolvePath(requestedCwd === undefined || requestedCwd === "" ? muxServer.defaultCwd : requestedCwd);

		void muxServer
			.accept(webSocket, cwd)
			.then(() => {
				// 在（被 await 的）overview 读取期间结束的连接，不能留在服务器的集合里却没有留下任何能关闭它的东西。
				if (webSocket.isClosed) {
					muxServer.forget(webSocket);
					return;
				}

				webSocket.start({
					// 连接被忘记之后到达的上行帧由 `handle` 的连接集合判活挡掉，不需要在这里再查一次。
					onMessage: (text) => muxServer.handle(webSocket, text),
					onClose: () => muxServer.forget(webSocket),
					onProtocolError: (reason) => {
						console.warn(`mux: 协议错误，关闭连接：${reason}`);
					},
					// 本侧能得到的唯一存活证据。没有它，连接层会把未应答的 Ping 记在一个应答完全正常的 peer 头上，并把它丢掉。
					onPong: () => webSocket.notePong(),
				});
				// 最后才 replay 随握手到达的字节：它们必须排在 overview 之后被处理，且此时监听器已经挂好。
				webSocket.replay(head);
			})
			.catch((error: unknown) => {
				console.warn(`mux: 拒绝一个连接：${error instanceof Error ? error.message : String(error)}`);
			});
		return true;
	};
}
