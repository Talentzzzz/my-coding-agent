import { createSessionAgent } from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";
import { createModelPort } from "@my-agent/infra/llm";
import {
	createServer,
	createRoutes,
	createMuxServer,
	muxUpgrade,
	MuxController,
	sessionListeners,
	Router,
	SessionController,
	SystemController,
} from "@my-agent/trigger";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { AGENT_HOME } from "./agent-home.ts";
// start 的选项与句柄形状住 ./types.ts：接口集中一份，公开面从这里转发。
import type { BootedServer, StartOptions } from "./types.ts";

/**
 * `vite` 模式下的 client 源码目录，其余情况是构建产物。两者都解析到 packages/web 内，所以本模块必须留在包根的下一级目录，这些路径才能继续指向它。
 */
const WEB_DIR = fileURLToPath(new URL("../../web", import.meta.url));
const CLIENT_DIR = fileURLToPath(new URL("../../web/dist", import.meta.url));

/**
 * 在一个监听器上启动 API 和 client。
 *
 * 整个服务器就是这一次调用，因为嵌入它的宿主——dev 薄脚本（`scripts/serve.ts`）、smoke 脚本、桌面 shell——不应该被迫重建 wiring 描述的对象图。组合根只提供这个程序化入口，自身不拥有任何 CLI。
 */
export async function start(startOptions: StartOptions): Promise<BootedServer> {
	const cwd = startOptions.cwd;
	const host = startOptions.host ?? "127.0.0.1";
	const port = startOptions.port ?? 8080;

	if (!Number.isInteger(port) || port < 0 || port > 65_535) {
		throw new Error(`Invalid port: ${port}`);
	}

	// home → infra 实现的翻译（分层重构 §5.1 的翻译表）：app 是唯一把 home 路径变成存储实现的地方。
	// settingsHome 派生会话 store（`<settingsHome>/sessions`）与 home JSON 文件族所在的 agent home
	// ——同一份 home 服务 sessions.json、tools.json 与 models.json。五个存储域装进一只
	// AgentFileStore（ADR-0036、ADR-0042）：会话文件对、home JSON 文件族、tool-results 归档、
	// 项目指示收集与技能收集。
	const settingsHome = startOptions.settingsHome ?? AGENT_HOME;
	const agentRepository = new AgentFileStore({
		home: settingsHome,
		storeDir: join(settingsHome, "sessions"),
	});

	// 一个进程一个编排层：订阅表、baseline 交付、行折算与命令面都在它身上（ADR-0047），组合根只
	// 负责把端口翻成实现、把模型端口递进去。缺省 `createModelPort()` 是组合根自己的选择（票 02 起
	// 从 @my-agent/infra 来），与 domain 级缺省不同性质——smoke 递假端口时透传。
	const agent = createSessionAgent({
		agentRepository,
		modelPort: startOptions.modelPort ?? createModelPort(),
	});

	// REST 面的 controller 由这里造、进路由表；ws 面同形：`MuxController` 每进程一份、构造只收
	// `agent`，每次调用收「这条连接」与「帧里的参数」（ADR-0061）。顺序之所以重要，仅仅因为每条连接
	// 的第一帧就是 overview，所以编排层必须能在任何窗口开口之前回答"有哪些会话"——那正是行读取的现算来源。
	const muxController = new MuxController(agent);
	// 握手没带 `?cwd=` 的连接收服务器自己的目录：与 REST 端点缺席时同一个默认值。
	const muxServer = createMuxServer(muxController, startOptions.mux ?? {}, cwd);
	// 两个 REST controller 与 mux 面对同一件东西：编排层本身；`cwd` 是服务器自己的默认值，
	// 编排层不拥有它——平铺着递过去，没有一只聚合袋。
	// listener 只接给会话 controller：那四个回调说的都是"某个会话身上发生了什么"，而会改动行的命令
	// 全在它身上（system controller 只读）。
	const listeners = sessionListeners(agent);
	const router = new Router(
		createRoutes({
			systemController: new SystemController(agent, cwd),
			// run 失败是关于一次运行的事实，而不是关于某个仍开着的请求，且是 transport 的分内事：见 {@link sessionListeners}，那是它唯一的家，smoke 借此可以经由与本服务器相同的函数接线。
			sessionController: new SessionController(agent, cwd, listeners),
		}),
	);

	const httpServerHandle = await createServer({
		router,
		clientDir: startOptions.vite === true ? WEB_DIR : CLIENT_DIR,
		useVite: startOptions.vite ?? false,
		onUpgrade: muxUpgrade(muxServer),
	});

	await new Promise<void>((resolveListen) => httpServerHandle.server.listen(port, host, resolveListen));
	const bound = (httpServerHandle.server.address() as AddressInfo | null)?.port ?? port;

	return {
		url: `http://${host}:${bound}`,
		port: bound,
		cwd,
		agent,
		muxServer,
		httpServerHandle,
		close: async () => {
			// 先关连接，且在会话之前：窗口的订阅在它们正在观看的会话还在时被释放，不需要从活着的 feed 底下拆东西。`closeAll` 先停运行，再让订阅者告别、清表。
			muxServer.close();
			// 升级的 socket 由监听器自己的 close 销毁，那是唯一能碰到它们的地方；mux 只是停止需要它们。
			await agent.closeAll();
			await httpServerHandle.close();
		},
	};
}

/** 构建产出的 client 所在的位置，供想上报它的调用者使用。 */
export const clientDirectory = CLIENT_DIR;
