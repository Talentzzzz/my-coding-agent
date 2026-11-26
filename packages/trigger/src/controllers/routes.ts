import { sendJson } from "../http/static.ts";
import { readObjectBody } from "../http/errors.ts";
import { route, stringParam } from "../http/routing.ts";
// 路由表形状与 controller 对 transport 的报告词汇住 ../types.ts：接口集中一份，包内消费者与
// 公开面从那里取；本文件留 createRoutes。
import type { ApiRoute, Controllers } from "../types.ts";
import type { SessionController, SystemController } from "./sessions.ts";

export function createRoutes(controllers: Controllers): ApiRoute[] {
	const apiRouteList: ApiRoute[] = [
		route({
			method: "GET",
			path: "/api/health",
			params: {},
			handle: (_params, _request, response) => sendJson(response, 200, controllers.systemController.health()),
		}),
		route({
			method: "GET",
			path: "/api/models",
			params: {},
			handle: (_params, _request, response) => sendJson(response, 200, controllers.systemController.getModelOptionList()),
		}),
		route({
			method: "GET",
			path: "/api/tools",
			params: {},
			handle: (_params, _request, response) => sendJson(response, 200, { tools: controllers.systemController.getToolNameList() }),
		}),
		route({
			method: "PUT",
			path: "/api/models",
			params: {},
			handle: async (_params, request, response) =>
				sendJson(response, 200, controllers.systemController.updateModels(await readObjectBody(request))),
		}),
		route({
			method: "GET",
			path: "/api/settings",
			params: {},
			handle: (_params, _request, response) => sendJson(response, 200, controllers.systemController.getGlobalSettings()),
		}),
		route({
			method: "PATCH",
			path: "/api/settings",
			params: {},
			handle: async (_params, request, response) =>
				sendJson(response, 200, controllers.systemController.updateSettings(await readObjectBody(request))),
		}),
		route({
			method: "GET",
			path: "/api/directories",
			params: {},
			handle: async (_params, _request, response) => sendJson(response, 200, await controllers.systemController.getSessionGroupList()),
		}),
		route({
			method: "GET",
			path: "/api/sessions",
			params: {},
			handle: async (_params, _request, response) => sendJson(response, 200, await controllers.systemController.getSessionRowListByDirectory()),
		}),
		route({
			method: "POST",
			// 出生证明（ADR-0021）：body 必填 `text` —— 会话与它的第一条消息在同一个请求里原子出生，
			// 服务端在第一条消息之前完全无状态。`workDirAbsPath` / `mode` / `model` / `thinkingLevel`
			// 是随这条消息出发的选择；响应 201，id 由服务端铸。
			path: "/api/sessions",
			params: {},
			handle: async (_params, request, response) =>
				sendJson(response, 201, await controllers.sessionController.birth(await readObjectBody(request))),
		}),
		route({
			method: "GET",
			path: "/api/sessions/:id",
			params: { id: stringParam },
			handle: async (params, _request, response) => sendJson(response, 200, await controllers.sessionController.read(params.id)),
		}),
		route({
			// 历史的一页，往上游翻（用户滚动到顶时）：游标与页大小住 query——过滤器，不是路由。
			method: "GET",
			path: "/api/sessions/:id/history",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 200, await controllers.sessionController.history(params.id, request)),
		}),
		route({
			method: "POST",
			path: "/api/sessions/:id/messages",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 202, await controllers.sessionController.prompt(params.id, await readObjectBody(request))),
		}),
		route({
			method: "POST",
			path: "/api/sessions/:id/abort",
			params: { id: stringParam },
			handle: async (params, _request, response) =>
				sendJson(response, 200, await controllers.sessionController.abort(params.id)),
		}),
		route({
			method: "PATCH",
			path: "/api/sessions/:id",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 200, await controllers.sessionController.updateConfig(params.id, await readObjectBody(request))),
		}),
		route({
			method: "POST",
			// 一批答案一起走一个请求：一次模型响应留下的三个悬空调用必须由同一次恢复遍关闭。
			// 会话没有在等的一个 toolCallId 是 409 而不是静默的 no-op——controller 在答案表启动之前就拒绝了。
			path: "/api/sessions/:id/approvals",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 200, await controllers.sessionController.approve(params.id, await readObjectBody(request))),
		}),
		route({
			method: "POST",
			path: "/api/sessions/:id/forks",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 201, await controllers.sessionController.fork(params.id, await readObjectBody(request))),
		}),
		route({
			// 201 而不是 200：改名会重写快照——被接受的请求在会话文件里留下了一个新值可以指认，这正是这个 status 所说的。
			method: "POST",
			path: "/api/sessions/:id/title",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 201, await controllers.sessionController.rename(params.id, await readObjectBody(request))),
		}),
		route({
			// 202 而不是 200：删除改否决式（ADR-0023）后不再被「有人在用」拒绝——存在性校验同步通过
			// 即应答，真正的删除（中止运行、等收尾、闸内 rm）分离在后台跑完。此后这个 id 永远是 404，
			// 第二次删除也是。
			method: "DELETE",
			path: "/api/sessions/:id",
			params: { id: stringParam },
			handle: async (params, _request, response) => sendJson(response, 202, await controllers.sessionController.remove(params.id)),
		}),
		route({
			method: "POST",
			path: "/api/sessions/:id/branch",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 200, await controllers.sessionController.branch(params.id, await readObjectBody(request))),
		}),
	];
	return apiRouteList;
}
