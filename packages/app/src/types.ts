// 组合根 @my-agent/app 的自有类型（自 start.ts 搬出）：start(options) 的选项与启动后的句柄。
// start 实现与 clientDirectory 常量留在 start.ts；类型声明集中在这一份文件，src/index.ts 从
// 这里转发。
import type { Agent, ChatTransport, ModelPort } from "@my-agent/domain";
import type { HttpServerHandle, MuxServer, WireOptions } from "@my-agent/trigger";

export interface StartOptions {
	/** agent 可以触碰的目录。 */
	workDirAbsPath: string;
	/** 绑定地址。默认 `127.0.0.1`：这个服务器只服务自己的机器。 */
	host?: string;
	/**
	 * 绑定端口。默认 8080；`0` 向操作系统要一个空闲端口，桌面 shell 要的就是这个，两个应用永远不为一个固定数字争执。
	 */
	port?: number;
	sessionId?: string;
	/**
	 * 会话文件对、home JSON 文件族（`sessions.json` / `tools.json` / `models.json`）与默认模型
	 * 所在的 agent home。缺省走 {@link AGENT_HOME} 的解析（`MY_AGENT_HOME ?? ~/.my-agent`，
	 * 分层重构 §5.1）。
	 *
	 * homes 是**路径**不是端口——本组合根是唯一把 home 翻译成 infra 实现的地方：会话文件对指
	 * `<settingsHome>/sessions`，home JSON 文件族服务三个设置文件。提供这个透传的原因：驱动写
	 * 设置命令的 smoke 与隔离运行的 dev 脚本不得触碰机器自己的文件——一个 home 指全隔离。
	 */
	settingsHome?: string;
	/**
	 * 本服务器打开的每个会话所对话的 transport。
	 *
	 * 真实进程里省略，意味着 Anthropic Messages。smoke 传入脚本化的 transport，让一次运行可以被驱动——最关键的是停在一个审批上——而完全不需要 provider key。这个透传正是该选项存在的全部理由：shutdown smoke 需要真实的 boot 路径，包括真实的编排层，直面它的最坏情况。
	 */
	chatTransport?: ChatTransport;
	/**
	 * 子包调模型的端口（spec：模型端口，Implementation Decision 3）：编排层持有它，需要模型调用的
	 * 子包功能经它收取。缺席时由 `createSessionAgent` 按缺省推导造出
	 * （`modelPortOf(chatTransport ?? anthropicMessages)`），与传输层的缺省同一性质。
	 */
	modelPort?: ModelPort;
	/**
	 * wire 自己的定时器与五个预算，可覆盖以便 smoke 用毫秒驱动它们；mux 只是把这个对象透传给
	 * 每条连接自己的 wire。
	 *
	 * 用透传而不是逐字段的枚举：连接层拥有这些值的含义，在这里复述等于多一个要保持诚实的地方。生产中没有任何东西设置它。
	 */
	mux?: WireOptions;
	/** 用 Vite 服务 client 而不是构建产物，用于热更新。 */
	vite?: boolean;
}

export interface BootedServer {
	/** client 和 API 可达的地址，端口是实际绑定的那个。 */
	url: string;
	port: number;
	workDirAbsPath: string;
	/**
	 * 连接未指名时落到的会话（`--session` 或环境变量）；`null` 表示停在欢迎态。
	 *
	 * 客户端向服务器要这个答案，而不是从存储里猜（ADR-0027 族）；服务器不记"最后创建的会话"。
	 */
	sessionId: string | null;
	/** 本进程唯一的编排层：命令、快照、订阅与行都在它身上，REST 与 mux 面对的是同一个它（ADR-0047）。 */
	agent: Agent;
	/** 常驻连接层：每个升级的 socket 一个。 */
	muxServer: MuxServer;
	httpServerHandle: HttpServerHandle;
	/** 先关连接，再关会话，最后关监听器。 */
	close(): Promise<void>;
}
