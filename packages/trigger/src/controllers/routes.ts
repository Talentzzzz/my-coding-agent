import { sendJson } from "../http/static.ts";
import { readObjectBody } from "../http/errors.ts";
import { boundedQueryInteger, optionalQueryString, queryOf, requiredQueryString } from "../http/query.ts";
import { route, stringParam } from "../http/routing.ts";
// 路由表形状与 controller 对 transport 的报告词汇住 ../types.ts：接口集中一份，包内消费者与
// 公开面从那里取；本文件留 createRoutes。
import type { ApiRoute, Controllers } from "../types.ts";
import {
	approvalAnswersRequest,
	birthRequest,
	branchRequest,
	configPatchRequest,
	forkRequest,
	modelInputsRequest,
	promptRequest,
	sessionIdsRequest,
	settingsPatchRequest,
	titleRequest,
	workspacePathRequest,
	workspaceTitleRequest,
} from "./requests.ts";
import type { SessionController, SystemController } from "./sessions.ts";

/** 历史翻页的缺省条数：客户端不指名 `limit` 时的一页。 */
const HISTORY_PAGE_DEFAULT_LIMIT = 50;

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
			// 与 PUT 同一个信封：客户端读 `models`，两个动词对同一份目录各说一种形状只会让读它的
			// 那一侧在两处各写一次拆包。
			handle: (_params, _request, response) =>
				sendJson(response, 200, { models: controllers.systemController.getModelOptionList() }),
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
				sendJson(response, 200, controllers.systemController.updateModels(modelInputsRequest(await readObjectBody(request)))),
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
				sendJson(response, 200, controllers.systemController.updateSettings(settingsPatchRequest(await readObjectBody(request)))),
		}),
		route({
			// `cwd` 是过滤器不是路由：客户端说它正在看哪个项目，服务端只答那一份。缺席落回服务器目录。
			method: "GET",
			path: "/api/directories",
			params: {},
			handle: async (_params, request, response) =>
				sendJson(
					response,
					200,
					await controllers.systemController.getSessionGroupList(optionalQueryString(queryOf(request), "cwd")),
				),
		}),
		route({
			// 与 `/api/directories` 同一个 `cwd` 契约：同一台服务器上两个列表读取不再各说各的目录。
			method: "GET",
			path: "/api/sessions",
			params: {},
			handle: async (_params, request, response) =>
				sendJson(
					response,
					200,
					await controllers.systemController.getSessionRowListByDirectory(optionalQueryString(queryOf(request), "cwd")),
				),
		}),
		route({
			// 工作区看到的是整台机器，不是当前项目：`/mux?scope=all` 的全局订阅与之配套。
			method: "GET",
			path: "/api/workspaces",
			params: {},
			handle: async (_params, _request, response) => sendJson(response, 200, await controllers.systemController.getWorkspaceRegistry()),
		}),
		route({
			method: "GET",
			path: "/api/archive",
			params: {},
			handle: async (_params, _request, response) => sendJson(response, 200, await controllers.systemController.getArchivedWorkspaceRegistry()),
		}),
		route({
			// 添加目录：登记一个已经存在的目录，不铸会话、不碰磁盘。
			method: "POST",
			path: "/api/workspaces",
			params: {},
			handle: async (_params, request, response) =>
				sendJson(response, 201, await controllers.systemController.registerWorkspace(workspacePathRequest(await readObjectBody(request)))),
		}),
		route({
			method: "PATCH",
			path: "/api/workspaces/:id",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 200, controllers.systemController.renameWorkspace(params.id, workspaceTitleRequest(await readObjectBody(request)))),
		}),
		route({
			// 按登记里的 id 批量要行：登记是权威，行是现算；不在盘上的 id 安静跳过。
			method: "POST",
			path: "/api/sessions/lookup",
			params: {},
			handle: async (_params, request, response) =>
				sendJson(response, 200, await controllers.systemController.lookupSessions(sessionIdsRequest(await readObjectBody(request)))),
		}),
		route({
			method: "POST",
			// 出生证明（ADR-0021）：body 必填 `text` —— 会话与它的第一条消息在同一个请求里原子出生，
			// 服务端在第一条消息之前完全无状态。`cwd` / `mode` / `model` / `thinkingLevel`
			// 是随这条消息出发的选择；响应 201，id 由服务端铸。
			path: "/api/sessions",
			params: {},
			handle: async (_params, request, response) =>
				sendJson(response, 201, await controllers.sessionController.birth(birthRequest(await readObjectBody(request)))),
		}),
		route({
			// 历史的一页，往上游翻（用户滚动到顶时）：游标与页大小住 query——过滤器，不是路由。
			// query 在这里读成值再交给 controller：解析与 400 都止步于路由表，controller 只收值。
			method: "GET",
			path: "/api/sessions/:id/history",
			params: { id: stringParam },
			handle: (params, request, response) => {
				const query = queryOf(request);
				const before = requiredQueryString(
					query,
					"before",
					"`before` is required: the oldest entry id of the page you already have",
				);
				const limit = boundedQueryInteger(query, "limit", {
					fallback: HISTORY_PAGE_DEFAULT_LIMIT,
					min: 1,
					max: 500,
					message: "`limit` must be an integer between 1 and 500",
				});
				sendJson(response, 200, controllers.sessionController.getSessionHistory(params.id, before, limit));
			},
		}),
		route({
			// 分支图按需索取（ADR-0113）：它要整份日志，所以不随打开会话的快照下发——只有点开分支页的
			// 客户端才付这一遍读。未知会话 404，与 history 同一条路径。
			method: "GET",
			path: "/api/sessions/:id/branch-graph",
			params: { id: stringParam },
			handle: (params, _request, response) =>
				sendJson(response, 200, { branchGraph: controllers.sessionController.getBranchGraph(params.id) }),
		}),
		route({
			method: "POST",
			path: "/api/sessions/:id/messages",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 202, await controllers.sessionController.prompt(params.id, promptRequest(await readObjectBody(request)))),
		}),
		route({
			method: "POST",
			path: "/api/sessions/:id/abort",
			params: { id: stringParam },
			handle: async (params, _request, response) =>
				sendJson(response, 200, await controllers.sessionController.abort(params.id)),
		}),
		route({
			// 「继续」是一个正式运行入口（ADR-0070）：202 与 prompt 相同——接受的是运行已起步，不等待
			// 它结束。未知会话 404；没有可继续的尾巴、运行在飞、或停在审批闸门上都是 409。
			method: "POST",
			path: "/api/sessions/:id/resume",
			params: { id: stringParam },
			handle: async (params, _request, response) =>
				sendJson(response, 202, await controllers.sessionController.resume(params.id)),
		}),
		route({
			method: "PATCH",
			path: "/api/sessions/:id",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 200, await controllers.sessionController.updateConfig(params.id, configPatchRequest(await readObjectBody(request)))),
		}),
		route({
			method: "POST",
			// 一批答案一起走一个请求：一次模型响应留下的三个悬空调用必须由同一次恢复遍关闭。
			// 会话没有在等的一个 toolCallId 是 409 而不是静默的 no-op——controller 在答案表启动之前就拒绝了。
			path: "/api/sessions/:id/approvals",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 200, await controllers.sessionController.approve(params.id, approvalAnswersRequest(await readObjectBody(request)))),
		}),
		route({
			method: "POST",
			path: "/api/sessions/:id/forks",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 201, await controllers.sessionController.fork(params.id, forkRequest(await readObjectBody(request)))),
		}),
		route({
			// 201 而不是 200：改名会重写快照——被接受的请求在会话文件里留下了一个新值可以指认，这正是这个 status 所说的。
			method: "POST",
			path: "/api/sessions/:id/title",
			params: { id: stringParam },
			handle: async (params, request, response) =>
				sendJson(response, 201, await controllers.sessionController.rename(params.id, titleRequest(await readObjectBody(request)))),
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
			handle: async (params, request, response) => {
				const { entryId, descend } = branchRequest(await readObjectBody(request));
				sendJson(response, 200, await controllers.sessionController.branch(params.id, entryId, descend));
			},
		}),
		route({
			// 归档只挪列表：会话文件不动，所以正在观看的流不受影响，也没有 202 的分离删除。
			method: "POST",
			path: "/api/sessions/:id/archive",
			params: { id: stringParam },
			handle: (params, _request, response) => sendJson(response, 200, controllers.systemController.archiveSession(params.id)),
		}),
		route({
			method: "POST",
			path: "/api/sessions/:id/unarchive",
			params: { id: stringParam },
			handle: (params, _request, response) => sendJson(response, 200, controllers.systemController.unarchiveSession(params.id)),
		}),
	];
	return apiRouteList;
}
