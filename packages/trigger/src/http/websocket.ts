import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import type { ServerFrame } from "@my-agent/domain";
// 回调形状与 socket 形状的声明半住 ../types.ts：接口集中一份，包内消费者与公开面从那里取。
import type {
	MuxOptions,
	ResolvedMuxOptions,
	SocketLike,
	WebSocketHandlers,
} from "../types.ts";

/**
 * RFC 6455 §1.3 规定追加到客户端 key 之后再做哈希的常量。它存在的原因是：让一个真正实现了握手的服务器，不会与一个只是听说过该协议的服务器混淆。
 */
const HANDSHAKE_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** 本服务器会读写的 opcode。保留的几个被命名只是为了拒绝它们。 */
const OPCODE = {
	continuation: 0x0,
	text: 0x1,
	binary: 0x2,
	close: 0x8,
	ping: 0x9,
	pong: 0xa,
} as const;

/** 本服务器会发送的 Close code。1013 就是那个表示"你停止读取了"的码。 */
const CLOSE_NORMAL = 1000;
const CLOSE_PROTOCOL_ERROR = 1002;
const CLOSE_TOO_LARGE = 1009;
const CLOSE_TRY_AGAIN_LATER = 1013;

/** RFC 6455 §7.4.1：离开。正在关闭的服务器以此关闭。 */
export const CLOSE_GOING_AWAY = 1001;

/**
 * 服务器判定客户端已停止应答前等待的时长。
 *
 * RFC 6455 没有给 Pong 设自己的期限——服务器想 ping 多勤都行——所以间隔和容忍度是这一层自己的选择。两秒一次、容忍两次未应答，也就是说*第三次*未应答的 ping 才会终结一条连接：大约六秒。
 *
 * 容忍两次而不是一次并非保守。RFC 6455 §5.5.3 明确允许 peer 只应答它收到的*最后*一个 ping，所以批量回复的客户端是守规矩的，容忍度为 1 会让健康的连接纯粹因为时序而死。
 *
 * 误杀的代价是一次重连加一份新 baseline，而不是一个错误的答案。
 */
const PING_INTERVAL_MS = 2_000;

/** 多少个 ping 未被应答后连接被丢弃。 */
const MAX_MISSED_PONGS = 2;

/**
 * 每条连接每隔多久被告知一次"通道还活着"，用一帧完成。
 *
 * 与上面的 ping 分开，因为它们的读者不同，也没有别的理由必须一致。Pong 只有这里可见——浏览器永远看不到一个——所以它不可能是客户端读超时所监视的东西。这个帧才是客户端监视的对象，它存在的原因是浏览器的 WebSocket API 不提供任何等价的信号。
 *
 * 五秒，且刻意不是 ping 间隔的倍数：两个定时器回答的是不同的问题，让其中一个成为另一个的函数，会诱使后来的读者把 Pong 当成客户端安好的证明——恰恰是让 SSE 心跳失去价值的那个假设。
 */
const HEARTBEAT_INTERVAL_MS = 5_000;

/** 停止接受写入的连接背后允许积压多少字节。 */
const STALL_BUDGET_BYTES = 4 * 1024 * 1024;

/**
 * 一条停滞的连接在关闭前允许停滞多久。
 *
 * 与 {@link STALL_BUDGET_BYTES} 同一预算的另一半，也是真正会触发的那一半。停止读取的 peer 会在几个 frame 内填满它的 socket 缓冲，所以字节上限只有"读得慢"的 peer 才会触到；完全停滞的 peer 的实测行为是队列在几十 KB 处走平、然后期限到期。
 *
 * 它必须小于客户端的读超时（十五秒），这个先后顺序就是全部要点：一条停止移动的通道应该以*服务器*的 close 收场，让客户端立刻在一条它已经知道坏掉的通道上重连，而不是靠等自己的看门狗发现问题。
 */
const STALL_DEADLINE_MS = 10_000;

/**
 * 本服务器在放弃一个 peer 之前愿意缓冲的最大 frame 大小。
 *
 * frame 头是十个字节，长度字段是 64 位，所以"peer 声称多大就读多大"等于承诺分配至多四 exabyte。客户端 frame 是带掩码的，声明一个巨大的长度毫无成本、兑现却代价高昂，所以上限在读取 payload 之前强制执行，而不是之后。它远高于本服务器会发送的任何 frame——最大的是一个 session baseline——因此撞上这个上限的 peer 要么坏了要么有恶意，两者的结局相同。
 */
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * 与那些 code 配套的 reason，集中在一处，因为它们是同一类字符串。
 *
 * 刻意用英文：Close reason 的读者是决定下一步怎么做的客户端，而且它与客户端自己发送的 `4000 "reconnect requested"` 之类的 code 并排出现。本文件里的中文是给读代码的人看的——本层唯一会打的那行日志——而那行日志刻意不是 wire 上的那条。
 */
const REASON_STOPPED_READING = "subscription client stopped reading";
export const REASON_SHUTTING_DOWN = "server is shutting down";

/** 把选项补成完整形态。默认值只在这里写一次，服务器与连接因此不可能各说各话。 */
export function resolveMuxOptions(muxOptions: MuxOptions = {}): ResolvedMuxOptions {
	return {
		pingIntervalMs: muxOptions.pingIntervalMs ?? PING_INTERVAL_MS,
		maxMissedPongs: muxOptions.maxMissedPongs ?? MAX_MISSED_PONGS,
		heartbeatIntervalMs: muxOptions.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS,
		stallBudgetBytes: muxOptions.stallBudgetBytes ?? STALL_BUDGET_BYTES,
		stallDeadlineMs: muxOptions.stallDeadlineMs ?? STALL_DEADLINE_MS,
		log: muxOptions.log ?? ((line) => console.warn(line)),
	};
}

/**
 * 一条被接受的 WebSocket 连接：协议机械与写侧策略合在一处。
 *
 * 它做两件事，因为它们是同一条连接的两半，而拆开只会让"帧如何到达 socket"跨两个对象：
 *
 * 1. **RFC 6455**：握手、帧编解码、分片、掩码、UTF-8、Close 握手、Pong。
 * 2. **写侧策略**：有界队列、背压、停滞期限、`1013`、ping 计数与应用心跳。
 *
 * 读取侧刻意很薄：frame 在这里拼装，以整条文本消息上交；这层之上的任何东西都看不到 opcode、掩码或分片。写入侧必须可检视：`socket.write()` 返回 `false` 的那一刻就是队列接管的那一刻，重试、缓冲与丢弃的代价都由这里承担——上一层（`MuxController`）只负责决定发什么。
 */
export class WebSocketConnection {
	/**
	 * 已读但尚未构成完整 frame 的字节。
	 *
	 * 类型声明为宽的 `Buffer`，让 Node 流类型交来的 chunk 和这里分配的 buffer 是同一类型——`Buffer.alloc` 推导出的窄默认类型无法从 socket 的 `data` 事件赋值，而两者在每次读取时都会相遇。
	 */
	private buffer: Buffer = Buffer.alloc(0);
	/** 分片消息开始时的 opcode，消息之间为 null。 */
	private fragmentOpcode: number | null = null;
	/** 正在拼装的消息的各个片段。 */
	private fragments: Buffer[] = [];
	/** 本端是否已发送 Close frame。RFC 6455 §5.5.1：之后不能再发送任何东西。 */
	private closeSent = false;
	/** 本层是否已结束：写侧关停或底层连接消失。之后 `send` 一律丢弃。 */
	private closed = false;
	/** 底层 socket 是否已经消失，无论协议层怎么认为。 */
	private gone = false;
	/**
	 * 所有者，直到 {@link start} 指定为止。
	 *
	 * 用默认值而不是构造参数，这样 socket 无法在握手与调用者自己的簿记之间投递 frame：`accept` 返回一个连接，`start` 才是所有者决定如何处理它的地方。
	 */
	private handlers: WebSocketHandlers = {
		onMessage: () => {},
		onClose: () => {},
		onProtocolError: () => {},
		onPong: () => {},
	};

	/**
	 * 未能写入的帧（已编码），最旧的在前。
	 *
	 * 这个队列存在是因为无处反压。事件由 agent loop 产生、在这一层推入；把 `send` 变成 awaitable 会把那个等待传染进一个不许改动的 vendored loop，于是一个暂停的浏览器会拖住模型而不是窗口。缓冲让 loop 继续跑，把代价放在连接上——唯一付得起的一方。
	 */
	private readonly queue: Buffer[] = [];
	/** 队列当前占用的字节数，让预算是一个比较而不是一次求和。 */
	private queuedBytes = 0;
	/** socket 是否已停止接受写入，之后的一切必须排队等轮次。 */
	private stalled = false;
	/** socket 停止接受的时刻，期限从这里起算。 */
	private stalledSince = 0;
	/** 期限定时器，没有在等的时候为 null。 */
	private stallTimer: NodeJS.Timeout | null = null;
	/** 上一次 Pong 到达以来发出的 ping 数。 */
	private missedPongs = 0;
	/** 本层关闭时通知的那一步，没有登记时为 `undefined`。 */
	private closeListener: (() => void) | undefined;

	private readonly socket: SocketLike;
	private readonly options: ResolvedMuxOptions;

	constructor(socketLike: SocketLike, resolvedMuxOptions: ResolvedMuxOptions) {
		this.socket = socketLike;
		this.options = resolvedMuxOptions;
	}

	/**
	 * 在刚被升级的 socket 上完成握手，或拒绝它。
	 *
	 * 请求是合法握手时返回连接；否则在写完拒绝响应后返回 `undefined`——那种情况下调用者销毁 socket。拒绝是一个完整的 HTTP 响应而不是裸关闭，因为 peer 还没说过 WebSocket，它读到的是 HTTP 说什么。
	 */
	static accept(
		request: { headers: Record<string, unknown> },
		socket: Duplex,
		resolvedMuxOptions: ResolvedMuxOptions,
	): WebSocketConnection | undefined {
		const key = request.headers["sec-websocket-key"];
		const version = request.headers["sec-websocket-version"];
		const upgrade = request.headers.upgrade;

		if (typeof upgrade !== "string" || upgrade.toLowerCase() !== "websocket") {
			refuse(socket, 400, "Bad Request", "This endpoint speaks WebSocket.");
			return undefined;
		}
		// RFC 6455 §4.2.1：version 是单个 token，而 13 是唯一存在的一个。
		if (version !== "13") {
			refuse(socket, 400, "Bad Request", "Only WebSocket version 13 is supported.");
			return undefined;
		}
		if (typeof key !== "string" || key.length === 0) {
			refuse(socket, 400, "Bad Request", "A Sec-WebSocket-Key header is required.");
			return undefined;
		}

		const accept = createHash("sha1").update(key + HANDSHAKE_GUID).digest("base64");
		socket.write(
			"HTTP/1.1 101 Switching Protocols\r\n" +
				"Upgrade: websocket\r\n" +
				"Connection: Upgrade\r\n" +
				`Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		return new WebSocketConnection(socket, resolvedMuxOptions);
	}

	/**
	 * 发送一帧，连接停止接受写入时入队。
	 *
	 * 同步且 `void`，这是服务器其余部分所依赖的接口，而不是一个简化。一次运行的帧产自 agent loop 内部，它没有任何 await 的手段；把这变成 promise 意味着每个调用点都得变 async，loop 还得了解某个窗口的 backpressure。
	 *
	 * 正常路径就是一次 `write()` 加一个返回：没有拷贝、没有 promise、没有定时器。编码只做一次，队列里存的是字节——重试时不再重新序列化。
	 */
	send(serverFrame: ServerFrame): void {
		if (this.closed) return;

		const encoded = encode(OPCODE.text, Buffer.from(JSON.stringify(serverFrame), "utf8"));

		// 停滞的连接在新帧加入前先泵一次，让队列保持有序，也让中途恢复的连接不必排在一个本可以立刻吃下的突发后面。
		if (this.stalled) this.pump();
		if (this.stalled) {
			this.enqueue(encoded);
			return;
		}
		if (this.socket.write(encoded)) return;

		// `false` 意味着这帧已被收进 socket 自己的缓冲、排队在*那里*，所以绝不能重写，否则会送达两次。从这一刻起连接算作停滞，这帧之后的一切都要等。
		this.markStalled();
	}

	/** 应用层的存活帧。按构造就是连接层的：没有 stream id。 */
	heartbeat(): void {
		this.send({ streamId: null, item: { type: "heartbeat", everyMs: this.options.heartbeatIntervalMs } });
	}

	/**
	 * 协议层存活问题的一轮。
	 *
	 * 先计一次未应答，只有计数仍在可容忍范围内才真的 ping，所以超出容忍度的连接在退场的路上不会再被 ping。丢弃用 `terminate` 而不是 `close`：停止应答 Pong 的 peer 也不会读 Close 帧，等它等于等一个已经不在的东西。
	 */
	tick(): void {
		if (this.closed) return;
		if (this.missedPongs >= this.options.maxMissedPongs) {
			this.options.log("mux: 客户端连续未回应 Ping，关闭连接");
			this.terminate();
			return;
		}
		this.missedPongs += 1;
		this.ping();
	}

	/** 发一个协议层 Ping，不对应用层队列施加任何等待。 */
	ping(): void {
		if (this.closed) return;
		this.writeControl(OPCODE.ping, Buffer.alloc(0));
	}

	/** 一个 Pong 到达：peer 活着，计数清零重来。 */
	notePong(): void {
		this.missedPongs = 0;
	}

	/** 本层日志的去处。帧层的诊断行与停滞日志共用一个出口，一条连接的日志因此只有一处可被接管。 */
	log(line: string): void {
		this.options.log(line);
	}

	/**
	 * 登记"本层关闭时"要做的那一步。
	 *
	 * 一个就够：mux 用它把连接从集合里忘记并放下它的订阅，于是自关（停滞期限、ping 容忍度耗尽）
	 * 与外部 `close()` 走同一条收尾路径，而不是等下一次存活探测撞见 `isClosed`。
	 */
	onClose(listener: () => void): void {
		this.closeListener = listener;
	}

	/** 有多少个 ping 未被应答。 */
	get missed(): number {
		return this.missedPongs;
	}

	/** 停止接受写入的连接背后积压了多少字节。 */
	get queuedByteLength(): number {
		return this.queuedBytes;
	}

	/** 本连接是否已结束，无论由谁结束。 */
	get isClosed(): boolean {
		return this.closed || this.gone;
	}

	/**
	 * 开始读取，通过 `handlers` 回调。
	 *
	 * 与构造分离，让调用者能在任何东西到达之前先持有连接——构造函数里挂的 `data` 监听器可能在所有者还没拿到引用去存放第一个 frame 之前就触发。握手与本调用之间到达的字节仍在 Node 的缓冲里，监听器一挂上就会送达。
	 */
	start(webSocketHandlers: WebSocketHandlers): void {
		this.handlers = webSocketHandlers;
		// 握手与本调用之间 socket 可能已经消失；没有这一下，`close` 事件已经发过而监听器还没挂上。
		if (this.socket.destroyed) {
			this.finish();
			return;
		}

		this.socket.on("data", (chunk: Buffer) => {
			this.consume(chunk);
		});
		this.socket.on("close", () => this.finish());
		this.socket.on("end", () => this.finish());
		this.socket.on("error", () => this.finish());
	}

	/**
	 * 喂入随升级请求一起到达的字节。
	 *
	 * 客户端发送的最后一个 frame 可能与握手在同一个 TCP segment 里，Node 把那些字节作为 `head` 交出而不是作为 `data` 事件。丢掉它们会丢掉一个合法发送的 frame——而客户端的第一个动作就是 `open` 恰恰是常态，所以这不是角落情况。传空 buffer 是幂等的，这正是可以无条件调用的原因。
	 */
	replay(head: Buffer): void {
		if (head.length === 0) return;
		this.consume(head);
	}

	/**
	 * 停止本层：丢弃队列、清掉停滞簿记与定时器，发送 Close frame 并半关闭 socket。
	 *
	 * `code` 和 `reason` 是 peer 将看到的码和文本。只有第一个 Close frame 有效：第二个是协议错误，已经道过别的连接以沉默回应 peer 的道别，而不是再道一次。
	 *
	 * 关闭后接受检视的连接报告一个已了结的状态，而不是一副还在等一个永远不会排空的 socket 的样子。
	 */
	close(code: number = CLOSE_NORMAL, reason = ""): void {
		if (this.closed || this.gone) return;
		if (this.closeSent) {
			// peer 先请求了关闭；我们发的 frame 被应答后，本端就完成了。
			this.end();
			return;
		}
		this.closeSent = true;

		// 关闭途中不再替谁把积压送出去：peer 已经被告知离开，迟到的帧只会让一条已结束的流看起来还在说。
		this.dropQueue();
		this.clearStallTimer();

		const reasonBytes = Buffer.from(reason, "utf8");
		// RFC 6455 §5.5.1：reason 不得让控制帧 payload 超过 125 字节。超长的被截断而不是拒绝——code 才是客户端据此行动的部分。
		const room = 125 - 2;
		const trimmed = reasonBytes.length > room ? reasonBytes.subarray(0, room) : reasonBytes;
		const payload = Buffer.alloc(2 + trimmed.length);
		payload.writeUInt16BE(code, 0);
		trimmed.copy(payload, 2);

		this.writeControl(OPCODE.close, payload);
		this.end();
		this.finish();
	}

	/**
	 * 不做关闭握手，直接丢弃连接。
	 *
	 * 用于已停止应答的 peer——对这样的 peer 等握手结束等于等一个不在场的东西。连接持有的一切随 socket 一起消失。
	 */
	terminate(): void {
		if (this.gone) return;
		this.gone = true;
		this.dropQueue();
		this.clearStallTimer();
		this.socket.destroy();
		this.finish();
	}

	/**
	 * 半关闭 socket，让 Node 把已缓冲的内容写完。
	 *
	 * 结束写入侧而不是销毁，这样已入队的 Close frame 仍能到达正在读取的 peer——一个 peer 永远看不到的关闭，从 peer 的角度与进程已死无异。
	 */
	private end(): void {
		if (this.gone) return;
		this.socket.end();
	}

	/** 恰好一次地报告连接已结束，并放掉写侧的一切。 */
	private finish(): void {
		if (this.closed) return;
		this.closed = true;
		this.buffer = Buffer.alloc(0);
		this.fragments = [];
		this.dropQueue();
		this.clearStallTimer();
		this.handlers.onClose();
		this.closeListener?.();
	}

	/** 写一个控制帧。控制帧绕开应用层队列，按构造就不受背压策略管。 */
	private writeControl(opcode: number, payload: Buffer): void {
		this.socket.write(encode(opcode, payload));
	}

	/** 记住 socket 停止了接受写入。 */
	private markStalled(): void {
		if (this.stalled) return;
		this.stalled = true;
		this.stalledSince = Date.now();
		this.stallTimer = setTimeout(() => this.onStallDeadline(), this.options.stallDeadlineMs);
		// 等一个可能永不回来的 peer 的定时器，不能成为进程保持存活的理由。
		this.stallTimer.unref();
	}

	/** 扣住一帧，并强制执行预算的两半。 */
	private enqueue(encoded: Buffer): void {
		this.queue.push(encoded);
		this.queuedBytes += encoded.length;
		if (this.queuedBytes > this.options.stallBudgetBytes) this.onStallDeadline();
	}

	/**
	 * 按序写出队列里的东西，直到 socket 再次拒绝。
	 *
	 * 触发条件是"这次尝试成功了"，而不是 `'drain'` 事件。这里没有任何东西监听它，停滞中途连接结束时也就没有监听器可泄漏，也不用第二个定时器与第一个保持步调：下一次尝试就是这条连接要写的下一帧。
	 */
	private pump(): void {
		// 这次尝试是否真的写出了一帧。它是唯一被允许解除停滞的东西，这个区分很重要：对*空*队列的泵什么都没写，把它当作成功会在停滞开始后的第一帧上就清掉停滞状态、取消期限——留下一条永不恢复、也永不放弃的连接。
		let wrote = false;
		while (this.queue.length > 0 && !this.closed) {
			const encoded = this.queue[0] as Buffer;
			if (!this.socket.write(encoded)) return;
			this.queuedBytes -= encoded.length;
			this.queue.shift();
			wrote = true;
		}
		if (!wrote || this.closed) return;
		this.stalled = false;
		this.clearStallTimer();
	}

	/**
	 * peer 不读取了，或读得不够快。关闭整条连接。
	 *
	 * 是*整条*连接，这不是简化：一条连接就是一个 socket、一个写缓冲，不存在"从停滞的 peer 手里救出一条流"这回事。客户端靠重连重订阅恢复，那条路已经存在、什么都不缺——而只结束一条流，需要在一个定义上就不携带理由的帧上表达"你掉队了"。
	 */
	private onStallDeadline(): void {
		if (this.closed) return;
		const waited = Date.now() - this.stalledSince;
		const backlog = Math.round(this.queuedBytes / 1024);
		this.options.log(`mux: 停滞 ${waited} ms，积压 ${backlog} KB，关闭连接（1013）：订阅端停止读取`);
		this.close(CLOSE_TRY_AGAIN_LATER, REASON_STOPPED_READING);
	}

	private clearStallTimer(): void {
		if (this.stallTimer === null) return;
		clearTimeout(this.stallTimer);
		this.stallTimer = null;
	}

	private dropQueue(): void {
		this.queue.length = 0;
		this.queuedBytes = 0;
		this.stalled = false;
		this.stalledSince = 0;
	}

	/**
	 * 因协议违规判定连接失败，并用专属的 code 说明原因。
	 *
	 * `code` 是参数而不是恒为 1002，因为这些失败里有两个不属于同一种过错：本服务器无法表示的 frame 是 1009（"too large"），其余——保留位、缺掩码、坏 UTF-8、多余的 continuation——是 1002。这个区别对查看关闭原因的人很重要，而 code 硬编码在这里时它就不可见了。
	 *
	 * 每次失败一行日志，因为 peer 说错协议是服务器既不能忽略也不能重试绕过的唯一失败：它发来的 frame 无法解读，唯一诚实的做法就是说明并停止。
	 */
	private fail(reason: string, code: number = CLOSE_PROTOCOL_ERROR): void {
		this.handlers.onProtocolError(reason);
		this.close(code, reason);
	}

	/**
	 * 收下字节，把补齐的整 frame 上交。
	 *
	 * 对尾部循环而不是递归，这样把许多小 frame 塞进一个 chunk 的 peer 只花一趟扫描，而不是每 frame 一个栈帧。
	 */
	private consume(chunk: Buffer): void {
		if (this.closed) return;
		this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

		for (;;) {
			const frame = this.take();
			if (frame === undefined) return;
			this.dispatch(frame.fin, frame.opcode, frame.payload);
			if (this.closed) return;
		}
	}

	/**
	 * 从缓冲取出一个完整 frame，目前的字节不够一个时返回 `undefined`。
	 *
	 * 每个长度在被信任之前都先验证：带掩码 frame 的掩码是四个字节，必须先在场上才能定位 payload；64 位长度被直接拒绝而不是收窄，因为收窄正是 peer 让你为大 frame 分配小 buffer 的手法。
	 */
	private take(): { fin: boolean; opcode: number; payload: Buffer } | undefined {
		const buffer = this.buffer;
		if (buffer.length < 2) return undefined;

		const first = buffer[0] ?? 0;
		const second = buffer[1] ?? 0;
		const fin = (first & 0x80) !== 0;
		// 未协商任何扩展，所以三个保留位必须全部为零。
		if ((first & 0x70) !== 0) {
			this.fail("A reserved bit was set but no extension was negotiated.");
			return undefined;
		}
		const opcode = first & 0x0f;
		const masked = (second & 0x80) !== 0;
		// RFC 6455 §5.1：客户端发给服务器的 frame 必须带掩码，不带掩码是 peer 根本不在说这个协议的最明确信号。
		if (!masked) {
			this.fail("A client frame arrived unmasked.");
			return undefined;
		}

		let length = second & 0x7f;
		let offset = 2;
		if (length === 126) {
			if (buffer.length < offset + 2) return undefined;
			length = buffer.readUInt16BE(offset);
			offset += 2;
		} else if (length === 127) {
			if (buffer.length < offset + 8) return undefined;
			const wide = buffer.readBigUInt64BE(offset);
			if (wide > BigInt(Number.MAX_SAFE_INTEGER)) {
				this.fail("A frame declared a length this server cannot represent.");
				return undefined;
			}
			length = Number(wide);
			offset += 8;
		}
		// 控制帧不携带 continuation，且必须小于 125 字节（RFC 6455 §5.5）。
		const isControl = (opcode & 0x8) !== 0;
		if (isControl && (length > 125 || !fin)) {
			this.fail("A control frame was fragmented or too long.");
			return undefined;
		}
		if (length > MAX_FRAME_BYTES) {
			// 1009，也是该 code 唯一被使用的地方：`fail` 自己会关闭连接，在这里再调 `close` 会被已发送的 Close frame 吞掉。
			this.fail(`A frame of ${length} bytes is larger than this server accepts.`, CLOSE_TOO_LARGE);
			return undefined;
		}

		// 四个掩码字节位于长度与 payload 之间，定位 payload 需要它们。
		if (buffer.length < offset + 4) return undefined;
		const mask = buffer.subarray(offset, offset + 4);
		offset += 4;

		if (buffer.length < offset + length) return undefined;
		const payload = Buffer.from(buffer.subarray(offset, offset + length));
		for (let index = 0; index < payload.length; index += 1) {
			payload[index] = (payload[index] as number) ^ (mask[index % 4] as number);
		}
		this.buffer = buffer.subarray(offset + length);

		return { fin, opcode, payload };
	}

	/** 处理一个完整 frame：控制帧在这里处理，消息先拼装。 */
	private dispatch(fin: boolean, opcode: number, payload: Buffer): void {
		switch (opcode) {
			case OPCODE.close:
				this.onCloseFrame(payload);
				return;
			case OPCODE.ping:
				// RFC 6455 §5.5.2：回一个回显 payload 的 Pong，要及时，且不受应用层正在做什么的影响——这就是为什么在 frame 读取器内部应答，而不是交给下面的队列。
				if (!this.closeSent) this.writeControl(OPCODE.pong, payload);
				return;
			case OPCODE.pong:
				// Pong 的全部意义：peer 听到了 Ping 并这样说。上报而不是吞掉，因为这是本侧能得到的唯一存活证据。
				this.handlers.onPong();
				return;
			case OPCODE.continuation:
				this.onContinuation(fin, payload);
				return;
			case OPCODE.text:
			case OPCODE.binary:
				this.onData(fin, opcode, payload);
				return;
			default:
				this.fail(`Opcode 0x${opcode.toString(16)} is reserved.`);
				return;
		}
	}

	/** 开始一条消息，或拒绝与进行中的消息交错的开始。 */
	private onData(fin: boolean, opcode: number, payload: Buffer): void {
		if (this.fragmentOpcode !== null) {
			this.fail("A new message started before the previous one finished.");
			return;
		}
		if (fin) {
			this.deliver(opcode, payload);
			return;
		}
		this.fragmentOpcode = opcode;
		this.fragments = [payload];
	}

	/** 继续或完成正在拼装的消息。 */
	private onContinuation(fin: boolean, payload: Buffer): void {
		const opcode = this.fragmentOpcode;
		if (opcode === null) {
			this.fail("A continuation frame arrived with no message to continue.");
			return;
		}
		this.fragments.push(payload);
		if (!fin) return;

		this.fragmentOpcode = null;
		const whole = Buffer.concat(this.fragments);
		this.fragments = [];
		this.deliver(opcode, whole);
	}

	/**
	 * 把整条消息上交。
	 *
	 * 拒绝二进制而不是 base64：本协议的上行是两个 JSON frame，发送二进制的 peer 是在说别的什么，与坏 opcode 同一种情况。
	 */
	private deliver(opcode: number, payload: Buffer): void {
		if (opcode === OPCODE.binary) {
			this.fail("This protocol carries text frames only.");
			return;
		}
		// RFC 6455 §5.6：不是合法 UTF-8 的文本帧判定连接失败。不带 `fatal` 解码会替换成替换字符，把一条 peer 从未发过的消息交上去。
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
		} catch {
			this.fail("A text frame was not valid UTF-8.");
			return;
		}
		this.handlers.onMessage(text);
	}

	/**
	 * 应答 peer 的 Close。
	 *
	 * RFC 6455 §5.5.1：对方给了 code 就原样回显，然后关闭 socket。如果本端已发送 Close，握手只完成了一半，socket 直接收尾——第二个 Close frame 本身就是协议错误。
	 */
	private onCloseFrame(payload: Buffer): void {
		if (this.closeSent) {
			this.end();
			this.finish();
			return;
		}
		if (payload.length === 1) {
			this.fail("A Close frame carried a one-byte payload.");
			return;
		}
		if (payload.length >= 2) {
			// 回显 peer 自己的 code 而不是编一个，让请求离开的客户端看到它自己要求的理由。
			this.writeControl(OPCODE.close, payload.subarray(0, 2));
		}
		this.closeSent = true;
		this.end();
		this.finish();
	}
}

/** 101 握手的同伴：一个 HTTP 拒绝响应，给那个从未成为 WebSocket 的请求。 */
function refuse(socket: Duplex, status: number, phrase: string, message: string): void {
	const body = `${message}\n`;
	socket.write(
		`HTTP/1.1 ${status} ${phrase}\r\n` +
			"content-type: text/plain; charset=utf-8\r\n" +
			`content-length: ${Buffer.byteLength(body)}\r\n` +
			"connection: close\r\n" +
			"\r\n" +
			body,
	);
	socket.destroy();
}

/**
 * 一个已去掩码、未分片的 frame——本服务器唯一会写出的形态。
 *
 * 服务器到客户端的 frame 从不掩码（RFC 6455 §5.1）也从不分片：本服务器发送的 frame 是一份完整的 JSON 文档，拆开它只会为每个分片多付头部字节，去表达读者反正要重新拼装的东西。
 */
function encode(opcode: number, payload: Buffer): Buffer {
	const length = payload.length;
	let buffer: Buffer;
	if (length < 126) {
		buffer = Buffer.allocUnsafe(2);
		buffer[0] = 0x80 | opcode;
		buffer[1] = length;
	} else if (length < 65_536) {
		buffer = Buffer.allocUnsafe(4);
		buffer[0] = 0x80 | opcode;
		buffer[1] = 126;
		buffer.writeUInt16BE(length, 2);
	} else {
		buffer = Buffer.allocUnsafe(10);
		buffer[0] = 0x80 | opcode;
		buffer[1] = 127;
		buffer.writeBigUInt64BE(BigInt(length), 2);
	}
	return Buffer.concat([buffer, payload], buffer.length + length);
}
