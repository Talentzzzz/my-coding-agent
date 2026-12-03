import type { Agent } from "@my-agent/domain";
import * as frame from "../frames.ts";
import type { WebSocketConnection } from "../http/websocket.ts";

/**
 * ws 面的 controller：与 `SystemController` / `SessionController` 平级，方法收「这条连接」与
 * 「帧里的参数」两样东西（ADR-0058、ADR-0061）。
 *
 * 它只持 `agent`，没有任何连接级字段——`WebSocketConnection`（那条连接本身，也是订阅的 owner）
 * 随调用递进来。这与 ADR-0006 对服务的纪律是同一条：状态在用到它的那一行现取，服务本身无属性；
 * 订阅状态住编排层的订阅契约，owner 就是这条连接（ADR-0063 起不再包一层 `MuxConnection`，
 * ADR-0062）。所以 controller 每进程一份，方法收连接与帧参数，自己不留连接级字段。
 *
 * 分工（票 01 起）：**顺序归订阅契约（domain）**——baseline 之前到达的域事件 / 状态由编排层扣住，
 * baseline 交付之后按原序放；**帧的措辞归 `frames.ts`**；controller 只决定**何时发**，把连接自己的
 * 回调挂到 `Agent.subscribe` 上。第二个 `open` 的幂等与 `branch_changed` 的重发也在编排层，所以这里
 * 只剩四个动词、没有私有步骤。
 *
 * 它懂会话 id 与哪些帧归哪条流，不认识 baseline 的时机与顺序（归编排层），也不认识 socket 的机械
 * （握手、帧编解码、队列、背压、`1013`、存活探测）——后者是 `WebSocketConnection` 的。
 */
export class MuxController {
	private readonly agent: Agent;

	constructor(agent: Agent) {
		this.agent = agent;
	}

	/**
	 * 一条连接的开场：应用心跳 → overview（这个 `cwd` 的会话）→ 注册全局列表订阅。
	 *
	 * `cwd` 由 `MuxServer` 从握手 URL 的 `?cwd=` 读出（缺席时用服务器默认目录）并 `resolvePath`
	 * 过；`?scope=all` 时是 `undefined`——工作区视图要看整台机器，列表不再以一个项目为界。它既是
	 * 首部的过滤条件，也是此后行增量的过滤条件。
	 *
	 * 顺序即契约：overview 是让侧栏正确、却一次 `GET` 都不需要的那一帧。首部与行增量的先后由
	 * domain 的首部契约保证——记录先注册，扫盘期间到达的行变化扣在那里，整表经 `baseline` 先写出、
	 * 随后按序放。本方法必须 await：返回之前到达的上行帧由 `muxUpgrade` 扣在 socket 缓冲里，等
	 * `start` 挂上监听器之后才 replay。
	 *
	 * 本方法隔着一次 `await`，所以中间那一拍连接可能已经消失：入口用 `socket.isClosed` 判活——这是
	 * socket 自己的事实，不是第二份服务器级存活标志；被撤销的订阅会让首部 promise resolve，await
	 * 仍然有终点。
	 */
	async begin(webSocketConnection: WebSocketConnection, cwd?: string): Promise<void> {
		if (webSocketConnection.isClosed) return;
		// 先发一个心跳，刻意为之：它是客户端看门狗在等的那一帧，所以发出过它的连接已经是客户端
		// 可以当作活着的连接。overview 随后跟上，socket 的写出顺序就是到达顺序。
		webSocketConnection.heartbeat();
		await this.agent.subscribeGlobal(webSocketConnection, {
			cwd,
			baseline: (rows) => webSocketConnection.send(frame.sessions(rows)),
			rows: (sessionRow) => webSocketConnection.send(frame.row(sessionRow)),
			gone: (sessionId) => webSocketConnection.send(frame.gone(sessionId)),
		});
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
	open(webSocketConnection: WebSocketConnection, sessionId: string): void {
		this.agent.subscribe(webSocketConnection, sessionId, {
			baseline: (snapshot) => webSocketConnection.send(frame.baseline(sessionId, snapshot)),
			baselineFailed: (error) => {
				webSocketConnection.send(frame.refusal(sessionId, frame.baselineFailureText(sessionId, error)));
				webSocketConnection.send(frame.end(sessionId));
			},
			event: (change) => {
				webSocketConnection.send(frame.event(sessionId, change));
				// 叶子移动改变整条会话记录，所以为它发出的是会话的当前状态而不是差异：事件说树动了，
				// 这帧说动到了哪里。重发由编排层在事件之后自己完成，这里只发事件本身。
				if (change.type === "entry_appended") {
					webSocketConnection.send(frame.entry(sessionId, change.entryId, change.at));
				}
			},
			// 状态帧即全部：阶段、计量、队列与完整的待审批名单一起到达。窗口整份替换，所以
			// baseline 之后不需要第二种"审批变了"的消息。
			state: (snapshot) => webSocketConnection.send(frame.status(sessionId, snapshot)),
			// 只在会话被删除（或进程收摊）时到达；观看中的流以 end 作别。domain 已把记录移出表，
			// 所以 end 之后这条流再无帧。
			gone: () => webSocketConnection.send(frame.end(sessionId)),
			// 一次运行没能收场时编排层自己推到流上的那句失败：只发给观看中的流，没有读者就没有帧。
			failure: (text) => webSocketConnection.send(frame.failure(sessionId, text)),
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
	cancel(webSocketConnection: WebSocketConnection, sessionId: string): void {
		this.agent.unsubscribe(webSocketConnection, sessionId);
	}

	/**
	 * 放弃这条连接的所有订阅：会话侧与全局侧各一半，一次 `Agent.unsubscribeAll` 收走。
	 *
	 * 被丢弃的连接是一个永远不会被应答的客户端：断线清理漏项因此成为不可能，而不是靠遍历一张
	 * 本地表。这里不需要幂等标志——`unsubscribeAll` 本身幂等，而 `MuxServer.forget` 先从连接集合
	 * 里删除，第二次调用根本到不了这里。
	 *
	 * 只管订阅；把 socket 关掉是 `MuxServer` 的事——那是传输层的收尾，与这里分开（ADR-0061）。
	 */
	unsubscribeAll(webSocketConnection: WebSocketConnection): void {
		this.agent.unsubscribeAll(webSocketConnection);
	}
}
