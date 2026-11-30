import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
// 会话行的公开词汇（SessionRecord / 侧栏行族 / 分支族）住根 types.ts（agent 包的限界上下文，
// 2026-11-24 起本包没有 types.ts；被 case/protocol 与 infra 经包出口消费）——`SessionLedgerView`
// 与它们同住一份。ADR-0035 起行词汇是 infra 的私有实现，本文件不再 import 任何 entry 类型——袋说
// 会话的语言（视图 + 记录动词）。
// 路径语义与设置默认值也在同一份根 types.ts 上（它是运行期叶子：对外只递类型与常量），持有者回落
// 常量、编排层装配持有者，箭头只朝一个方向流——顶层求值也安全。`AGENT_HOME`/`settingsPath` 已随
// 端口化迁出 domain（分层重构 §2.3）：存储与设置文件走注入的 AgentRepository（ADR-0036）。
import {
	addUsageSummary,
	compactionSummaryOf,
	DEFAULT_GLOBAL_SETTINGS,
	EMPTY_USAGE_SUMMARY,
	groupSessionsByDirectory,
	nestedInstructionOf,
	normalizePath,
	resolvePath,
	uuidv7,
	type QueueMode,
} from "../types.ts";
import type {
	BranchGraph,
	Message,
	ModelSelection,
	Session,
	SessionAppendResult,
	SessionDefaultSetting,
	SessionGroup,
	SessionLedgerView,
	SessionManagerOptions,
	SessionRow,
	SessionRecord,
	Usage,
} from "../types.ts";
import { UnknownSessionError, type AgentRepository } from "../agent-repository.ts";

// 袋的值类型 `Session` 住根 types.ts（agent 包的限界上下文）；这里转出口，旧消费者照旧从
// session-manager.ts 取。
export type { Session } from "../types.ts";

/**
 * 本构建写入的盘上格式版本。
 *
 * session 是两个文件，5 是第一个这样声明的版本：4 把所有东西放在一个 JSONL 里、header 是第一行，
 * 5 把它拆开——`<id>.json` 装 session *是什么*（header 字段加上 title、model、thinking level、
 * tool config 的当前值，每次变更整体重写），`<id>.jsonl` 装*说过什么*（不可变的行流，仅此而已）。
 * 6 把 tool config 从两份值映射换成模式指针：`activeTools`/`approval` 让位给 `mode`（指向
 * settings `modes` 的名字，缺席即跟随全局默认；ADR-0018）。曾经与指针并排的会话级审批增量
 * `approval` 后来整个移除——审批回归「全局默认 + 模式表」两层。这里只产出 6；行的种类自
 * ADR-0035 起是 infra 的私有词汇。
 *
 * 刻意不做迁移。文件读不出 v6 配对的 session 会被*删除*，而不是拒绝后留在原地：格式归本构建所有，
 * v≤5 的文件在没有本代码已不再具备的 header 重放的情况下无法收养，留着它会让每次列表都为一个永远
 * 无法再打开的 session 付代价。删除点在列表扫描（端口的 `getSessionPairList`）和 `load`——见
 * {@link AgentRepository} 的 load 契约。
 */
export const CURRENT_SESSION_VERSION = 6;

function createSessionId(): string {
	return uuidv7();
}

/** 袋中未被任何消息行占用的短 id。候选 id 由 infra 对整份文件复核，撞车时以收据为准。 */
function generateId(session: Session): string {
	const known = new Set<string>();
	for (const message of session.messages) {
		if (message.id !== undefined) known.add(message.id);
	}
	for (let attempt = 0; attempt < 100; attempt++) {
		const id = randomUUID().slice(0, 8);
		if (!known.has(id)) return id;
	}
	return randomUUID();
}

function sessionCwdMatches(metaCwd: string | undefined, cwd: string): boolean {
	return metaCwd !== undefined && metaCwd !== "" && resolvePath(metaCwd) === cwd;
}

/**
 * 一个 session 的行，供选择器用：它是谁、何时动过，以及足以搜索它的文本。
 *
 * 行的全部事实来自两个文件的「表面」：身份字段——id、cwd、createTime、标题、resumable
 * 标记——来自 `.json` 快照（标题随首条 user 消息落档，见 {@link SessionManager.appendMessage}）；
 * 活动时间是端口的 `mtimeOf`——账本流自己的文件修改时间，与资源管理器同一问法，不读内容。压缩、
 * 移叶这些非消息行也抬它，这是选定的裁定：文件动过就是活动。
 *
 * 扫描的调用方（`getSessionPairList`）已配好文件并清除了打不开的，所以这里拿到 state 就意味着这是本构建能
 * 打开的 session；stat 拒绝（文件在扫描与读行之间消失）让这一行缺席。运行/重试阶段在结构上就是
 * 不可能的——它们没有存储形态；活值由持有 host 的调用方从进程内快照覆盖。冷行一律报 `idle`，
 * 审批只属于活进程，快照上的 `resumable` 标记点亮的是「可继续」（ADR-0070）。
 */
function buildSessionRow(agentRepository: AgentRepository, absJsonlPath: string, sessionRecord: SessionRecord): SessionRow | null {
	try {
		const resumable = sessionRecord.resumable === true || sessionRecord.pendingApproval === true;
		return {
			id: sessionRecord.id,
			// 路径在这里解析一次（行是分组的键，见 `groupSessionsByDirectory`）：手写的会话文件里那个
			// 工作目录可能是 `~` 或 shell 风格的盘符路径，两侧的分组都只认这一个值。
			cwd: sessionRecord.cwd === "" ? "" : resolvePath(sessionRecord.cwd),
			createTime: new Date(sessionRecord.timestamp).getTime(),
			modifyTime: agentRepository.mtimeOf(absJsonlPath),
			title: sessionRecord.title ?? "新会话",
			phase: "idle",
			...(resumable ? { resumable: true } : {}),
		};
	} catch {
		return null;
	}
}

function sortSessionRows(sessions: SessionRow[]): SessionRow[] {
	return sessions.sort((a, b) => (b.modifyTime ?? 0) - (a.modifyTime ?? 0));
}

/**
 * 把盘上快照的扁平选择字段合并成内存的重组 setting。
 *
 * 盘↔内存翻译中读文件的那个方向：thinking level 折进 `model`，其余按新名字原样移过去。缺席就是
 * 缺席——从未选择的 session 不在对象上放任何字段，于是「从未选择」和「选了默认」保持可区分。
 * `resumable` 缓存是唯一始终存在的字段：盘上缺席按 false 读，旧版的 `pendingApproval` 标记也按
 * 可继续读（ADR-0070）。
 */
function sessionSettingOf(sessionRecord: SessionRecord): Session["settings"] {
	return {
		cwd: sessionRecord.cwd,
		...(sessionRecord.title === undefined ? {} : { title: sessionRecord.title }),
		...(sessionRecord.model === undefined && sessionRecord.thinkingLevel === undefined
			? {}
			: { model: { ...sessionRecord.model, ...(sessionRecord.thinkingLevel === undefined ? {} : { thinkingLevel: sessionRecord.thinkingLevel }) } }),
		...(sessionRecord.mode === undefined ? {} : { mode: sessionRecord.mode }),
		resumable: sessionRecord.resumable === true || sessionRecord.pendingApproval === true,
	};
}

/**
 * session 记录的选择：模型与 thinking level，各自缺席即「从未选择」。
 *
 * 这个函数服务于必须区分「session 选了 off」和「session 从未选择」的调用方——组合的设置
 * （编排层的 `resolveSettings`，`agent.ts`；ADR-0040）与装配环节，它决定存储值能否盖过设置文件。快照是第一句话，
 * 会话记录是回落：模型回落到视图的最后一条 assistant 消息，它只可能指名用户没给过名字的行。
 * 只是回落，而且是弱回落：消息记录的是回答它的 wire id，不是行的身份。这次遍历按构造就是分支
 * 相对的，但只有回落是：快照的值是 session 级的，移动叶子不再切换它们。
 */
export function recordedSelectionOf(
	session: Session,
): { model?: { name: string; modelId: string }; thinkingLevel?: string } {
	const recorded = recordedModelOf(session.settings.model);
	if (recorded.model === undefined) {
		for (const message of session.messages) {
			if (message.role === "assistant") {
				recorded.model = { name: message.model, modelId: message.model };
			}
		}
	}
	return recorded;
}

/**
 * 把合并的模型选择拆回盘上快照的两个扁平字段。
 *
 * 只有两处名字都在时才写行——只带 thinking level 的 model 对象是一个没记行的 level，盘上把它单作
 * `thinkingLevel` 持有。本构建写出的 session 行上总是两个名字都有，所以对盘上合法持有的一切，这次
 * 拆分是无损的。
 */
function recordedModelOf(
	model: Session["settings"]["model"],
): Pick<SessionRecord, "model" | "thinkingLevel"> {
	if (model === undefined) return {};
	const { name, modelId, thinkingLevel } = model;
	return {
		...(name === undefined || modelId === undefined ? {} : { model: { name, modelId } }),
		...(thinkingLevel === undefined ? {} : { thinkingLevel }),
	};
}

/**
 * 一个 session 的内存状态写出的盘上快照：从重组的 `settings` 字段重建扁平的
 * {@link SessionRecord}。
 *
 * 盘↔内存翻译中写文件的那个方向——端口的 `writeSnapshot` 序列化它，`getState` 把同样的形状交给
 * 读者。身份字段来自袋自己：版本号始终是本构建的（读取侧拒绝其他一切），创建时间戳在袋上传递，
 * 因为文件名无法把它无损地还回来。
 */
function stateOf(session: Session): SessionRecord {
	const setting = session.settings;
	return {
		version: CURRENT_SESSION_VERSION,
		id: session.sessionId,
		timestamp: session.timestamp,
		cwd: setting.cwd,
		...(setting.title === undefined ? {} : { title: setting.title }),
		...recordedModelOf(setting.model),
		...(setting.mode === undefined ? {} : { mode: setting.mode }),
		...(setting.resumable ? { resumable: true } : {}),
	};
}

/** 从不落盘的 session 的状态。 */
export function inMemorySession(cwd: string = process.cwd()): Session {
	const session: Session = {
		sessionId: "",
		timestamp: "",
		sessionDirAbsPath: null,
		persist: false,
		fileCreated: false,
		settings: { cwd: resolvePath(cwd), resumable: false },
		messages: [],
		stamps: [],
		leafId: null,
		usage: { ...EMPTY_USAGE_SUMMARY },
		lastStamp: 0,
		loadedInstructions: [],
	};
	newSession(session);
	return session;
}

/**
 * 诞生命名：`<storeDir>/<id>.jsonl`。
 *
 * 文件对布局契约（AgentRepository）的 domain 半——`storeDir` 从端口的 `storeDir` 现取，infra 的
 * `sessionPath` 实现同一规则（spec §2.3 把命名规则指给存储布局知识，诞生的目标路径由 domain 拼
 * 出是因为端口收的就是它）。`.json` 快照在同一 stem 上。
 */
function newSessionPairPath(storeDir: string, sessionId: string): string {
	return join(storeDir, `${sessionId}.jsonl`);
}

/**
 * 把一个 session 的两个文件重放成新的 {@link Session}：把盘上路径变成 session 操作所作用状态的唯一
 * 入口。
 *
 * `.json` 快照给出身份和当前选择；`.jsonl` 经端口的 `load` 重放出会话视图（ADR-0035）。重放本身
 * （配对检查、版本拒绝、打不开配对的 prune）是端口契约，这里只做袋的构建——纯数据。
 * 路径可以指两半中的任何一个：手里拿着 `.jsonl` 的调用方传它，快照在同一 stem 上找到。
 */
export function fillSession(absFilePath: string, agentRepository: AgentRepository): Session {
	const { record, view } = agentRepository.load(absFilePath);
	// 袋要的是流路径：`.json` 形式的入参按 ADR-0008 的 stem 配对换算成 `.jsonl`（同一 stem 的另一半）。
	const resolved = resolvePath(absFilePath);
	const absJsonl = resolved.endsWith(".json") ? resolved.replace(/\.json$/, ".jsonl") : resolved;
	return {
		sessionId: record.id,
		timestamp: record.timestamp,
		sessionFileAbsPath: absJsonl,
		sessionDirAbsPath: dirname(absJsonl),
		persist: true,
		fileCreated: true,
		settings: sessionSettingOf(record),
		messages: view.messages,
		...(view.checkpointRowId === undefined ? {} : { checkpointRowId: view.checkpointRowId }),
		stamps: view.stamps,
		leafId: view.leafId,
		usage: view.usage,
		...(view.firstUserText === undefined ? {} : { firstUserText: view.firstUserText }),
		lastStamp: view.lastStamp,
		loadedInstructions: view.loadedInstructions,
	};
}

/**
 * 在 `session` 里开始一个全新的 session，丢弃它原来持有的一切。返回文件路径。
 *
 * 上面两个构造函数是它仅有的调用方：袋在这里诞生，之后的每次写入都走服务的 append 和 record 方法。
 */
export function newSession(session: Session): string | undefined {
	session.sessionId = createSessionId();
	session.timestamp = new Date().toISOString();
	session.settings = {
		cwd: session.settings.cwd,
		resumable: false,
	};
	session.messages = [];
	session.stamps = [];
	session.leafId = null;
	delete session.checkpointRowId;
	session.usage = { ...EMPTY_USAGE_SUMMARY };
	session.lastStamp = 0;
	session.loadedInstructions = [];
	session.fileCreated = false;

	const dir = session.sessionDirAbsPath;
	if (session.persist && dir !== null) session.sessionFileAbsPath = newSessionPairPath(dir, session.sessionId);
	return session.sessionFileAbsPath;
}

/**
 * 对快照应用一次变更，真的变了才重写文件。
 *
 * 变更先落在内存的 setting 上——那是每个读者回答的来源袋——盘上的副本只在 session 有文件可重写时
 * 才跟着写。文件还没诞生的 session 把变更单独留在内存里：诞生的 `appendMessage` 在首条消息时写快照，
 * 所以首条消息之前做出的选择得以存活，又不破坏「没有对话就没有文件」的规则。`change` 对 no-op 返回
 * false，这让一串相同的写入不必每次都付一次重写。
 */
function recordMeta(session: Session, agentRepository: AgentRepository, change: (setting: Session["settings"]) => boolean): void {
	if (!change(session.settings)) return;
	if (session.persist && session.fileCreated) {
		agentRepository.writeSnapshot(session.sessionFileAbsPath!, stateOf(session));
	}
}

/** 追加的消息推进袋：push、usage 事实入账、lastStamp 抬升、firstUserText 补写、leaf 推进。 */
function adoptAppend(session: Session, message: Message, sessionAppendResult: SessionAppendResult): void {
	// 视图里每条消息都带着自己那一行的地址（`Message.id`），追加的那一刻补上——行 id 以收据为准
	// （撞车时 infra 重发自己的）。
	message.id = sessionAppendResult.id;
	session.messages.push(message);
	session.stamps.push(sessionAppendResult.at);
	if (typeof message.timestamp === "number" && message.timestamp > session.lastStamp) {
		session.lastStamp = message.timestamp;
	}
	// assistant 消息的 usage 是一份 usage 事实（重放会从行上折出来），追加当场折进汇总让袋与重放一致。
	if (message.role === "assistant") {
		const usage = (message as { usage?: Usage }).usage;
		if (usage !== undefined) session.usage = addUsageSummary(session.usage, usage);
	}
	if (session.firstUserText === undefined && message.role === "user" && compactionSummaryOf(message) === undefined) {
		const text = textOf(message.content);
		if (text.length > 0 && shortenTitle(text).length > 0) session.firstUserText = text;
	}
	session.leafId = sessionAppendResult.id;
}

/**
 * session 服务：账本的操作，以及对注入存储的每一次读写。
 *
 * 每个 per-session 方法都以 {@link Session} 为第一参数、在这里完成工作——没有第二层同名文件级函数
 * 供转发，所以读这个文件的调用方读到的就是实现。这个类不持有任何 per-session 状态（ADR-0006 §2）
 * 也没有缓存：袋归填充或构建它的人所有，orchestrator 的表（`Agent`）是唯一在调用之间持有运行中
 * session 的袋的地方。
 *
 * 这个类拥有的是袋的动词与设置；触盘的一切走注入的 {@link AgentRepository}（ADR-0036，
 * infra 的 AgentFileStore 组合逐存储域实现满足这一个接口）。
 * 上下文收缩（截短 / 清空 / 折叠）不住这里——它的决策与记录动词在 context 包的 `ContextManager`
 * （ADR-0037），本类只提供两处接缝：`ledgerPathOf` 让它知道有没有 entry 可写，`adoptView` 收下它
 * 交回的视图。
 * ADR-0035 之后它对账本只说会话的语言：追加收一条收据、记录动词收回一份视图、树导航是对端口的
 * 转发——行、树与施加半都住 infra。曾经的 hold 闸与文件 I/O 是实现自己的内部——端口方法各自对
 * 文件对原子（ADR-0023 修订），domain 连闸的存在都不知道，只见 `UnknownSessionError` 的拒绝。
 */
export class SessionManager {
	/** domain 对存储的唯一端口（ADR-0036；唯一消费者是编排层自己的服务——本类）。 */
	private readonly agentRepository: AgentRepository;

	constructor(sessionManagerOptions: SessionManagerOptions) {
		this.agentRepository = sessionManagerOptions.agentRepository;
	}

	/** 会话文件对所在的 store 目录（端口的布局契约半）：诞生命名与 fork 的写目标从这里拼出。 */
	get storeDir(): string {
		return this.agentRepository.storeDir;
	}

	/**
	 * 一个新 session 的状态，等待第一次追加。
	 *
	 * 不会创建任何文件，也不再创建 store 目录：文件随第一条值得保留的消息出现——诞生的唯一地点是
	 * 端口的 `appendMessage`（诞生闸：首条 user/assistant 消息才建对、快照最后写），而目录由存储实现
	 * 按需创建，所以没人说过的 session 不在盘上留下任何东西，也不在侧栏留下一行。这就是构建状态而不
	 * 写快照的全部意义：store 是对话的记录，没有消息的对话还不是对话。
	 *
	 * `storeDir` 是这次诞生要落进的 store，从本类的端口现取（布局契约的 `storeDir` 半）——「默认真实
	 * home」不再是 domain 的知识（分层重构 §5.2）。`mode` / `selection` 是出生要带的选择（模式指针、
	 * 随消息出发的模型选择）——铸造时一次写上袋：调用方在铸造之前备齐它们，袋出生时就是完整的，没有
	 * 「铸完再改」。选择里的 `model` 是行名，落的快照字段叫 `name`；`thinkingLevel` 缺席落 "off"。
	 *
	 * 代价是在那条首条消息之前 id 无法按址找到：`getSessionFilePathById` 向 store 要一个配对，还没有
	 * 配对的 id 在那里找不到。因此把 id 递出去、之后还要为它负责的调用方，会在那个窗口内持有状态
	 * ——编排层在 `createAndPrompt` 里就持有那么久。
	 */
	createSession(cwd: string, mode?: string, modelSelection?: ModelSelection): Session {
		const session: Session = {
			sessionId: "",
			timestamp: "",
			sessionDirAbsPath: normalizePath(this.storeDir),
			persist: true,
			fileCreated: false,
			settings: {
				cwd: resolvePath(cwd),
				resumable: false,
				...(mode === undefined ? {} : { mode }),
				...(modelSelection === undefined
					? {}
					: {
							model: {
								name: modelSelection.model,
								modelId: modelSelection.modelId,
								thinkingLevel: modelSelection.thinkingLevel ?? "off",
							},
						}),
			},
			messages: [],
			stamps: [],
			leafId: null,
			usage: { ...EMPTY_USAGE_SUMMARY },
			lastStamp: 0,
			loadedInstructions: [],
		};
		newSession(session);
		return session;
	}

	/**
	 * 这个会话的账本已在盘上（袋的 `fileCreated` 就是它）：触盘动词走端口的门，尚未诞生的会话——
	 * 包括 persist 但还没有第一条消息的袋——把变更留在内存里，与「没有对话就没有文件」的规则一致。
	 */
	private static onDisk(session: Session): session is Session & { sessionFileAbsPath: string } {
		return session.persist && session.fileCreated && session.sessionFileAbsPath !== undefined;
	}

	/**
	 * 这个会话的账本此刻在盘上的路径；还没诞生或不落盘时为 undefined。
	 *
	 * `onDisk` 的公开读法：上下文阶梯需要知道「有没有 entry 可写」来决定由端口记录还是域内施加
	 * （ADR-0037），而 persist / fileCreated / 路径三件事实的组合只该在这里拼一次。
	 */
	ledgerPathOf(session: Session): string | undefined {
		return SessionManager.onDisk(session) ? session.sessionFileAbsPath : undefined;
	}

	/**
	 * 追加一条消息作为叶子的孩子并推进叶子，返回追加收据。
	 *
	 * 有文件的会话走端口的 `appendMessage`——它也是诞生的唯一地点：配对不存在且消息是 user 或
	 * assistant 时建对（先写行后写快照），袋上的 `fileCreated` 由收据的 `created` 翻转。行 id 以
	 * 收据为准（撞车时 infra 重发自己的）。这里刻意不接受压缩摘要：检查点在账本里是自己的行，
	 * 记录动词住 context 包的 `ContextManager.recordCompaction`（ADR-0037）。
	 *
	 * 标题随第一条真实的 user 消息定档（压缩检查点按形状是 user turn、按说话者不是，不配命名）：
	 * 截短后写进袋的 setting，随同一次追加落上快照——诞生写入本来就带 `stateOf`，已诞生的文件在
	 * 追加后补一次整体重写。从此快照总有标题，侧栏的冷行不再从账本派生回落；只有改名（`setTitle`）
	 * 换它。截短后为空的正文（附件、空白）不命名——回落占位符由读取方回答。
	 *
	 * 不落盘的会话不走端口：domain 自己生成消息 id（对袋已知的 id 查重）、直接维护袋数组；无文件
	 * 不能移动叶子，leaf 永远推进、永不分叉，所以 `branched` 恒 false。
	 */
	appendMessage(session: Session, message: Message): SessionAppendResult {
		let derivedTitle = false;
		if (session.settings.title === undefined && message.role === "user" && compactionSummaryOf(message) === undefined) {
			const title = shortenTitle(textOf(message.content));
			if (title.length > 0) {
				session.settings.title = title;
				derivedTitle = true;
			}
		}
		if (session.persist && session.sessionFileAbsPath !== undefined) {
			const receipt = this.agentRepository.appendMessage(session.sessionFileAbsPath, message, {
				id: generateId(session),
				record: stateOf(session),
				// 诞生的意图是袋上的事实（ADR-0035）：没诞生过的袋才允许建对——被删会话的陈旧袋
				// 在这一位上被 infra 的复活守卫接住，而不是诈尸成半个会话。
				birth: !session.fileCreated,
			});
			if (receipt.created) session.fileCreated = true;
			// 诞生写入的快照已经在 request.record 里带着刚派生的标题；只在已诞生的文件上补重写
			// （袋与盘的设置半就此对齐——快照是整体重写的，这与 recordMeta 的路径同一份机械）。
			if (derivedTitle && !receipt.created) {
				this.agentRepository.writeSnapshot(session.sessionFileAbsPath, stateOf(session));
			}
			adoptAppend(session, message, receipt);
			return receipt;
		}
		const sessionAppendResult: SessionAppendResult = { id: generateId(session), branched: false, at: Date.now(), created: false };
		adoptAppend(session, message, sessionAppendResult);
		return sessionAppendResult;
	}

	/**
	 * 记录这个 session 最后一次请求的 thinking level，作为快照的当前值。
	 *
	 * 不是账本行：level 是*当前值*，所以 `.json` 快照持有它，它之前是什么的历史刻意消失——从没人
	 * 读过。文件还没诞生的 session 把变更留在内存里；诞生的 `appendMessage` 在首条消息时写快照，
	 * 所以选择得以存活，又不破坏「没有对话就没有文件」的规则。
	 */
	setThinkingLevel(session: Session, thinkingLevel: string): void {
		recordMeta(session, this.agentRepository, (setting) => {
			if (setting.model?.thinkingLevel === thinkingLevel) return false;
			setting.model = { ...(setting.model ?? {}), thinkingLevel };
			return true;
		});
	}

	/**
	 * 记录这个 session 最后一次运行的模型行，作为快照的当前值。
	 *
	 * `name` 是行的身份——见 `ModelConfig`——所以后来把「这个 session 在哪个模型上」变回一行靠的就是它。
	 * 不是账本行：选择是*当前值*，快照只持有生效的东西。重命名刻意不归这里管：重命名是同一个模型换了
	 * 个名字，由旧名构建的 ref 已经有了着落。
	 */
	setModel(session: Session, name: string, modelId: string): void {
		recordMeta(session, this.agentRepository, (setting) => {
			if (setting.model?.name === name && setting.model.modelId === modelId) return false;
			setting.model = { ...(setting.model ?? {}), name, modelId };
			return true;
		});
	}

	/**
	 * 从袋重写快照，无论变更检测器怎么想。
	 *
	 * setter 的闸门拿袋作比较——袋是每个读者回答的来源——所以已在袋里、还没到盘上的变更会无声地
	 * 通过闸门：盘上持有的是 session 最后一次落盘的选择，袋里生效的可以与它不同。这是逃生口：整个
	 * 袋在一次原子重写里进快照。文件还没诞生的 session 保持袋原样；诞生写入会整体带上它。
	 */
	flushState(session: Session): void {
		if (session.persist && session.fileCreated && session.sessionFileAbsPath !== undefined) {
			this.agentRepository.writeSnapshot(session.sessionFileAbsPath, stateOf(session));
		}
	}

	/**
	 * 把 session 指到一个模式上，或指回全局默认。
	 *
	 * 指针是会话持有的一个选择，与模型选择遵循同一契约：写的是名字，值在每次读取时活态解析
	 * （ADR-0018）。`undefined` 即「跟随全局默认」——「默认」模式的落盘形态就是缺席，所以「从未
	 * 选择」和「选了默认」在盘上不可区分，这正是两者语义相同的诚实写法。
	 */
	setMode(session: Session, mode: string | undefined): void {
		recordMeta(session, this.agentRepository, (setting) => {
			if (setting.mode === mode) return false;
			setting.mode = mode;
			return true;
		});
	}

	/**
	 * 记录账本尾部有没有没跑完的事，作为快照的展示缓存（ADR-0070）。
	 *
	 * 不是选择也不是账本行：`resumableOf` 才是权威，这个字段只是给列表的冷扫描省一次完整重放。
	 * run 的结束清扫写它——挂起、中断与失败写 true，正常收尾写 false；回答从不写，因为 call 在
	 * 恢复 run 收尾它之前一直悬空。只有翻转才付一次重写，且只有 true 才会到盘上（{@link stateOf}）。
	 */
	setResumable(session: Session, resumable: boolean): void {
		recordMeta(session, this.agentRepository, (setting) => {
			if (setting.resumable === resumable) return false;
			setting.resumable = resumable;
			return true;
		});
	}

	/**
	 * 记录会话自己的名字，盖过派生的那个。
	 *
	 * 标题预期已被截短——接收用户输入的端点在到达这里之前先过 {@link shortenTitle}，所以落进快照的
	 * 就是一行会显示的。不是账本行：名字是关于 session 的事实，不是关于某一条路径的事实（ADR-0008
	 * 从文件顺序论证出的读法），快照直接陈述它。
	 */
	setTitle(session: Session, title: string): void {
		recordMeta(session, this.agentRepository, (setting) => {
			if (setting.title === title) return false;
			setting.title = title;
			return true;
		});
	}

	/**
	 * 把一次重投影视图收进袋：messages / stamps / leafId / usage / firstUserText / lastStamp /
	 * loadedInstructions 整体替换——无镜像、无漂移。视图由这一次调用拥有、用完即弃，袋拿走的正是
	 * 它的形状。
	 *
	 * 公开是给编排层的接缝：`ContextManager.prepare` 交回的视图由它收进袋（ADR-0037），上下文
	 * 收缩的记录动词不再经过本类。
	 */
	adoptView(session: Session, sessionLedgerView: SessionLedgerView): void {
		session.messages = sessionLedgerView.messages;
		if (sessionLedgerView.checkpointRowId === undefined) delete session.checkpointRowId;
		else session.checkpointRowId = sessionLedgerView.checkpointRowId;
		session.stamps = sessionLedgerView.stamps;
		session.leafId = sessionLedgerView.leafId;
		session.usage = sessionLedgerView.usage;
		if (sessionLedgerView.firstUserText === undefined) delete session.firstUserText;
		else session.firstUserText = sessionLedgerView.firstUserText;
		session.lastStamp = sessionLedgerView.lastStamp;
		session.loadedInstructions = sessionLedgerView.loadedInstructions;
	}

	/**
	 * 记录不拥有消息行的模型开销，归因于 `model` 上的 `operation`。
	 *
	 * 整笔开销由写入方求和——一次委托在自己的会话记录上跑很多请求，这个文件要的是总数，不是收据
	 * 清单。零 usage 的记录由调用方自行跳过：一条行值一行，什么都没花的开销不值得占一行。
	 */
	appendUsage(session: Session, operation: string, model: string, usage: Usage): void {
		if (SessionManager.onDisk(session)) {
			this.adoptView(session, this.agentRepository.recordUsage(session.sessionFileAbsPath, { operation, model, usage }));
			return;
		}
		session.usage = addUsageSummary(session.usage, usage);
	}

	/**
	 * 记录一条懒加载的项目指示（ADR-0101）。写侧（`instructions/manager.ts` 的 `instructionsBelow`）
	 * 把已经套好外框的正文交进来，本方法只决定它落在哪里。
	 *
	 * 有账本的会话走端口的 `recordInstructionLoaded`：一行第七种状态行挂在当前叶子之下，重投影把它
	 * 变成窗口里的一条 user 消息——没有行 id，与压缩摘要同一先例（它是状态的投影，不是一条消息行）。
	 * 袋经 `adoptView` 整体收下新视图，`messages` 与 `stamps` 仍逐位对齐。不落盘的会话没有 entry 可
	 * 写，合成的同形消息直接推进袋：同样没有 id、同样推进 `lastStamp` 与「已加载」列表，语义一致，
	 * 只是不落盘。
	 */
	recordInstructionLoaded(session: Session, record: { absPath: string; text: string }): void {
		if (SessionManager.onDisk(session)) {
			this.adoptView(session, this.agentRepository.recordInstructionLoaded(session.sessionFileAbsPath, record));
			return;
		}
		const timestamp = Date.now();
		session.messages.push({ role: "user", content: [{ type: "text", text: record.text }], timestamp });
		session.stamps.push(timestamp);
		if (timestamp > session.lastStamp) session.lastStamp = timestamp;
		session.loadedInstructions.push(record.absPath);
	}

	/**
	 * 日志的分支图（{@link BranchGraph}）——对端口 `branchGraph` 的转发。
	 *
	 * 主 list 是活跃链上的 user 消息，`branches` 是离开它的每条路。遍历覆盖**每一条**行而不只是
	 * 活跃链的，这让树成为对话的属性而不是叶子当前位置的属性。不落盘的会话没有树可导航：leaf
	 * 永远推进，主 list 为空、分支不存在。
	 */
	getBranchGraph(session: Session): BranchGraph {
		if (SessionManager.onDisk(session)) {
			return this.agentRepository.branchGraph(session.sessionFileAbsPath);
		}
		return { main: [], branches: [] };
	}

	/**
	 * `entryId` 所根的子树的最深 tip：那条工作线会从哪里恢复。
	 *
	 * 对端口 `load(at)` 的转发——`descend` 让实现从该行走到 tip，位置不写盘。目标未知以
	 * `Entry <id> not found` 拒绝。
	 */
	getBranchTip(session: Session, entryId: string): string {
		if (SessionManager.onDisk(session)) {
			return this.agentRepository.load(session.sessionFileAbsPath, { id: entryId, descend: true }).view.leafId ?? entryId;
		}
		if (!session.messages.some((message) => message.id === entryId)) throw new Error(`Entry ${entryId} not found`);
		return entryId;
	}

	/**
	 * 把叶子移到更早的条目，让下一次追加从那里开一条新分支；`descend` 让叶子落到该子树最新的 tip。
	 * 返回移动后的叶子位置。
	 *
	 * 什么都不修改、什么都不删除：旧叶子之后的条目仍在文件里，仍可按 id 到达，只是不再位于活跃
	 * 分支上。位置真的改变时端口写一条 leaf 记录，这让重开文件的进程能把叶子放回对话去过的位置。
	 * 不落盘的会话直接挪叶——位置只活在袋上，没有记录要写。
	 */
	branch(session: Session, branchFromId: string, descend = false): string | null {
		if (SessionManager.onDisk(session)) {
			this.adoptView(session, this.agentRepository.moveLeaf(session.sessionFileAbsPath, branchFromId, descend));
			return session.leafId;
		}
		if (!session.messages.some((message) => message.id === branchFromId)) throw new Error(`Entry ${branchFromId} not found`);
		session.leafId = branchFromId;
		return branchFromId;
	}

	/** 把叶子移到第一条之前，下一次追加就成为新的根。 */
	resetLeaf(session: Session): void {
		if (SessionManager.onDisk(session)) {
			if (session.leafId === null) return;
			this.adoptView(session, this.agentRepository.moveLeaf(session.sessionFileAbsPath, null));
			return;
		}
		session.leafId = null;
	}

	/**
	 * session 在盘上的快照记录的模型和 thinking level，从未选择时各自为 undefined。
	 *
	 * 对要提交一个选择的调用方，写入基线是盘上的副本而不是袋：袋已经带着生效的选择，拿它比较等于
	 * 自己比自己，永远看不出差异。每次调用现读而不是缓存，所以基线就是文件自己的。文件还没诞生的
	 * session 没有快照可读，以空记录回答——诞生写入会整体带上袋。
	 */
	recordedOnDisk(session: Session): { model?: { name: string; modelId: string }; thinkingLevel?: string } {
		if (!session.fileCreated || session.sessionFileAbsPath === undefined) return {};
		return recordedModelOf(sessionSettingOf(this.agentRepository.readSnapshot(session.sessionFileAbsPath)).model);
	}

	/**
	 * 这个 session 当前所在的模型和 thinking level，从未选择时各自为 undefined。
	 *
	 * 与每次读取共享同一个答案（{@link recordedSelectionOf}）：文件级函数是它，这里只是点名转发。
	 */
	getRecordedSettings(session: Session): { model?: { name: string; modelId: string }; thinkingLevel?: string } {
		return recordedSelectionOf(session);
	}

	/**
	 * 本 session 最后记录的工具选择：模式指针，缺席即「从未选择」。
	 *
	 * undefined 是有意义的，而且正是这个方法要保住的东西：从未选择的 session 以默认值打开，选过的
	 * session 完全按用户留下的样子重开。快照是完整的答案，所以这里读的是 session 而不是分支——这也是
	 * 两文件拆分改变的地方：移动叶子不再切换这个值，因为它是 session 的，不是分支的。
	 */
	getRecordedToolConfig(session: Session): { mode?: string } {
		return { mode: session.settings.mode };
	}

	/**
	 * `.json` 快照的扁平形状，从 session 的重组 setting 重建：身份和当前选择。构建出的 session 上
	 * 始终存在。
	 */
	getState(session: Session): SessionRecord {
		return stateOf(session);
	}

	/**
	 * 会话自己的名字：有记录的标题就用它，否则用视图的第一条 user 消息，否则占位符。
	 *
	 * 记录的标题来自快照，那个安放是刻意的：左列每个 session 画一行，不按路径画，所以人给会话起的
	 * 名字不会因为叶子移动就不再是他的——这正是 ADR-0008 论证的读法，现在由格式直接陈述，而不是从
	 * 文件顺序重建。回落用袋的 `firstUserText`（ADR-0035）——活跃链第一条「截短后非空」的 user
	 * 消息原文，把最旧的一个 turn 压缩掉也仍然不能重命名会话。
	 */
	getTitle(session: Session): string {
		if (session.settings.title !== undefined) return session.settings.title;
		if (session.firstUserText !== undefined) {
			const title = shortenTitle(session.firstUserText);
			if (title.length > 0) return title;
		}
		return "新会话";
	}

	/**
	 * 把 id 指名的 session 重放成本次调用拥有的袋：不注册、不缓存，用完由调用方丢弃。
	 *
	 * 这是冷路径，也是唯一的一条：本进程正在跑的 session 经其 orchestrator 持有的袋写入（`Agent`
	 * 的表），绝不通过重放它的文件——快照是整体重写的，一个过期的袋会把那个 session 的 turn 刚记下
	 * 的东西回滚掉。它回答的是一次已经完成的诞生：`.json` 快照是诞生的提交标记，所以与它匹配的 id
	 * 意味着旁边有一条 `.jsonl`，两个文件都不认的 id 会被本 store 的每个读者共用的那句话拒绝。存在
	 * 却打不开的配对由端口的 `load` 自己清除（先 prune 再以 {@link UnknownSessionError} 拒绝），所以
	 * 这是一次可能会删除文件的读取——闸与 revive 语义住实现内部，冷路径对它的相遇原样。
	 *
	 * 冷写入是两步不是三步——先这里拿袋，再一个 setter，setter 自己写文件（`setTitle` 记录 state，
	 * 记录即持久化）。没有第三个要记住的 persist 动词，也没有要冲刷的脏状态。
	 */
	open(id: string): Session {
		const absPath = this.agentRepository.locate(id);
		if (absPath === undefined) throw new UnknownSessionError(id);
		return fillSession(absPath, this.agentRepository);
	}

	// =========================================================================
	// 构建与发现
	// =========================================================================

	/**
	 * 把一个 session 的一个分支复制成它源旁边的一个新 session，并指名写了什么。
	 *
	 * `entryId` 是分支结束的条目，null 表示整份日志。被复制
	 * 的条目保留源写入的 id 和 parent 链接，这让 fork 能追溯回它来的地方。快照的当前值整体随行——
	 * title、model、level、tool config 和 resumable 标记，因为停在闸门处或中断的 session 的 fork 也
	 * 复制账本尾部的尾巴——因为那些现在是 session 自己的值，不是分支重放能恢复的条目。工作目录取源
	 * header 自己的：fork 写在它的源住的地方，也不要求调用方重放文件去了解那里是哪。
	 *
	 * 源半是**哑读**（不走 `load` 的 prune 编排——今天 fork 不 prune，复用它会是行为变化），链复制
	 * 与两文件诞生都住端口的 `forkLedger`。fork 不填充任何东西也不注册任何东西——文件就是它返回的
	 * 全部，新 session 的第一个袋来自它的第一次 {@link open}，后者读取刚写下的配对。两个文件都在
	 * 返回前同步写完，所以这里递出去的 id 在调用方拿到时已经可以打开。
	 */
	forkFrom(sourcePathInput: string, entryId: string | null): { sessionId: string; sessionFileAbsPath: string } {
		const absSourceJsonl = resolvePath(sourcePathInput);
		const sourceMeta = this.agentRepository.readSnapshot(absSourceJsonl);

		// header 是 cwd 的唯一权威：它为源的各工具指名了工作框架，fork 活在同一段对话里，所以
		// 保留同一个框架。
		const absCwd = resolvePath(sourceMeta.cwd);
		// store 是扁平的，所以 fork 落在所有其他 session 旁边；它属于哪个项目随它复制的快照走，
		// 不随它所在的目录走。
		const absDir = this.agentRepository.storeDir;

		const newSessionId = createSessionId();
		const timestamp = new Date().toISOString();
		const absNewSessionFile = newSessionPairPath(absDir, newSessionId);
		const sessionRecord: SessionRecord = {
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			timestamp,
			cwd: absCwd,
			...(sourceMeta.title === undefined ? {} : { title: sourceMeta.title }),
			...(sourceMeta.model === undefined ? {} : { model: sourceMeta.model }),
			...(sourceMeta.thinkingLevel === undefined ? {} : { thinkingLevel: sourceMeta.thinkingLevel }),
			...(sourceMeta.mode === undefined ? {} : { mode: sourceMeta.mode }),
			...(sourceMeta.resumable === true || sourceMeta.pendingApproval === true ? { resumable: true } : {}),
		};
		this.agentRepository.forkLedger(absSourceJsonl, absNewSessionFile, entryId, sessionRecord);

		return { sessionId: newSessionId, sessionFileAbsPath: absNewSessionFile };
	}

	/**
	 * store 的发现半：一次扫描配好全部文件，再为每个会话构建一行。
	 *
	 * 冷半是端口的 `getSessionPairList`（readdir + 配对 + prune + 空流检测，infra）；行的两半——快照的
	 * 身份字段与 `mtimeOf` 的文件时间——都是对文件表面的读取，逐行同步回答。
	 */
	private async listFromStore(signal?: AbortSignal): Promise<SessionRow[]> {
		signal?.throwIfAborted();
		try {
			const pairs = await this.agentRepository.getSessionPairList();
			// 行构建是同步的（快照 + stat，两半都是文件表面）：整表一次成形，不再逐行并发。
			return pairs
				.map((pair) => buildSessionRow(this.agentRepository, pair.absJsonl, pair.record))
				.filter((row): row is SessionRow => row !== null);
		} catch {
			signal?.throwIfAborted();
			return [];
		}
	}

	/**
	 * 为 `cwd` 存储的每个 session，最近活动优先。
	 *
	 * store 持有所有项目的 session，所以目录是一个过滤器而不是一个位置：每个候选自己的快照说它属于
	 * 哪个目录，比较的就是那个值——不是它碰巧坐落的文件夹，后者已不再指名一个项目。扫描范围仍按
	 * store 的规模走，但回答只含被问的那个目录。
	 */
	async getSessionRowList(cwdInput: string, signal?: AbortSignal): Promise<SessionRow[]> {
		const cwd = resolvePath(cwdInput);
		const sessions = (await this.listFromStore(signal)).filter((session) =>
			sessionCwdMatches(session.cwd, cwd),
		);
		return sortSessionRows(sessions);
	}

	/**
	 * `cwd` 目录下的 session，各带自己的行——侧栏分组用的那一份。
	 *
	 * store 不再摆出分组（一个扁平目录装下所有项目的 session），所以分组在这里从每个 session 自己
	 * 的快照推导：session 启动时的 `cwd` 就是其分组的 key（行在建的时候已把它 resolve 过，见
	 * `buildSessionRow`）。过滤之后至多剩一组——分组形状保留，是因为窗口与 REST 回退共用同一条
	 * 渲染路径，不需要第二套形状。
	 *
	 * 分组的规则本身不住这里：`groupSessionsByDirectory` 是它与窗口共用的那一份。本方法只决定政策
	 * ——取哪些行（不属于 `cwd` 的行被丢弃；header 没指名目录的 session 也被丢弃，而不是显示成一个
	 * 无头的组）。
	 */
	async getSessionGroupList(cwdInput: string, signal?: AbortSignal): Promise<SessionGroup[]> {
		const cwd = resolvePath(cwdInput);
		const sessions = (await this.listFromStore(signal)).filter(
			(session): session is SessionRow & { cwd: string } =>
				session.cwd !== undefined && session.cwd !== "" && sessionCwdMatches(session.cwd, cwd),
		);
		return groupSessionsByDirectory(sessions);
	}

	/**
	 * 一个 session id 指名的那一行，来自持有它的任何目录，没有文件指名时为 `undefined`。
	 *
	 * 列表为所有 session 一次性回答同一个问题，在恰好只有一个 session 变化时是错误的代价——刚创建
	 * 的、刚 fork 的、或 store 手工捡回来的一个。所以这里定位那一个 session 并只解析它：一个 session
	 * 出现的代价是一次快照读取加一次 stat，而不是对整台机器的一次扫描。
	 */
	async getSessionRowById(id: string, signal?: AbortSignal): Promise<SessionRow | undefined> {
		signal?.throwIfAborted();
		const absPath = this.agentRepository.locate(id);
		if (absPath === undefined) return undefined;
		// 定位那一半是快照读取，尽力而为：读不了或版本不对的文件不把其他 session 藏起来，也只让
		// 这一行缺席。
		let sessionRecord: SessionRecord;
		try {
			sessionRecord = this.agentRepository.readSnapshot(absPath);
		} catch {
			return undefined;
		}
		return buildSessionRow(this.agentRepository, absPath, sessionRecord) ?? undefined;
	}

	/**
	 * 一个 session id 指名的条目流路径——一次存在性检查，不是一次搜索。
	 *
	 * store 是扁平的、id 就是地址（`<id>.jsonl`）：流旁边的 `.json` 快照是诞生的提交标记，它的存在
	 * 才是「配对存在」的那一半。快照没了的名字回答 `undefined`，每个调用方读作「没有这个 session」；
	 * 流没了的快照是一次半途夭折的诞生，端口的 `load` 被要求打开它时会清除。查找走端口
	 * （`locate`，含实现自己的旧布局迁移）。
	 */
	getSessionFilePathById(id: string): string | undefined {
		return this.agentRepository.locate(id);
	}

	/**
	 * 删除一个 id 指名的 session，来自持有它的任何目录。
	 *
	 * 一个 session，不是一个目录：一个目录的 session 共享一个 store，比一个 session 的两个文件更宽的
	 * 任何东西都是另一段对话的会话记录。对未知 id 抛异常而不是回答「早已不在」，把两种失败分开
	 * ——调用方决定第二次删除意味着什么，hub 把它变成客户端能展示的状态码。
	 *
	 * 纯端口转发：两步 rm 的顺序（先删提交标记、后删流）、闸罩全程与 `closing` 的立起、removeGate
	 * 测试缝，都是存储实现的内部（ADR-0023 修订：hold 下沉 infra）；domain 只见「未知 id 以
	 * {@link UnknownSessionError} 拒绝」的承诺。
	 */
	async remove(id: string): Promise<void> {
		await this.agentRepository.remove(id);
	}

	/**
	 * 这个会话的删除是否正跨着闸：闸条目上立着 `closing` 的那一拍。
	 *
	 * 删除的同步存在性检查要问的正是它——state 可能还在盘上（unlink 尚未落地）而删除已在闸内
	 * 进行，「第二次删除也是 404」靠这里成立，而不是靠赌 unlink 的时机：202 应答先到的否决式
	 * 删除，从进闸的那一拍起就该把一切后续的存在性检查答成「没有这个会话」（ADR-0023）。
	 */
	isClosing(id: string): boolean {
		return this.agentRepository.isDeleting(id);
	}

	// ---------------------------------------------------------------------------- 会话簇设置

	/**
	 * 新会话的默认配置，`sessions.json` 补默认后的视图（设置归属重构 spec §5；ADR-0044 起从两条
	 * 队列扩成新会话默认的全份）。
	 *
	 * 无状态门面：每次调用都现读，调用之间什么都不保留。首次读取触发旧 `settings.json` 的一次性
	 * 迁移（spec §4.2），`model` 键按键迁移自 `models.json` / 旧 `settings.json`（ADR-0044）；
	 * 会话自己的队列选择不在这里——它们在会话 `.json` 快照的设置半（`Session.settings`）上，
	 * 本票完全不动那份格式。
	 */
	sessionDefaults(): SessionDefaultSetting {
		const layer = this.sessionDefaultsLayer();
		return {
			...(stringOrUndefined(layer.model) === undefined ? {} : { model: stringOrUndefined(layer.model) }),
			...(stringOrUndefined(layer.thinkingLevel) === undefined
				? {}
				: { thinkingLevel: stringOrUndefined(layer.thinkingLevel) }),
			...(stringOrUndefined(layer.mode) === undefined ? {} : { mode: stringOrUndefined(layer.mode) }),
			steeringMode: queueModeOr(layer.steeringMode, DEFAULT_GLOBAL_SETTINGS.steeringMode),
			followUpMode: queueModeOr(layer.followUpMode, DEFAULT_GLOBAL_SETTINGS.followUpMode),
		};
	}

	/**
	 * 应用一次会话簇设置的变更，返回前写盘。写路径是 spec §4.3 的三条纪律（ADR-0028：按
	 * 持有者各自内联实现）：写前重读、只动被点名的字段（键都是标量，整体替换）、未知键原样
	 * 保留。
	 *
	 * 补丁值按原样落盘，值的规范化发生在读取半——文件是手可写的，读取者负责吸收坏值，与其他
	 * 持有者的分层一致。
	 */
	applySessionDefaults(patch: {
		model?: string;
		thinkingLevel?: string;
		mode?: string;
		steeringMode?: QueueMode;
		followUpMode?: QueueMode;
	}): void {
		const named = Object.entries(patch).filter(([, value]) => value !== undefined);
		if (named.length === 0) return;
		// 写前重读（迁移语义含在读取里）：只点名一个键的补丁不得弄丢另一个键在盘上的值。
		const updated: Record<string, unknown> = { ...this.sessionDefaultsLayer() };
		for (const [field, value] of named) updated[field] = value;
		this.agentRepository.write("sessions.json", updated);
	}

	/**
	 * 会话簇设置所在的层：先保证迁移发生，再读自己的文件。缺失的文件是一个空层；读不出 JSON 的
	 * 文件被拒绝、从不被覆盖——与 ADR-0028 对各持有者文件的裁定同一立场。文件名是簇知识
	 * （`sessions.json`，经端口的文件名参数递给实现，spec §4.2）。
	 */
	private sessionDefaultsLayer(): Record<string, unknown> {
		this.migrateSessionDefaultsOnce();
		return this.agentRepository.read("sessions.json") ?? {};
	}

	/**
	 * 读时迁移（spec §4.2，ADR-0044 起按键裁决）：迁移编排（什么时候迁、捡哪些键）是簇知识，
	 * 留在持有者里；实现不懂「settings.json 是 legacy」。
	 *
	 * 两笔迁移，各查各的键：
	 *
	 * 1. **队列模式（整文件首迁，spec §4.2 原样）**：`sessions.json` 尚不存在、旧 `settings.json`
	 *    存在时，从旧文件捡走自己的簇。字段全缺省也要写，把「迁移过」变成磁盘事实，避免旧文件
	 *    日后复活。
	 * 2. **`model`（按键迁移，ADR-0044）**：`sessions.json` 缺这个键时，从 `models.json` 的
	 *    `defaultModel` 捡（defaultModel 曾住模型簇），其次从旧 `settings.json` 的 `model` 捡；
	 *    捡到非空字符串才写入。键已在（本票早已迁过或用户手编）时两份来源都被忽略。
	 *
	 * 旧文件本身永不删除、永不写入；没有东西可捡时一个字节都不写。
	 */
	private migrateSessionDefaultsOnce(): void {
		const existing = this.agentRepository.read("sessions.json");
		const layer: Record<string, unknown> = { ...(existing ?? {}) };
		let changed = false;
		if (existing === undefined) {
			// 旧文件读不出 JSON 时同样拒绝——与今天 readJsonLayer 对两份文件的裁定一致。
			const legacy = this.agentRepository.read("settings.json");
			if (legacy !== undefined) {
				layer.steeringMode = queueModeOr(legacy.steeringMode, DEFAULT_GLOBAL_SETTINGS.steeringMode);
				layer.followUpMode = queueModeOr(legacy.followUpMode, DEFAULT_GLOBAL_SETTINGS.followUpMode);
				changed = true;
			}
		}
		if (!("model" in layer)) {
			const models = this.agentRepository.read("models.json");
			const legacy = this.agentRepository.read("settings.json");
			const picked = stringOrUndefined(models?.defaultModel) ?? stringOrUndefined(legacy?.model);
			if (picked !== undefined) {
				layer.model = picked;
				changed = true;
			}
		}
		if (changed) this.agentRepository.write("sessions.json", layer);
	}
}

/**
 * 非空字符串或 undefined：空白与坏类型都读作缺席。会话簇设置的可选标量键（`model` /
 * `thinkingLevel` / `mode`）用它补默认——文件是手可写的，读取者负责吸收坏值。
 */
function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * pi-agent-core 认识的两种队列模式；其他取值回落 `fallback`。
 *
 * 随会话簇搬进本文件（spec §5：类型与规范化函数随簇搬迁）。默认值本身留守
 * `types.ts` 的 `DEFAULT_GLOBAL_SETTINGS`。
 */
export function queueModeOr(value: unknown, queueMode: QueueMode): QueueMode {
	return value === "all" || value === "one-at-a-time" ? value : queueMode;
}

/** 最近活动优先，在副本上排，两个调用方不会互相重排对方的视图。 */
function byModified(rows: readonly SessionRow[]): SessionRow[] {
	return [...rows].sort((a, b) => (b.modifyTime ?? 0) - (a.modifyTime ?? 0));
}

/**
 * 会话的名字：第一条带文本的 user 消息，为选择器截短。
 *
 * 从会话记录派生而不是存储，所以它跟随仍在被写入的 session，且首条消息变化时不需要迁移。
 */
export function deriveTitle(messages: readonly Message[]): string {
	for (const message of messages) {
		if (message.role !== "user") continue;
		// 压缩检查点按形状是 user turn，按说话者不是；context 从一个检查点开始的恢复 session，不能被
		// 它保留的摘要命名。
		if (compactionSummaryOf(message) !== undefined) continue;
		// 懒加载的项目指示同样按形状是 user turn、按说话者不是（ADR-0101）：应用注入的上下文不配
		// 命名一场对话。
		if (nestedInstructionOf(message)) continue;
		const text = shortenTitle(textOf(message.content));
		if (text.length > 0) return text;
	}
	return "新会话";
}

/**
 * 截短标题的唯一规则：先折叠空白，再在 72 字符处切断。
 *
 * 共享而不是写两遍，因为调用方对*哪一*字符串被截短回答着不同的问题——活 session 走视图，扫描走
 * 文件，重命名端点截用户的输入——标题在这些世界之间跳来跳去的行，正是这个共享要阻止的闪烁。导出
 * 是因为存储重命名的端点是 controller 的，规则必须是 store 的，不是调用方的副本。
 */
export function shortenTitle(text: string): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return collapsed.length > 72 ? `${collapsed.slice(0, 69)}...` : collapsed;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => {
			if (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text") {
				return String((block as { text?: unknown }).text ?? "");
			}
			return "";
		})
		.join(" ");
}
