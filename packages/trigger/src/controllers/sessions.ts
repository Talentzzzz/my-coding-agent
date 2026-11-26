// 会话面的域词汇直接来自 domain（ADR-0046：会话应用层退场后不再有网关）+ 传输面自己的行与路径辅助。
import {
	type Agent,
	type ApprovalAnswer,
	coerceModelConfig,
	createModel,
	type ConfigPatch,
	DEFAULT_MODE_NAME,
	getSupportedThinkingLevelList,
	type ModeSettings,
	shortenTitle,
	type ModelOption,
	type ModelSelection,
	type SessionRow,
	type SessionSnapshot,
	type SettingsPatch,
	type GlobalSettingsSnapshot,
	type ModelConfig,
	type SessionGroup,
	type SessionHistoryPage,
	UnknownSessionError,
} from "@my-agent/domain";
import { resolve } from "node:path";
import type { IncomingMessage } from "node:http";
import { httpStatus } from "../http/errors.ts";
import { workDirAbsPathForCreate } from "../paths.ts";
// listener 词汇的声明半住 ../types.ts：接口集中一份。
import type { SessionListener } from "../types.ts";

/**
 * 会话 controller 向 transport 报告的事项，为每个服务会话的服务器接线一次。
 *
 * 这段 wiring 不是 boot 期的秘密，理由与 {@link muxUpgrade} 相同：自建对象图的 smoke 恰恰需要它。
 *
 * 这里只剩日志。一次运行没能收场时，那句话由编排层自己推到观看中的流上——它比这里更靠近现场，
 * 走的是一条不落盘的路（`Agent` 内部）。本回调拿到的是同一件事的第二个人：空订阅表意味着帧根本
 * 没有读者，日志才是它仍然可闻的唯一地方。复制这些日志行的 smoke 是在断言自己的拷贝；经由这里
 * 接线，它能证明的事情是：删掉这个 `console.error` 它就会变红。
 *
 * `agent` 是行事实的收件人：rename 与 delete 首先是*行*事实，其次才是 frame 事实——行先更新
 * （`refreshRow` 现读现发），各自发出的 frame 走的是普通的发布之路。
 */
export function sessionListeners(agent: Agent): SessionListener {
	return {
		onRunFailure: (sessionId, message) => {
			console.error(`会话 ${sessionId} 的运行失败：${message}`);
		},
		onCreated: (sessionId) => {
			void agent.refreshRow(sessionId);
		},
		onRenamed: (sessionId) => {
			void agent.refreshRow(sessionId);
		},
		onRemoved: (sessionId) => {
			agent.forgetRow(sessionId);
		},
	};
}

/**
 * 目录组、工具名和存储的设置。
 *
 * 三者都是 orchestrator 拥有之物的只读视图——controller 直接读它、自己不拥有任何一项（ADR-0012）——而且三者都曾是 socket 推送的帧。改走 HTTP 后由客户端来要，这才让一个没有会话的页面刷新仍然能填满侧栏、设置面板和模型列表。
 */
export class SystemController {
	private readonly agent: Agent;
	/** 服务器自己的 root：健康检查与列表端点的范围。 */
	private readonly workDirAbsPath: string;

	constructor(agent: Agent, workDirAbsPath: string) {
		this.agent = agent;
		this.workDirAbsPath = workDirAbsPath;
	}

	health(): { ok: boolean; workDirAbsPath: string } {
		return { ok: true, workDirAbsPath: this.workDirAbsPath };
	}

	/**
	 * 模型目录的客户端视图：密钥本身永不离开服务器——`apiKey` 被剥掉，由 `hasApiKey` 顶替它的位置，
	 * 让"存了"与"没存"可区分；档位随行一起走，让要挪模型的输入框在挪动抵达服务器之前就拿到列表。
	 */
	getModelOptionList(): ModelOption[] {
		const thinkingLevels = [...getSupportedThinkingLevelList()];
		return this.agent.getModelConfigList().map((config) => ({
			id: config.id,
			name: config.name,
			api: createModel(config).api,
			baseUrl: config.baseUrl,
			contextWindow: config.contextWindow,
			maxTokens: config.maxTokens,
			thinkingLevels,
			hasApiKey: (config.apiKey ?? "").length > 0,
		}));
	}

	/** 本构建注册的每个工具名（ADR-0020）：编排层上的窄读，进程活着就不过期。 */
	getToolNameList(): string[] {
		return this.agent.getToolNameList();
	}

	/**
	 * 替换导入的模型。
	 *
	 * 列表整份发送而不是逐行，因为面板编辑的是一份列表，半应用的列表是唯一谁都无法推理的状态——这里删一行、那里加一行必须一起落地，要么都不落。
	 *
	 * 到达时没有 `apiKey` 的行保留其名字下已存储的那一个。这让面板能往返一个从未被告知 key 的模型：客户端把它看得见的每个字段原样回传，它看不见的 key 在往返中完好无损。
	 *
	 * 两行认领同一个名字被直接拒绝，而不是变得唯一。名字在这里是一行的身份——会话记录记录它、config patch 指名它——悄悄加后缀意味着用户看到的行不是其会话在找的行。面板指出撞名的是哪个名字，什么都不写。
	 */
	updateModels(body: Record<string, unknown>): { models: ModelOption[] } {
		const input = body.models;
		if (!Array.isArray(input)) throw httpStatus.badRequest("`models` must be an array");

		const stored = new Map(this.agent.getModelConfigList().map((model) => [model.name, model.apiKey]));
		const modelConfigList: ModelConfig[] = [];
		for (const entry of input) {
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
				throw httpStatus.badRequest("Every model must be a JSON object");
			}
			const record = entry as Record<string, unknown>;
			const name = typeof record.name === "string" ? record.name.trim() : undefined;
			const carried = name === undefined ? undefined : stored.get(name);
			const candidate = record.apiKey === undefined && carried !== undefined ? { ...record, apiKey: carried } : record;

			const model = coerceModelConfig(candidate);
			if (model === undefined) {
				throw httpStatus.badRequest("Every model needs a `id` and a `baseUrl`, and a name of its own");
			}
			if (modelConfigList.some((row) => row.name === model.name)) {
				throw httpStatus.badRequest(`The name "${model.name}" is already in use`);
			}
			modelConfigList.push(model);
		}

		this.agent.replaceModels(modelConfigList);
		// 应答读的是替换后的目录，而不是提交的那份行：客户端看到的永远与下一次请求将要查到的
		// 目录同一个形状。
		return { models: this.getModelOptionList() };
	}

	/** 本机器有会话的每个目录，各带自己的列表，最近在前。行现算（含活字段），不经任何内存。 */
	async getSessionGroupList(): Promise<{ directories: SessionGroup[] }> {
		return { directories: await this.agent.getSessionGroupList() };
	}

	getGlobalSettings(): { settings: GlobalSettingsSnapshot } {
		// 设置面板读取的东西：它可以编辑的值，和它只读展示的值。可选字段只在存在时带上。
		const globalSettings = this.agent.getGlobalSettings();
		return {
			settings: {
				approval: globalSettings.approval,
				bash: globalSettings.bash,
				...(globalSettings.tools === undefined ? {} : { tools: globalSettings.tools }),
				...(globalSettings.modes === undefined ? {} : { modes: globalSettings.modes }),
				...(globalSettings.model === undefined ? {} : { model: globalSettings.model }),
				...(globalSettings.thinkingLevel === undefined ? {} : { thinkingLevel: globalSettings.thinkingLevel }),
				...(globalSettings.mode === undefined ? {} : { mode: globalSettings.mode }),
				...(globalSettings.defaultModelSeeded === undefined ? {} : { defaultModelSeeded: globalSettings.defaultModelSeeded }),
			},
		};
	}

	/**
	 * 修改默认模型、审批集、bash 超时，或用户的模式。
	 *
	 * 比 {@link SessionController.updateConfig} 更窄，刻意的：这些是窗口自身运行所依赖的默认值，在任何会话存在之前就要读取，所以不能住在会话上。这里的 `approval` 因此是**目录默认值**——从未选择过的会话打开时的基准——不是运行中会话自己的应答，后者作为 config patch 走那个会话。`model` 是*新*会话起步的行；活会话所在的模型是 composer 的，随消息到达服务器而不是走这里。`tools` 是全局默认激活集，整份发送，与会话级端点自己的契约相同——而会话记录的选择仍然压过它，所以这里任何东西都到不了已经选过的会话。`modes` 是预设列表整份发送（ADR-0004）：把它应用到会话上是那个会话自己的两条命令，不是这个 patch。外观与目录视图不在这里——它们随 UI 簇迁往客户端存储（ADR-0029）。
	 */
	updateSettings(body: Record<string, unknown>): { settings: GlobalSettingsSnapshot } {
		const patch = body.patch ?? body;
		if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
			throw httpStatus.badRequest("`patch` must be a JSON object");
		}
		const fields = patch as Record<string, unknown>;

		const settingsPatch: SettingsPatch = {};

		if (fields.tools !== undefined) {
			if (!Array.isArray(fields.tools) || fields.tools.some((name) => typeof name !== "string")) {
				throw httpStatus.badRequest("`tools` must be an array of tool names");
			}
			settingsPatch.tools = fields.tools as string[];
		}

		if (fields.modes !== undefined) {
			// 列表整份发送——与导入模型相同的契约，理由也相同：面板编辑的是一份列表，半应用的列表是唯一谁都无法推理的状态。名字是一个模式的身份（ADR-0004），所以空名和撞名——与内置默认或其他行——都被拒绝而不是变得唯一。
			if (!Array.isArray(fields.modes)) throw httpStatus.badRequest("`modes` 必须是模式对象数组");
			const modeSettingsList: ModeSettings[] = [];
			for (const entry of fields.modes) {
				if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
					throw httpStatus.badRequest("每个模式必须是一个 JSON 对象");
				}
				const record = entry as Record<string, unknown>;
				const name = typeof record.name === "string" ? record.name.trim() : "";
				if (name.length === 0) throw httpStatus.badRequest("每个模式都要有自己的名字");
				if (name === DEFAULT_MODE_NAME) {
					throw httpStatus.badRequest(`「${DEFAULT_MODE_NAME}」是内置默认模式的名字，不能另用`);
				}
				if (modeSettingsList.some((mode) => mode.name === name)) {
					throw httpStatus.badRequest(`模式名「${name}」已经在用`);
				}
				if (!Array.isArray(record.tools) || record.tools.some((tool) => typeof tool !== "string")) {
					throw httpStatus.badRequest(`模式「${name}」的 \`tools\` 必须是工具名数组`);
				}
				if (typeof record.approval !== "object" || record.approval === null || Array.isArray(record.approval)) {
					throw httpStatus.badRequest(`模式「${name}」的 \`approval\` 必须是布尔映射`);
				}
				const approval: Record<string, boolean> = {};
				for (const [tool, value] of Object.entries(record.approval as Record<string, unknown>)) {
					if (typeof value !== "boolean") {
						throw httpStatus.badRequest(`模式「${name}」的 \`approval.${tool}\` 必须是布尔值`);
					}
					approval[tool] = value;
				}
				modeSettingsList.push({ name, tools: record.tools as string[], approval: approval as ModeSettings["approval"] });
			}
			settingsPatch.modes = modeSettingsList;
		}

		if (fields.model !== undefined) {
			if (typeof fields.model !== "string") throw httpStatus.badRequest("`model` must be a string");
			// 不指名任何行的默认值被拒绝而不是存储：`selectModel` 会回退到第一行，这里的拼写错误会表现为一个悄悄不起作用的偏好。行是 orchestrator 的、经 facade 新鲜读取，所以面板加载之后被删掉的行也会被抓到。
			if (this.agent.getModelConfigList().find((userModel) => userModel.name === fields.model) === undefined) {
				throw httpStatus.conflict(`Unknown model: ${fields.model}`);
			}
			settingsPatch.model = fields.model;
		}

		if (fields.thinkingLevel !== undefined) {
			// 空串是「收回为未设置」的写法（读半把它读成缺席）；其余必须指名一个本构建认识的档位——
			// 拼写错误被拒绝而不是悄悄读成 `off`。
			if (typeof fields.thinkingLevel !== "string") throw httpStatus.badRequest("`thinkingLevel` must be a string");
			if (fields.thinkingLevel.length > 0 && !(getSupportedThinkingLevelList() as string[]).includes(fields.thinkingLevel)) {
				throw httpStatus.conflict(`Unknown thinking level: ${fields.thinkingLevel}`);
			}
			settingsPatch.thinkingLevel = fields.thinkingLevel;
		}

		if (fields.mode !== undefined) {
			// 空串是「收回为内置默认」的写法；其余必须指名一个现行模式——与会话级 config patch 的
			// 指针同一条规则：指向不存在的预设被拒绝，而不是按默认悄悄跑。
			if (typeof fields.mode !== "string") throw httpStatus.badRequest("`mode` must be a string");
			if (fields.mode.length > 0 && fields.mode !== DEFAULT_MODE_NAME) {
				const named = (this.agent.getGlobalSettings().modes ?? []).some((mode) => mode.name === fields.mode);
				if (!named) throw httpStatus.conflict(`Unknown mode: ${fields.mode}`);
			}
			settingsPatch.mode = fields.mode;
		}

		if (fields.defaultModelSeeded !== undefined) {
			// 一个标记，不是偏好：客户端在植入内置默认行之后写一次，只有它的真假影响下次启动的播种决定。
			if (typeof fields.defaultModelSeeded !== "boolean") {
				throw httpStatus.badRequest("`defaultModelSeeded` must be a boolean");
			}
			settingsPatch.defaultModelSeeded = fields.defaultModelSeeded;
		}

		if (fields.approval !== undefined) {
			if (typeof fields.approval !== "object" || fields.approval === null || Array.isArray(fields.approval)) {
				throw httpStatus.badRequest("`approval` must be a JSON object");
			}
			const approval: Record<string, boolean> = {};
			for (const [tool, value] of Object.entries(fields.approval as Record<string, unknown>)) {
				if (typeof value !== "boolean") throw httpStatus.badRequest(`\`approval.${tool}\` must be a boolean`);
				approval[tool] = value;
			}
			settingsPatch.approval = approval as SettingsPatch["approval"];
		}

		if (fields.bash !== undefined) {
			if (typeof fields.bash !== "object" || fields.bash === null || Array.isArray(fields.bash)) {
				throw httpStatus.badRequest("`bash` must be a JSON object");
			}
			const bash: Partial<Record<"defaultTimeoutMs" | "maxTimeoutMs", number>> = {};
			for (const key of ["defaultTimeoutMs", "maxTimeoutMs"] as const) {
				const value = (fields.bash as Record<string, unknown>)[key];
				if (value === undefined) continue;
				if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
					throw httpStatus.badRequest(`\`bash.${key}\` must be a positive integer of milliseconds`);
				}
				bash[key] = value;
			}
			settingsPatch.bash = bash;
		}

		this.agent.applySettings(settingsPatch);
		const globalSettings = this.agent.getGlobalSettings();
		return {
			settings: {
				approval: globalSettings.approval,
				bash: globalSettings.bash,
				...(globalSettings.tools === undefined ? {} : { tools: globalSettings.tools }),
				...(globalSettings.modes === undefined ? {} : { modes: globalSettings.modes }),
				...(globalSettings.model === undefined ? {} : { model: globalSettings.model }),
				...(globalSettings.thinkingLevel === undefined ? {} : { thinkingLevel: globalSettings.thinkingLevel }),
				...(globalSettings.mode === undefined ? {} : { mode: globalSettings.mode }),
				...(globalSettings.defaultModelSeeded === undefined ? {} : { defaultModelSeeded: globalSettings.defaultModelSeeded }),
			},
		};
	}

	/**
	 * 一个目录下存储的会话，按最近活动排序。唯一的列表端点：脚本与诊断从这里拿行。
	 *
	 * 有条件的get——按服务器自己的 root 目录过滤——名字带 By；无条件的列表查询不带（`getSessionRowList`）。
	 */
	async getSessionRowListByDirectory(): Promise<{ sessions: SessionRow[] }> {
		return { sessions: await this.agent.getSessionRowList(this.workDirAbsPath) };
	}
}

/**
 * 关于一个会话的一切：读它、改它的配置，以及那些曾是对 socket 消息的一个 `switch` 的各分支的命令。
 *
 * 每个方法都是对 orchestrator 的一次薄调用。只有两个决定住在这里：一个失败作为什么 status，以及命令在会话接受后立即返回——运行本身在事件流上报告，永远不在这个响应上。
 */
/** 历史翻页的缺省条数：客户端不指名 `limit` 时的一页。上限 500、下限 1 由端点自行校验。 */
const HISTORY_PAGE_DEFAULT_LIMIT = 50;

export class SessionController {
	private readonly agent: Agent;
	/** 服务器自己的 root：出生请求未指名落点时的默认目录。 */
	private readonly workDirAbsPath: string;
	/**
	 * 命令的后果在其应答之外的去处。
	 *
	 * 四个回调没有一个能靠返回值兑现：出生与 fork 的新行、改名的过期行、删除要丢掉的行，都得在
	 * transport 的行发布口上落地；一次 202 之后才浮出的失败则连响应都没有。本 controller 只说"这个
	 * 会话身上发生了什么"，发帧与写日志是接线方的事（{@link sessionListeners}）。
	 */
	private readonly listeners: SessionListener;

	constructor(agent: Agent, workDirAbsPath: string, listeners: SessionListener = {}) {
		this.agent = agent;
		this.workDirAbsPath = workDirAbsPath;
		this.listeners = listeners;
	}

	/**
	 * 本进程正在运行、或可以打开的会话的当前状态。
	 *
	 * 本 controller 上唯一*不*改变会话的读取：读会话记录不得拼装会话或淘汰它，所以向编排层要快照而不是活对象。存在性也不在这里检查：读取指名会话，orchestrator 在无人应答时以 {@link UnknownSessionError} 拒绝——transport 把它变成与命令路径相同的 404。
	 */
	async read(sessionId: string): Promise<{ session: SessionSnapshot }> {
		return { session: await this.agent.snapshotOf(sessionId) };
	}

	/**
	 * 会话历史的一页：往上游翻（用户滚动到顶时）。
	 *
	 * `before` 是客户端已持有的最早一条消息背后的 entry id——上一页的游标，或打开时 baseline
	 * `history` 字段给的那一个。页沿游标所在的链往链根方向走，按文件里写下的原样交付（原始链读法：
	 * 压缩切口之前的历史照常到达）；分支由游标自己携带，请求不需要指名分支。`limit` 缺省 50。
	 *
	 * query 是过滤器不是路由（routing.ts 的纪律），所以游标与页大小住 query 而不是 path：这是一次
	 * 带参数的读取，不是对一个资源的点名。
	 */
	async history(sessionId: string, request: IncomingMessage): Promise<SessionHistoryPage> {
		const query = new URL(request.url ?? "/", "http://localhost").searchParams;
		const before = query.get("before")?.trim() ?? "";
		if (before.length === 0) {
			throw httpStatus.badRequest("`before` is required: the oldest entry id of the page you already have");
		}
		const limitRaw = query.get("limit");
		const limit = limitRaw === null ? HISTORY_PAGE_DEFAULT_LIMIT : Number(limitRaw);
		if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
			throw httpStatus.badRequest("`limit` must be an integer between 1 and 500");
		}
		try {
			return this.agent.sessionHistoryPage(sessionId, before, limit);
		} catch (error) {
			// 未知会话沿命令自己的路径 404；未知游标是客户端拿着一个本会话不持有的 entry id——
			// 坏请求而不是服务器错误。其余原样上抛。
			if (error instanceof UnknownSessionError) throw error;
			if (error instanceof Error && error.message.startsWith("Entry ")) throw httpStatus.badRequest(error.message);
			throw error;
		}
	}

	/**
	 * 出生证明：让一个会话与它的第一条消息在同一个请求里原子出生（ADR-0021）。
	 *
	 * 返回 id 而不是任何会话对象：会话是两个文件，进程里没有副本（ADR-0013）。客户端接下来发送的 mux `open` 帧。id
	 * 由服务端铸（客户端不指名，避免路径注入与碰撞），两个文件在这一个请求里同时落盘——服务端在第
	 * 一条消息之前完全无状态，不存在「创建了但没说过话」的中间态。
	 *
	 * body 里的 `text` 必填：它就是第一条消息，没有它的出生不成其为出生。`workDirAbsPath` 决定会话
	 * 落在哪。未定义保持服务器自己的 root。`mode` / `model` / `thinkingLevel` 是随第一条消息出发的
	 * 选择——模式指针与模型行在出生写入之前落到快照上，未知名字是 409，对齐既有会话上的同类变更；
	 * `behavior` 随消息携带，出生时不可能有在飞的运行，它只是协议上的随行者。
	 *
	 * 应答只指名新 id：侧栏的行随通道的 `session_row` 帧到达（birth 的 listener 同一拍刷新它），
	 * 列表不再随应答走——唯一的窗口客户端从不读它，第二个写入者只会让一行说谎。
	 */
	async birth(body: Record<string, unknown> = {}): Promise<{ sessionId: string }> {
		const text = body.text;
		if (typeof text !== "string" || text.trim().length === 0) {
			throw httpStatus.badRequest("`text` must be a non-empty string");
		}
		const workDirAbsPath = body.workDirAbsPath;
		if (workDirAbsPath !== undefined && typeof workDirAbsPath !== "string") {
			throw httpStatus.badRequest("`workDirAbsPath` must be a string");
		}
		const behavior = body.behavior;
		if (behavior !== undefined && behavior !== "steer" && behavior !== "followUp") {
			throw httpStatus.badRequest('`behavior` must be "steer" or "followUp"');
		}
		const mode = body.mode;
		if (mode !== undefined && typeof mode !== "string") {
			throw httpStatus.badRequest("`mode` must be a string");
		}
		const model = body.model;
		if (model !== undefined && typeof model !== "string") {
			throw httpStatus.badRequest("`model` must be a string");
		}
		const thinkingLevel = body.thinkingLevel;
		if (thinkingLevel !== undefined && typeof thinkingLevel !== "string") {
			throw httpStatus.badRequest("`thinkingLevel` must be a string");
		}
		// 在这里解析，让列表指名的目录与真正写入的目录是同一个，无论请求以什么写法到达。检查
		// 也在这里跑，因为"坏路径是请求的错"是一个 status 决定，而 status 决定在这里做；出生
		// 路径（`workDirAbsPathForCreate`）随后再跑一遍，让任何内部调用者都无法绕过检查写入会话。
		const absRoot = typeof workDirAbsPath === "string" && workDirAbsPath.length > 0 ? resolve(workDirAbsPath) : undefined;
		if (absRoot !== undefined) {
			try {
				// 本机器已经存有会话的目录在消失时被放回来：用户在我们背后重命名了文件夹，而他们看到的组仍是那个路径。
				await workDirAbsPathForCreate(this.agent, absRoot);
			} catch (error) {
				throw httpStatus.badRequest(messageOf(error));
			}
		}
		// 模式指针与模型行在出生写入之前落到快照上；两者都缺席时整份选择缺席，让会话按自己的
		// 默认值起步，而不是被一份空选择覆盖。
		const selection: ModelSelection | undefined =
			model === undefined && thinkingLevel === undefined
				? undefined
				: {
						...(model === undefined ? {} : { model }),
						...(thinkingLevel === undefined ? {} : { thinkingLevel }),
					};
		let sessionId: string;
		try {
			// 未指名落点的请求用服务器自己的 root——它从这里读，与健康检查读的是同一个值。
			const target = absRoot ?? this.workDirAbsPath;
			sessionId = await this.agent.createAndPrompt(target, text, {
				...(behavior === undefined ? {} : { behavior }),
				...(mode === undefined ? {} : { mode }),
				...(selection === undefined ? {} : { selection }),
			});
		} catch (error) {
			// 出生请求自己被会话拒绝——未知模式、未知模型——与既有会话上的同类变更一样是冲突：请求
			// 被理解了，会话不接受这个值。
			throw httpStatus.conflict(messageOf(error));
		}
		this.listeners.onCreated?.(sessionId);
		return { sessionId };
	}

	/**
	 * 在一个 entry 处分支会话。
	 *
	 * entry id 来自请求 body 而不是 query，因为它就是 fork *本身*：分支的落点，或不传则复制整份日志。源会话只被读——在其上的一轮活运行继续跑、继续写。应答只指名新 id，与 birth 同一条规则：行随通道到达，列表不随应答走。
	 */
	async fork(sourceId: string, body: Record<string, unknown>): Promise<{ sessionId: string }> {
		const entryId = body.entryId;
		if (entryId !== undefined && entryId !== null && typeof entryId !== "string") {
			throw httpStatus.badRequest("`entryId` must be a string or null");
		}
		const sessionId = this.agent.forkFrom(sourceId, typeof entryId === "string" ? entryId : null);
		this.listeners.onCreated?.(sessionId);
		return { sessionId };
	}

	/**
	 * 给会话一个自己的名字，存为其 `.json` 快照上的 title。
	 *
	 * 派生 title 遵循的缩短规则在这里、在任何东西被写入之前应用——用户的输入在像派生 title 一样被折叠和裁剪之前还不是 title，这样改名的行与派生的行在宽度和形状上无从区分。空名字被拒绝而不是存储：存一个空 title 会悄悄恢复派生 title，那正是*不改名*已经在做的事。没有清除改名；把名字改回去是另一次改名。
	 *
	 * 运行在途也不构成障碍：title 是关于会话的事实而不是关于某条路径的事实，loop 读取的任何东西都不依赖它。
	 */
	async rename(sessionId: string, body: Record<string, unknown>): Promise<{ sessionId: string; title: string }> {
		const title = body.title;
		if (typeof title !== "string") throw httpStatus.badRequest("`title` must be a string");
		const stored = shortenTitle(title);
		if (stored.length === 0) throw httpStatus.badRequest("`title` must be a non-empty string");
		this.agent.setTitle(sessionId, stored);
		this.listeners.onRenamed?.(sessionId);
		return { sessionId, title: stored };
	}

	/**
	 * 删除会话：会话记录、文件，以及本进程知道的关于它的每一行。
	 *
	 * 删除是否决式（ADR-0023），不再有「还在忙」的冲突：这里同步只做存在性校验（无所指的 id 以
	 * {@link UnknownSessionError} 拒绝，transport 把它变成 404），真正的删除分离在后台跑完。
	 * 顺序是不变量：**流先告别，行后 `session_gone`**——`agent.endSession` 让观看中的流 `end`，
	 * 行的那一半等 listeners 的 `onRemoved`；两者都先于删除的落地，这样窗口不会先丢掉行、再收到
	 * 一条来自已不存在会话的帧。listeners 在 202 应答的同一拍就听到：删除可能仍在进行，但侧边栏的
	 * 状态此刻就该与用户的意图一致（spec User Story 3），而不是等一个用户已经不关心的收尾。
	 */
	async remove(sessionId: string): Promise<{ removed: true }> {
		// 存在性检查问两个事实：盘上没有（`fileAbsPathOf`），或删除正跨着闸（`isDeletingSession`
		// ——state 可能还在盘上而 unlink 尚未落地）。两者任一都是「没有这个会话」：第二次删除是
		// 404，靠判定而不是靠赌 unlink 的时机。
		if (this.agent.fileAbsPathOf(sessionId) === undefined || this.agent.isDeletingSession(sessionId)) {
			throw new UnknownSessionError(sessionId);
		}
		this.agent.endSession(sessionId);
		// 不 await：否决序分离在后台跑完，202 应答先到。分离的 promise 上挂错误日志——删除的失败
		// 只剩真正的病态（文件已损、id 非法）。
		void this.agent.deleteSessionBySessionId(sessionId).catch((error: unknown) => {
			console.error(`会话 ${sessionId} 的删除失败：${messageOf(error)}`);
		});
		this.listeners.onRemoved?.(sessionId);
		return { removed: true };
	}

	/**
	 * 把会话移到它自己的树上的另一个分支。
	 *
	 * 是命令不是编辑：日志不被重写，只有叶子移动，发两次就是同一移动两次。它以会话的新状态应答，因为整份会话记录变了，而发问的客户端正是看着它的那个。本会话上的*其他*每条流由 transport 从会话自己的 `branch_changed` 发送同一份快照——否则展示旧链的第二个窗口会把下一条 prompt 发到一个它并没有展示的分支上。
	 *
	 * entry id 来自请求 body 而不是 query，理由与 fork 相同：它就是命令*本身*。`descend` 在同一个手势的两端之间选择——落在替代分支的最新 tip 上，这是在分支之间切换的含义——或落在 entry 本身，让下一条 prompt 在那里开启一个新的替代分支。
	 */
	async branch(sessionId: string, body: Record<string, unknown>): Promise<{ session: SessionSnapshot }> {
		const entryId = body.entryId;
		if (typeof entryId !== "string" || entryId.length === 0) {
			throw httpStatus.badRequest("`entryId` must be a non-empty string");
		}
		const descend = body.descend;
		if (descend !== undefined && typeof descend !== "boolean") {
			throw httpStatus.badRequest("`descend` must be a boolean");
		}

		const agent = this.agent;
		try {
			agent.branchTo(sessionId, entryId, descend ?? true);
		} catch (error) {
			// 未知 id 的存在性 404 沿命令自己的路径来（getSessionBySessionId → open），不属于冲突；
			// 其余被拒绝的 branchTo——运行在途，或本会话不持有的一个 entry——是冲突而不是坏请求。
			if (error instanceof UnknownSessionError) throw error;
			throw httpStatus.conflict(messageOf(error));
		}
		return { session: agent.snapshot(sessionId) };
	}

	/**
	 * 接受一条 prompt。
	 *
	 * 202 而不是 200，在消息持久化后立即应答：`session.prompt()` 在*运行*结束时 resolve，那是几分钟之后，在这里 await 它会把请求吊住整整一轮，还让 status code 变成谎言。改为启动并观察这次运行，只有启动失败被上报——存在性 404 从本应答出去，其余写在会话自己的流上，因为到那时已经没有响应可以上报了。
	 *
	 * `behavior` 决定运行中发来的 prompt 怎么办——`steer` 在运行中那一轮的下一个 drain 点注入，`followUp` 等这一轮结束。
	 *
	 * `model` 和 `thinkingLevel` 是 composer 自己的选择，它们随消息到达而不是作为独立的配置变更，因为两者在被用来发出一个请求之前都不为真：选模型不是会话记录碰巧遭遇的事，而没有请求以其发出的档位从未生效过。它们与其余字段一起验证，坏的在持久化之前就被拒绝，被拒的选择让会话分毫未动。
	 */
	async prompt(sessionId: string, body: Record<string, unknown>): Promise<{ accepted: true }> {
		const text = body.text;
		if (typeof text !== "string" || text.trim().length === 0) {
			throw httpStatus.badRequest("`text` must be a non-empty string");
		}
		const behavior = body.behavior;
		if (behavior !== undefined && behavior !== "steer" && behavior !== "followUp") {
			throw httpStatus.badRequest('`behavior` must be "steer" or "followUp"');
		}
		const model = body.model;
		if (model !== undefined && typeof model !== "string") {
			throw httpStatus.badRequest("`model` must be a string");
		}
		const thinkingLevel = body.thinkingLevel;
		if (thinkingLevel !== undefined && typeof thinkingLevel !== "string") {
			throw httpStatus.badRequest("`thinkingLevel` must be a string");
		}

		const agent = this.agent;
		const selection: ModelSelection = {
			...(model === undefined ? {} : { model }),
			...(thinkingLevel === undefined ? {} : { thinkingLevel }),
		};
		// `prompt()` 在第一个 await 之前持久化消息并把运行标记为 streaming，所以这条应答返回时消息已在盘上、`running` 已为真。
		// 它的 promise 在运行结束时才 resolve——在飞的运行不能在这里等。但无所指的 id 在 prompt
		// 起步的同步链里就被 open 拒绝（startPromptedRun → getSessionBySessionId），这个立即的失败
		// 要让本应答以 404 出去：拒绝的到达隔着一跳内部的 await，一个宏任务轮（setImmediate，让出
		// 全部微任务）足以让它浮出。宏任务轮之后才到的存在性拒绝——与删除撞车时，拒绝可能晚于这一
		// 拍才浮出——已没有应答可浮入，沿失败运行的同一通道上报（onRunFailure），不能存进
		// `startFailure` 就无声丢失。其余一切——排队、运行本身的失败——由编排层自己推到流上（它比
		// 这里更靠近现场），这里留一行日志：202 早已应答，这是 202 语义的另一半。
		let startFailure: unknown;
		// 宏任务轮过去（404 已应答或应答已成功返回）之后，存在性拒绝不再有浮出的路，改走上报通道。
		let floated = false;
		agent
			.prompt(sessionId, text, { ...(behavior === undefined ? {} : { behavior }), selection })
			.catch((error: unknown) => {
				if (error instanceof UnknownSessionError && !floated) startFailure ??= error;
				else this.onRunFailure(sessionId, messageOf(error));
			});
		await new Promise<void>((done) => setImmediate(done));
		if (startFailure !== undefined) {
			floated = true;
			throw startFailure;
		}
		floated = true;
		return { accepted: true };
	}

	/**
	 * 停止在途的运行。
	 *
	 * 这就是命令是 HTTP 请求而不是事件流上的一帧的原因：停止不属于流，任何持有会话 id 的调用者都能做——另一个 tab、一个脚本、一个 `curl`——流卡住的客户端仍然有出路。
	 *
	 * 无所指的 id 以 {@link UnknownSessionError} 拒绝（`Agent.abort` 自票 03 起对表外 id 抛出）——
	 * 停止一个不存在的东西是一个 404，不再是一次静默的 no-op。
	 */
	async abort(sessionId: string): Promise<{ stopped: true }> {
		await this.agent.abort(sessionId);
		return { stopped: true };
	}

	/**
	 * 修改会话的模式指针与队列模式。
	 *
	 * 是 patch，所以字段相互独立：客户端只发变动了的，被拒的值不碰会话的其他设置。
	 *
	 * 模型和思考档位不在这里。两者都是 composer 的，随它们所属的消息走（`prompt`），因为没有以其发出请求的选择不是会话所处的状态。
	 */
	async updateConfig(sessionId: string, body: Record<string, unknown>): Promise<{ session: SessionSnapshot }> {
		const patch = body.patch ?? body;
		if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
			throw httpStatus.badRequest("`patch` must be a JSON object");
		}
		const fields = patch as ConfigPatch;

		const agent = this.agent;
		try {
			agent.applyConfig(sessionId, fields);
		} catch (error) {
			// 未知 id 的存在性 404 沿命令自己的路径来（getSessionBySessionId → open），不属于冲突；
			// 会话不能接受的一个模式名或队列模式：请求被理解并被拒绝，是冲突而不是坏请求。
			if (error instanceof UnknownSessionError) throw error;
			throw httpStatus.conflict(messageOf(error));
		}
		return { session: agent.snapshot(sessionId) };
	}

	/**
	 * 一起回答一批审批提示。
	 *
	 * 批是端点的单位：一次模型响应可以留下多个悬空调用，而恢复遍只认这次答案点名的那些——没被点名
	 * 的会被当作孤儿关闭。所以请求必须覆盖此刻全部 pending：少一个，用户按下的「允许」就只兑现了
	 * 一部分——端点宁可 400 说清漏了谁，也不让客户端静默制造这种结果。
	 *
	 * 不再 pending 的提示——已应答、被 abort 拒绝、或服务器重启而消失——是冲突而不是 no-op：请求
	 * 被理解并被拒绝，这正是 409 所说的。未知 id 在任何东西启动之前就拒绝，会话听不到这次尝试。
	 * 缺项或重复则是 400：请求的形状说得清，客户端可以原样重发正确的那一版。
	 *
	 * `respondApprovals` 启动的运行不被 await，与 prompt 的运行不被 await 完全一致：202 语义——答案
	 * 被接受，它启动的运行在流上报告自己。
	 */
	async approve(sessionId: string, body: Record<string, unknown>): Promise<{ answers: ApprovalAnswer[] }> {
		const answers = readApprovalAnswers(body);

		const agent = this.agent;
		// 一次现读拿全表：核对覆盖、找未知 id 与重复都对着同一份派生，不在循环里反复开文件。
		// 会话不存在沿 `pendingApprovals` 自己的路径（getSessionBySessionId → open）抛
		// {@link UnknownSessionError}，transport 把它变成 404。
		const pending = agent.pendingApprovals(sessionId);
		const pendingIds = new Set(pending.map((approval) => approval.toolCallId));
		const answeredIds = new Set<string>();
		for (const answer of answers) {
			if (!pendingIds.has(answer.toolCallId)) {
				throw httpStatus.conflict(`${answer.toolCallId} is not a pending approval`);
			}
			if (answeredIds.has(answer.toolCallId)) {
				throw httpStatus.badRequest(`duplicate answer for ${answer.toolCallId}`);
			}
			answeredIds.add(answer.toolCallId);
		}
		const missing = [...pendingIds].filter((toolCallId) => !answeredIds.has(toolCallId));
		if (missing.length > 0) {
			throw httpStatus.badRequest(`every pending approval must be answered at once (missing: ${missing.join(", ")})`);
		}

		const answerMap: Record<string, { approved: boolean; reason?: string }> = {};
		for (const answer of answers) {
			answerMap[answer.toolCallId] = {
				approved: answer.approved,
				...(answer.reason === undefined ? {} : { reason: answer.reason }),
			};
		}
		void agent.respondApprovals(sessionId, answerMap).catch((error: unknown) => {
			this.onRunFailure(sessionId, messageOf(error));
		});
		return { answers: answers.map(({ toolCallId, approved }) => ({ toolCallId, approved })) };
	}

	/**
	 * 一次连启动都失败的运行：流上那一句由编排层自己说，这里只把它报给 transport 留一行日志——
	 * 请求早已应答完毕，没有别的出口。
	 */
	private onRunFailure(sessionId: string, message: string): void {
		this.listeners.onRunFailure?.(sessionId, message);
	}
}

/**
 * 读一批审批答案。
 *
 * 信任边界只在这里：`body.answers` 是数组，每一项带一个非空 `toolCallId` 与布尔 `approved`；
 * `reason` 可有可无，但在场时必须是字符串。未知字段忽略而不是拒绝——与 mux 的上行帧同一条策略。
 */
function readApprovalAnswers(body: Record<string, unknown>): ApprovalAnswer[] {
	const value = body.answers;
	if (!Array.isArray(value) || value.length === 0) {
		throw httpStatus.badRequest("`answers` must be a non-empty array");
	}
	const answers: ApprovalAnswer[] = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw httpStatus.badRequest("every answer must be an object");
		}
		const record = item as Record<string, unknown>;
		if (typeof record.toolCallId !== "string" || record.toolCallId.length === 0) {
			throw httpStatus.badRequest("every answer needs a non-empty `toolCallId`");
		}
		if (typeof record.approved !== "boolean") {
			throw httpStatus.badRequest("every answer needs an `approved` boolean");
		}
		if (record.reason !== undefined && typeof record.reason !== "string") {
			throw httpStatus.badRequest("`reason` must be a string");
		}
		answers.push({
			toolCallId: record.toolCallId,
			approved: record.approved,
			...(record.reason === undefined ? {} : { reason: record.reason }),
		});
	}
	return answers;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
