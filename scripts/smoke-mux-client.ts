// Client channel smoke: drives the production `MuxClient` through a fake socket and a fake clock, and
// asserts the behaviours the window depends on — that a connection is only "live" once a frame proves
// it, that silence kills it, that a reconnect re-opens what the window still wants, that a stream the
// server ended is never re-opened, and that opening a session is a `retain` whose baseline completes
// it: every `open` is answered, so a repeated one is a fresh snapshot rather than a refusal, and a
// baseline that arrives after the pane has moved on is handed over to be dropped whole.
// Nothing here touches the network or the DOM, so no server and no provider key are needed.
// Run with: node scripts/smoke-mux-client.ts
import { MuxClient } from "../packages/web/src/client.ts";
import { SessionRows } from "../packages/web/src/rows.ts";
import { reduceEnd, initialState, reduce } from "../packages/web/src/state.ts";
import type { ChannelState, MuxHandlers, MuxOptions, MuxSocket, MuxSocketFactory, MuxTimers, ViewState } from "../packages/web/src/types.ts";
import type { ServerMessage, SessionPhase, SessionRow, SessionSnapshot } from "@my-agent/domain";

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/**
 * A clock the test drives, rather than one it waits on.
 *
 * The whole point of the seam is that a fifteen-second state machine can be checked in milliseconds:
 * `tick(ms)` fires everything due within `ms` and returns, so no assertion has to guess how long a
 * real timer would have taken and no suite has to be slow and flaky at the same time.
 */
function fakeClock(): MuxTimers & { tick(ms: number): void; readonly pending: number } {
	let now = 0;
	let next = 1;
	const due = new Map<number, { at: number; fn: () => void }>();

	return {
		setTimeout(fn, ms) {
			const id = next++;
			due.set(id, { at: now + ms, fn });
			return id;
		},
		clearTimeout(handle) {
			due.delete(handle as number);
		},
		tick(ms) {
			const until = now + ms;
			// Fired in time order, and anything a callback schedules inside the window fires too — a
			// backoff that reschedules itself is the case this has to get right.
			for (;;) {
				const ready = [...due.entries()]
					.filter(([, entry]) => entry.at <= until)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (ready === undefined) break;
				due.delete(ready[0]);
				now = ready[1].at;
				ready[1].fn();
			}
			now = until;
		},
		get pending() {
			return due.size;
		},
	};
}

/** One recorded socket, and everything the test needs to drive or inspect it. */
interface FakeSocket extends MuxSocket {
	readonly sent: string[];
	readonly closes: { code: number; reason: string }[];
	/** Push a frame up from the "server". */
	deliver(text: string): void;
	/** The socket dropped without the client asking. */
	drop(): void;
	/** Sockets built since the last reset, so a reconnect can be counted. */
}

function fakeSockets(): { factory: MuxSocketFactory; all: FakeSocket[]; latest(): FakeSocket | undefined } {
	const fakeSocketList: FakeSocket[] = [];
	const muxSocketFactory: MuxSocketFactory = (handlers) => {
		const fakeSocket: FakeSocket = {
			sent: [],
			closes: [],
			send(text) {
				fakeSocket.sent.push(text);
			},
			close(code, reason) {
				fakeSocket.closes.push({ code, reason });
				handlers.onClose();
			},
			deliver: (text) => handlers.onMessage(text),
			drop: () => handlers.onClose(),
		};
		fakeSocketList.push(fakeSocket);
		return fakeSocket;
	};
	return { factory: muxSocketFactory, all: fakeSocketList, latest: () => fakeSocketList.at(-1) };
}

/** What the test watched the client do, in the order it happened. */
interface Recorder {
	channels: ChannelState[];
	items: string[];
	messages: string[];
	ended: string[];
	errors: string[];
}

/** A heartbeat, which is what a real server's first frame is. */
function heartbeat(everyMs = 100): string {
	return JSON.stringify({ streamId: null, item: { type: "heartbeat", everyMs } });
}

/** A snapshot with nothing in it but the fields a caller has to set, for building frames and folds. */
function snapshot(sessionId: string, sessionPhase: SessionPhase = "idle"): SessionSnapshot {
	return {
		id: sessionId,
		cwd: "/tmp",
		createTime: 1,
		title: sessionId,
		model: "m/1",
		thinkingLevel: "off",
		messages: [],
		messageEntryIds: [],
		branchGraph: { main: [], branches: [] },
		leafId: null,
		phase: sessionPhase,
		queued: [],
		retryAttempt: 0,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, contextWindow: 1000 },
		pendingApprovals: [],
		resumable: false,
	};
}

/** The opening frame a real server sends before anything else. */
function baseline(sessionId: string, sessionPhase: SessionPhase = "idle"): string {
	return JSON.stringify({ streamId: sessionId, item: { type: "baseline", session: snapshot(sessionId, sessionPhase) } });
}

/** Build a client wired to a fake clock and fake sockets, plus the recorder it writes into. */
function harness(
	overrides: Partial<MuxOptions> = {},
): {
	muxClient: MuxClient;
	clock: ReturnType<typeof fakeClock>;
	sockets: ReturnType<typeof fakeSockets>;
	recorder: Recorder;
} {
	const clock = fakeClock();
	const sockets = fakeSockets();
	const recorder: Recorder = { channels: [], items: [], messages: [], ended: [], errors: [] };

	// Jitter pinned to its floor, so a backoff is exactly half its ceiling and the waits below are
	// readable numbers rather than ranges.
	const muxClient = new MuxClient(
		{
			onChannel: (state) => recorder.channels.push(state),
			onConnectionItem: (item) => recorder.items.push(item.type),
			onStreamMessage: (sessionId, serverMessage: ServerMessage) => recorder.messages.push(`${sessionId}/${serverMessage.type}`),
			onStreamEnd: (sessionId) => recorder.ended.push(sessionId),
			onStreamError: (sessionId, message) => recorder.errors.push(`${sessionId || "-"}:${message}`),
		} satisfies MuxHandlers,
		{
			url: "ws://test/mux",
			socket: sockets.factory,
			timers: clock,
			random: () => 0,
			readyTimeoutMs: 500,
			watchdogTimeoutMs: 300,
			log: () => {},
			...overrides,
		},
	);
	return { muxClient, clock, sockets, recorder };
}

/** The uplink frames a socket received, as typed objects. */
function uplink(fakeSocket: FakeSocket): { type: string; sessionId: string }[] {
	return fakeSocket.sent.map((text) => JSON.parse(text) as { type: string; sessionId: string });
}

/** The `open` frames alone. */
function opens(fakeSocket: FakeSocket): { type: string; sessionId: string }[] {
	return uplink(fakeSocket).filter((f) => f.type === "open");
}

// ---------------------------------------------------------------- 1. liveness

process.stdout.write("\nmux client: 就绪与判活\n");

{
	const { muxClient, clock, sockets, recorder } = harness();
	muxClient.start();

	// A socket that opened is not a channel yet: the ready deadline is what is running, and calling
	// it live here is exactly the mistake that makes a black-holed connection look healthy.
	check("刚建连时不是 live", muxClient.channel === "connecting", `got ${muxClient.channel}`);
	check("第一帧到达才是 live", (() => {
		sockets.latest()?.deliver(heartbeat());
		return muxClient.channel === "live";
	})(), `got ${muxClient.channel}`);
	check("心跳也交给窗口（相对时间的 tick）", recorder.items.includes("heartbeat"), JSON.stringify(recorder.items));

	// Three heartbeat intervals of quiet is the tolerance, because the tolerance is derived from what
	// the server said rather than from a number written separately on this side.
	check("容忍度按 everyMs 的三倍推", (() => {
		clock.tick(299);
		return muxClient.channel === "live";
	})(), `became ${muxClient.channel} early`);
	check("超过容忍度即判死", (() => {
		clock.tick(2);
		return muxClient.channel === "down";
	})(), `got ${muxClient.channel}`);
	check("判死后用客户端自己的 close code", sockets.all[0]?.closes.at(-1)?.code === 4000, JSON.stringify(sockets.all[0]?.closes));
	muxClient.close();
}

// ------------------------------------------------------------- 2. ready deadline

process.stdout.write("\nmux client: 一次尝试的硬截止\n");

{
	const { muxClient, clock, sockets, recorder } = harness();
	muxClient.start();
	// A socket that opens and never delivers. The handshake completes in this state perfectly well,
	// which is why "open" cannot be what proves a connection.
	sockets.latest()?.deliver("");
	check("没有帧就不算 live", muxClient.channel === "connecting");

	// One millisecond short of the deadline: still trying, still one socket.
	clock.tick(499);
	check("就绪截止未到时不放弃", sockets.all.length === 1 && muxClient.channel === "connecting", `built ${sockets.all.length}, ${muxClient.channel}`);

	// The deadline fires and this attempt is abandoned. The backoff is 50% of its ceiling, so the
	// first wait is half of 500ms rather than 500ms itself — reading "500" as the wait is off by two.
	clock.tick(1);
	check("就绪超时后进入退避", muxClient.channel === "down", `got ${muxClient.channel}`);
	check("放弃后不再往这条 socket 上写", sockets.all[0]?.sent.length === 0, JSON.stringify(sockets.all[0]?.sent));

	clock.tick(249);
	check("退避未满不重试", sockets.all.length === 1, `built ${sockets.all.length}`);
	clock.tick(1);
	check("退避满后重试", sockets.all.length === 2, `built ${sockets.all.length}`);
	check("重试期间窗口看到的是 connecting", recorder.channels.at(-1) === "connecting", JSON.stringify(recorder.channels));
	muxClient.close();
}

// ------------------------------------------------------- 3. replay by reference

process.stdout.write("\nmux client: 重连后按引用重放\n");

{
	const { muxClient, clock, sockets } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());

	muxClient.retain("s1", "pane");
	muxClient.retain("s2", "pane");
	// Two reasons for the same session: one entry between them, both surviving a reconnect — and the
	// second one still *asks*. `open` is an idempotent primitive now, so re-asking is how a pane
	// coming back to a session a send is still holding gets a fresh baseline instead of silence.
	muxClient.retain("s2", "send");
	check("每次 retain 都发 open，重复订阅也发", opens(sockets.all[0]!).length === 3, JSON.stringify(uplink(sockets.all[0]!)));
	check("同一会话的第二个理由再发一次 open", opens(sockets.all[0]!).filter((f) => f.sessionId === "s2").length === 2, JSON.stringify(uplink(sockets.all[0]!)));

	// The drop. Everything the window still wants has to come back, and it comes back by reference —
	// not because anything here remembered which sessions were open.
	sockets.latest()?.drop();
	check("掉线时频道变 down", muxClient.channel === "down");
	clock.tick(250);
	sockets.latest()?.deliver(heartbeat());

	const replayed = uplink(sockets.all[1]!);
	check("重连后逐条重放 open", opens(sockets.all[1]!).length === 2, JSON.stringify(replayed));
	check("重放的是窗口仍持有的会话", new Set(opens(sockets.all[1]!).map((f) => f.sessionId)).size === 2, JSON.stringify(replayed));
	muxClient.close();
}

// ------------------------------------------------------------ 4. ended is final

process.stdout.write("\nmux client: end 之后不再重开\n");

{
	const { muxClient, clock, sockets, recorder } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());
	muxClient.retain("gone", "pane");
	muxClient.retain("alive", "pane");

	sockets.latest()?.deliver(JSON.stringify({ streamId: "gone", end: true }));
	check("end 通知到窗口", recorder.ended.includes("gone"), JSON.stringify(recorder.ended));
	check("判终的流不再算被订阅", !muxClient.isWatching("gone"));

	sockets.latest()?.drop();
	clock.tick(250);
	sockets.latest()?.deliver(heartbeat());
	const replayed = uplink(sockets.all[1]!).map((f) => f.sessionId);
	check("重连不为已判终的流重发 open", !replayed.includes("gone"), JSON.stringify(replayed));
	check("重连仍为其余的流重发", replayed.includes("alive"), JSON.stringify(replayed));

	// Pointing the pane away and back is a new gesture, so the terminal mark goes with the last
	// reference and the stream comes back — once, not twice: nothing here is re-sending on reconnect.
	muxClient.release("gone", "pane");
	muxClient.retain("gone", "pane");
	const backAgain = uplink(sockets.all[1]!).filter((f) => f.sessionId === "gone");
	check("重新指过去会再次订阅一次", backAgain.length === 1 && backAgain[0]?.type === "open", JSON.stringify(backAgain));
	muxClient.close();
}

// ------------------------------------------------------ 5. references drop out

process.stdout.write("\nmux client: 引用归零\n");

{
	const { muxClient, sockets } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());

	muxClient.retain("s", "pane");
	muxClient.retain("s", "send");
	muxClient.release("s", "pane");
	check("还有理由时不发 cancel", !uplink(sockets.all[0]!).some((f) => f.type === "cancel"), JSON.stringify(uplink(sockets.all[0]!)));

	muxClient.release("s", "send");
	check("最后一个理由消失才发 cancel", uplink(sockets.all[0]!).some((f) => f.type === "cancel" && f.sessionId === "s"), JSON.stringify(uplink(sockets.all[0]!)));
	check("之后不再持有这个会话", !muxClient.isRetained("s"));
	muxClient.close();
}

// ------------------------------------------------------------ 6. envelope shapes

process.stdout.write("\nmux client: 按 streamId 分派\n");

{
	const { muxClient, sockets, recorder } = harness();
	muxClient.start();
	const socket = sockets.all[0];

	socket?.deliver(heartbeat());
	socket?.deliver(baseline("s1"));
	socket?.deliver(JSON.stringify({ streamId: "s1", error: { message: "跑不起来" } }));
	socket?.deliver(JSON.stringify({ streamId: null, error: { message: "服务端内部错误" } }));
	socket?.deliver("这不是 JSON");
	socket?.deliver(JSON.stringify({ streamId: 42 }));

	check("会话帧与连接帧各走各的路由", recorder.messages.includes("s1/baseline") && recorder.items.includes("heartbeat"), JSON.stringify(recorder.messages));
	check("读不懂的帧被丢掉而连接照旧活着", muxClient.channel === "live", `got ${muxClient.channel}`);
	check("会话级错误带上会话 id", recorder.errors.includes("s1:跑不起来"), JSON.stringify(recorder.errors));
	check("连接级错误不带会话 id", recorder.errors.includes("-:服务端内部错误"), JSON.stringify(recorder.errors));
	muxClient.close();
}

// --------------------------------------------------------------- 7. row store

process.stdout.write("\n行 store：一个写者\n");

function row(id: string, modified: number, sessionPhase: SessionPhase = "idle"): SessionRow {
	return { id, cwd: "/w", createTime: 1, title: id, modifyTime: modified, phase: sessionPhase };
}

{
	const sessionRows = new SessionRows();
	sessionRows.replaceAll([row("a", 100), row("b", 300)]);

	// Newest activity first, and groups ordered by their own newest row — the same rule the server's
	// hub's row store applies, so a live channel and a REST fallback draw the same list.
	const groups = sessionRows.getSessionGroupList();
	check("组内按 modifyTime 降序", groups[0]?.sessions.map((r) => r.id).join(",") === "b,a", JSON.stringify(groups[0]?.sessions.map((r) => r.id)));
	check("整行替换", sessionRows.get("a")?.modifyTime === 100);

	sessionRows.put({ ...row("a", 100), phase: "running" });
	check("增量替换整行", sessionRows.get("a")?.phase === "running");

	// The rule that removes the race: while the channel owns the rows, a listing is refused outright
	// rather than merged, so a file-derived snapshot can never put a working session back to idle.
	const taken = sessionRows.loadFrom([{ cwd: "/w", sessions: [row("a", 100, "idle")] }], true);
	check("通道 live 时 REST 列表被拒收", taken === false && sessionRows.get("a")?.phase === "running", `taken=${taken}`);

	sessionRows.loadFrom([{ cwd: "/w", sessions: [row("a", 100, "idle")] }], false);
	check("通道不在时 REST 兜底", sessionRows.get("a")?.phase === "idle");
	check("兜底也是整表替换（删掉的行会消失）", sessionRows.get("b") === undefined, JSON.stringify([...sessionRows.getSessionRowList()].map((r) => r.id)));
}

// ------------------------------------------------------------------- 8. reducer

process.stdout.write("\nreducer：end 与 baseline 的边界\n");

{
	// An `end` clears the banner and stops the spinner, and keeps the session. A banner left up
	// after its stream is over is a button whose request goes nowhere.
	const running: ViewState = {
		...initialState(),
		streaming: true,
		items: [{ kind: "message", id: "user:1", role: "user", text: "在吗", notice: false, streaming: false }],
		approvals: [{ toolCallId: "t1", toolName: "bash", args: {}, summary: "rm -rf /" }],
	};
	const ended = reduceEnd(running);
	check("end 清空待回答的审批", ended.approvals.length === 0, JSON.stringify(ended.approvals));
	check("end 停掉转圈", ended.streaming === false);
	check("end 保留会话记录", ended.items.length === 1);

	// An error is the record of a failed operation, and only a successful operation erases it. A
	// reconnect that worked is not one of the user's operations — and a baseline arriving after a
	// reconnect is exactly that.
	const failed: ViewState = { ...initialState(), error: "跑不起来" };
	const rebased = reduce(failed, { type: "baseline", session: snapshot("s1") });
	check("baseline 不清掉 error", rebased.error === "跑不起来", `got ${String(rebased.error)}`);
	check("baseline 换掉会话记录", rebased.snapshot?.id === "s1", JSON.stringify(rebased.snapshot?.id));

	// The retry countdown is not rebuilt from a baseline, and not carried over either: the seconds
	// left only ever came from the frame that scheduled the backoff, so there is nothing to rebuild
	// from and the old value would be a countdown on a backoff this stream never watched begin.
	const retrying: ViewState = { ...initialState(), retry: { attempt: 2, maxAttempts: 5, delayMs: 4000 } };
	const afterRetry = reduce(retrying, { type: "baseline", session: snapshot("s1", "running") });
	check("baseline 清掉重试倒计时", afterRetry.retry === undefined, JSON.stringify(afterRetry.retry));
	check("基线本身带着自己的阶段，头部照常显示在跑", afterRetry.snapshot?.phase === "running");
}

// ------------------------------------------------------- 9. navigation in flight

process.stdout.write("\nmux client: 导航的完成与失败\n");

/** What became of a promise, read without letting a rejection escape the test. */
type Outcome<T> = { state: "pending" } | { state: "resolved"; value: T } | { state: "rejected"; error: string };

/** Watch a promise from the moment it exists, so a rejection is handled rather than floating. */
function watch<T>(promise: Promise<T> | undefined): () => Outcome<T> {
	let outcome: Outcome<T> = { state: "pending" };
	promise?.then(
		(value) => {
			outcome = { state: "resolved", value };
		},
		(error: unknown) => {
			outcome = { state: "rejected", error: error instanceof Error ? error.message : String(error) };
		},
	);
	return () => outcome;
}

/** Let the promise callbacks the last action queued run. */
async function flushed(): Promise<void> {
	await Promise.resolve();
	await Promise.resolve();
}

{
	const { muxClient, sockets } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());

	// A navigation is a `retain` that names a series, and what it waits for is the baseline the server
	// sends for that `open` — the same frame the stream anchors itself on, so no second one is asked
	// for and nothing new appears on the wire.
	const opened = watch(muxClient.retain("s1", "pane", 1));
	check("导航的 retain 发出 open", uplink(sockets.all[0]!).some((f) => f.type === "open" && f.sessionId === "s1"), JSON.stringify(uplink(sockets.all[0]!)));
	check("基线之前导航未完成", opened().state === "pending", JSON.stringify(opened()));

	sockets.latest()?.deliver(baseline("s1"));
	await flushed();
	const landed = opened();
	check("基线 settle 导航并交回快照", landed.state === "resolved" && landed.value.id === "s1", JSON.stringify(landed));

	// A pane coming back to a session a send still holds: the retain asks again (ADR-0009), and that
	// second baseline is what completes the second navigation.
	const again = watch(muxClient.retain("s1", "pane", 2));
	check("已订阅的会话再导航仍发 open", uplink(sockets.all[0]!).filter((f) => f.type === "open" && f.sessionId === "s1").length === 2, JSON.stringify(uplink(sockets.all[0]!)));
	sockets.latest()?.deliver(baseline("s1"));
	await flushed();
	check("第二份基线完成第二次导航", again().state === "resolved", JSON.stringify(again()));

	// A send's reference asks for nothing to be completed, so there is no promise to leak — but it
	// still asks for the stream, which is what keeps the run's frames coming.
	check("send 的 retain 不索取完成", muxClient.retain("s2", "send") === undefined);
	check("send 的 retain 也发 open", uplink(sockets.all[0]!).some((f) => f.type === "open" && f.sessionId === "s2"), JSON.stringify(uplink(sockets.all[0]!)));
	muxClient.close();
}

{
	const { muxClient, sockets } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());

	// One stream answers both asks, so a second navigation to the same session joins the wait rather
	// than ending the first: the same snapshot answers both, and which click draws is the caller's own
	// series to compare — this layer does not adjudicate that.
	const first = watch(muxClient.retain("s1", "pane", 1));
	const second = watch(muxClient.retain("s1", "pane", 2));
	await flushed();
	check("同一会话的第二次导航加入等待，不判第一次失败", first().state === "pending" && second().state === "pending", JSON.stringify([first(), second()]));

	sockets.latest()?.deliver(baseline("s1"));
	await flushed();
	check("一份基线答清两次等待", first().state === "resolved" && second().state === "resolved", JSON.stringify([first(), second()]));
	muxClient.close();
}

{
	const { muxClient, sockets, recorder } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());

	// A refused stream is an answer, not a baseline that is still coming: the window hears it at once
	// instead of waiting out its own timeout for a frame the server has decided not to send.
	const opened = watch(muxClient.retain("nope", "pane", 3));
	sockets.latest()?.deliver(JSON.stringify({ streamId: "nope", error: { message: "未知的会话。" } }));
	await flushed();
	const refused = opened();
	check("error 帧让导航失败", refused.state === "rejected" && refused.error === "未知的会话。", JSON.stringify(refused));
	check("窗口照原样收到这条错误", recorder.errors.includes("nope:未知的会话。"), JSON.stringify(recorder.errors));
	check("失败不撤订阅（重试由用户发起）", muxClient.isRetained("nope") && muxClient.isWatching("nope"));
	muxClient.close();
}

{
	const { muxClient, sockets } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());

	// An ended stream will never carry a baseline, so the navigation is answered now.
	const opened = watch(muxClient.retain("gone", "pane", 4));
	sockets.latest()?.deliver(JSON.stringify({ streamId: "gone", end: true }));
	await flushed();
	check("end 帧让导航失败", opened().state === "rejected", JSON.stringify(opened()));
	muxClient.close();
}

{
	// A short timeout, so the deadline can be crossed on the fake clock; the heartbeat names a long
	// interval so the watchdog is not what fires during this block.
	const { muxClient, clock, sockets } = harness({ openTimeoutMs: 120 });
	muxClient.start();
	sockets.latest()?.deliver(heartbeat(60_000));

	const opened = watch(muxClient.retain("slow", "pane", 5));
	clock.tick(119);
	await flushed();
	check("超时之前仍在等", opened().state === "pending", JSON.stringify(opened()));
	clock.tick(1);
	await flushed();
	check("本地超时让导航失败", opened().state === "rejected", JSON.stringify(opened()));
	// The subscription stays: the baseline may still be queued, and a `cancel` would queue behind it.
	// Letting go would release the stream, not the backlog.
	check("超时不撤订阅、不发 cancel", muxClient.isRetained("slow") && !uplink(sockets.all[0]!).some((f) => f.type === "cancel"), JSON.stringify(uplink(sockets.all[0]!)));
	muxClient.close();
}

{
	const { muxClient, clock, sockets } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());
	const opened = watch(muxClient.retain("s1", "pane", 6));

	// Dropping the connection is not an answer about the session, so the navigation keeps waiting.
	sockets.latest()?.drop();
	check("掉线时导航仍在等", opened().state === "pending", JSON.stringify(opened()));

	clock.tick(250);
	sockets.latest()?.deliver(heartbeat());
	check("重放为在等的会话再发 open", uplink(sockets.all[1]!).some((f) => f.type === "open" && f.sessionId === "s1"), JSON.stringify(uplink(sockets.all[1]!)));
	sockets.latest()?.deliver(baseline("s1"));
	await flushed();
	check("重放带来的基线完成导航", opened().state === "resolved", JSON.stringify(opened()));
	muxClient.close();
}

{
	// The page load's own case: the pane is retained before the channel has proved itself. There is no
	// frame to send, so a navigation is refused now rather than timing out later about a server nobody
	// asked — while the intent stays recorded for the first live transition to replay.
	const { muxClient, sockets } = harness();
	muxClient.start();
	const opened = watch(muxClient.retain("early", "pane", 7));
	await flushed();
	check("通道未 live 时导航立即失败", opened().state === "rejected", JSON.stringify(opened()));
	check("这条 retain 没有发出任何帧", (sockets.all[0]?.sent.length ?? 0) === 0, JSON.stringify(sockets.all[0]?.sent));
	check("意图仍记着，留给重放", muxClient.isRetained("early"));
	muxClient.close();
}

{
	const { muxClient, sockets } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());
	const opened = watch(muxClient.retain("s1", "pane", 8));
	// A window going away has nobody left to answer, so nothing is left waiting on a baseline this
	// connection will never receive.
	muxClient.close();
	await flushed();
	check("关掉通道让在等的导航失败", opened().state === "rejected", JSON.stringify(opened()));
}

// ------------------------------------------- 10. two baselines, one drawer

process.stdout.write("\n两份基线：重复 open 再送一份，迟到的那份不画\n");

{
	const { muxClient, sockets, recorder } = harness();
	muxClient.start();
	sockets.latest()?.deliver(heartbeat());

	// The window's half of the rule, restated here because nothing in this suite drives the window
	// itself: a click is a number, and only the newest number may draw (main.ts keeps it as
	// `openSeries`). The client has no opinion about it — ADR-0009's first behaviour row puts that
	// verdict in the caller — so what this block checks *about this layer* is that every baseline is
	// handed over and none is turned into an error.
	let series = 0;
	const reported: string[] = [];
	let viewState: ViewState = initialState();
	const navigate = (sessionId: string): (() => Outcome<SessionSnapshot>) => {
		const mine = (series += 1);
		const promise = muxClient.retain(sessionId, "pane", mine);
		const landed = watch(promise);
		void promise.then(
			(snapshot) => {
				// A snapshot for a click the pane has already left is dropped whole: no draw, no report.
				if (mine !== series) return;
				viewState = reduce(viewState, { type: "baseline", session: snapshot });
			},
			(error: unknown) => {
				if (mine !== series) return;
				reported.push(error instanceof Error ? error.message : String(error));
			},
		);
		return landed;
	};

	const opensOn = (sessionId: string): number =>
		uplink(sockets.all[0]!).filter((f) => f.type === "open" && f.sessionId === sessionId).length;

	// A second `open` on a session somebody else already holds is not refused — it is answered with a
	// fresh baseline (ADR-0009, decision 1). That is the whole point of the idempotent primitive: the
	// pane coming back to a running session is shown the half sentence instead of silence.
	const first = navigate("s1");
	check("第一次导航发出 open", opensOn("s1") === 1, JSON.stringify(uplink(sockets.all[0]!)));
	sockets.latest()?.deliver(baseline("s1"));
	await flushed();
	check("第一次导航落地", first().state === "resolved", JSON.stringify(first()));

	// Someone else's reason still holds the stream (a send that outlived a run), and the pane points
	// back at it. Every retain asks, so the send's own reference added an `open` too — what matters
	// here is that navigating back asks *again* rather than trusting the entry it finds.
	muxClient.retain("s1", "send");
	const beforeComingBack = opensOn("s1");
	const back = navigate("s1");
	check("已订阅的会话再打开仍发 open", opensOn("s1") === beforeComingBack + 1, JSON.stringify(uplink(sockets.all[0]!)));
	sockets.latest()?.deliver(baseline("s1", "running"));
	await flushed();
	const reopened = back();
	check(
		"重复 open 的基线 settle 这次导航，而不是被拒绝",
		reopened.state === "resolved" && reopened.value.phase === "running",
		JSON.stringify(reopened),
	);
	check("这份基线照常交给窗口（它是一次重画，不是一条错误）", recorder.messages.filter((m) => m === "s1/baseline").length === 2, JSON.stringify(recorder.messages));
	check("也没有谁把重复 open 说成失败", recorder.errors.length === 0 && reported.length === 0, JSON.stringify([recorder.errors, reported]));
	check("画的是刚到的这份（运行中的会话带 running 阶段）", viewState.snapshot?.id === "s1" && viewState.snapshot.phase === "running", JSON.stringify(viewState.snapshot?.phase));

	// Two rows clicked in a row: each click asks for its own session, and the two baselines can come
	// back in the other order — the late one belongs to a click the pane has already left.
	const old = navigate("a");
	const now = navigate("b");
	await flushed();
	sockets.latest()?.deliver(baseline("b"));
	await flushed();
	check("后点的那次先落地", now().state === "resolved", JSON.stringify(now()));
	check("先落地的画面是后点的那条", viewState.snapshot?.id === "b", JSON.stringify(viewState.snapshot?.id));

	sockets.latest()?.deliver(baseline("a"));
	await flushed();
	const stale = old();
	// Still answered: the frame is an answer about `a`, and a promise nobody settles is a timer that
	// fires three seconds later blaming a server that did exactly what it was asked.
	check("迟到的基线仍答清它自己那次导航", stale.state === "resolved" && stale.value.id === "a", JSON.stringify(stale));
	check("它被交到窗口手里（这层不吞帧）", recorder.messages.includes("a/baseline"), JSON.stringify(recorder.messages));
	check("迟到的那份不画：画面仍是最后一次点击", viewState.snapshot?.id === "b", JSON.stringify(viewState.snapshot?.id));
	check("也不报错（被作废的那次没有变成错误条）", recorder.errors.length === 0 && reported.length === 0, JSON.stringify([recorder.errors, reported]));
	check(
		"两条订阅都还在，也没有谁替它们发过 cancel",
		muxClient.isRetained("a") && muxClient.isRetained("b") && !uplink(sockets.all[0]!).some((f) => f.type === "cancel"),
		JSON.stringify(uplink(sockets.all[0]!)),
	);
	muxClient.close();
}

process.stdout.write(failures === 0 ? "\nmux client ok\n" : `\n${failures} 项失败\n`);
process.exitCode = failures === 0 ? 0 : 1;
