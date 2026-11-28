// wire 信封：常驻通道上与 REST 应答里跑的那些形状。
//
// 它曾住会话应用层 `@my-agent/case/protocol`（ADR-0033），随那层退场（ADR-0046）回到 domain：
// 两侧的消费者——传输面 @my-agent/trigger 与窗口客户端 @my-agent/web——都直接对着 domain 说话，
// 信封因此只需要一个主人。它描述的是*线*而不是代理的行为，所以整份文件只有类型：没有任何值、
// 没有任何 node 依赖，浏览器侧可以安全地把它当一个纯类型来源。
import type {
	AgentSessionEvent,
	PendingApproval,
	QueuedPrompt,
	SessionRow,
	SessionSnapshot,
	SessionPhase,
	UsageTotals,
} from "./agent/types.ts";

// —— 会话流上的一帧 ——

export type ServerMessage =
	/**
	 * 本会话此刻看起来的一切。
	 *
	 * 逻辑流的第一帧，也是唯一一帧这种类型：再次打开的订阅得到新的 baseline 而不是追加，这让恢复
	 * 收敛到「它现在长什么样」，而不是「我错过了什么」。
	 */
	| { type: "baseline"; session: SessionSnapshot }
	| { type: "event"; event: AgentSessionEvent }
	/**
	 * 会话刚写下的一条消息背后的 entry。
	 *
	 * `entry_appended` 只点名 entry，不点名它装的消息，而会话记录需要这对配对，才能在一条从未
	 * 出现在快照里的消息上提供「从这里 fork」。它与事件并排发送、不是取代它，所以忽略这一帧的客户端
	 * 行为与从前完全一样。
	 */
	| { type: "entry"; entryId: string; messageTimestamp?: number }
	/**
	 * 一次状态的完整投影：阶段、计量、队列、**当前完整的待审批名单**，以及账本尾部能否继续。
	 *
	 * 审批随这一帧每次都带全量（空数组也带），因为它是状态而不是事件：窗口整份替换，不需要记住
	 * 上一帧说过什么，服务端也不必为每条观看养一份差量影子。`resumable` 与快照上的同名字段是同一
	 * 个事实（ADR-0070），窗口据它画出「继续」横幅。
	 */
	| {
			type: "status";
			usage: UsageTotals;
			phase: SessionPhase;
			queued: QueuedPrompt[];
			retryAttempt: number;
			pendingApprovals: PendingApproval[];
			resumable: boolean;
	  }
	/**
	 * 某件事在任何请求够不到的地方失败了。
	 *
	 * 主要是没能启动的运行：接受其 prompt 的请求早在失败发生之前就被 202 应答过了，所以这条流是
	 * 剩下唯一能说出这件事的地方。
	 */
	| { type: "error"; message: string };

/**
 * 一条逻辑流在一条连接上的身份：会话 id 本身。
 *
 * 一个会话在一条连接上至多一条逻辑流，所以 id 就是全部地址——没有需要与之保持同步的独立订阅
 * 句柄。`null` 是唯一的保留座位，给属于连接而不属于任何流的载荷。
 */
export type StreamId = string;

/**
 * 归到一条逻辑流（或连接本身）名下的失败。
 *
 * 不是终结帧：流保持打开，客户端下一步做什么取决于这条流是否曾携带 baseline，而不是取决于它为何
 * 失败。
 */
export interface StreamFailure {
	/** 给人读的——如今是一次运行失败时携带的唯一一个字符串。 */
	message: string;
}

/**
 * 乘坐连接级座位（`streamId: null`）的载荷。
 *
 * 它们是单独一个 union 而不是更多 `ServerMessage` 成员，因为每个都不点名会话：心跳关于信道，
 * 一行关于整台机器。客户端先按 `streamId` 路由，所以这里的一切都落在不属于任何栏目的那个存储上。
 */
export type ConnectionItem =
	/** 服务器发出它的频率，客户端据此定自己的读超时。 */
	| { type: "heartbeat"; everyMs: number }
	/** 本进程认识的每一行，每条连接一次。是替换，不是追加。 */
	| { type: "sessions"; sessions: SessionRow[] }
	/**
	 * 一行变了。通常是一份增量——事件自带什么就带什么，客户端逐字段合并；完整行出现在出生、fork
	 * 与存储型改名上，那是服务端唯一读盘的时刻。缺席的字段读作"没动"，所以同一行到达两次或乱序
	 * 到达，得到的都是同一张表——幂等性与整行版本相同，只是字的数量更少。
	 */
	| { type: "session_row"; session: SessionRow }
	/**
	 * 一行消失了：它背后的会话被删除。id 就是全部载荷，因为丢弃是客户端对它唯一能做的事——已经
	 * 没有状态可供描述了。
	 */
	| { type: "session_gone"; sessionId: string };

/**
 * 一条逻辑流的帧：它的内容、它的结束，或归到它名下的失败。
 *
 * 同一层的三种形状，靠字段名区分而不是靠判别字段——`item` 自带 `type`，外层再放一个 `type` 会把
 * 同一件事说两遍，并让「外层与内层不一致」成为可表示的状态。
 *
 * `item` 只装 {@link ServerMessage}：连接级载荷不属于任何会话，让其中之一骑在某栏的 `streamId`
 * 上，会让「这是给哪个会话的」出现两种答案。
 */
export type StreamFrame =
	| { item: ServerMessage }
	| { end: true }
	| { error: StreamFailure };

/**
 * 连接自己的帧：不属于任何会话的载荷，或连接的失败。
 *
 * 与 {@link StreamFrame} 分开成类型，而不是在它上面放宽 `item`，因为两者走在不同的键上、客户端的
 * 路由也不同：一个进栏目，另一个进所有栏目背后的那个存储。
 */
export type ConnectionFrame =
	| { item: ConnectionItem }
	| { error: StreamFailure };

/**
 * 一条 WebSocket 消息：帧外面的一层信封，靠哪个键携带 id 来区分。
 *
 * 帧属于某条逻辑流时 `streamId` 是会话 id，属于连接时是 `null`，这对类型让「连接级载荷出现在会话
 * 的流上」与反过来都不可表示，而不只是不被鼓励。
 *
 * 信封有意留在 {@link ServerMessage} 之外而不是成为其每个成员内部的字段：好几个调用方构造协议
 * 消息时背后根本没有流（一次 REST 读、一次 fork），把 id 内联进去会逼它们凭空编一个。
 */
export type ServerFrame =
	| ({ streamId: StreamId } & StreamFrame)
	| ({ streamId: null } & ConnectionFrame);

/**
 * 一次批量审批应答里的一项。
 *
 * 请求体与窗口的发送侧共用这一个形状：一个 `toolCallId` 加它的裁决。`reason` 只在 deny 时有意义，
 * 省略时由恢复遍用「用户拒绝了它」的那句话补齐。
 */
export interface ApprovalAnswer {
	toolCallId: string;
	approved: boolean;
	reason?: string;
}

/**
 * 客户端可以发送什么。两个动作，没有信封——帧就是协议。
 *
 * 命令留在 REST。`open` / `cancel` 是订阅的两个词，各自回答"这条连接订了什么"与"不再订"——
 * 曾经的 `wait` / `unwait`（send 引用的服务端信号）已由 [ADR-0022](../../../docs/adr/0022-drop-send-reference.md)
 * 撤销：单用户产品里，删除守卫三道（holds / isRunning / hasPendingApprovals）就够，send 引用防的
 * 那个断网窗口本就不受保护。带着未知 `type` 到达的帧被丢弃并记录日志，而不是关掉连接：两个动作
 * 没有一个能被滥用成什么，而把一个走错门的帧变成一页死掉的白屏，代价高于一行日志。
 */
export type ClientFrame =
	| { type: "open"; sessionId: string; window?: unknown }
	| { type: "cancel"; sessionId: string };
