// 传输面 @my-agent/trigger 的公开面（分层重构步 3 自 server/src 迁入，spec §7 步 3）：REST 路由
// 与控制器、mux/帧、静态文件。本包直接对着 domain 说话
// （ADR-0046：会话应用层退场，域词汇与 wire 信封都从 `@my-agent/domain` 到手）；组合根
// @my-agent/app 从这里取组装服务器所需的全部零件。
// 类型声明住 ./types.ts，这里转发；类与函数留在各自的实现文件。
export { createServer } from "./http.ts";
export { Router, route, stringParam } from "./http/routing.ts";
export { createMuxConnection, createMuxServer, muxUpgrade, MuxServer } from "./mux.ts";
export { MuxController } from "./controllers/mux.ts";
export {
	CLOSE_GOING_AWAY,
	REASON_SHUTTING_DOWN,
	WebSocketConnection,
	resolveMuxOptions,
} from "./http/websocket.ts";
export { workDirAbsPathForCreate, workDirAbsPathOrThrow } from "./paths.ts";
export { createRoutes } from "./controllers/routes.ts";
export {
	SessionController,
	SystemController,
	sessionListeners,
} from "./controllers/sessions.ts";
export type {
	ApiRoute,
	Controllers,
	HttpOptions,
	HttpServerHandle,
	MuxConnection,
	MuxOptions,
	MuxWatcher,
	ResolvedMuxOptions,
	SessionListener,
	SocketLike,
	WebSocketHandlers,
} from "./types.ts";
