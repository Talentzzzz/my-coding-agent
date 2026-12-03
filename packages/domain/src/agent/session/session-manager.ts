import { randomUUID } from "node:crypto";
// 会话行的公开词汇（SessionRecord / 侧栏行族 / 分支族）住根 types.ts（agent 包的限界上下文，
// 2026-11-24 起本包没有 types.ts；被 case/protocol 与 infra 经包出口消费）——`SessionLedgerView`
// 与它们同住一份。ADR-0106 起行词汇（SessionEntry 族）也回到这里：账本的行与树是 domain 的词汇，
// 施加半（投影/截短/清空/切口）住同包的 ledger.ts / branch.ts，infra 只做 JSONL 与文件对机械。
// 路径语义与设置默认值也在同一份根 types.ts 上（它是运行期叶子：对外只递类型与常量），持有者回落
// 常量、编排层装配持有者，箭头只朝一个方向流——顶层求值也安全。`AGENT_HOME`/`settingsPath` 已随
// 端口化迁出 domain（分层重构 §2.3）：存储与设置文件走注入的 AgentRepository（ADR-0036）。
import {
	compactionSummaryOf,
	DEFAULT_GLOBAL_SETTINGS,
	EMPTY_USAGE_SUMMARY,
	groupSessionsByDirectory,
	resolvePath,
	uuidv7,
	type QueueMode,
} from "../types.ts";
import type {
	BranchGraph,
	CompactionEntry,
	InstructionEntry,
	LeafEntry,
	Message,
	MessageEntry,
	ModelSelection,
	Session,
	SessionAppendResult,
	SessionDefaultSetting,
	SessionEntry,
	SessionGroup,
	SessionHistory,
	SessionLedgerView,
	SessionManagerOptions,
	SessionRow,
	SessionRecord,
	SessionRecordPatch,
	Usage,
	UsageEntry,
} from "../types.ts";
import type { AgentRepository } from "../agent-repository.ts";
import { branchGraphOf, sessionHistoryPageOf, subtreeTipIn } from "./branch.ts";
import {
	applyEntryToMessages,
	chainOf,
	indexSessionEntries,
	leafIdOf,
	recordedLeafOf,
	sessionViewOf,
	usageOf,
} from "./ledger.ts";
import { shortenTitle, textOf } from "./title.ts";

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
 * ADR-0106 起重新是 domain 的词汇（ADR-0035 曾把它们下沉 infra）。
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

/**
 * 袋中未被任何行占用的短 id。候选 id 由 infra 对整份文件复核，撞车时以收据为准。
 *
 * 袋只持链（ADR-0106），所以这里只对**链上**的 id 去重：撞到链外的 id（被放弃的分支上的行）由端口
 * 在闸内改发自己的，收据为准——行为与袋持全量行时一样，只是去重面变窄了。
 */
function generateId(session: Session): string {
	const known = new Set<string>();
	for (const entry of session.entries) known.add(entry.id);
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
 * 行的全部事实来自两个文件的「表面」：身份字段——id、cwd、标题——来自 `.json` 快照（标题随首条
 * user 消息落档，见 {@link SessionManager.appendMessage}）；活动时间是端口的 `mtimeOf`——账本流自己
 * 的文件修改时间，与资源管理器同一问法，不读内容。压缩、移叶这些非消息行也抬它，这是选定的裁定：
 * 文件动过就是活动。
 *
 * 扫描的调用方（`getSessionPairList`）已配好文件并清除了打不开的，所以这里拿到 state 就意味着这是本构建能
 * 打开的 session；stat 拒绝（文件在扫描与读行之间消失）让这一行缺席。运行/重试阶段在结构上就是
 * 不可能的——它们没有存储形态；活值由持有 host 的调用方从进程内快照覆盖。冷行一律报 `idle`，
 * 审批只属于活进程（ADR-0070）；ADR-0113 起行上也不再有点亮「可继续」的展示缓存。
 */
function buildSessionRow(agentRepository: AgentRepository, id: string, sessionRecord: SessionRecord): SessionRow | null {
	try {
		return {
			id: sessionRecord.id,
			// 路径在这里解析一次（行是分组的键，见 `groupSessionsByDirectory`）：手写的会话文件里那个
			// 工作目录可能是 `~` 或 shell 风格的盘符路径，两侧的分组都只认这一个值。
			cwd: sessionRecord.cwd === "" ? "" : resolvePath(sessionRecord.cwd),
			modifyTime: agentRepository.mtimeOf(id),
			title: sessionRecord.title ?? "新会话",
			phase: "idle",
		};
	} catch {
		return null;
	}
}

function sortSessionRows(sessions: SessionRow[]): SessionRow[] {
	return sessions.sort((a, b) => (b.modifyTime ?? 0) - (a.modifyTime ?? 0));
}

/**
 * session 记录的选择：模型与 thinking level，各自缺席即「从未选择」。
 *
 * 这个函数服务于必须区分「session 选了 off」和「session 从未选择」的调用方——组合的设置
 * （编排层的 `resolveSettings`，`agent.ts`；ADR-0040）与装配环节，它决定存储值能否盖过设置文件。
 * 选择从**盘上 record** 读（ADR-0113：袋上不再有它们），链只提供弱回落：模型回落到投影视图的最后
 * 一条 assistant 消息，它只可能指名用户没给过名字的行。这次遍历按构造就是分支相对的，但只有回落是：
 * 快照的值是 session 级的，移动叶子不再切换它们。
 */
export function recordedSelectionOf(
	sessionRecord: SessionRecord,
	entries: readonly SessionEntry[],
): { model?: { name: string; modelId: string }; thinkingLevel?: string } {
	const recorded: { model?: { name: string; modelId: string }; thinkingLevel?: string } = {
		...(sessionRecord.model === undefined ? {} : { model: { ...sessionRecord.model } }),
		...(sessionRecord.thinkingLevel === undefined ? {} : { thinkingLevel: sessionRecord.thinkingLevel }),
	};
	if (recorded.model === undefined) {
		// 用量不参与选择：投影只读链，所以这里不必为一份视图读一遍文件。
		for (const message of sessionViewOf(entries, EMPTY_USAGE_SUMMARY).messages) {
			if (message.role === "assistant") recorded.model = { name: message.model, modelId: message.model };
		}
	}
	return recorded;
}

/**
 * 把一个 session 的两个文件重放成新的 {@link Session}：把盘上的会话变成 session 操作所作用状态的
 * 唯一入口。
 *
 * 入口只收 **id**（ADR-0110）：这两个文件放在哪儿、叫什么名字、怎么配对，是端口实现的布局知识，
 * domain 既不拼路径也不问路径。`.json` 快照给出身份（`cwd`）；`.jsonl` 经端口的 `load` 交回**全部
 * 行**（ADR-0106），但袋只收**叶子的那条链**（ADR-0106）：先用 `recordedLeafOf` 按文件序定位叶子，
 * 再用 `chainOf` 取根 → 叶子那一段，全量行只在这一次重放里活一瞬、不落袋。被放弃的分支仍在盘上，
 * 树与历史由 `readEntries` 现读。重放本身（配对检查、版本拒绝、打不开配对的 prune）是端口契约，
 * 这里只做袋的构建——纯数据。快照上的当前值与整份文件的用量都不进袋（ADR-0113）：前者向端口现读，
 * 后者由 `viewOf` 现折。
 */
export function fillSession(sessionId: string, agentRepository: AgentRepository): Session {
	const { record, entries: allRows } = agentRepository.load(sessionId);
	// 链只活一个重放：`allRows` 在这里收窄成叶子链，之后盘才是树的家（ADR-0106）。叶子是重放
	// 得到的落点，链是它到根的那一段；袋上不另存叶子，链尾就是它（ADR-0112）。
	const chain = chainOf(indexSessionEntries(allRows), recordedLeafOf(allRows));
	return { sessionId, cwd: record.cwd, entries: chain };
}

/**
 * 在 `session` 里开始一个全新的 session，丢弃它原来持有的一切，保留工作目录。
 *
 * `SessionManager.createSession` 是它仅有的调用方：袋在这里诞生，之后的每次写入都走服务的 append 方法。
 * 这里只定 id、清空链——文件落在哪、第一次写入何时创建它们，是端口实现的事（ADR-0111）：袋上没有
 * 「诞生没有」的字段可翻，也没有出生要带的选择可写（那属于 record，由 `beginSession` 登记）。
 */
function newSession(session: Session): void {
	session.sessionId = createSessionId();
	session.entries = [];
}

/**
 * 追加的消息推进袋：行入链（链尾因此就是新叶子）。
 *
 * 叶子不另记：链尾就是它（ADR-0112）。用量不在这里折（ADR-0113：袋上没有那只汇总）。
 */
function adoptEntry(session: Session, entry: SessionEntry): void {
	session.entries.push(entry);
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
 * 上下文收缩（截短 / 清空 / 折叠）不住这里——它的决策在 context 包的 `ContextManager`（ADR-0037），
 * 它记下的行由编排层经 `adoptEntry` 交回本类：落盘与袋的推进只有一个家（ADR-0106）。
 * ADR-0106 起它对账本说 domain 自己的语言：行、树与投影都住同包（ledger.ts / branch.ts），端口只
 * 负责把行写进或读出一个 JSONL。ADR-0106 再把袋收窄成**叶子那条链**：树、历史与 fork 读端口的
 * `readEntries`，视图从链现算，`usage` 是唯一随链一起走的非链事实。曾经的 hold 闸与文件 I/O 是实现
 * 自己的内部——端口方法各自对文件对原子（ADR-0023 修订），domain 连闸的存在都不知道，只见
 * `UnknownSessionError` 的拒绝。
 */
export class SessionManager {
	/** domain 对存储的唯一端口（ADR-0036；唯一消费者是编排层自己的服务——本类）。 */
	private readonly agentRepository: AgentRepository;

	constructor(sessionManagerOptions: SessionManagerOptions) {
		this.agentRepository = sessionManagerOptions.agentRepository;
	}

	/**
	 * 一个新 session 的状态，等待第一次追加。
	 *
	 * 调用方做两件事：在内存里铸出完整的袋，然后让端口**登记**这个新 id（`beginSession`）。文件何时
	 * 出现、落在哪、叫什么，是端口实现的决定（ADR-0110、ADR-0111）——今天它在第一条值得保留的消息
	 * 到达时创建，所以没人说过的 session 不在盘上留下任何东西，也不在侧栏留下一行。袋上没有「诞生
	 * 没有」的字段：这条纪律的实现整个在端口里，域只保证每一次写入都交出去。
	 *
	 * `mode` / `modelSelection` 是出生要带的选择（模式指针、随消息出发的模型选择）——铸造时一次写上
	 * 袋：调用方在铸造之前备齐它们，袋出生时就是完整的，没有「铸完再改」。选择里的 `model` 是行名，
	 * 落的快照字段叫 `name`；`thinkingLevel` 缺席落 "off"。
	 *
	 * 代价是在那条首条消息之前 id 无法按址找到：`hasSession` 向 store 要一个配对，还没有配对的 id
	 * 在那里找不到。因此把 id 递出去、之后还要为它负责的调用方，会在那个窗口内持有状态——编排层在
	 * `createAndPrompt` 里就持有那么久。
	 */
	createSession(cwd: string, mode?: string, modelSelection?: ModelSelection): Session {
		const session: Session = { sessionId: "", cwd: resolvePath(cwd), entries: [] };
		newSession(session);
		// 出生要带的选择写进**登记值**而不是袋（ADR-0111、ADR-0113）：它们属于 record，由
		// `beginSession` 收下，诞生写入原样落盘。
		const sessionRecord: SessionRecord = {
			version: CURRENT_SESSION_VERSION,
			id: session.sessionId,
			cwd: session.cwd,
			...(mode === undefined ? {} : { mode }),
			...(modelSelection === undefined
				? {}
				: {
						...(modelSelection.model === undefined || modelSelection.modelId === undefined
							? {}
							: { model: { name: modelSelection.model, modelId: modelSelection.modelId } }),
						thinkingLevel: modelSelection.thinkingLevel ?? "off",
					}),
		};
		this.agentRepository.beginSession(session.sessionId, sessionRecord);
		return session;
	}

	/**
	 * 追加一条消息作为叶子的孩子并推进叶子，返回追加收据。
	 *
	 * 每一次追加都交端口的 `appendEntry`：袋不再问「有没有文件」，端口按自己的登记与配对决定这一拍
	 * 是创建、追加还是拒绝（诞生闸、复活守卫都是实现的内部，ADR-0111）。行 id 以收据为准（撞车时
	 * infra 重发自己的）。这里刻意不接受压缩摘要：检查点在账本里是自己的行，由 `ContextManager`
	 * 决定、经 `adoptEntry` 交回这里落盘（ADR-0037、ADR-0106）。
	 *
	 * 标题随第一条真实的 user 消息定档（压缩检查点按形状是 user turn、按说话者不是，不配命名）：
	 * 截短后**补一次快照补丁**把它落上 record——袋子不再持有标题（ADR-0113），所以判据是盘上那份。
	 * 落在追加之后，是因为追加可能正是诞生那一拍：先落盘、再补这一格，写失败时按追加自己的错误拒绝。
	 * 从此快照总有标题，侧栏的冷行不再从账本派生回落；只有改名（`setTitle`）换它。截短后为空的正文
	 * （附件、空白）不命名——回落占位符由读取方回答。
	 *
	 * `branched` 来自端口收据（ADR-0106）：判据是当前叶子在**文件里**已有孩子（含 leaf 记录），而袋
	 * 只持链、看不出这件事。
	 */
	appendMessage(session: Session, message: Message): SessionAppendResult {
		const parentId = leafIdOf(session);
		// 账本里的消息正文不带视图给它的行地址：`id` 是投影挂上去的，行自己的地址已经是 entry.id。
		const { id: _ignored, ...messageBody } = message;
		const entry: MessageEntry = {
			type: "message",
			id: generateId(session),
			parentId,
			timestamp: new Date(message.timestamp).toISOString(),
			message: messageBody as Message,
		};
		const receipt = this.agentRepository.appendEntry(session.sessionId, entry);
		if (receipt.id !== entry.id) entry.id = receipt.id;
		adoptEntry(session, entry);
		// 事件与调用方手里的那条消息也带着行地址——视图把它挂在消息上，写盘时又摘下来，所以追加
		// 之后要把以收据为准的那一份补回去（否则 `entry_appended` / `turn_end` / 快照行为会变）。
		message.id = entry.id;
		this.deriveTitleIfUnnamed(session, message);
		return { id: entry.id, branched: receipt.branched };
	}

	/**
	 * 第一条真实的 user 消息给会话定名：盘上还没有标题时补一次补丁（ADR-0113）。
	 *
	 * 判据在盘上而不是在袋里——袋上没有标题可看。只对 user 消息做一次 `readSnapshot`，其余 role 连
	 * 这一次读都不花；已经命名的会话同样只花那一次读。
	 */
	private deriveTitleIfUnnamed(session: Session, message: Message): void {
		if (message.role !== "user" || compactionSummaryOf(message) !== undefined) return;
		const title = shortenTitle(textOf(message.content));
		if (title.length === 0) return;
		if (this.agentRepository.readSnapshot(session.sessionId).title !== undefined) return;
		this.agentRepository.patchSnapshot(session.sessionId, { title });
	}

	/**
	 * 记录这个 session 最后一次请求的 thinking level，作为快照的当前值。
	 *
	 * 不是账本行：level 是*当前值*，所以 `.json` 快照持有它，它之前是什么的历史刻意消失——从没人
	 * 读过。写入是补丁（ADR-0113）：端口读旧 record、只换这一格、写回；值没变时连写都不发生。
	 * 还没诞生的 session 也一样写：端口把这次变更留在登记里，诞生写入带上它（ADR-0111）。
	 */
	setThinkingLevel(session: Session, thinkingLevel: string): void {
		this.agentRepository.patchSnapshot(session.sessionId, { thinkingLevel });
	}

	/**
	 * 记录这个 session 最后一次运行的模型行，作为快照的当前值。
	 *
	 * `name` 是行的身份——见 `ModelConfig`——所以后来把「这个 session 在哪个模型上」变回一行靠的就是它。
	 * 不是账本行：选择是*当前值*，快照只持有生效的东西。重命名刻意不归这里管：重命名是同一个模型换了
	 * 个名字，由旧名构建的 ref 已经有了着落。
	 */
	setModel(session: Session, name: string, modelId: string): void {
		this.agentRepository.patchSnapshot(session.sessionId, { model: { name, modelId } });
	}

	/**
	 * 把 session 指到一个模式上，或指回全局默认。
	 *
	 * 指针是会话持有的一个选择，与模型选择遵循同一契约：写的是名字，值在每次读取时活态解析
	 * （ADR-0018）。`undefined` 即「跟随全局默认」——「默认」模式的落盘形态就是缺席，所以「从未
	 * 选择」和「选了默认」在盘上不可区分，这正是两者语义相同的诚实写法。补丁用 `null` 表达这次
	 * 删除（ADR-0113：JSON 没有「设成 undefined」）。
	 */
	setMode(session: Session, mode: string | undefined): void {
		this.agentRepository.patchSnapshot(session.sessionId, { mode: mode ?? null });
	}

	/**
	 * 记录会话自己的名字，盖过派生的那个。
	 *
	 * 标题预期已被截短——接收用户输入的端点在到达这里之前先过 {@link shortenTitle}，所以落进快照的
	 * 就是一行会显示的。不是账本行：名字是关于 session 的事实，不是关于某一条路径的事实（ADR-0008
	 * 从文件顺序论证出的读法），快照直接陈述它。
	 */
	setTitle(session: Session, title: string): void {
		this.agentRepository.patchSnapshot(session.sessionId, { title });
	}

	/**
	 * 这个袋此刻的会话视图：从 `entries`（链）与**盘上现折的** `usage` 算，不缓存、不在袋上放第二份。
	 *
	 * 用量是整份文件、文件序的事实，链上折不出来（ADR-0106），而袋上已经没有那一格（ADR-0113）：
	 * 每次视图都从端口的 `readEntries` 现折一遍。这是「袋只剩链」最直接的代价——每个状态帧一次整份
	 * `.jsonl` 读。消息、标题回落、已加载指示与检查点地址都在视图里，投影是纯函数，两份视图不会
	 * 各执一词。
	 */
	viewOf(session: Session): SessionLedgerView {
		return sessionViewOf(session.entries, usageOf(this.agentRepository.readEntries(session.sessionId)));
	}

	/**
	 * 把一行账本收进袋：先经端口落盘（行 id 以收据为准），再推进袋。
	 *
	 * 这是上下文阶梯（`ContextManager`）与懒加载指示的写入接缝：context 包只决定记哪一行，落盘、
	 * id 复核与叶子的推进都只在这里发生（ADR-0106）。`leaf` 行按它自己的 `leafId` 移动位置，其余行
	 * 把叶子推进到新行；两者都不是消息，视图不因此多出任何一条消息。用量不在这里折（ADR-0113：
	 * 袋上没有那只汇总）。
	 *
	 * 每一次都交端口，即使会话还没诞生：非消息行不是诞生的一拍，端口文件不动、袋照常推进
	 * （ADR-0111）。实际流程里这条路径都在首条消息之后，所以没有可见的差别。
	 *
	 * `leaf` 行是一条**位置记录**，不是链上的内容：它按自己的 `leafId` 指名位置，调用方（`branch` /
	 * `resetLeaf`）随后用 `replaceChain` 把链换成目标那条——所以它在袋里只活那一拍，链尾仍是被指名
	 * 的叶子。
	 *
	 * `messages` 是这次运行的窗口（ADR-0107）：行**落账成功之后**才施加到它上面（`applyEntryToMessages`），
	 * 所以盘上写失败时窗口不动。窗口的施加与重放投影共用同一批消息级函数，两者不可能分叉。
	 */
	adoptEntry(session: Session, entry: SessionEntry, messages?: Message[]): void {
		const receipt = this.agentRepository.appendEntry(session.sessionId, entry);
		if (receipt.id !== entry.id) entry.id = receipt.id;
		adoptEntry(session, entry);
		if (messages !== undefined) applyEntryToMessages(entry, messages);
	}

	/**
	 * 记录不拥有消息行的模型开销，归因于 `model` 上的 `operation`。
	 *
	 * 整笔开销由写入方求和——一次委托在自己的会话记录上跑很多请求，这个文件要的是总数，不是收据
	 * 清单。零 usage 的记录由调用方自行跳过：一条行值一行，什么都没花的开销不值得占一行。
	 */
	appendUsage(session: Session, operation: string, model: string, usage: Usage): void {
		const entry: UsageEntry = {
			type: "usage",
			id: generateId(session),
			parentId: leafIdOf(session),
			timestamp: new Date().toISOString(),
			operation,
			model,
			usage,
		};
		this.adoptEntry(session, entry);
	}

	/**
	 * 记录一条懒加载的项目指示（ADR-0101）。写侧（`Agent.loadNestedInstructions` 经
	 * `InstructionsManager.instructionAt` 折好外框）把正文交进来，本方法只决定它落在哪里。
	 *
	 * 一行第七种状态行挂在当前叶子之下并推进叶子：投影把它变成窗口里的一条 user 消息——没有行 id，
	 * 与压缩摘要同一先例（它是状态的投影，不是一条消息行）。写入只有一条路：交端口（{@link adoptEntry}）。
	 *
	 * `messages` 是这次运行的窗口（ADR-0107）：它原样转交给 {@link adoptEntry}，于是这条指示在落账
	 * 成功之后才出现在窗口尾——与它在链上的位置一致。
	 */
	recordInstructionLoaded(session: Session, record: { absPath: string; text: string }, messages?: Message[]): void {
		const entry: InstructionEntry = {
			type: "instruction",
			id: generateId(session),
			parentId: leafIdOf(session),
			timestamp: new Date().toISOString(),
			absPath: record.absPath,
			text: record.text,
		};
		this.adoptEntry(session, entry, messages);
	}

	/**
	 * 日志的分支图（{@link BranchGraph}）：主 list 是活跃链上的 user 消息，`branches` 是离开它的
	 * 每条路。遍历覆盖**每一条**行而不只是活跃链的，这让树成为对话的属性而不是叶子当前位置的属性
	 * ——所以行从盘上哑读（`readEntries`），袋只持链、画不出这棵树（ADR-0106）。
	 *
	 * 它要整份文件，所以**不缓存、不在袋上留第二份**（ADR-0112）：每次调用读一遍 `readEntries`
	 * 再纯算。ADR-0113 起它也不在快照里：窗口打开分支页时经 `GET /api/sessions/{id}/branch-graph`
	 * 要一份，打开会话本身不再为它读一遍整份 JSONL。
	 * 还没诞生的会话读到空行集，与它的空袋一致。
	 */
	getBranchGraph(session: Session): BranchGraph {
		return branchGraphOf(this.rowsOf(session), leafIdOf(session));
	}

	/**
	 * `entryId` 所根的子树的最深 tip：那条工作线会从哪里恢复。
	 *
	 * 树在盘上（袋只持链），所以这是一次 `readEntries` + 纯计算；目标未知以 `Entry <id> not found` 拒绝。
	 */
	getBranchTip(session: Session, entryId: string): string {
		const index = indexSessionEntries(this.rowsOf(session));
		if (!index.byId.has(entryId)) throw new Error(`Entry ${entryId} not found`);
		return subtreeTipIn(index, entryId);
	}

	/**
	 * 把叶子移到更早的条目，让下一次追加从那里开一条新分支；`descend` 让叶子落到该子树最新的 tip。
	 * 返回移动后的叶子位置。
	 *
	 * 什么都不修改、什么都不删除：旧叶子之后的条目仍在文件里，仍可按 id 到达，只是不再位于活跃
	 * 分支上。位置真的改变时写一条 leaf 记录，这让重开文件的进程能把叶子放回对话去过的位置；随后
	 * 把袋的链换成目标那条（leaf 行自己不在链上——链是「这段对话」，而位置已经移开了）。
	 */
	branch(session: Session, branchFromId: string, descend = false): string | null {
		const rows = this.rowsOf(session);
		const index = indexSessionEntries(rows);
		if (!index.byId.has(branchFromId)) throw new Error(`Entry ${branchFromId} not found`);
		const target = descend ? subtreeTipIn(index, branchFromId) : branchFromId;
		const currentLeafId = leafIdOf(session);
		if (target === currentLeafId) return currentLeafId;
		const leafEntry: LeafEntry = {
			type: "leaf",
			id: generateId(session),
			parentId: currentLeafId,
			timestamp: new Date().toISOString(),
			leafId: target,
		};
		this.adoptEntry(session, leafEntry);
		this.replaceChain(session, [...rows, leafEntry], target);
		return leafIdOf(session);
	}

	/** 把叶子移到第一条之前，下一次追加就成为新的根。同样先写一条 leaf 记录，再把链换成空链。 */
	resetLeaf(session: Session): void {
		const currentLeafId = leafIdOf(session);
		if (currentLeafId === null) return;
		const rows = this.rowsOf(session);
		const leafEntry: LeafEntry = {
			type: "leaf",
			id: generateId(session),
			parentId: currentLeafId,
			timestamp: new Date().toISOString(),
			leafId: null,
		};
		this.adoptEntry(session, leafEntry);
		this.replaceChain(session, [...rows, leafEntry], null);
	}

	/** 历史分页的一页（{@link SessionHistory}）：原始链读法，见 `sessionHistoryPageOf`；行从盘上哑读。 */
	getHistoryPage(session: Session, before: string, limit: number): SessionHistory {
		return sessionHistoryPageOf(this.rowsOf(session), { before, limit });
	}

	/**
	 * 树操作读的行：从盘上哑读（袋只持叶子的链，树与历史不在里面，ADR-0106）。
	 *
	 * 哑读与 fork 的源半同一问法：不 prune、不配对裁决、不投影。还没诞生的会话读到空行集——它的袋
	 * 也是空的。文件在会话诞生之后消失（被外部删掉）时读操作会以原来的 fs 错误拒绝——与写路径上
	 * 端口给的拒绝同一族。
	 */
	private rowsOf(session: Session): SessionEntry[] {
		return this.agentRepository.readEntries(session.sessionId);
	}

	/**
	 * 把袋的链换成 `rows` 里目标叶子的那条链：`branch` / `resetLeaf` 换位置之后的唯一写口。
	 *
	 * 根 → 目标的链由 `chainOf` 现取，袋的数组就地换内容（与 `entries` 的读者不交换对象）：叶子的
	 * 位置就是换完之后的新链尾，不需要再记一格（ADR-0112）。
	 */
	private replaceChain(session: Session, rows: readonly SessionEntry[], leafId: string | null): void {
		const chain = chainOf(indexSessionEntries(rows), leafId);
		session.entries.length = 0;
		session.entries.push(...chain);
	}

	/**
	 * session 在盘上的快照记录的模型和 thinking level，从未选择时各自为 undefined。
	 *
	 * 对要提交一个选择的调用方，写入基线是盘上的副本（袋上没有它，ADR-0113）。每次调用现读而不是
	 * 缓存，所以基线就是文件自己的。还没诞生的 session 由端口回答登记值——那是诞生写入将会带上的
	 * 内容（ADR-0111）。
	 */
	recordedOnDisk(session: Session): { model?: { name: string; modelId: string }; thinkingLevel?: string } {
		const sessionRecord = this.recordOf(session);
		return {
			...(sessionRecord.model === undefined ? {} : { model: { ...sessionRecord.model } }),
			...(sessionRecord.thinkingLevel === undefined ? {} : { thinkingLevel: sessionRecord.thinkingLevel }),
		};
	}

	/**
	 * 这个 session 当前所在的模型和 thinking level，从未选择时各自为 undefined。
	 *
	 * 与每次读取共享同一个答案（{@link recordedSelectionOf}）：文件级函数是它，这里只是点名转发；
	 * 盘上 record 由这里现读一次。
	 */
	getRecordedSettings(session: Session): { model?: { name: string; modelId: string }; thinkingLevel?: string } {
		return recordedSelectionOf(this.recordOf(session), session.entries);
	}

	/**
	 * 本 session 最后记录的工具选择：模式指针，缺席即「从未选择」。
	 *
	 * undefined 是有意义的，而且正是这个方法要保住的东西：从未选择的 session 以默认值打开，选过的
	 * session 完全按用户留下的样子重开。快照是完整的答案，所以这里读的是 session 而不是分支——这也是
	 * 两文件拆分改变的地方：移动叶子不再切换这个值，因为它是 session 的，不是分支的。
	 */
	getRecordedToolConfig(session: Session): { mode?: string } {
		return { mode: this.recordOf(session).mode };
	}

	/**
	 * 盘上快照的那个形状，按端口交回的原样：身份和当前选择。
	 *
	 * 袋上不再有这些值（ADR-0113），所以这是一次现读；还没诞生的会话由端口回答登记值。
	 */
	getState(session: Session): SessionRecord {
		return this.recordOf(session);
	}

	/**
	 * 会话在盘上的那份 record（`readSnapshot` 的转发）：快照当前值的唯一读法。
	 *
	 * 需要标题 / 模型 / 档位 / 模式指针的读者都经过它——袋上只剩 id、cwd 与链（ADR-0113）。还没
	 * 诞生的会话由端口回答登记值（ADR-0111）。
	 */
	recordOf(session: Session): SessionRecord {
		return this.agentRepository.readSnapshot(session.sessionId);
	}

	/**
	 * 会话自己的名字：有记录的标题就用它，否则用视图的第一条 user 消息，否则占位符。
	 *
	 * 记录的标题来自盘上的快照，那个安放是刻意的：左列每个 session 画一行，不按路径画，所以人给会话
	 * 起的名字不会因为叶子移动就不再是他的——这正是 ADR-0008 论证的读法，现在由格式直接陈述，而不是
	 * 从文件顺序重建。回落用视图的 `firstUserText`（ADR-0106）——活跃链第一条「截短后非空」的 user
	 * 消息原文，把最旧的一个 turn 压缩掉也仍然不能重命名会话。回落不在 `viewOf` 上做：那个视图要折
	 * 用量、读整份文件，而标题只需要链。
	 */
	getTitle(session: Session): string {
		const title = this.recordOf(session).title;
		if (title !== undefined) return title;
		const firstUserText = sessionViewOf(session.entries, EMPTY_USAGE_SUMMARY).firstUserText;
		if (firstUserText !== undefined) {
			const shortened = shortenTitle(firstUserText);
			if (shortened.length > 0) return shortened;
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
	 * 却打不开的配对由端口的 `load` 自己清除（先 prune 再以 `UnknownSessionError` 拒绝），所以
	 * 这是一次可能会删除文件的读取——闸与 revive 语义住实现内部，冷路径对它的相遇原样。
	 *
	 * 冷写入是两步不是三步——先这里拿袋，再一个 setter，setter 自己写文件（`setTitle` 记录 state，
	 * 记录即持久化）。没有第三个要记住的落盘动词，也没有要冲刷的脏状态。
	 */
	open(id: string): Session {
		return fillSession(id, this.agentRepository);
	}

	// =========================================================================
	// 构建与发现
	// =========================================================================

	/**
	 * 把一个 session 的一个分支复制成一份新的会话文件对，并交回新 session 的 id。
	 *
	 * `entryId` 是分支结束的条目，null 表示整份日志。被复制
	 * 的条目保留源写入的 id 和 parent 链接，这让 fork 能追溯回它来的地方。快照的当前值整体随行——
	 * title、model、level 与 mode，因为那些现在是 session 自己的值，不是分支重放能恢复的条目。
	 * `resumable` 不再复制（ADR-0113：那个展示缓存退场了；尾部是否可继续由账本本身回答）。工作目录取源
	 * 快照自己的：fork 活在同一段对话里，所以保留同一个工作框架，也不要求调用方重放文件去了解那里是
	 * 哪。文件落在哪、叫什么，是新 id 在实现里的布局（ADR-0110），本方法不问。
	 *
	 * 源半是**哑读**（不走 `load` 的 prune 编排——今天 fork 不 prune，复用它会是行为变化），链的选择
	 * 与两文件的诞生分开：链由本方法从源行里挑出（树是 domain 的词汇），端口的 `createSessionPair`
	 * 只负责把给定的一批行按新 id 写成新的一对。fork 不填充任何东西也不注册任何东西——文件就是它返回的
	 * 全部，新 session 的第一个袋来自它的第一次 {@link open}，后者读取刚写下的配对。两个文件都在
	 * 返回前同步写完，所以这里递出去的 id 在调用方拿到时已经可以打开。
	 */
	forkFrom(sourceId: string, entryId: string | null): string {
		const sourceMeta = this.agentRepository.readSnapshot(sourceId);
		const sourceEntries = this.agentRepository.readEntries(sourceId);
		if (sourceEntries.length === 0) {
			throw new Error(`Cannot fork: source session is empty or invalid: ${sourceId}`);
		}

		// header 是 cwd 的唯一权威：它为源的各工具指名了工作框架，fork 活在同一段对话里，所以
		// 保留同一个框架。
		const absCwd = resolvePath(sourceMeta.cwd);

		// 未知 `entryId` 沿 `chainOf` 的既有回落：落到最后一条行的链，于是 fork 出「以文件末行结尾」
		// 的前缀，而不是报错。这是 fork 从 infra 时代继承来的行为（`smoke-ledger-view` 钉着它），与
		// `getBranchTip` / `branch` / `getHistoryPage` 的 `Entry <id> not found` 不是同一套口径；
		// 统一要等一次刻意的行为变更（ADR-0106「尚未决定」）。
		const branch =
			entryId === null
				? sourceEntries
				: chainOf(indexSessionEntries(sourceEntries), entryId);

		const newSessionId = createSessionId();
		const sessionRecord: SessionRecord = {
			version: CURRENT_SESSION_VERSION,
			id: newSessionId,
			cwd: absCwd,
			...(sourceMeta.title === undefined ? {} : { title: sourceMeta.title }),
			...(sourceMeta.model === undefined ? {} : { model: sourceMeta.model }),
			...(sourceMeta.thinkingLevel === undefined ? {} : { thinkingLevel: sourceMeta.thinkingLevel }),
			...(sourceMeta.mode === undefined ? {} : { mode: sourceMeta.mode }),
		};
		this.agentRepository.createSessionPair(newSessionId, branch, sessionRecord);

		return newSessionId;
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
				.map((pair) => buildSessionRow(this.agentRepository, pair.id, pair.record))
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
	 *
	 * 目录缺席 = 不筛：整台机器的行一次交回。工作区时代的全局列表要的就是这一份（侧栏不是「当前
	 * 项目」，而是全部工作区），而按目录收窄的 `?cwd=` 契约仍是它之上的一层过滤。
	 */
	async getSessionRowList(cwdInput?: string, signal?: AbortSignal): Promise<SessionRow[]> {
		const sessions = await this.listFromStore(signal);
		if (cwdInput === undefined) return sortSessionRows(sessions);
		const cwd = resolvePath(cwdInput);
		return sortSessionRows(sessions.filter((session) => sessionCwdMatches(session.cwd, cwd)));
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
	/**
	 * 一批 id 各自的那一行，按调用方给的顺序；尤其适合「工作区登记里记着哪些会话」这种名单读取。
	 *
	 * 与 {@link getSessionRowById} 同一份判定（快照可读、文件还在），只是不为每个 id 各问一次
	 * 存在性再读一次快照：缺席的 id 直接在构建时落空，不连带别人的行。返回的数组可能比名单短
	 * ——这正是「登记里有、盘上已没有」的诚实回答。
	 */
	async getSessionRowListByIds(ids: readonly string[], signal?: AbortSignal): Promise<SessionRow[]> {
		signal?.throwIfAborted();
		const sessionRowList: SessionRow[] = [];
		for (const id of ids) {
			signal?.throwIfAborted();
			if (!this.agentRepository.hasSession(id)) continue;
			let sessionRecord: SessionRecord;
			try {
				sessionRecord = this.agentRepository.readSnapshot(id);
			} catch {
				continue;
			}
			const sessionRow = buildSessionRow(this.agentRepository, id, sessionRecord);
			if (sessionRow !== null) sessionRowList.push(sessionRow);
		}
		return sessionRowList;
	}

	async getSessionRowById(id: string, signal?: AbortSignal): Promise<SessionRow | undefined> {
		signal?.throwIfAborted();
		if (!this.agentRepository.hasSession(id)) return undefined;
		// 定位那一半是快照读取，尽力而为：读不了或版本不对的文件不把其他 session 藏起来，也只让
		// 这一行缺席。
		let sessionRecord: SessionRecord;
		try {
			sessionRecord = this.agentRepository.readSnapshot(id);
		} catch {
			return undefined;
		}
		return buildSessionRow(this.agentRepository, id, sessionRecord) ?? undefined;
	}

	/**
	 * 这个 id 是否指名一个已落盘的 session——一次存在性检查，不是一次搜索。
	 *
	 * 存在性的判据是端口的 `hasSession`：流旁边的 `.json` 快照是诞生的提交标记，它的存在才是「配对
	 * 存在」的那一半。快照没了的名字回答 false，每个调用方读作「没有这个 session」；流没了的快照是
	 * 一次半途夭折的诞生，端口的 `load` 被要求打开它时会清除。文件叫什么、放在哪，是实现的布局
	 * （ADR-0110），本方法不问。
	 */
	hasSession(id: string): boolean {
		return this.agentRepository.hasSession(id);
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
	 * `UnknownSessionError` 拒绝」的承诺。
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
	 * 会话自己的队列选择不在这里——它们在会话 `.json` 快照的扁平字段（`Session` 的 `mode` /
	 * `model`）上，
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

// 标题的派生与截短住同包的 title.ts（投影与活袋共用同一份规则）；这里转出口，旧消费者照旧从
// session-manager.ts 取。
export { deriveTitle, shortenTitle } from "./title.ts";
