// @my-agent/trigger 的自有类型（自 wire / mux / frames / http / routing / websocket / controllers
// 搬出）：传输面的选项、连接缝与路由词汇。各实现文件保留自己的类与函数，类型声明集中在这一份
// 文件，包内消费者与 src/index.ts 从这里取。
import type { Server, IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Agent, PendingApproval, ServerFrame } from "@my-agent/domain";
import type { Router } from "./http/routing.ts";
import type { SessionController, SystemController } from "./controllers/sessions.ts";

// —— wire（自 wire.ts 搬出） ——

/**
 * 本层写入的对象，让队列可以在没有 socket 的情况下测试。
 *
 * 四个成员，恰好是策略需要的四个：socket 还收不收、如何问它一个协议层的问题、如何礼貌地关闭、以及停止应答时如何丢弃。再多一点就是这条缝伪装不了的 socket 了——这正是这条缝存在的意义。
 */
export interface FrameSink {
	/**
	 * 写一帧。
	 *
	 * 返回 socket 自己的 `write()` 返回的值。`false` 意味着这条连接不再能被直接写入，它是整个停滞策略赖以成立的唯一信号。
	 */
	send(frame: ServerFrame): boolean;
	/** 向 peer 问一个它必须应答的协议层问题。 */
	ping(): void;
	/** 礼貌地关闭，带上 peer 将看到的 code 和 reason。 */
	close(code: number, reason: string): void;
	/** 不等 peer，直接丢弃连接。 */
	terminate(): void;
	/** 这个 sink 是否已结束，无论由谁结束。 */
	readonly isClosed: boolean;
}

/**
 * 本层的定时器和预算如何度量。
 *
 * 之所以是选项，只是为了让 smoke 用毫秒驱动它们；生产中没有任何东西设置它。测试够不到的定时器
 * 就是测试检查不了的定时器，而用 sleep 去够会让测试套件又慢又飘。
 */
export interface WireOptions {
	/** 见 {@link PING_INTERVAL_MS}。 */
	pingIntervalMs?: number;
	/** 见 {@link MAX_MISSED_PONGS}。 */
	maxMissedPongs?: number;
	/** 见 {@link HEARTBEAT_INTERVAL_MS}。 */
	heartbeatIntervalMs?: number;
	/** 见 {@link STALL_BUDGET_BYTES}。 */
	stallBudgetBytes?: number;
	/** 见 {@link STALL_DEADLINE_MS}。 */
	stallDeadlineMs?: number;
	/** 关于停滞连接的那一行日志的去处。默认是 console。 */
	log?: (line: string) => void;
}

/** 所有选项解析完毕后的形态，连接和服务器实际接收的就是它。 */
export type ResolvedWireOptions = Required<WireOptions>;

// —— 会话面（hub 退场后只剩两个默认值，ADR-0046/0047） ——

/**
 * REST 与 mux 共同面对的会话面。
 *
 * 不是门面：`agent` 就是编排层本身，订阅、行与命令都直接拼它（hub 的能力在 ADR-0047 并入了
 * `Agent`）；剩下的两个标量是服务器自己的默认值——新会话落点与 `--session` 钉住的会话——编排层
 * 不拥有它们。
 */
export interface SessionDeps {
	readonly agent: Agent;
	/** 服务器自己的 root：新会话的默认落点、健康检查与列表端点的范围。 */
	readonly workDirAbsPath: string;
	/** 连接未指名时落到的会话；`undefined` 表示停在欢迎态。 */
	readonly sessionId?: string;
}

// —— mux（自 mux.ts 搬出） ——

/**
 * mux 作为连接级 controller 注入的服务。
 *
 * 与 REST 侧同形：`Router` 把请求交给 controller，controller 调 `agent`；这里 `MuxServer` 把一条
 * socket 交给 `MuxConnection`，它读、订阅的是同一个 `agent`（ADR-0025、ADR-0047）。依赖方向因此是
 * `mux → agent`，没有回边。
 */
export interface MuxDeps {
	readonly agent: Agent;
}

/** mux 的选项就是 wire 的选项，逐字透传：定时器与预算的含义归 wire。 */
export type MuxOptions = WireOptions;

// —— frames（自 frames.ts 搬出） ——

/** 两个待审批集合之间，对一个观看而言真正动了的那些。 */
export interface ApprovalDiff {
	/** 新出现的：要上报为 `approval_request`。 */
	appearing: PendingApproval[];
	/** 消失的：要上报为 `approval_settled`。 */
	disappearing: string[];
}

// —— http（自 http.ts 搬出） ——

export interface HttpOptions {
	/** API 的路由表。没有路由认领的请求落到 client 上。 */
	router: Router;
	clientDir: string;
	/** 以 middleware 模式使用 Vite，让 client 在服务器不重启的情况下热更新。 */
	useVite?: boolean;
	/**
	 * 接管请求切换协议的连接。
	 *
	 * 一旦这个监听器存在，Node 已经把 socket 交出来且不会再碰它，所以 handler 完全拥有 socket：必须要么收下、要么销毁。"拒绝"不是它能做的事——一个无人认领的 upgrade 会永远开着，`close()` 也随之永远不会回调。
	 *
	 * 保留布尔值是为了让调用者可以对自己认识但拒绝的路径报告"已处理"，这与收下的结果相同。
	 */
	onUpgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean;
}

export interface HttpServerHandle {
	server: Server;
	/**
	 * 所有从 HTTP 升级走的 socket，shutdown 时用它结束它们。
	 *
	 * 由这里持有而不是 mux，因为这里是唯一知道 socket 不再是一个响应的地方：连接一旦升级就完全不在 `server` 的账上，否则 `close()` 会在它还开着的时候返回。
	 */
	readonly upgradeSockets: ReadonlySet<Duplex>;
	close(): Promise<void>;
}

// —— http/routing（自 http/routing.ts 搬出） ——

/**
 * 本服务器路由的 HTTP 动词。这个集合刻意是封闭的：transport 是 REST，方法永远是一个查找键，而不是一条隧道。
 */
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * `:name` 片段如何被读取。parser 返回值，或返回 `undefined` 表示"这不是那个资源"——router 会把它变成 404 而不是 400：`/api/sessions/foo` 不是格式错误的请求，而是对不存在事物的请求。
 */
export type ParamParser<T = string> = (raw: string) => T | undefined;

/**
 * 服务一条路由的东西。
 *
 * 刻意声明为带调用签名的 interface：这个位置的参数按 bivariant 检查，这让一个 params 为 `{ id: string }` 的路由能放进 params 为 `Record<string, unknown>` 的路由表。函数类型别名是严格检查的，会拒绝它。没有其他地方依赖这个放宽，而真正重要的类型——handler 内 `params.id` 是 `string`——在路由声明处检查。
 */
export interface RouteHandler<P> {
	(params: P, request: IncomingMessage, response: ServerResponse): Promise<void> | void;
}

export interface RouteEntry<P extends Record<string, unknown>> {
	method: Method;
	path: string;
	params: { [K in keyof P]: ParamParser<P[K]> };
	handle: RouteHandler<P>;
}

/**
 * 路由表持有的一条路由。
 *
 * 这是本仓库唯一的 `any`，是明知故犯地打破惯例。路由表是异构的——一条路由的 params 是 `{ id: string }`，另一条是 `{ id: string, toolCallId: string }`——所以没有任何单一的具体实例化能同时接受它们：`Record<string, unknown>` 不行，因为要求 `id` 的 handler 不能接受可能没有 `id` 的 record；`Record<string, never>` 也不行，那样任何调用者都无法传任何 params；TypeScript 也没有"某个 `P`，在路由声明处检查"的存在类型。试过把 cast 藏在 helper 里，同样的原因编译不过。
 *
 * 代价是有界且刻意的：`Router` 只读 entry 的 `method`、`path`、`params` 和 `handle`，这些在运行时由 parser 验证。它保住的仍是重要的类型——`route({ params: { id: stringParam } })` 让 `params.id` 在该 entry 自己的 handler 内是 `string`，检查发生在真正会犯错的地方。
 */
export type ApiRoute = RouteEntry<any>;

// —— http/websocket（自 http/websocket.ts 搬出） ——

/**
 * 连接向其所有者报告的事情。
 *
 * 三个回调，因为连接层恰好有三件事要说：一个客户端 frame 到达、连接结束、以及——单独一回事——连接*不可用*。最后一件就是停滞的 peer 从这里看起来的样子；把它并入"结束"会把存活性问题当成一次普通断连报告出去。
 */
export interface WebSocketHandlers {
	/** 一条完整的文本消息，已去掩码、已拼装。 */
	onMessage(text: string): void;
	/** 连接因任何原因结束。恰好触发一次。 */
	onClose(): void;
	/** peer 违反了协议；连接因此被关闭。 */
	onProtocolError(reason: string): void;
	/**
	 * 收到一个 Pong，说明 peer 还在。
	 *
	 * 它有自己的回调，而不是让所有者轮询，因为替代方案——问连接是否已被应答——无法区分"刚刚应答"和"很久以前应答"，而一个分不清这两者的存活检查最终会杀掉健康的 peer。
	 */
	onPong(): void;
}

// —— controllers（自 controllers/routes.ts 与 controllers/sessions.ts 搬出） ——

/**
 * 以表的形式呈现的 API。
 *
 * 这相当于 Spring controller 上的注解，集中在一个文件里，读一次就能回答"这个服务器暴露了什么"。每个 entry 指名一个 controller 上的方法；这里没有任何东西自己做工作。
 *
 * **mux 的上行 frame 不在这里，而且这不是遗漏。** 它们不走 URL：`open` 和 `cancel` 作为 WebSocket 消息到达那条常驻连接上，router 永远见不到它们。所以这张表就是完整的 REST surface——每个 entry 都是一个用 `curl` 就能发出的请求——而它之上的 frame 是窗口表达想看什么的方式。两者的分界不是任意的：一个拥有自己的资源、有持久后果、且 URL 能复现它的动作是命令，属于这里；只改变"这条连接收到什么"的动作属于 mux。
 *
 * 动词承载语义而不只是约定：
 *
 * - `GET` 读取，从不改变会话。
 * - `POST /api/sessions` 出生一个会话（body 必填第一条消息）；子资源上的 `POST` 是一个生效即返回的命令。命令用 `POST` 而不是 `PATCH`，因为它们不是编辑：同一 prompt 发两次就是两个 prompt，而 `abort` 发两次仍然是一次停止。`POST /api/sessions/:id/title` 同形——一次被接受的改名，一份快照被重写。
 * - `PATCH` 改配置的一部分：模式指针、会话的审批增量、队列模式。
 * - `PUT` 整体替换一张表：模型清单（`/api/models`）。会话不再有 PUT——工具配置只经模式指针变更
 *   （ADR-0018）。
 * - `DELETE` 永久移除资源。它只存在一次，在会话本身上，因为会话是这里唯一一个"移除本身是目的"而不是"对别的东西产生影响"的对象。
 */
export interface Controllers {
	systemController: SystemController;
	sessionController: SessionController;
}

/**
 * controller 向 transport 报告的事项，因为流归 transport 所有。
 *
 * 这是"请求与流分离"的结果：一次运行的失败已经没有响应可以上报，所以它指名自己所属的会话，在会话自己的流上说出。
 */
export interface SessionListener {
	onRunFailure?(sessionId: string, message: string): void;
	/**
	 * 一个会话出生或 fork 落地：重读它，让侧栏的行在会话存在的那一拍出现。
	 */
	onCreated?(sessionId: string): void;
	/**
	 * 一次存储型改名落地，行的 title 在文件被再读一次之前是过期的。重读该行，普通的 `session_row` 帧把新名字带给每个窗口——与其他任何行变更同一条路，客户端不必为侧栏学第二种消息形状。
	 */
	onRenamed?(sessionId: string): void;
	/** 一个会话被删除。丢掉它的行，transport 告知其客户端。 */
	onRemoved?(sessionId: string): void;
}
