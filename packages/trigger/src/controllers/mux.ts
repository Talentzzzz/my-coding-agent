import type { Agent } from "@my-agent/domain";
import * as frame from "../frames.ts";
import type { MuxConnection } from "../types.ts";

/**
 * ws 面的 controller：与 `SystemController` / `SessionController` 平级，方法收「这条连接」与
 * 「帧里的参数」两样东西（ADR-0058、ADR-0061）。
 *
 * 它只持 `agent`，没有任何连接级字段——连接的全部状态住 {@link MuxConnection} 那份记录里，随调用
 * 递进来，在那儿现读现写，调用结束就丢。这与 ADR-0006 对服务的纪律是同一条：状态在用到它的那一行
 * 现取，服务本身无属性。于是「一条连接现在在看什么」只有一个答案，而 controller 每进程一份。
 *
 * 分工（票 01 起）：**顺序归订阅契约（domain）**——baseline 之前到达的域事件 / 状态由编排层扣住，
 * baseline 交付之后按原序放；**帧的措辞归 `frames.ts`**；controller 只决定**何时发**，把连接自己的
 * 回调挂到 `Agent.subscribe` 上。第二个 `open` 的幂等与 `branch_changed` 的重发也在编排层，所以这里
 * 只剩四个动词、没有私有步骤。
 *
 * 它懂会话语义（会话 id、baseline 时机、哪些帧归哪条流），不认识 socket 的机械（握手、帧编解码、
 * 队列、背压、`1013`、存活探测）——那些是 `WebSocketConnection` 的。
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
	 * 编程，而是这条 await 的直接后果。全局首部的 owner 化与 baseline-first 留给票 02；本票不动。
	 */
	async begin(connection: MuxConnection): Promise<void> {
		if (connection.disposed) return;
		// 先发一个心跳，刻意为之：它是客户端看门狗在等的那一帧，所以发出过它的连接已经是客户端
		// 可以当作活着的连接。overview 随后跟上，socket 的写出顺序就是到达顺序。
		connection.socket.heartbeat();
		// 订阅先于读取：注册与首读之间的增量扣进 pendingRowList，overview 写出后按序冲刷。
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
	 * `open` 的意思是"这个会话现在的状态，然后之后的一切"，且是幂等的（ADR-0009 决定 1）。
	 * 同一 `(connection, sessionId)` 的第二次调用由 domain 的 `subscribe` 认出来——不重复注册、
	 * 不新增事件流，只重发一份 baseline；若冷读已在途，连第二份也不要。这才让"窗格在别处仍持有
	 * 会话时消失、又回来了"能工作。
	 *
	 * baseline-first 由编排层保证：baseline 之前到达的域事件 / 状态扣在那里，交付后按序放；本方法
	 * 只是把每条帧的措辞与出口挂上去。不存在的会话仍是客户端的错，但应答写在它相关的流上——一个
	 * 带归因的 `error` 帧，然后一个 `end`，让失败的尝试不至于继续看起来像一条只是安静的流——而
	 * 连接本身无论哪种情况都不受影响。
	 */
	open(connection: MuxConnection, sessionId: string): void {
		this.agent.subscribe(connection, sessionId, {
			baseline: (snapshot) => connection.socket.send(frame.baseline(sessionId, snapshot)),
			baselineFailed: (error) => {
				connection.socket.send(frame.refusal(sessionId, frame.baselineFailureText(sessionId, error)));
				connection.socket.send(frame.end(sessionId));
			},
			event: (change) => {
				connection.socket.send(frame.event(sessionId, change));
				// 叶子移动改变整条会话记录，所以为它发出的是会话的当前状态而不是差异：事件说树动了，
				// 这帧说动到了哪里。重发由编排层在事件之后自己完成，这里只发事件本身。
				if (change.type === "entry_appended") {
					connection.socket.send(frame.entry(sessionId, change.entryId, change.at));
				}
			},
			// 状态帧即全部：阶段、计量、队列与完整的待审批名单一起到达。窗口整份替换，所以
			// baseline 之后不需要第二种"审批变了"的消息。
			state: (snapshot) => connection.socket.send(frame.status(sessionId, snapshot)),
			// 只在会话被删除（或进程收摊）时到达；观看中的流以 end 作别。domain 已把记录移出表，
			// 所以 end 之后这条流再无帧。
			gone: () => connection.socket.send(frame.end(sessionId)),
			// 一次运行没能收场时编排层自己推到流上的那句失败：只发给观看中的流，没有读者就没有帧。
			failure: (text) => connection.socket.send(frame.failure(sessionId, text)),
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
	 * 撤销地址就是这条连接（owner）；在途的冷交付由编排层作废。没有应答：客户端的意图在发出
	 * `cancel` 时就完整了，回复会是一帧写在它刚刚声明不想要的流上。
	 */
	cancel(connection: MuxConnection, sessionId: string): void {
		this.agent.unsubscribe(connection, sessionId);
	}

	/**
	 * 放弃这条连接的所有观看。
	 *
	 * 一次 `unsubscribeAll` 撤销会话订阅全部；全局订阅的退订仍在这里（票 02 会把全局半也收进
	 * `unsubscribeAll`）。被丢弃的连接是一个永远不会被应答的客户端，它持有的每个观看都在这里
	 * 放弃：与 `cancel`、刷新、断线同一种等价处理。幂等：`MuxServer.forget` 与连接自关走同一条
	 * 收尾路径，`disposed` 让第二次成为空操作。
	 *
	 * 只管会话侧；把 socket 关掉是 `MuxServer` 的事——那是传输层的收尾，与这里分开（ADR-0061）。
	 */
	dispose(connection: MuxConnection): void {
		if (connection.disposed) return;
		connection.disposed = true;
		connection.cancelGlobalSubscription?.();
		connection.cancelGlobalSubscription = undefined;
		this.agent.unsubscribeAll(connection);
	}
}
