import type {
	Agent,
	ServerFrame,
	SessionSnapshot,
	SubscriptionSink,
} from "@my-agent/domain";
import * as frame from "../frames.ts";
import type { MuxConnection, MuxWatcher } from "../types.ts";

/**
 * ws 面的 controller：与 `SystemController` / `SessionController` 平级，方法收「这条连接」与
 * 「帧里的参数」两样东西（ADR-0058、ADR-0061）。
 *
 * 它只持 `agent`，没有任何连接级字段——连接的全部状态住 {@link MuxConnection} 那份记录里，随调用
 * 递进来，在那儿现读现写，调用结束就丢。这与 ADR-0006 对服务的纪律是同一条：状态在用到它的那一行
 * 现取，服务本身无属性。于是「一条连接现在在看什么」只有一个答案，而 controller 每进程一份。
 *
 * 它懂会话语义（会话 id、baseline 时机、哪些帧归哪条流），不认识 socket 的机械（握手、帧编解码、
 * 队列、背压、`1013`、存活探测）——那些是 `WebSocketConnection` 的。帧长什么样由 `frames.ts` 的
 * 纯函数回答，这里只决定**何时发、按什么序**。
 */
export class MuxController {
	private readonly agent: Agent;

	constructor(agent: Agent) {
		this.agent = agent;
	}

	/**
	 * 一条连接的开场：应用心跳 → overview（整台机器）→ 注册全局列表订阅。
	 *
	 * 顺序即现状，且必须 await：overview 是让侧栏正确、却一次 `GET` 都不需要的那一帧，而一条还
	 * 得被问"有什么"的连接，正是这个 transport 要替代的东西。在它返回之前到达的上行帧，由
	 * `muxUpgrade` 扣在 socket 缓冲里，等本方法返回、`start` 挂上监听器之后才 replay。
	 *
	 * 本方法隔着一次 `await`，所以中间那一拍连接可能已经消失：两个 `disposed` 检查不是防御性
	 * 编程，而是这条 await 的直接后果。
	 */
	async begin(connection: MuxConnection): Promise<void> {
		if (connection.disposed) return;
		// 先发一个心跳，刻意为之：它是客户端看门狗在等的那一帧，所以发出过它的连接已经是客户端
		// 可以当作活着的连接。overview 随后跟上，socket 的写出顺序就是到达顺序。
		connection.socket.heartbeat();
		// 订阅先于读取：注册与首读之间的增量扣进 pendingRowList，overview 写出后按序冲刷。编排层只交结果，
		// 帧序归这里——与观看流上的 baseline 半相同。
		connection.cancelGlobalSubscription = this.agent.subscribeGlobal({
			rows: (sessionRow) => {
				if (connection.pendingRowList !== null) {
					connection.pendingRowList.push(sessionRow);
					return;
				}
				connection.socket.send(frame.row(sessionRow));
			},
			gone: (sessionId) => connection.socket.send(frame.gone(sessionId)),
		});
		connection.socket.send(frame.sessions(await this.agent.getSessionRowList()));
		if (connection.disposed) return;
		const queued = connection.pendingRowList ?? [];
		connection.pendingRowList = null;
		for (const sessionRow of queued) connection.socket.send(frame.row(sessionRow));
	}

	/**
	 * 开始观看一个会话，或把本连接已持有的观看刷新到最新。
	 *
	 * `open` 的意思是"这个会话现在的状态，然后之后的一切"，且是幂等的（ADR-0009 决定 1）。本连接
	 * *已经在看*的会话因此不算错：应答是在已有的流上再发一份 baseline，底下的观看原样保留——同
	 * 样的订阅元素、同样的审批、同一条流。这才让"窗格在别处仍持有会话时消失、又回来了"能工作：
	 * 引用计数意味着没有发过 `cancel`，回来这一程唯一能应答它的就是重发的 baseline。
	 *
	 * 不存在的会话仍然是客户端的错，但应答写在它相关的流上——一个带归因的 `error` 帧，然后一个
	 * `end`，让失败的尝试不至于继续看起来像一条只是安静的流——而连接本身无论哪种情况都不受影响。
	 */
	open(connection: MuxConnection, sessionId: string): void {
		const held = connection.muxWatcherMap.get(sessionId);
		if (held !== undefined) {
			this.pushBaseline(connection, sessionId, held);
			return;
		}

		const watcher: MuxWatcher = { pendingFrameList: [], undo: [] };
		connection.muxWatcherMap.set(sessionId, watcher);

		// 观看不占任何持有，这一点始终是全部关键：计数属于改变或运行会话的调用者，而看着它的窗口
		// 两者都不是。注册的同一拍订阅元素就已在表里——分发按 id 进行，对冷会话同样成立——所以该
		// 会话开始运行的那一刻，事件自然流入，无需任何重绑。

		// no-gap 的两半在这里合缝。编排层保证「注册与快照原子」（机制与论证见 `Agent.subscribe`，ADR-0047）；
		// 本层保证「baseline 帧先于本观看 pendingFrameList 里的任何帧写出」——`subscribe` 返回前 `baseline`
		// 已同步回调，回调里同步 `send`，而不是先攒着等一拍。冷半的读盘在编排层内异步，跨过的那段
		// 由 pendingFrameList 扣住。
		const stopWatching = this.agent.subscribe(sessionId, {
			baseline: (snapshot) => this.writeBaseline(connection, sessionId, watcher, snapshot),
			baselineFailed: (error) => this.failBaseline(connection, sessionId, error),
			event: (change) => {
				this.push(connection, watcher, frame.event(sessionId, change));
				// 叶子移动改变整条会话记录，所以为它发出的是会话的当前状态而不是差异：事件说树动了，
				// 这帧说动到了哪里。
				if (change.type === "branch_changed") this.pushBaseline(connection, sessionId, watcher);
				if (change.type === "entry_appended") this.push(connection, watcher, frame.entry(sessionId, change.entryId, change.at));
			},
			// 状态帧即全部：阶段、计量、队列与完整的待审批名单一起到达。窗口整份替换，所以
			// baseline 之后不需要第二种"审批变了"的消息。
			state: (snapshot) => this.push(connection, watcher, frame.status(sessionId, snapshot)),
			// 只在会话被删除（或进程收摊）时到达；观看中的流以 end 作别。
			gone: () => this.endStream(connection, sessionId),
			// 一次运行没能收场时编排层自己推到流上的那句失败：只发给观看中的流，没有
			// 读者就没有帧。
			failure: (text) => {
				// 不需要再查 `muxWatcherMap`：编排层只把 `failure` 交给这个会话的订阅者，而本回调正是订阅
				// 元素自己被调用的那一拍——元素在表里才会被调到，退订与 `muxWatcherMap.delete` 同时发生。
				connection.socket.send(frame.failure(sessionId, text));
			},
		});

		// 刻意在 `subscribe` 调用之后注册，且追加而不是赋值：`subscribe` 返回前的同步回调可能已经
		// 写过帧，这一步不能把它挤掉。见 `MuxWatcher.undo`。
		watcher.undo.push(() => {
			stopWatching();
			watcher.pendingFrameList = null;
			connection.muxWatcherMap.delete(sessionId);
		});
	}

	/**
	 * 停止观看一个会话。
	 *
	 * 丢弃观看的唯一含义是"这条连接上不再有这个会话的帧"——不是"停止运行"，不是"关闭会话"，不是
	 * "释放任何东西"。持有通道已随簿记迁入 SessionManager 而退场（ADR-0023），会话的改变归
	 * Manager 的文件闸，观看与它毫无换算；从这个窗口发起的运行照常跑完，窗口才能在会话仍在应答
	 * 时离开——而删除也不再因有人在看而止步：否决式删除先停运行、闸内删文件。
	 *
	 * 没有应答：客户端的意图在发出 `cancel` 时就完整了，回复会是一帧写在它刚刚声明不想要的流上。
	 */
	cancel(connection: MuxConnection, sessionId: string): void {
		const watcher = connection.muxWatcherMap.get(sessionId);
		if (watcher !== undefined) this.unwatch(connection, watcher);
	}

	/**
	 * 放弃这条连接的所有观看。
	 *
	 * 观看先行，让它们在任何东西试图关闭它们正在观看的会话之前从订阅表退订。被丢弃的连接是一个
	 * 永远不会被应答的客户端，它持有的每个观看都在这里放弃：与 `cancel`、刷新、断线同一种等价
	 * 处理。幂等：`MuxServer.forget` 与连接自关走同一条收尾路径，`disposed` 让第二次成为空操作。
	 *
	 * 只管会话侧；把 socket 关掉是 `MuxServer` 的事——那是传输层的收尾，与这里分开（ADR-0061）。
	 */
	dispose(connection: MuxConnection): void {
		if (connection.disposed) return;
		connection.disposed = true;
		connection.cancelGlobalSubscription?.();
		connection.cancelGlobalSubscription = undefined;
		for (const watcher of [...connection.muxWatcherMap.values()]) this.unwatch(connection, watcher);
		connection.muxWatcherMap.clear();
	}

	/**
	 * 把一帧放到本观看的流上，baseline 还没发出时先扣住。
	 *
	 * pendingFrameList 是对设计里唯一可能出现的缝隙的回答：*冷*会话的会话记录必须从磁盘读，那是异步的，
	 * 读取期间可能有东西被发布。扣到 baseline 发出、再按序冲刷，让保证与同步场景完全一致——客户
	 * 端先看到状态，然后看到其后的每个变更，按发生顺序。
	 */
	private push(connection: MuxConnection, watcher: MuxWatcher, outgoing: ServerFrame): void {
		if (watcher.pendingFrameList === null) {
			connection.socket.send(outgoing);
			return;
		}
		watcher.pendingFrameList.push(outgoing);
	}

	/**
	 * 先发出 baseline，然后是堆积在它后面的一切。
	 *
	 * 每个 baseline 调一次：首次交付与重发都经 {@link baselineSink} 把编排层交回的结果送进这里。
	 * 永远按产生顺序冲刷，客户端不可能看到会话记录往回跳。
	 */
	private writeBaseline(
		connection: MuxConnection,
		sessionId: string,
		watcher: MuxWatcher,
		snapshot: SessionSnapshot,
	): void {
		if (watcher.pendingFrameList === null) return;
		connection.socket.send(frame.baseline(sessionId, snapshot));

		const pending = watcher.pendingFrameList;
		watcher.pendingFrameList = null;
		for (const queued of pending) connection.socket.send(queued);
	}

	/**
	 * 重发整个状态：这是对分支移动、以及对本连接已持有的观看上第二个 `open` 的应答。
	 *
	 * 重发不能重新订阅——那会多注册一个订阅元素——所以走 `agent.snapshotFor`：活冷分岔在那里
	 * 完成，活半同步交回袋里的在飞状态（运行中途的第二个 `open` 因此带走正在写出的 `partial`，
	 * 而不是盘上上一次落定的状态），冷半读盘后异步交回。
	 *
	 * 这里剩下的是帧序的本域。布防 pendingFrameList 让读盘期间到达的帧排在 baseline 之后：活半在同一同步
	 * 块里布防又冲刷，等于没扣；冷半扣到读盘返回。已经欠着一份时不再要——那份 baseline 还在路上，
	 * 再要一份只会让客户端多收一次同一状态，冷半还会多读一次盘；活半的同步交付同样受这条去重覆盖。
	 */
	private pushBaseline(connection: MuxConnection, sessionId: string, watcher: MuxWatcher): void {
		if (watcher.pendingFrameList !== null) return;
		watcher.pendingFrameList = [];
		this.agent.snapshotFor(sessionId, this.baselineSink(connection, sessionId, watcher));
	}

	/**
	 * 一份 baseline 的着陆点：守卫，然后写出或报告失败。
	 *
	 * 首次交付与重发共用这一份，因为它们服从同一条规则：这份 baseline 还有人要吗。冷读盘在途时
	 * 可能落进 cancel、第二个 open 或断线，往一条已经结束、或已经换了观看的流上写帧是更糟的谎。
	 */
	private baselineSink(
		connection: MuxConnection,
		sessionId: string,
		watcher: MuxWatcher,
	): SubscriptionSink {
		const wanted = (): boolean =>
			!connection.disposed && connection.muxWatcherMap.get(sessionId) === watcher;
		return {
			onBaseline: (snapshot) => {
				if (!wanted()) return;
				this.writeBaseline(connection, sessionId, watcher, snapshot);
			},
			onError: (error) => {
				if (!wanted()) return;
				this.failBaseline(connection, sessionId, error);
			},
		};
	}

	/**
	 * 一份 baseline 交付失败的应答：先带归因的 error，再是让尝试不至于继续看起来像一条安静流的 end。
	 *
	 * 「这份 baseline 还有人要吗」的守卫不在这里，它与成功那条共用 {@link baselineSink} 给出的同一处判断。
	 */
	private failBaseline(connection: MuxConnection, sessionId: string, error: unknown): void {
		this.failStream(connection, sessionId, frame.baselineFailureText(sessionId, error));
	}

	/**
	 * 告诉客户端它的 `open` 没有成功，并结束这次尝试。
	 *
	 * 先 error 后 end：error 带归因，end 让尝试不至于继续看起来像一条只是安静的流。第一次 `open`
	 * 时客户端知道自己的请求失败了，因为那条流从未承载过 baseline。第二次——重发的 baseline 的读取
	 * 发现会话已不在——流承载过一份，end 此时才是诚实的应答而不是误读：记录真的没了，没有什么可重开。
	 */
	private failStream(connection: MuxConnection, sessionId: string, text: string): void {
		connection.socket.send(frame.refusal(sessionId, text));
		this.endStream(connection, sessionId);
	}

	/**
	 * 撤销一个观看：它注册的每一步，后进先出。
	 *
	 * 逆序是因为这些步骤是一个栈——观看是在注册之后挂上的，所以它也是更晚放下的东西。
	 */
	private unwatch(connection: MuxConnection, watcher: MuxWatcher): void {
		for (let index = watcher.undo.length - 1; index >= 0; index -= 1) {
			watcher.undo[index]?.();
		}
		watcher.undo = [];
	}

	/**
	 * 结束一条逻辑流并忘记它。
	 *
	 * 观看在帧*之前*移除，因为 `end` 之后本连接对那个会话必须再无话可说——这就是这帧的全部含义，
	 * 在它之后还看到任何东西的客户端将无法分辨那属于哪条流。
	 */
	private endStream(connection: MuxConnection, sessionId: string): void {
		const watcher = connection.muxWatcherMap.get(sessionId);
		if (watcher !== undefined) this.unwatch(connection, watcher);
		connection.socket.send(frame.end(sessionId));
	}
}
