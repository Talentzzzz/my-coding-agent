// Backpressure smoke test：经由一个注入的假 socket 驱动连接写侧，在停滞策略所在之处断言它
// ——`write()` 说不的那一刻起，没有任何东西越过队列；队列绝不越过交给它的预算；一个停滞的
// 连接在截止时间前被关闭，而不是被永远握着；重新开始读取的 peer 按序拿到自己的积压，无洞。
//
// 这是整个测试所站的接缝：`WebSocketConnection` 的构造收一个 `SocketLike`，不是真 socket，
// 所以"永不读取的 peer"这个情形就是一个 `write` 返回 `false` 的桩——没有真网络、没有 RFC 6455
// 客户端、也没有任何关于 pong 的断言（pong 按设计不可见）。对真正停滞的 peer 的端到端证据住在
// `.scratch/client-server-refactor/prototype/backpressure-stalled-peer.mjs`。
//
// 有一项策略行为必须先理解，断言才有意义：没有 `drain` 监听器，所以*下一次写尝试就是 drain*。
// 每次 `send` 都先把队列头泵出去，泵在第一次拒绝处停下——这就是为什么一条停滞连接的头帧在
// 每次 send 尝试时重试一次，而它身后的一切留在队列里。桩同时记录它被递交了什么、收下了什么，
// 下面的断言钉住两者的差别。
//
// 这里不触碰任何 session 或模型，无需 provider key。
// 运行：node scripts/smoke-backpressure.ts
import {
	WebSocketConnection,
	resolveMuxOptions,
	type ResolvedMuxOptions,
	type SocketLike,
} from "@my-agent/trigger";
import { until } from "./wire/client.ts";
import type { ServerFrame } from "@my-agent/domain";

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/**
 * 由测试逐个行为编排的 socket。
 *
 * `mode` 每次调用都会读，所以测试可以在运行中翻转它：`"accept"` 是健康的 peer，`"stall"` 是
 * 停止读取的 peer。两份记录，因为策略给被拒的帧与被收下的帧不同的命运：`handed` 列出每个被
 * 要求写进 socket 的帧（被拒的帧照样递交——它坐在 socket 自己的缓冲里），`accepted` 只有 peer
 * 真正收下的。队列里的内容才是连接替以后保留的东西。
 */
function scriptedSocket(): SocketLike & {
	handed: string[];
	accepted: string[];
	closes: { code: number; reason: string }[];
	terminates: number;
	mode: "accept" | "stall";
} {
	const sink = {
		handed: [] as string[],
		accepted: [] as string[],
		closes: [] as { code: number; reason: string }[],
		terminates: 0,
		mode: "accept" as "accept" | "stall",
		write(chunk: Buffer | string): boolean {
			const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			const opcode = (buffer[0] ?? 0) & 0x0f;
			// Close 帧（以及 Ping / Pong）不是应用层帧：前者记下 code 与 reason，其余跳过。
			if (opcode === 0x8) {
				const payload = payloadOf(buffer);
				sink.closes.push({
					code: payload.length >= 2 ? payload.readUInt16BE(0) : 0,
					reason: payload.subarray(2).toString("utf8"),
				});
				return true;
			}
			if (opcode !== 0x1) return true;

			const name = nameOf(decodeFrame(buffer));
			sink.handed.push(name);
			if (sink.mode === "stall") return false;
			sink.accepted.push(name);
			return true;
		},
		on(): void {},
		end(): void {},
		destroy(): void {
			sink.terminates += 1;
		},
		get destroyed(): boolean {
			return sink.terminates > 0;
		},
	};
	return sink;
}

/** 取出一个未掩码服务器帧的 payload（头之后就是全部）。 */
function payloadOf(buffer: Buffer): Buffer {
	let length = (buffer[1] ?? 0) & 0x7f;
	let offset = 2;
	if (length === 126) {
		length = buffer.readUInt16BE(2);
		offset = 4;
	} else if (length === 127) {
		length = Number(buffer.readBigUInt64BE(2));
		offset = 10;
	}
	return buffer.subarray(offset, offset + length);
}

/** 假 socket 收到的是已编码的文本帧；断言只关心它原来那个 `ServerFrame`。 */
function decodeFrame(buffer: Buffer): ServerFrame {
	return JSON.parse(payloadOf(buffer).toString("utf8")) as ServerFrame;
}

/** 带着调用方指定尺寸载荷的流帧，字节预算因此可以精确瞄准。 */
function payloadFrame(text: string): ServerFrame {
	return {
		streamId: "s",
		item: { type: "status", usage: ZERO_USAGE, phase: "running", queued: [], retryAttempt: 0, pendingApprovals: [], resumable: false, pad: text },
	} as unknown as ServerFrame;
}

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, contextWindow: 0 };

/** 策略向一帧收取的字节尺寸：它编码后的长度（头 + JSON payload）。 */
function sizeOf(serverFrame: ServerFrame): number {
	const payload = Buffer.byteLength(JSON.stringify(serverFrame));
	if (payload < 126) return payload + 2;
	if (payload < 65_536) return payload + 4;
	return payload + 10;
}

/** 一帧被测试起的名字，失败时用来打印序列。 */
function nameOf(serverFrame: ServerFrame): string {
	return (serverFrame as { item?: { pad?: string } }).item?.pad ?? "?";
}

function options(overrides: Partial<ResolvedMuxOptions>): ResolvedMuxOptions {
	return resolveMuxOptions({ log: () => {}, ...overrides });
}

try {
	process.stdout.write("the moment write() says no, nothing jumps the queue\n");

	// -------------------------------------------------------------------
	// 1. 一次 `false`，直接路径就关上了。
	// -------------------------------------------------------------------
	{
		const sink = scriptedSocket();
		sink.mode = "stall";
		const wire = new WebSocketConnection(sink, options({ stallDeadlineMs: 60_000 }));

		const first = payloadFrame("first");
		const second = payloadFrame("second");
		const third = payloadFrame("third");
		wire.send(first);
		check("the refused frame was still handed over — it sits in the socket's buffer", JSON.stringify(sink.handed) === JSON.stringify(["first"]), JSON.stringify(sink.handed));
		check("and it counts as stalled from that moment", wire.queuedByteLength === 0);

		wire.send(second);
		wire.send(third);
		// 泵每次 send 跑一次：第一次发现队列为空，第二次重试 `second` 并停在拒绝处。头之后的
		// 什么都没被碰——这正是整个策略。
		check(
			"the socket saw the refusal and one retry of the head, nothing more",
			JSON.stringify(sink.handed) === JSON.stringify(["first", "second"]),
			JSON.stringify(sink.handed),
		);
		const expected = sizeOf(second) + sizeOf(third);
		check(
			"and both frames are in the queue, in bytes the policy itself counts",
			wire.queuedByteLength === expected,
			`queued=${wire.queuedByteLength} expected=${expected}`,
		);
		check("nothing was accepted while stalled", sink.accepted.length === 0);
		check("nothing was closed yet", sink.closes.length === 0 && sink.terminates === 0);
		wire.close();
	}

	// -------------------------------------------------------------------
	// 2. 队列绝不越过交给它的预算。
	// -------------------------------------------------------------------
	{
		const sink = scriptedSocket();
		sink.mode = "stall";
		const lines: string[] = [];
		const wire = new WebSocketConnection(
			sink,
			options({ stallBudgetBytes: 300, stallDeadlineMs: 60_000, log: (line) => lines.push(line) }),
		);

		wire.send(payloadFrame("x".repeat(100)));
		// 两帧各约 150 字节，第二帧就越过了 300 字节预算。策略当场作答而不是等截止时间：预算
		// 正是一个坏 peer 不许花掉的东西。
		wire.send(payloadFrame("y".repeat(100)));
		check("crossing the budget closes the connection at once", sink.closes.length === 1, JSON.stringify(sink.closes));
		check("the whole connection is done, not half of it", wire.isClosed);
		check("a log line went out with it", lines.length >= 1, JSON.stringify(lines));
	}

	// -------------------------------------------------------------------
	// 3. 停滞的连接在截止时间前被关闭，且截止时间是真的。
	// -------------------------------------------------------------------
	{
		const sink = scriptedSocket();
		sink.mode = "stall";
		const lines: string[] = [];
		const deadlineMs = 200;
		const wire = new WebSocketConnection(
			sink,
			options({ stallDeadlineMs: deadlineMs, log: (line) => lines.push(line) }),
		);

		const started = Date.now();
		wire.send(payloadFrame("stalled"));
		let closedAt = -1;
		const closed = await until(() => {
			if (sink.closes.length > 0) {
				closedAt = Date.now() - started;
				return true;
			}
			return false;
		}, deadlineMs + 2_000);
		check("the stalled connection was closed", closed, JSON.stringify(sink.closes));
		check(
			"not before the deadline it was given",
			closedAt < 0 || closedAt >= deadlineMs - 30,
			`closed after ${closedAt} ms of ${deadlineMs} ms`,
		);
		check(
			"and within a tolerance of it, so a stalled peer does not hang around",
			closedAt < 0 || closedAt < deadlineMs + 1_500,
			`closed after ${closedAt} ms`,
		);
		check("the log line names the stall", lines.some((line) => line.includes("停滞")), JSON.stringify(lines));
		check("and the close code is the one for a peer that stopped reading", sink.closes[0]?.code === 1013, JSON.stringify(sink.closes));
	}

	// -------------------------------------------------------------------
	// 4. 重新开始读取的 peer 按序拿到积压，无洞。
	// -------------------------------------------------------------------
	{
		const sink = scriptedSocket();
		// 第一帧落进 socket 自己的缓冲（`false` 的含义就是这个），它身后的一切入队，下一次写
		// 尝试在写自己的帧之前先排干队列里已有的东西。
		sink.mode = "stall";
		const wire = new WebSocketConnection(sink, options({ stallDeadlineMs: 60_000 }));

		const first = payloadFrame("first");
		const second = payloadFrame("second");
		const third = payloadFrame("third");
		const fourth = payloadFrame("fourth");
		wire.send(first);
		wire.send(second);
		wire.send(third);

		sink.mode = "accept";
		wire.send(fourth);
		check(
			"the peer took the backlog in order, then the new frame — no holes",
			JSON.stringify(sink.accepted) === JSON.stringify(["second", "third", "fourth"]),
			JSON.stringify(sink.accepted),
		);
		check("and the queue is empty afterwards", wire.queuedByteLength === 0, `queued=${wire.queuedByteLength}`);
		check("no close followed a recovery", sink.closes.length === 0 && sink.terminates === 0);
		wire.close();
	}

	// -------------------------------------------------------------------
	// 5. 泵到一半再度停滞的 drain 保住剩余的，按序。
	// -------------------------------------------------------------------
	{
		const sink = scriptedSocket();
		sink.mode = "stall";
		const wire = new WebSocketConnection(sink, options({ stallDeadlineMs: 60_000 }));

		const [first, second, third, fourth, fifth] = ["a", "b", "c", "d", "e"].map(payloadFrame);
		wire.send(first!); // 落进 socket 缓冲；停滞从这里开始
		wire.send(second!);
		wire.send(third!);
		wire.send(fourth!);

		// 恰好收下一帧，然后再次拒绝：泵写下 `b` 并停在 `c` 上，触发 drain 的那一帧重新回到拒绝
		// 所保住的那些之后的队尾。
		let acceptedCount = 0;
		sink.mode = "accept";
		sink.write = (chunk: Buffer | string): boolean => {
			const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			// 收尾的 Close 帧不参与这场编排（它不占队列，也不改 `mode`）。
			if (((buffer[0] ?? 0) & 0x0f) !== 0x1) return true;
			const name = nameOf(decodeFrame(buffer));
			sink.handed.push(name);
			acceptedCount += 1;
			if (acceptedCount > 1) {
				sink.mode = "stall";
				return false;
			}
			sink.accepted.push(name);
			return true;
		};
		wire.send(fifth!);

		check(
			"the pump wrote one frame and stopped at the second refusal",
			JSON.stringify(sink.accepted) === JSON.stringify(["b"]),
			JSON.stringify(sink.accepted),
		);
		check(
			"and the queue holds exactly what the refusal left behind, in order",
			wire.queuedByteLength === sizeOf(third!) + sizeOf(fourth!) + sizeOf(fifth!),
			`queued=${wire.queuedByteLength}`,
		);
		check("the connection is still open, waiting rather than giving up", sink.closes.length === 0 && sink.terminates === 0);
		wire.close();
	}

	// smoke 从不读 RSS：队列自己的字节计数器才是策略所约束的数字，而 Node 进程里的 RSS 断言
	// 测量的垃圾收集器与策略一样多。
} finally {
	process.stdout.write(failures === 0 ? "\nbackpressure ok\n" : `\n${failures} failure(s)\n`);
	process.exitCode = failures === 0 ? 0 : 1;
}
