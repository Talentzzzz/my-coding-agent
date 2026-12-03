import type {
	ApprovalAnswer,
	BranchGraph,
	ConfigPatch,
	SessionRow,
	GlobalSettingsSnapshot,
	ModelInput,
	ModelOption,
	ModelSelection,
	PromptBehavior,
	SessionHistory,
	SessionSnapshot,
	Workspace,
	WorkspaceRegistry,
} from "@my-agent/domain";
import type { PanelSettingsPatch } from "./types.ts";

/**
 * 这个浏览器眼中的 API。
 *
 * 每条命令一个请求，这正是传输的意义：浏览器是与脚本或 `curl` 使用的同一个 HTTP 表面的客户端，
 * 所以这里没有任何特权，也没有任何东西需要打开连接。反向到达的东西 —— 一次运行的事件、变更的
 * 侧栏行 —— 不来自这里；它们来自一条常驻通道（`./client.ts`），因为一次运行的寿命超过启动它的
 * 请求，而会话列表无论有没有人问都会变化。
 *
 * 这个拆分就是本文件完全没有连接概念的原因。它可以在通道完全健康时失败，窗口把这两件事分别上报
 * 而不是让一个代替另一个。
 *
 * 一个读取不存在：没有任何 REST 端点能把整份会话快照读给窗口。它用一个 `open` 帧打开会话并绘制
 * 应答的基线（ADR-0009），于是屏幕上只有一份基线，而不是一次读取的副本与通道的赛跑。
 */
export class SessionApi {
	/**
	 * 接受一条提示。
	 *
	 * 服务端一拿到就返回 —— 答案经通道到达。`behavior` 只在运行中途生效：`steer` 打断，
	 * `followUp` 等回合结束。
	 *
	 * `selection` 是哪个模型应答、要求它多用力思考。它随这条消息而不是作为独立的配置变更走，
	 * 因为两半都要到这条消息带着它们发出时才生效，所以只移动席位却从不发送的 composer 什么都没
	 * 移动。
	 */
	async prompt(sessionId: string, text: string, behavior: PromptBehavior | undefined, modelSelection: ModelSelection): Promise<void> {
		await this.post(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, { text, behavior, ...modelSelection });
	}

	/**
	 * 停止进行中的运行。一个自己的请求，不是通道上的帧：无法在通道上发送的客户端，仍然必须能够
	 * 停止某个东西。
	 */
	async abort(sessionId: string): Promise<void> {
		await this.post(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {});
	}

	async setConfig(sessionId: string, configPatch: ConfigPatch): Promise<void> {
		await this.send("PATCH", `/api/sessions/${encodeURIComponent(sessionId)}`, { patch: configPatch });
	}

	/**
	 * 一起回答一批审批。
	 *
	 * 一次模型响应可以留下多个悬空调用；恢复遍只认同一批答案点名过的那些，未点名的会被当作孤儿
	 * 关闭。所以这张表必须覆盖窗口上显示的整批问题，而不是只带用户刚点的那一项。
	 */
	async approve(sessionId: string, answers: readonly ApprovalAnswer[]): Promise<void> {
		await this.post(`/api/sessions/${encodeURIComponent(sessionId)}/approvals`, { answers });
	}

	/**
	 * 接着账本里没跑完的尾巴继续跑（ADR-0070）。
	 *
	 * 不写用户消息：上下文由服务端从账本重放，尾部若有悬空工具调用，恢复遍让它重新过闸门。
	 * 与 prompt 一样，答案只说明运行已起步，后续经通道到达。
	 */
	async resume(sessionId: string): Promise<void> {
		await this.post(`/api/sessions/${encodeURIComponent(sessionId)}/resume`, {});
	}

	/**
	 * 出生证明：会话与它的第一条消息在同一个请求里诞生（ADR-0021）。
	 *
	 * `text` 必填 —— 没有第一条消息的会话不存在。`cwd` 是新会话落地的目录：目录选择器
	 * 自己的选择，随请求做出，绝不是服务端的"当前目录"。undefined 是服务端的根。`mode` / `model` /
	 * `modelId` / `thinkingLevel` 是随这条消息出发的选择 —— 模式指针与模型行在出生写入之前落到快照上。
	 *
	 * 答案指名新会话，让窗口把自己指过去。侧栏的行同一时刻只有一个写入者——通道可用时是通道，
	 * 不可用时是窗口按登记要回的那份行表（{@link lookupSessions}）——见 {@link sessionId}。
	 */
	async createSession(input: {
		text: string;
		cwd?: string;
		mode?: string;
		model?: string;
		modelId?: string;
		thinkingLevel?: string;
	}): Promise<{ sessionId: string }> {
		return this.sessionId("POST", "/api/sessions", input);
	}

	/** 在某个条目处分出会话分支，条目为 null 时复制整份日志。 */
	async forkSession(sessionId: string, entryId: string | null): Promise<{ sessionId: string }> {
		return this.sessionId("POST", `/api/sessions/${encodeURIComponent(sessionId)}/forks`, { entryId });
	}

	/**
	 * 给会话一个自己的名字。
	 *
	 * 答案只说条目已落地：侧栏画的行等到连接的 `session_row` 帧携带新名时才变，那是所有其他行事实
	 * 走的同一条路。
	 */
	async renameSession(sessionId: string, title: string): Promise<{ sessionId: string; title: string }> {
		return this.send("POST", `/api/sessions/${encodeURIComponent(sessionId)}/title`, { title });
	}

	/**
	 * 整个删除会话 —— 会话记录、文件、一切。
	 *
	 * 这个答案说明服务端做了；侧栏画的行随连接的 `session_gone` 帧离开，而不是随这里返回的任何
	 * 东西，所以列表永远不会通过两条路得知一次删除。
	 */
	async deleteSession(sessionId: string): Promise<void> {
		await this.send("DELETE", `/api/sessions/${encodeURIComponent(sessionId)}`, undefined);
	}

	/**
	 * 把这个会话移到它自己树上的另一个分支，并以它现在的样子作答。
	 *
	 * `descend` 是窗口提供的两种手势之间的全部差别：选择一个已存在的备选项落在它停下的地方，而
	 * 回退到一条消息落在消息本身上，于是下一个提示从那里开启新的备选项。
	 */
	async branchSession(sessionId: string, entryId: string, descend: boolean): Promise<{ session: SessionSnapshot }> {
		return this.send("POST", `/api/sessions/${encodeURIComponent(sessionId)}/branch`, { entryId, descend });
	}

	/**
	 * 这个会话的分支图：主链上的 user 消息与离开它们的每条路。
	 *
	 * 它不随快照走（ADR-0113）：图要整份日志，所以只有打开分支页的窗口才付这一遍读。
	 */
	async getBranchGraph(sessionId: string): Promise<{ branchGraph: BranchGraph }> {
		return this.send("GET", `/api/sessions/${encodeURIComponent(sessionId)}/branch-graph`, undefined);
	}

	/**
	 * 会话历史的一页：往上游翻（transcript 滚动到顶时）。
	 *
	 * `before` 是已持有的最早一**行**的 id——上一页的游标，或打开时 baseline `history` 字段给的那
	 * 一个。页按文件里写下的原样交付（原始链读法：压缩切口之前的历史照常到达），沿游标所在的链往
	 * 链根方向走；分支由游标自己携带，请求不需要指名分支。
	 */
	async sessionHistory(sessionId: string, before: string, limit: number): Promise<SessionHistory> {
		const query = `before=${encodeURIComponent(before)}&limit=${String(limit)}`;
		return this.send(
			"GET",
			`/api/sessions/${encodeURIComponent(sessionId)}/history?${query}`,
			undefined,
		);
	}

	/**
	 * 这个服务端根在何处，以及它此刻握着哪些会话。
	 *
	 * 整个响应都有类型，`held` 包括在内，即使这个客户端只读 `cwd`。声明一个更窄的形状
	 * 会让本文件描述的不是那个端点 —— 下一个想要 `held` 的读者会发现一个坚称它不存在的类型。
	 */
	async health(): Promise<{ ok: boolean; cwd: string; held: string[] }> {
		return this.send("GET", "/api/health", undefined);
	}

	/**
	 * 本机登记的工作区，以及每个工作区名下的 session id —— 窗口打开时的第一份读取。
	 *
	 * 登记是列表的权威（ADR-0114）：先读它、再按 {@link lookupSessions} 要行，两步而不是让服务端
	 * 扫全部会话拼一张表。顺序是作者顺序，客户端可以按自己的规则再排。
	 */
	async getWorkspaces(): Promise<WorkspaceRegistry> {
		return this.send("GET", "/api/workspaces", undefined);
	}

	/** 归档登记：与活动那份同形，`sessionIds` 里是归档会话。 */
	async getArchive(): Promise<WorkspaceRegistry> {
		return this.send("GET", "/api/archive", undefined);
	}

	/**
	 * 按名单批量要行：登记里的 id 一次要回。
	 *
	 * 顺序照名单，不在盘上的 id 被安静跳过 —— 登记可能比文件旧一拍（另一个窗口刚删掉一条会话）。
	 * 这正是两步协议的第二半：服务端不为某个目录算列表，只回答被点名的那些 id。
	 */
	async lookupSessions(sessionIds: readonly string[]): Promise<{ sessions: SessionRow[] }> {
		return this.send("POST", "/api/sessions/lookup", { sessionIds });
	}

	/**
	 * 把一个已经存在的目录登记成工作区。
	 *
	 * 只是列表里加一条记录，磁盘上什么都不创建。目录缺席或不是目录时服务端以 400 拒绝
	 * （与出生同一条校验，ADR-0068），拒绝原样抛给窗口。
	 */
	async registerWorkspace(path: string): Promise<{ workspace: Workspace }> {
		return this.send("POST", "/api/workspaces", { path });
	}

	/** 改一个工作区的显示名；未知 id 是 404。会话文件与目录名都不动。 */
	async renameWorkspace(workspaceId: string, title: string): Promise<{ workspace: Workspace }> {
		return this.send("PATCH", `/api/workspaces/${encodeURIComponent(workspaceId)}`, { title });
	}

	/**
	 * 把一个会话移进归档：只搬登记里的 id，会话记录与文件原样不动。
	 *
	 * 归档是列表位置而不是访问限制 —— 归档的会话仍可以被打开、被继续对话，服务端不会因此改变
	 * 它的任何字节之外的东西。
	 */
	async archiveSession(sessionId: string): Promise<{ archived: true }> {
		return this.send("POST", `/api/sessions/${encodeURIComponent(sessionId)}/archive`, {});
	}

	/** 把一个归档会话移回它原来的工作区；归档区空了的工作区整条退场。 */
	async unarchiveSession(sessionId: string): Promise<{ archived: false }> {
		return this.send("POST", `/api/sessions/${encodeURIComponent(sessionId)}/unarchive`, {});
	}

	async getModelOptionList(): Promise<{ models: ModelOption[] }> {
		return this.send("GET", "/api/models", undefined);
	}

	/**
	 * 替换已导入的模型。
	 *
	 * 列表整体发送：面板编辑的是一个列表，这里删一行、那里加一行的两处变更必须一起落地。
	 * `apiKey` 省略的行保留已存的那个，这让面板可以保存一行它从未见过密钥的编辑。
	 */
	async updateModels(models: ModelInput[]): Promise<{ models: ModelOption[] }> {
		return this.send("PUT", "/api/models", { models });
	}

	async getSettings(): Promise<{ settings: GlobalSettingsSnapshot }> {
		return this.send("GET", "/api/settings", undefined);
	}

	/** 本构建注册的工具名清单（ADR-0020）：进程活着就不过期，启动时取一次。 */
	async getToolNameList(): Promise<{ tools: string[] }> {
		return this.send("GET", "/api/tools", undefined);
	}

	async updateSettings(panelSettingsPatch: PanelSettingsPatch): Promise<{ settings: GlobalSettingsSnapshot }> {
		return this.send("PATCH", "/api/settings", { patch: panelSettingsPatch });
	}

	private async post(path: string, body: unknown): Promise<void> {
		await this.send("POST", path, body);
	}

	/**
	 * 出生与 fork 的应答都是 `{ sessionId }`：id 是这两个命令的全部答案。
	 *
	 * 侧栏的行不随任何应答走——通道可用时由通道写、不可用时由 {@link lookupSessions} 写。无条件
	 * 采用命令应答里的列表会招来第二个写入者，而第二个写入者就是一行说一个正在工作的会话空闲的行。
	 */
	private async sessionId(method: string, path: string, body: unknown): Promise<{ sessionId: string }> {
		const answer = await this.send<{ sessionId: string }>(method, path, body);
		return { sessionId: answer.sessionId };
	}

	private async send<T>(method: string, path: string, body: unknown): Promise<T> {
	const requestInit: RequestInit = { method, headers: { accept: "application/json" } };
	if (body !== undefined) {
		requestInit.headers = { ...requestInit.headers, "content-type": "application/json" };
		requestInit.body = JSON.stringify(body);
	}

	const response = await fetch(path, requestInit);
		const text = await response.text();
		const payload = text.length === 0 ? undefined : (JSON.parse(text) as unknown);
		if (!response.ok) throw new ApiError(response.status, errorMessage(payload) ?? `${method} ${path} 请求失败：HTTP ${response.status}`);
		return payload as T;
	}
}

/** 一次被拒绝的请求，带着以 HTTP 本就有的措辞说出原因的状态码。 */
export class ApiError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "ApiError";
		this.status = status;
	}
}

function errorMessage(payload: unknown): string | undefined {
	if (typeof payload !== "object" || payload === null) return undefined;
	const message = (payload as { error?: unknown }).error;
	return typeof message === "string" ? message : undefined;
}
