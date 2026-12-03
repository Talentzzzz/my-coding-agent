import { dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
// 重试分类/退避泵、ContextOverflow 判别与工具参数校验是编排层骑在机械上的三件工具：定义随票 02
// 的搬家从 model 子包收拢到 agent 根（消费者只有编排层，R2 不辖 agent 根文件）；传输机械本体已搬
// packages/infra/src/llm/。
import { isContextOverflow } from "./overflow.ts";
import { type RetryCallbacks, retryAssistantCall } from "./retry.ts";

// 编排的类型之家（2026-11-22 类型归拢）：本文件的导出类型——AgentConfig、运行契约、悬空调用、
// 两个装配 options——连同事件面、快照、live 半、设置组合一起住根 types.ts 的编排节；
// 这里集中取用。单主子包的类型（会话行、重试策略）从各自的包导入（ADR-0043）。
// 词汇半（事件流与工厂、消息构造器、Model 纯记录与档位表）住根共享内核（model-wire.ts，R2
// 清单收它）；行与目录的管理词汇（行 helpers、占位行）住 model 子包（ADR-0054）；端口契约与窄选项
// 族住根 model-port.ts。发请求的机械与实现住 packages/infra/src/llm/（ADR-0053）。
import {
	createAssistantMessageEventStream,
	createModel,
	createSystemMessage,
	getInitialSystemMessage,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type ModelChoice,
	normalizeThinkingLevel,
} from "./model-wire.ts";
import { DEFAULT_MODEL_NAME, isPlaceholderRow, rowOrPlaceholder } from "./model/index.ts";
import { type ModelPort, type ModelPortRequestOptions } from "./model-port.ts";
import type {
	ActiveTools,
	AgentConfig,
	AgentEvent,
	AgentSessionEvent,
	AssembleSessionStateOptions,
	AssistantMessage,
	ConfigPatch,
	CreateSessionAgentOptions,
	ExecutedToolCallBatch,
	GlobalSettings,
	SessionState,
	Message,
	MessageDelta,
	ModelConfig,
	ModelSelection,
	ModelView,
	OpenAgentOptions,
	PendingApproval,
	PromptBehavior,
	QueueMode,
	RequestPrefix,
	Settings,
	SettingsPatch,
	BranchGraph,
	SessionEntry,
	SessionHistory,
	SessionLedgerView,
	SessionPhase,
	SessionRecord,
	SessionSnapshot,
	SessionSubscription,
	GlobalSubscription,
	SessionRow,
	SubscriptionOwner,
	SnapshotInput,
	SystemMessage,
	ThinkingLevel,
	ToolCall,
	ToolCallAnswer,
	BeforeToolCallResult,
	ToolDefinition,
	ToolEventOutlet,
	ToolResultContent,
	ToolResultMessage,
	RunRecoveryOptions,
	RunStart,
	Usage,
	UsageTotals,
	UserContent,
	Workspace,
	WorkspaceRegistry,
} from "./types.ts";
import {
	addUsageSummary,
	DEFAULT_MODE_NAME,
	describeToolCall,
	EMPTY_USAGE_SUMMARY,
	nestedInstructionOf,
	requestMessagesOf,
	SESSION_BASELINE_TAIL_LIMIT,
} from "./types.ts";
import type { RetrySettings } from "./model-wire.ts";
import { ContextManager } from "./context/manager.ts";
import { estimateTextTokens } from "./context/tokens.ts";
import { InvalidDirectoryError, UnknownSessionError, type AgentRepository } from "./agent-repository.ts";

// 写边界的字节上限不值得一个文件，与 `truncate` 的复用一起住本文件的「写边界」一节（文件尾）。
import { truncate } from "./tool/truncate.ts";
import { messageOf } from "./tool/result.ts";
// 懒加载的触发口径（ADR-0101）与工具本身同一口径：路径照工具那样解析，`cwd` 之外一律不加载。
import { resolveToolPath } from "./tool/workdir.ts";
// system prompt 的三个平级子包在这里、在编排层被串起来（ADR-0038、ADR-0039、ADR-0042）：它们互不
// import（R2），而「收项目指示与技能清单 → 各自折成段落 / 清单 → 塞进 system prompt」正好跨三个包。
// 接起来的这一行没有状态、没有策略，就是几次调用的顺序，所以它住在唯一的调用方里，不单占一个文件。
import { buildSystemPrompt } from "./systemprompt/index.ts";
import { InstructionsManager, PROJECT_INSTRUCTION_FILES } from "./instructions/index.ts";
import { SkillManager } from "./skill/index.ts";
import { ModelManager } from "./model/index.ts";
import { WorkspaceManager } from "./workspace/manager.ts";
import { createSessionState } from "./session-state.ts";
import {
	recordedSelectionOf,
	SessionManager,
} from "./session/session-manager.ts";
// 折叠是唯一换掉前缀的一步（ADR-0107）：回调要认出那一行，所以读账本的谓词（行是 domain 的词汇）。
import { isCompactionEntry, leafIdOf } from "./session/ledger.ts";
import type { Session, SessionDefaultSetting, SessionGroup } from "./types.ts";
import type { PendingMessageQueue } from "./queues.ts";
import {
	createToolManager,
	narrowToKnown,
	type ToolDefaults,
	type ToolDefaultsPatch,
	type ToolManager,
} from "./tool/index.ts";

/**
 * 删除否决序①「复查到稳定」的轮数上限（ADR-0023）：收尾窗口里可能有新起步的恢复运行，每轮之间
 * 让出一个宏任务轮；到界仍不稳也继续往下走——否决式，删除赢。界限落在这里而不是只写进 JSDoc：
 * 一个只活在文档里的数字，改代码的人看不见。
 */
const DELETE_SETTLE_MAX_ROUNDS = 10;

/**
 * 会触发懒加载的项目指示的三个文件工具（ADR-0101）。
 *
 * 口径刻意只有这三个名字：`grep` / `glob` / `bash` 扫过或跑过的目录一律不算「碰过」——Claude Code
 * 的「bash 读类命令」清单要按平台分 sh/cmd，第一版不做，宁可口径小、行为可预期。触发只看调用本身
 * （2026-12-01 起）：执行失败也算碰过；`length` 截断的批参数按定义是断的、挂起的批还没执行，
 * 两种批都不触发。
 */
const NESTED_INSTRUCTION_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "write", "edit"]);

/**
 * 这一批碰过的文件所在的目录链，去掉 `cwd` 自己那一层、跨路径去重，按深度升序（`cwd` 之下最浅的
 * 一层在前，最后一份最具体——与启动集「根先、最近的后」同向）。
 *
 * 「严格在 `cwd` 之下」用 `relative` 的答案判：空串是 `cwd` 自己（属于启动集）、`..` 开头或绝对
 * 路径是在外面（跨盘也算），三种都不收。排序先于读取，所以同一批里两个调用指向同一目录、或同一条链
 * 上的不同深度时，落账顺序只有一种。
 */
function instructionDirectoriesOf(cwd: string, absPaths: readonly string[]): string[] {
	const byDepth = new Map<string, { directory: string; depth: number }>();
	for (const absPath of absPaths) {
		for (let absDirectory = dirname(absPath); ; absDirectory = dirname(absDirectory)) {
			const rel = relative(cwd, absDirectory);
			if (rel.length === 0 || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) break;
			const depth = rel.split(/[\\/]/).length;
			const key = instructionKeyOf(absDirectory);
			if (!byDepth.has(key)) byDepth.set(key, { directory: absDirectory, depth });
			if (dirname(absDirectory) === absDirectory) break;
		}
	}
	return [...byDepth.values()].sort((a, b) => a.depth - b.depth).map((entry) => entry.directory);
}

/** 懒加载项目的去重键：绝对路径；文件系统不区分大小写的地方同样折叠（与 infra 的 `absPathKey` 同一口径）。 */
function instructionKeyOf(absPath: string): string {
	return process.platform === "win32" ? absPath.toLowerCase() : absPath;
}

/**
 * 一条会话订阅的私有记录：订阅元素本身、它是否还欠着一份 baseline、以及欠着期间到达的一切。
 *
 * 缓冲是 event / state / failure 的三态联合，而不是 spec 字面写的 `AgentSessionEvent[]`：交付契约
 * 要求 baseline 先于**三者**，所以状态与失败也必须一起扣住。它只在编排层内部流动，订阅方无权读写。
 */
interface SessionSubscriptionRecord {
	sub: SessionSubscription;
	awaitingBaseline: boolean;
	pending: PendingDelivery[];
	cancelled: boolean;
}

/** 一条订阅在 baseline 交付之前被扣住的一次交付。 */
type PendingDelivery =
	| { kind: "event"; event: AgentSessionEvent }
	| { kind: "state"; snapshot: SessionSnapshot }
	| { kind: "failure"; message: string };

/**
 * 一条全局订阅的私有记录：订阅元素本身、它是否还欠着一份首部、欠着期间到达的行变化、撤销闸，
 * 以及首部 promise 的兑现口（恰好一次）。订阅方无权读写。
 *
 * 缓冲里放的是 `SessionRow` 与行消失的 id，不是线上帧——编排层仍不认识帧（spec 的数据形状）。
 */
interface GlobalSubscriptionRecord {
	sub: GlobalSubscription;
	/** 这条订阅的目录（已由发起方 `resolvePath`）；`undefined` = 不按目录过滤。 */
	cwd?: string;
	/**
	 * 已经见到的、属于 `cwd` 的会话 id。
	 *
	 * 增量行不带 `cwd`（缺席字段读作「没动」），所以过滤增量只能靠首部与完整行建立的名单；
	 * 删除（`gone`）与完整行的目录变更都会把它缩短。
	 */
	sessionIds: Set<string>;
	awaitingBaseline: boolean;
	pending: PendingRow[];
	cancelled: boolean;
	/** 首部 promise 的兑现口；恰好一次。 */
	finish: (error?: unknown) => void;
}

/** 全局首部交付之前被扣住的一次行变化。 */
type PendingRow =
	| { kind: "row"; row: SessionRow }
	| { kind: "gone"; sessionId: string };

/**
 * `deliverBaseline` 交付 baseline 的两口：拿到状态，或者拿到失败。
 *
 * 刻意只有两个成员：订阅方对「baseline 从哪来」没有发言权——活半还是冷半是编排层内部的决策，
 * sink 只收结果。错误归因的措辞（用户可读的帧文案）不归编排层，交的是原始 error 对象。
 * 它只是本文件的私有形状，不属于 `Agent` 的公开面。
 */
interface SubscriptionSink {
	/** baseline，恰好一次：活半同步到达，冷半在盘上重放完成后异步到达。 */
	onBaseline(sessionSnapshot: SessionSnapshot): void;
	/** 冷读取失败（含未知会话），恰好一次；活半不存在失败。此后不再有任何交付。 */
	onError(error: unknown): void;
}

/**
 * `handleToolCalls` 的私有产物：这一批落进账本的结果消息，以及审批有没有把这一批停驻。
 *
 * 停驻时 `toolCallResultList` 是空的——整批一条都没跑、一个结果都不写（ADR-0090 决定 3）；循环据此
 * 把这条空结果交给 `turn_end`，并在取走点之前结束运行。它只是本文件的私有形状，不属于 `Agent` 的
 * 公开面：{@link ExecutedToolCallBatch} 与 {@link BeforeToolCallResult} 供 `ToolManager` 与编排层
 * 共用，所以住 types.ts，这一只只在编排层内流动。
 */
interface HandleToolCallsResult {
	/** 这一批落下的工具结果消息；停驻时为空。 */
	toolCallResultList: ToolResultMessage[];
	/** 审批停驻了这一批：运行在取走点之前结束，等的答案从任何运行之外抵达（ADR-0090 决定 3）。 */
	suspendForApproval: boolean;
}

/**
 * 本进程跑的每一段对话共有的编排服务。
 *
 * 这是一个无状态架构的编排层（ADR-0005 §1）：四个域是无状态单例，而跨域的顺序——应用输入框的选择、
 * 按 id 解析会话、写下消息、跑引擎、再报告动了什么——住在这里、别无他处，因为它不属于任何单个域。
 *
 * 一次运行的机械大部分是这个类自己的私有方法（ADR-0016）：引擎（`runLoop`）、按请求的填充链、
 * 压缩阶梯与重试泵，读的接缝是 `this` 上的服务与每次运行自己的局部变量。工具批的三步（准备、审批、
 * 执行）与恢复遍随 ADR-0089 归 `ToolManager`：这里只把本批的声明面、cwd、审批映射、signal 与事件
 * 出口一样一个实参递过去，判活与挂起位的置位仍在这里。三个
 * 运行入口都从 `startRun` 进去：清零、登记、每运行一次的准备、**起点兑现**（恢复遍 + 写起点消息）与
 * 收尾都在入口完成，入口只把会话状态与整只请求窗口（{@link Context}）递给 {@link Agent.runLoop}，
 * 循环只消费（ADR-0069、ADR-0079、ADR-0080、ADR-0082、ADR-0093）。
 * 这里的其余一切都是会话自己的命令面——会话记录 读取、审批、配置挪动，以及命令作答所经的
 * fanout。
 *
 * 这个类不持有会话状态：方法按 id 点名自己的会话，从 session manager 解析账本袋、从表解析 live 半，
 * 并从这两者重建命令所需的一切。恢复的会话与活跃的会话跑同一条链，这正是它们无从区分的原因。
 */
export class Agent {
	/**
	 * 每次 会话记录 读写都要经过的无状态会话服务。
	 *
	 * 公开给越过门面的测试接缝——直接种一份 会话记录 的 smoke、改写落盘、或读取被持有袋上记录的
	 * 设置。生产调用方没有路到这里：下面的门面转发宿主可能问的一切，且不存在要跟着保持同步的第二份
	 * 存储状态副本。一次调用所操作的袋从不在这里持有——被持有会话的是表里的那只，冷会话的是
	 * `open(id)` 的那只，而 id 是调用方的。
	 */
	private readonly sessionManager: SessionManager;
	/**
	 * 模型簇的持有者：目录、默认 ref 与种下标记都在它身上（设置归属重构 §5）。
	 *
	 * 门面转发存在之后已被藏起：宿主回答模型命令或列出模型行走 {@link Agent.getModelConfigList}，
	 * 任何地方都没有第二份文件副本需要保持同步。见 {@link AgentConfig.modelManager}。
	 */
	private readonly modelManager: ModelManager;
	/**
	 * 工作区登记的持有者（`workspace.json` / `archive.json`）。
	 *
	 * 编排层在出生、fork、删除三个生命周期点上叫它一次：工作区成员跟着会话走，而不是由客户端
	 * 各自维护。列表读取由门面转发；归档与改名是命令，经 controller 到达这里。
	 */
	private readonly workspaceManager: WorkspaceManager;

	private readonly toolManager: ToolManager;
	/**
	 * skill 的持有者（ADR-0042）：对外两个实例动词——`getSkillNameList`（前端弹列表要的名字）与
	 * `skillsForRun`（进循环前一次做完收集、清单段与点名名字）。没有静态动词，也不解析磁盘
	 * 文本（`SKILL.md` 的折取住 infra 的 `agent-repository.ts`）。
	 *
	 * 无属性服务（ADR-0006）：构造只收端口（ADR-0036），每次调用收视图。
	 */
	private readonly skillManager: SkillManager;
	/**
	 * 项目指示的持有者（ADR-0038 的整合形态）：对外一个实例动词 `instructionsForRun`——进入循环之前
	 * 一次收集项目指示并折成请求开头那条 user 消息的正文（ADR-0096）。没有静态动词，也不触盘（收集
	 * 转发端口，遍历与读文件住 infra）。
	 *
	 * 无属性服务（ADR-0006）：构造只收端口（ADR-0036），每次调用收视图。
	 */
	private readonly instructionsManager: InstructionsManager;
	/**
	 * 一次请求之前的上下文阶梯（ADR-0037）：触发、截短、清空、折叠，以及每一步「记哪一行」的决定。
	 *
	 * 无属性服务（ADR-0006）：构造只收端口，每次调用收视图；编排层只提供摘要回调、落账回调与事件
	 * 出口（ADR-0106）。
	 */
	private readonly contextManager: ContextManager;
	/**
	 * 请求真正离开的地方：模型端口的唯一正路（根 model-port.ts，票 01——`ChatTransport` 随端口统一
	 * 消亡）。重试泵骑在它返回的流上；「谁想发就注入」，必填、无缺省推导（组合根的差事）。
	 */
	private readonly modelPort: ModelPort;
	/**
	 * 存储端口的编排层自持份（构造注入）：账本走 SessionManager，历史分页的原始链读法直接经端口——
	 * 它是读动词，不碰袋、不碰闸，编排层只做 id→路径与错误的翻译。
	 */
	private readonly agentRepository: AgentRepository;
	/**
	 * 每个会话的订阅者，按会话 id、再按 owner 键控（ADR-0047：hub 退场后这张表住编排层；
	 * 票 01 起地址是 owner，同一 owner 对同一会话至多一条记录）。
	 *
	 * 永远不是计数，也永远不是让会话保持存活的理由：观看一个会话不让它运行，运行它也不意味着
	 * 有人在看。条目在第一次订阅时出生、在 `unsubscribe` / `unsubscribeAll` / 失败出表 / 告别时消失。
	 *
	 * 记录里带着 baseline-first 的缓冲：baseline 交付之前到达的域事件、状态与失败扣在 `pending` 里，
	 * 交付之后按原序放——顺序是订阅契约的一半，所以它住这里，不住传输面。
	 */
	private readonly sessionSubscriberMap = new Map<string, Map<SubscriptionOwner, SessionSubscriptionRecord>>();
	/**
	 * 这台机器上的列表的订阅者：按 owner 键控，因为列表没有会话 id（票 02 起与会话半同形）。
	 *
	 * 它收到的是现算的整表与随事件而来的行增量——编排层不为行养任何内存。首部（整表）由编排层
	 * 自己扫盘产生，扫盘期间到达的行变化扣在记录的 `pending` 里，交付后按原序放。
	 */
	private readonly globalSubscriberMap = new Map<SubscriptionOwner, GlobalSubscriptionRecord>();
	/**
	 * 本进程所知各会话的 live 半，按 id 为键（ADR-0013）。
	 *
	 * 一个会话一份 live 半，它只装文件回答不了的东西：队列与在飞的运行。持久的那一半**不**在这里：需要
	 * 会话记录 的每个操作都现开它（一次运行在其开头开一次，一条命令按其长度开一次）然后丢掉，这正是
	 * 让陈旧的副本不可能存在的原因。状态经 {@link Agent.assembleSessionState} 进表——它唯一
	 * 的出生地，只属于运行的起点（外界不创建）；由运行自己的结束路径与
	 * {@link Agent.deleteSessionBySessionId} 出表：一个写者、两个删除者，中间没有别的调用者。
	 */
	private readonly sessionStateMap = new Map<string, SessionState>();

	constructor(agentConfig: AgentConfig) {
		this.sessionManager = agentConfig.sessionManager;
		this.modelManager = agentConfig.modelManager;
		this.workspaceManager = new WorkspaceManager({ agentRepository: agentConfig.agentRepository });
		this.toolManager = agentConfig.toolManager;
		this.contextManager = agentConfig.contextManager;
		this.skillManager = new SkillManager(agentConfig.agentRepository);
		this.instructionsManager = new InstructionsManager(agentConfig.agentRepository);
		this.modelPort = agentConfig.modelPort;
		this.agentRepository = agentConfig.agentRepository;
		// 这里不构建任何 per-session 的东西：状态由 `open` 在这些服务之上装配，id 在每个方法的开头
		// 对着下面的表现取。这里也不构建任何运行期对象：一次运行持有的一切都是它自己的局部变量。
	}

	// ---------------------------------------------------------------------------- 投影与发布

	/**
	 * 当前生效的审批表：两半组合出的那份映射。
	 *
	 * 闸门、快照、prompt 三者共同的唯一读取点——三者回答同一个问题，所以谁都不许绕开它单独去读设置。
	 */
	private approvalsOf(session: Session): Record<string, boolean> {
		return resolveSettings(
			this.sessionManager.recordOf(session),
			session.entries,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		).approval;
	}

	/**
	 * 这个 session 没有任何其他消息会与之重复的时间戳。
	 *
	 * `Date.now()` 不够：同一毫秒内排队的两条消息会无法区分，其中一条的 echo 会被误认成另一条。从
	 * 账本推导而不是持有计数器，所以重启——会忘掉所有计数器——也仍然发不出已有消息占用的戳：文件里
	 * 最新的消息时间戳就是下限（视图的 `lastStamp`，每次现算）。
	 */
	private nextStamp(session: Session): number {
		return Math.max(Date.now(), this.sessionManager.viewOf(session).lastStamp + 1);
	}

	/**
	 * 一个 session 的状态，从调用方打开的袋和它的 run 正在做的事读出。
	 *
	 * `sessionSnapshot` 被填满的那一半：冷读者必须被告知的一切，这里从活的那一半读——run 的模型、
	 * partial 消息、两个队列、重试状态——其余都从递进来的袋推导。orchestrator 的 `snapshot`
	 * 和发布都从这里回答，所以窗口 frame 和 REST 读取不可能互相矛盾。
	 *
	 * 袋是参数而不是状态的字段（ADR-0013）：run 带着它在开头打开的那个，命令带着它为调用长度打开的
	 * 那个，两者都不在调用之间留存。
	 */
	private projectionOf(
		sessionState: SessionState,
		session: Session,
		options?: { historyTailLimit?: number },
	): SessionSnapshot {
		// 两半组合出的有效视图，本次投影用完即丢。与冷读、运行入口共用同一个组合（`resolveSettings`），
		// 所以窗口帧、REST 读取与下一次运行不可能各执一词。
		const resolved = resolveSettings(
			this.sessionManager.recordOf(session),
			session.entries,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
		// 悬空集仍是账本里链尾 assistant 没被回答的全部调用，问题集只是其中受闸的那些（ADR-0005 §5、
		// ADR-0090 决定 5）：
		// 停驻的批里未受闸的兄弟调用也悬空，但没有人会为它们回答，所以它们不点亮审批卡片。派生走
		// `danglingApprovals`，与 `pendingApprovals(id)` 同源。
		//
		// 问题集只属于**本进程内真正停在闸门上、且已经安顿的运行**（ADR-0070）：冷启动或中断留下的
		// 悬空调用不在此列，「继续」由客户端从消息尾部现算（`resumableOf`，ADR-0113）。运行在飞时（包括
		// 挂起那一拍还在落盘的 turn_end）也不读，那是一个正在落地的结果，不是等人的问题。
		const pendingApprovals =
			sessionState.suspended && sessionState.activeRun === undefined ? this.danglingApprovals(session) : [];
		return sessionSnapshot({
			sessionManager: this.sessionManager,
			session,
			cwd: session.cwd,
			// run 自己的模型就是请求发出时用的那个，计量测的是答案真正针对的窗口。空闲的 session 没有
			// run 可问，所以在这里从组合出的行现建——和所有其他读者用的组合相同（ADR-0013），这也是
			// 没有一份会过期的种子副本的原因。
			model: sessionState.model ?? createModel(resolved.model.config, resolved.model.thinkingLevel),
			// 座位就是快照的字段：记录的指针解析成功时是那个名字，缺席或悬空读作默认（ADR-0018）。
			mode: resolved.mode,
			...(sessionState.partial === undefined ? {} : { partial: sessionState.partial }),
			...(options?.historyTailLimit === undefined ? {} : { historyTailLimit: options.historyTailLimit }),
			phase: phaseOf(sessionState.activeRun !== undefined, sessionState.retrying, pendingApprovals.length),
			queued: sessionState.followUpQueue.previews(),
			retryAttempt: sessionState.retryAttempt,
			pendingApprovals,
		});
	}

	/**
	 * 把一个事件 fanout 出去。session 发布事件的唯一地点。
	 *
	 * 分发表曾在这只袋上，后来搬到宿主的订阅表、再随 hub 退场回到编排层自己身上（ADR-0013 的
	 * sink 条款、ADR-0047）：签名是 `(sessionId, event)`——要路由就得知道是谁的事件，而 live 半不带
	 * id（ADR-0075），所以身份一路显式带着走。分发在同一拍上完成：先把事件折成行增量扇给全局通道，
	 * 再交给这条会话的订阅者。命令与运行的事件从同一条路按序流出。
	 */
	private publishEvent(sessionId: string, agentSessionEvent: AgentSessionEvent): void {
		this.onRowEvent(sessionId, agentSessionEvent);
		const records = this.sessionSubscriberMap.get(sessionId);
		if (records === undefined) return;
		for (const record of [...records.values()]) {
			// 分支移动改变整条会话记录，所以每条订阅用一帧新的 baseline 来回应它：先发事件、再发
			// baseline（与今天传输面的顺序一致）。已经欠着一份 baseline 时只把事件排进缓冲，不再要
			// 第二份——同一条流上不得出现两份未交付的 baseline。
			const owedBaseline = record.awaitingBaseline;
			this.deliverToSessionRecord(record, { kind: "event", event: agentSessionEvent });
			if (agentSessionEvent.type === "branch_changed" && !owedBaseline && !record.cancelled && record.sub.baseline !== undefined) {
				this.startBaseline(sessionId, record);
			}
		}
	}

	/**
	 * 发布队列当前的内容。
	 *
	 * 只在队列本身变化的地方调用——一条消息被接上、一个取走点取走一条、run 丢掉它没到达的消息——所以
	 * 不保留 baseline：调用这个事实就是变化。队列从活的那一半读。
	 */
	private publishQueueUpdate(sessionId: string, sessionState: SessionState): void {
		this.publishEvent(sessionId, { type: "queue_update", queued: sessionState.followUpQueue.previews() });
	}

	/**
	 * 追加一条消息条目并宣布它。
	 *
	 * 消息条目的每一处写入都经过这里——运行自己的那条消息在入口、循环之前写（`startRun`，
	 * ADR-0080、ADR-0093），排队消息在各自的取走点写（ADR-0002），assistant 与 toolResult 由 run 的 `message_end`
	 * 事件写下（`handleEvent`，ADR-0083）——所以跟随 `entry_appended` 的 listener 看到的是完整的对话，
	 * 而不只是引擎那一半。它也是写入边界：账本保留的 tool result 版本在这里一次性决定。
	 *
	 * `messages` 是这次运行的窗口（ADR-0107）：先落账、成功后把**被盖了行地址的那个对象**推进窗口尾。
	 * `finalizeToolResult` 可能换出一个新对象（归档 / 硬截断），所以推进去的是递给 `appendMessage` 的那
	 * 一份，而不是调用方手里那份；写盘抛错时窗口不动。
	 */
	private appendMessageEntry(session: Session, message: Message, messages?: Message[]): void {
		// 在已有后继的消息处追加是一条*新的*备选分支，而不是它末尾的延续——回退再问一次就是这样。树
		// 在那里多了一个分支点，所以要告诉窗口叶子在哪，和移动分支的做法一样：它们的分支点来自快照，
		// 而这次追加改变了它们。
		// 分支裁决随追加收据（ADR-0106）：端口在闸内按**文件里**当前叶子的孩子数（leaf 记录也算）回答
		// `branched`——原始子节点数，所以代价是多发一帧没有额外分支点的完整快照，无害。
		const finalized = this.finalizeToolResult(session, message);
		const receipt = this.sessionManager.appendMessage(session, finalized);
		messages?.push(finalized);
		const sessionId = session.sessionId;
		if (receipt.branched) this.publishEvent(sessionId, { type: "branch_changed" });
		this.publishEvent(sessionId, {
			type: "entry_appended",
			entryId: receipt.id,
			kind: "message",
			// 读者过去要向账本问的三个事实，改由事件携带：侧栏行不用每追加一条消息就重放一次。
			at: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
			role: message.role,
			// 只有 user 消息能命名会话，所以只有它携带行里要显示的标题——`getTitle` 背后的遍历不值得
			// 每次回复都付一遍。
			...(message.role === "user" ? { title: this.sessionManager.getTitle(session) } : {}),
		});
	}

	/**
	 * 清空 run 留下的队列。
	 *
	 * run 结束时还在排队的消息是 run 没有到达的——abort、失败、恰好在引擎停止查看的时刻到达的 prompt。
	 * 没有东西会取走它们，而发送契约是 fire-and-forget：消息随 run 一起丢，不会未经要求就存起来，队列
	 * 清空后深度归零——这正是 `settle()` 等待的东西——后面的 run 也不会继承这条 run 没拿走的。
	 *
	 * 返回是否真的丢了东西，这样调用方只在有变化时才发布队列变更。
	 *
	 * 唯一不来这里的收尾是闸门的：suspended 的 run 为回答要启动的恢复 run 保留队列，由它在取走点取走
	 * （`sessionState.suspended`）。abort 是另一条：它明确不保留队列，被砍的运行不会再有人取走它们。
	 */
	private dropQueued(sessionState: SessionState): boolean {
		const dropped = sessionState.steeringQueue.size > 0 || sessionState.followUpQueue.size > 0;
		sessionState.steeringQueue.clear();
		sessionState.followUpQueue.clear();
		return dropped;
	}

	/** 告诉订阅者现在这个 session 长什么样，从调用方持有的 sessionState 半与记录读出。 */
	private publishState(sessionState: SessionState, session: Session): void {
		// 状态帧只带走量 / 阶段 / 队列那几个数（见 `frame.status`），分支图在这里现算没有读者。
		const snapshot = this.projectionOf(sessionState, session);
		const sessionId = session.sessionId;
		// 行的活字段与任何观看者无关：无人在看时一个会话的行也照样更新。
		this.publishRow({ id: sessionId, phase: snapshot.phase });
		const records = this.sessionSubscriberMap.get(sessionId);
		if (records === undefined) return;
		for (const record of [...records.values()]) this.deliverToSessionRecord(record, { kind: "state", snapshot });
	}

	// ---------------------------------------------------------------- 订阅与行（hub 能力并入，ADR-0047）

	/**
	 * 订阅一个会话：注册、判定活冷、交付 baseline，一体在这一次调用里完成。
	 *
	 * 地址是 `owner`（不透明对象，编排层只拿它当键）：同一 owner 对同一会话至多一条记录，
	 * 「谁在订、订了什么、还没看到什么」因此只有一个归属。撤销走 {@link unsubscribe} /
	 * {@link unsubscribeAll}，不再返回退订闭包。
	 *
	 * 交付契约（baseline-first）：
	 *
	 * - **注册与快照原子（活半）**：第一次订阅时记录进表；若 `sub.baseline` 存在，立即在同一同步块
	 *   内走 {@link deliverBaseline}。活半的交付同步回调，所以本方法返回前 `baseline(snapshot)` 已经
	 *   发生、baseline 帧已经写出。注册与快照之间没有 `await`、没有事件循环拍。
	 * - **冷半**：`deliverBaseline` 异步读盘；期间到达的事件 / 状态 / 失败按发生顺序进私有缓冲，
	 *   读盘完成后先 `baseline`（或 `baselineFailed`），再按序 flush。
	 * - **幂等**：`(owner, sessionId)` 已有记录时不新增记录、不新增事件流；冷读在途
	 *   （`awaitingBaseline`）时直接返回，不再要第二份 baseline；否则用**已注册的那条记录的 `sub`**
	 *   重开一次交付——本次调用传入的新 `sub` 不替换监听者。已注册的 `sub` 没有 `baseline` 方法时
	 *   什么也不发。
	 * - **无 baseline 声明**：`sub.baseline === undefined` 时只注册，事件直接流，不读盘。
	 * - **失败**：`baselineFailed` 恰好一次；此后记录标 `cancelled` 并出表，迟到的 flush 不得发生。
	 *   这与 `SessionSubscription.baselineFailed` 的「此后不再有任何交付」一致，也是「error 帧之后
	 *   不得再有该流帧」的机制保证。交的是原始 error 对象——错误归因的措辞归帧层。
	 * - **`gone()`**：只在会话删除（`endSession`）或进程收摊（`closeAll`）时到达。
	 */
	subscribe(subscriptionOwner: SubscriptionOwner, sessionId: string, sessionSubscription: SessionSubscription): void {
		const records = this.sessionSubscriberMap.get(sessionId);
		const existing = records?.get(subscriptionOwner);
		if (existing !== undefined) {
			// 幂等：不新增记录、不新增事件流。已经欠着一份 baseline 时不再要第二份；否则用已注册的
			// 那条记录重发——同一个连接的两个 `open` 回调等价，不替换监听者。
			if (existing.awaitingBaseline || existing.sub.baseline === undefined) return;
			this.startBaseline(sessionId, existing);
			return;
		}

		const sessionSubscriptionRecord: SessionSubscriptionRecord = {
			sub: sessionSubscription,
			awaitingBaseline: false,
			pending: [],
			cancelled: false,
		};
		const target = records ?? new Map<SubscriptionOwner, SessionSubscriptionRecord>();
		if (records === undefined) this.sessionSubscriberMap.set(sessionId, target);
		target.set(subscriptionOwner, sessionSubscriptionRecord);
		if (sessionSubscription.baseline !== undefined) this.startBaseline(sessionId, sessionSubscriptionRecord);
	}

	/**
	 * 撤销一个 owner 对一个会话的订阅：标 `cancelled`、从会话 map 删除；空 map 连 sessionId 条目
	 * 一起删。
	 *
	 * 在途的冷交付由 `cancelled` 作废——`cancel` 之后迟到的 baseline 不会写进已经重开的流。
	 * 同一个会话的其他 owner 不受影响。
	 */
	unsubscribe(subscriptionOwner: SubscriptionOwner, sessionId: string): void {
		const records = this.sessionSubscriberMap.get(sessionId);
		const record = records?.get(subscriptionOwner);
		if (records === undefined || record === undefined) return;
		record.cancelled = true;
		records.delete(subscriptionOwner);
		if (records.size === 0) this.sessionSubscriberMap.delete(sessionId);
	}

	/**
	 * 撤销一个 owner 的全部订阅——会话侧与全局侧：断线走这一条，所以清理漏项成为不可能，而不是靠
	 * 遍历一张本地表（票 02 起全局半也收在这里）。
	 *
	 * 遍历每个会话 map，删掉该 owner 的记录并标 `cancelled`；顺手清理空 map。最后撤销全局订阅，
	 * 一并 resolve 在途的首部 promise。幂等：没有记录时每个分支都是空操作。
	 */
	unsubscribeAll(subscriptionOwner: SubscriptionOwner): void {
		for (const [sessionId, records] of [...this.sessionSubscriberMap]) {
			const record = records.get(subscriptionOwner);
			if (record === undefined) continue;
			record.cancelled = true;
			records.delete(subscriptionOwner);
			if (records.size === 0) this.sessionSubscriberMap.delete(sessionId);
		}
		this.unsubscribeGlobal(subscriptionOwner);
	}

	/**
	 * 为一条已注册的记录（重新）开始一次 baseline 交付。
	 *
	 * 欠着一份 baseline 时到达的一切先进 `pending`；交付成功时先回调 `sub.baseline`、再按序放。
	 * 失败时 `baselineFailed` 恰好一次，记录标 `cancelled` 并出表——此后不再有任何交付。
	 */
	private startBaseline(sessionId: string, sessionSubscriptionRecord: SessionSubscriptionRecord): void {
		sessionSubscriptionRecord.awaitingBaseline = true;
		sessionSubscriptionRecord.pending = [];
		this.deliverBaseline(
			sessionId,
			{
				onBaseline: (snapshot) => {
					if (sessionSubscriptionRecord.cancelled) return;
					// baseline 回调期间若又来了事件，它进 pending；先放 baseline，再按序冲刷。
					sessionSubscriptionRecord.sub.baseline?.(snapshot);
					sessionSubscriptionRecord.awaitingBaseline = false;
					this.flushSessionRecord(sessionSubscriptionRecord);
				},
				onError: (error) => {
					if (sessionSubscriptionRecord.cancelled) return;
					sessionSubscriptionRecord.cancelled = true;
					sessionSubscriptionRecord.awaitingBaseline = false;
					this.removeSessionRecord(sessionId, sessionSubscriptionRecord);
					sessionSubscriptionRecord.sub.baselineFailed?.(error);
				},
			},
			() => sessionSubscriptionRecord.cancelled,
		);
	}

	/** 一条记录的统一投递：已撤销则丢，欠着 baseline 则扣住，否则直接交给对应回调。 */
	private deliverToSessionRecord(sessionSubscriptionRecord: SessionSubscriptionRecord, pendingDelivery: PendingDelivery): void {
		if (sessionSubscriptionRecord.cancelled) return;
		if (sessionSubscriptionRecord.awaitingBaseline) {
			sessionSubscriptionRecord.pending.push(pendingDelivery);
			return;
		}
		this.deliverNow(sessionSubscriptionRecord, pendingDelivery);
	}

	/** 按序放掉 baseline 之前扣住的交付；撤销发生在中途时剩下的直接丢弃。 */
	private flushSessionRecord(sessionSubscriptionRecord: SessionSubscriptionRecord): void {
		const pending = sessionSubscriptionRecord.pending;
		sessionSubscriptionRecord.pending = [];
		for (const delivery of pending) {
			if (sessionSubscriptionRecord.cancelled) return;
			this.deliverNow(sessionSubscriptionRecord, delivery);
		}
	}

	private deliverNow(sessionSubscriptionRecord: SessionSubscriptionRecord, pendingDelivery: PendingDelivery): void {
		switch (pendingDelivery.kind) {
			case "event":
				sessionSubscriptionRecord.sub.event?.(pendingDelivery.event);
				return;
			case "state":
				sessionSubscriptionRecord.sub.state?.(pendingDelivery.snapshot);
				return;
			case "failure":
				sessionSubscriptionRecord.sub.failure?.(pendingDelivery.message);
				return;
		}
	}

	/** 按记录身份把它移出表（失败出表用；记录本身不持有 owner）。 */
	private removeSessionRecord(sessionId: string, sessionSubscriptionRecord: SessionSubscriptionRecord): void {
		const records = this.sessionSubscriberMap.get(sessionId);
		if (records === undefined) return;
		for (const [owner, candidate] of records) {
			if (candidate !== sessionSubscriptionRecord) continue;
			records.delete(owner);
			break;
		}
		if (records.size === 0) this.sessionSubscriberMap.delete(sessionId);
	}

	/**
	 * 一条订阅记录的活冷分岔：活半同步交付、冷半读盘后异步交付、失败 onError。
	 *
	 * 判定、读取与交付的守门只写这一份：活半与快照之间没有 await，快照的前提在同一拍内由构造成立；
	 * 冷半与失败共享 `delivered`，任何 sink 都收不到两次交付、也收不到一条 baseline 加一条 error。
	 *
	 * `cancelled` 是撤销的闸：`unsubscribe` / `unsubscribeAll` / 失败出表都把它置真，让冷读盘在飞
	 * 的那段窗口终结交付。
	 */
	private deliverBaseline(sessionId: string, subscriptionSink: SubscriptionSink, cancelled?: () => boolean): void {
		let delivered = false;

		if (this.hasSessionState(sessionId)) {
			// 活半：判定与快照之间没有 await，交回的是这份 live 半上的在飞状态（包括正在写出的 partial），
			// 不是盘上上一次落定的状态。baseline 按链尾截页——打开长会话不必要地传输整份历史，
			// `history` 字段带着往前翻页的游标。
			delivered = true;
			subscriptionSink.onBaseline(this.snapshot(sessionId, { historyTailLimit: SESSION_BASELINE_TAIL_LIMIT }));
			return;
		}

		// 冷半：读盘归这里。失败与成功共享同一组守门标志，恰好一次由构造成立。
		void this.snapshotOf(sessionId, { historyTailLimit: SESSION_BASELINE_TAIL_LIMIT }).then(
			(snapshot) => {
				if (delivered || cancelled?.()) return;
				delivered = true;
				subscriptionSink.onBaseline(snapshot);
			},
			(error) => {
				if (delivered || cancelled?.()) return;
				delivered = true;
				subscriptionSink.onError(error);
			},
		);
	}

	/**
	 * 订阅这台机器上的列表：注册、判定要不要首部、交付首部，一体在这一次调用里完成。
	 *
	 * 地址是 `owner`（不透明对象，编排层只拿它当键）：同一 owner 对全局列表至多一条记录，撤销走
	 * {@link unsubscribeGlobal} / {@link unsubscribeAll}，不返回退订闭包。
	 *
	 * 返回的 promise 只是**首部完成的信号**，不是退订句柄：首部交付完成（或订阅被撤销）时 resolve，
	 * 整表读取失败时 reject（`GlobalSubscription` 没有 `baselineFailed`——失败经这条 rejection 交给
	 * `begin` 的 `await`，保持今天「`accept` 被拒绝」的路径）。传 `sub` 而不读返回值的人忽略它。
	 *
	 * 交付契约（首部-first）：
	 *
	 * - **注册即扫盘**：记录进表后立即由编排层发起一次 {@link getSessionRowList}（`cwd` 是过滤
	 *   词）；扫盘完成前到达的 `rows` / `gone` 按发生顺序进私有缓冲，完成后先 `baseline(rows)`、
	 *   再按序 flush。首部是必填的（`GlobalSubscription.baseline`）：增量不带 `cwd`，没有首部建立
	 *   的名单就无从判断一条增量属于谁。
	 * - **重登记**：同一 owner 再次 `subscribeGlobal` 时先作废旧记录（标 `cancelled`、清缓冲、
	 *   resolve 旧 promise），再按新 `sub` 注册。全局列表没有「在已注册的流上重发首部」的语义，
	 *   `begin` 也只调用一次。
	 * - **撤销**：{@link unsubscribeGlobal} 把在途首部的 promise resolve 掉；迟到的扫盘结果不得再调
	 *   `baseline` / `rows` / `gone`（`cancelled` 闸）。
	 * - **失败**：标 `cancelled`、清缓冲、记录出表、reject——此后不再有任何交付。
	 */
	subscribeGlobal(subscriptionOwner: SubscriptionOwner, globalSubscription: GlobalSubscription): Promise<void> {
		// 重登记：先作废旧记录，再按新 sub 注册。
		const previous = this.globalSubscriberMap.get(subscriptionOwner);
		if (previous !== undefined) {
			previous.cancelled = true;
			previous.pending = [];
			this.globalSubscriberMap.delete(subscriptionOwner);
			previous.finish();
		}

		let settle!: (error?: unknown) => void;
		const settled = new Promise<void>((resolve, reject) => {
			let done = false;
			settle = (error?: unknown) => {
				if (done) return;
				done = true;
				if (error === undefined) resolve();
				else reject(error);
			};
		});
		const globalSubscriptionRecord: GlobalSubscriptionRecord = {
			sub: globalSubscription,
			cwd: globalSubscription.cwd,
			sessionIds: new Set(),
			awaitingBaseline: false,
			pending: [],
			cancelled: false,
			finish: settle,
		};
		this.globalSubscriberMap.set(subscriptionOwner, globalSubscriptionRecord);

		globalSubscriptionRecord.awaitingBaseline = true;
		void this.getSessionRowList(globalSubscriptionRecord.cwd).then(
			(rows) => {
				if (globalSubscriptionRecord.cancelled) return;
				for (const row of rows) globalSubscriptionRecord.sessionIds.add(row.id);
				// 首部回调期间若又来了行变化，它进 pending；先放首部，再按序冲刷。
				globalSubscriptionRecord.sub.baseline(rows);
				globalSubscriptionRecord.awaitingBaseline = false;
				this.flushGlobalRecord(globalSubscriptionRecord);
				settle();
			},
			(error: unknown) => {
				if (globalSubscriptionRecord.cancelled) return;
				globalSubscriptionRecord.cancelled = true;
				globalSubscriptionRecord.pending = [];
				this.removeGlobalRecord(subscriptionOwner, globalSubscriptionRecord);
				settle(error);
			},
		);
		return settled;
	}

	/**
	 * 撤销一个 owner 的全局订阅：标 `cancelled`、清缓冲、从表里删除，并 resolve 在途的首部 promise。
	 *
	 * 在途扫盘落地时若记录已不在表里（或 `cancelled`），不得再调 `baseline` / `rows` / `gone`——
	 * 撤掉一条订阅之后迟到的帧不会写进已经重开的流。
	 */
	unsubscribeGlobal(subscriptionOwner: SubscriptionOwner): void {
		const record = this.globalSubscriberMap.get(subscriptionOwner);
		if (record === undefined) return;
		record.cancelled = true;
		record.pending = [];
		this.globalSubscriberMap.delete(subscriptionOwner);
		record.finish();
	}

	/** 一条全局记录的统一投递：已撤销则丢，欠着首部则扣住，否则直接交给对应回调。 */
	private deliverToGlobal(globalSubscriptionRecord: GlobalSubscriptionRecord, pendingRow: PendingRow): void {
		if (globalSubscriptionRecord.cancelled) return;
		if (globalSubscriptionRecord.awaitingBaseline) {
			globalSubscriptionRecord.pending.push(pendingRow);
			return;
		}
		this.deliverRowNow(globalSubscriptionRecord, pendingRow);
	}

	/** 按序放掉首部之前扣住的行变化；撤销发生在中途时剩下的直接丢弃。 */
	private flushGlobalRecord(globalSubscriptionRecord: GlobalSubscriptionRecord): void {
		const pending = globalSubscriptionRecord.pending;
		globalSubscriptionRecord.pending = [];
		for (const delivery of pending) {
			if (globalSubscriptionRecord.cancelled) return;
			this.deliverRowNow(globalSubscriptionRecord, delivery);
		}
	}

	private deliverRowNow(globalSubscriptionRecord: GlobalSubscriptionRecord, pendingRow: PendingRow): void {
		switch (pendingRow.kind) {
			case "row": {
				const row = pendingRow.row;
				// 完整行自带 `cwd`：它到得比增量早，也正是名单增长的地方。增量只带变化的字段，
				// 所以它是否属于这条订阅由名单回答。
				if (row.cwd !== undefined) {
					if (globalSubscriptionRecord.cwd !== undefined && row.cwd !== globalSubscriptionRecord.cwd) {
						globalSubscriptionRecord.sessionIds.delete(row.id);
						return;
					}
					globalSubscriptionRecord.sessionIds.add(row.id);
				} else if (!globalSubscriptionRecord.sessionIds.has(row.id)) {
					return;
				}
				globalSubscriptionRecord.sub.rows?.(row);
				return;
			}
			case "gone":
				// 只有属于这条订阅的会话才道别：名单外的 id 从未进入这条流（首部之外、别的目录），
				// 它的删除也不该在这里露面。`delete` 的返回值就是「它在不在名单里」。
				if (!globalSubscriptionRecord.sessionIds.delete(pendingRow.sessionId)) return;
				globalSubscriptionRecord.sub.gone?.(pendingRow.sessionId);
				return;
		}
	}

	/** 扫盘失败：按记录身份把它移出表（记录本身不持有 owner）。 */
	private removeGlobalRecord(subscriptionOwner: SubscriptionOwner, globalSubscriptionRecord: GlobalSubscriptionRecord): void {
		if (this.globalSubscriberMap.get(subscriptionOwner) === globalSubscriptionRecord) this.globalSubscriberMap.delete(subscriptionOwner);
	}

	/**
	 * 一次运行死于其上、却连"死亡报告"都没能写下来的那句失败：直接推到会话的流上，不落盘。
	 *
	 * 这是本类的最后一条路，不是常规出口。常规出口是 {@link handleRunFailure}——它把死因写成一条
	 * assistant 消息、经 `handleEvent` 落盘并扇出；而它能被走到这里，正是因为那次 `handleEvent`
	 * 失败了。到这一步，所有"先写盘、再分发"的路都不通，唯一还通的是不落盘的一帧。
	 *
	 * 由此它是私有的：谁在外面知道"这次运行没能收场"，谁也只是知道了一件 `handleEvent` 已经该知道
	 * 的事；那句话该不该说、怎么说，不归调用方。没有订阅者就是无声——出生之前、或窗口早已离开，都
	 * 不是错误。
	 */
	private publishFailure(sessionId: string, message: string): void {
		const records = this.sessionSubscriberMap.get(sessionId);
		if (records === undefined) return;
		for (const record of [...records.values()]) this.deliverToSessionRecord(record, { kind: "failure", message });
	}

	/**
	 * 让一个会话的流告别（它已被删除）：交给每个订阅元素自己收尾。
	 *
	 * 与行的那一半分开：删除的顺序不变量是**流先 `end`、行后 `session_gone`**，两半由调用方按
	 * 这个次序调用（controller 的删除端点）。
	 */
	endSession(sessionId: string): void {
		const records = this.sessionSubscriberMap.get(sessionId);
		if (records === undefined) return;
		// 快照一份再遍历：`gone()` 里的观看者会退订，边遍历边删同一张 map 会漏掉后面的订阅者。
		// 顺序是「标 cancelled → 调 gone → 出表」：先关掉迟到的交付，再让订阅方收尾；记录不再留在
		// 表里，所以 `end` 之后这条流不可能再有帧。
		for (const [owner, record] of [...records]) {
			record.cancelled = true;
			record.sub.gone?.();
			records.delete(owner);
		}
		if (records.size === 0) this.sessionSubscriberMap.delete(sessionId);
	}

	/** 一行消失了：id 就是全部要说的事。没听过的 id 对客户端是无操作。 */
	forgetRow(sessionId: string): void {
		for (const record of [...this.globalSubscriberMap.values()]) {
			this.deliverToGlobal(record, { kind: "gone", sessionId });
		}
	}

	/**
	 * `cwd` 目录下的会话，按目录分组、按侧栏绘制的顺序排列。分组规则在会话服务里
	 * （`getSessionGroupList`——组键是 resolvePath 后的 `cwd`，没有目录的会话在那里就被丢了），
	 * 这里只做一件事：把活半叠上去。同一份分组不在编排层再算一遍。
	 *
	 * 与 {@link SessionSnapshot} 同一个模式（ADR-0027）：冷半是一次目录扫描（身份、title、
	 * modifyTime），活半为每个活会话从那份 live 半现叠——这正是让一行能说"运行中"的原因，这个事实
	 * 只存在于流内，磁盘上没有。可继续与否不在行上（ADR-0113）：它由客户端从消息尾部现算。
	 */
	async getSessionGroupList(cwd: string, signal?: AbortSignal): Promise<SessionGroup[]> {
		const groups = await this.sessionManager.getSessionGroupList(cwd, signal);
		return groups.map((group) => ({
			cwd: group.cwd,
			sessions: group.sessions.map((row) => this.withLiveFields(row)),
		}));
	}

	/**
	 * 从磁盘重读一行并重新发布：存储型改名与出生抵达侧栏的路。
	 *
	 * 行的 title 与身份住在文件里，事件不携带它们，所以行被读一次、整行发布——这是服务端唯一为
	 * 单行读盘的时刻。运行中的会话保留其活字段——扫描像所有冷读一样只能说出 `idle` 或
	 * `awaiting_approval`，叠加它们正是让改名不至于把一行工作着的会话显示成空闲的东西。
	 */
	async refreshRow(sessionId: string): Promise<void> {
		const scanned = await this.sessionManager.getSessionRowById(sessionId);
		if (scanned === undefined) return;
		this.publishRow(this.withLiveFields(scanned));
	}

	/** 一行变了（通常是增量）：扇给全局订阅。只转发载荷，不看内容。 */
	private publishRow(sessionRow: SessionRow): void {
		for (const record of [...this.globalSubscriberMap.values()]) {
			this.deliverToGlobal(record, { kind: "row", row: sessionRow });
		}
	}

	/**
	 * 给一个冷行叠上活字段：活半在场的会话从那份 live 半现读，不在的冷行自己就是答案。
	 *
	 * 行与 baseline 共用同一个活冷分岔（`hasSessionState`），两条路经过同一处判定，不可能漂移。
	 */
	private withLiveFields(sessionRow: SessionRow): SessionRow {
		if (!this.hasSessionState(sessionRow.id)) return sessionRow;
		// 这里只要阶段；每一行都去读一遍 JSONL 拼分支图，代价与这一行无关。
		const snapshot = this.snapshot(sessionRow.id);
		return { ...sessionRow, phase: snapshot.phase };
	}

	/**
	 * 推进单个事件能移动的行字段，以增量的形状。
	 *
	 * 一条消息落地推 `modifyTime`（事件自带时间戳，不用回读账本，ADR-0013），user 消息随带 `title`；
	 * 分支移动推 `title`——它是手势不是帧，且可能改变派生 title 从哪条消息读，一次重放值得。
	 *
	 * 增量刻意不去重：不持有行的旧值，无从比较，冗余由客户端的幂等合并吸收（缺席字段读作"没动"）。
	 * 发布只发生在消息边界与手势上，不逐 token，所以这里没有流量的洪峰。
	 */
	private onRowEvent(sessionId: string, agentSessionEvent: AgentSessionEvent): void {
		if (agentSessionEvent.type === "branch_changed") {
			this.publishRow({ id: sessionId, title: this.titleOf(sessionId) });
			return;
		}
		if (agentSessionEvent.type !== "entry_appended" || agentSessionEvent.kind !== "message") return;
		// 工作区的「最近活动」跟着会话的消息走。写失败只影响排序里的那一格，不该让一次已经落账
		// 的运行失败，所以吞掉；下一次成员变更会把它推平。
		try {
			this.workspaceManager.touchSession(sessionId);
		} catch {
			// 见上。
		}
		this.publishRow({
			id: sessionId,
			...(agentSessionEvent.at === undefined ? {} : { modifyTime: agentSessionEvent.at }),
			// title 只在*用户*消息落到分支上时移动，因为那是唯一读 title 的消息——assistant 的回复不能给对话改名。
			...(agentSessionEvent.role === "user" && agentSessionEvent.title !== undefined ? { title: agentSessionEvent.title } : {}),
		});
	}

	/**
	 * 账本保留的 tool result 版本，在写入边界一次性决定——时机是**工具执行完、结果定稿之后、写进
	 * 账本之前**。
	 *
	 * 这是入口处没有任何东西限流的 result 的兜底——每个内置工具都给自己输出限流，剩下的只有忘记
	 * 限流的工具。过大的 result 由 `ContextManager.spillIfOversized`
	 * 判定：它会整体归档进工作目录、作答头尾加归档路径，丢不掉任何读不回来的东西；归档写不出来时，
	 * `boundToolContent` 的硬截断就是底线。其余情况原样通过：对限流良好的 result，整个检查只是一次
	 * 长度求和。
	 *
	 * 在这扇每次写入都经过的门上运行它，请求才能按账本原样读取：盘上的内容就是喂给模型的内容，本进程
	 * 和后续每个进程都一样。
	 */
	private finalizeToolResult(session: Session, message: Message): Message {
		if (message.role !== "toolResult") return message;
		const spilled = this.contextManager.spillIfOversized({
			cwd: session.cwd,
			sessionId: session.sessionId,
			toolName: message.toolName,
			toolCallId: message.toolCallId,
			content: message.content,
		});
		const content = spilled ?? boundToolContent(message.content);
		return content === undefined ? message : { ...message, content };
	}

	// ---------------------------------------------------------------------------- 解析


	/**
	 * 构建一个会话的 live 半并放进表里。唯一的入口，也是唯一装配的门——装配加上那张表：装配与
	 * 先到先得的插入是一步，下面的读回正是这两者不该拆开的原因。
	 *
	 * 会话记录 是*入参*而不是产物（ADR-0013）：装配解析会话由设置而来的那一半（队列模式），出生的
	 * 袋在这里被丢掉，因为重放随时能再造它。
	 *
	 * 服务按构造即本类自己的，所以「表里的每个状态都是在该编排层的服务之上装配的」是一个事实而不是
	 * 约定。先到先得：已在表里的状态被保留、绝不替换，因为它要替换的那个装着队列、订阅者与在飞的
	 * 运行——而重新进入一个被持有的 id 是寻常的幂等动作，不是错误。
	 */
	private async assembleSessionState(assembleOptions: AssembleSessionStateOptions): Promise<SessionState> {
		const id = assembleOptions.session.sessionId;
		const held = this.sessionStateMap.get(id);
		if (held !== undefined) return held;
		// seed 半（ADR-0005 §2）：live 半是空的——它的队列模式是会话簇此刻的答案，从 session manager
		// 实时读取；之后的 config 补丁原地挪动队列上的模式——会话记录 *不是*它的一部分（ADR-0013）。
		// 模型选择既不保留也不播种：每次读取都派生它（`session/model-choice.ts`），这是袋被丢掉之后唯一
		// 能幸存的形状。什么都不记录：打开后从未说话的会话不长 entry，打开在另一行或另一档的会话也不写
		// ——落笔发生在真正做出选择时（`applyModelSelection`）或运行开始时（`recordSelection`）。
		const defaults = this.sessionManager.sessionDefaults();
		const sessionState = createSessionState(defaults.steeringMode, defaults.followUpMode);
		this.insert(id, sessionState);
		return this.sessionStateMap.get(id) ?? sessionState;
	}

	/** 先到先得的插入。{@link Agent.assembleSessionState} 是它唯一的调用者，这正是它的用途。 */
	private insert(id: string, sessionState: SessionState): void {
		if (this.sessionStateMap.has(id)) return;
		this.sessionStateMap.set(id, sessionState);
	}

	/**
	 * 一个会话的空 live 半。
	 *
	 * 队列模式按 会话记录 点名的目录定作用域，且经设置门实时读取，所以给一个会话 live 半，来自它
	 * 自己的一次小装配。它从不进表——表里的那一份只由运行的装配出生（外界不创建）——只读的命令用它
	 * 应答投影与分发，用完即弃。
	 */
	private sessionStateOf(session: Session): SessionState {
		// 队列模式是会话簇此刻的答案，从 SessionManager 实时读取（设置归属重构 §6）。
		const defaults = this.sessionManager.sessionDefaults();
		return createSessionState(defaults.steeringMode, defaults.followUpMode);
	}

	// ---------------------------------------------------------------------------- 会话门面
	//
	// 宿主操作会话所经的脸面：生命周期随被持有与冷的两条路在每个方法内部统一、取代
	// `live().session.*` 的窄状态读取，以及设置与模型目录的转发。这里的每个方法要么按 id 点名
	// 自己的会话、从 `this` 现取所需，要么转发一次调用给拥有它的服务——它们谁都不持有任何东西
	// （ADR-0006）。

	/**
	 * 会话当前的状态，从它磁盘上现有的 会话记录 读出。
	 *
	 * 读取就是一次重放、仅此而已（ADR-0013）：会话记录 被打开，快照从它上面取下，袋被丢弃。它不
	 * 注册状态、不取 hold——来看一眼的调用方不留下任何可供再看的东西，这正是这条读取在短暂变成一次
	 * 装配之前一直遵守的规则，也是一次裸 REST 读只花一次重放而不花一次驻留的原因。本进程*正在*运行
	 * 的会话以同样的方式作答，外加它的 live 半补充的部分，两条路经过同一个函数（`snapshotOf`），
	 * 所以它们不可能漂移。
	 *
	 * 什么也不指名的 id 在 store 的 `open` 内拒绝——就是那个 404，原封未动。
	 */
	async snapshotOf(id: string, options?: { historyTailLimit?: number }): Promise<SessionSnapshot> {
		const session = this.sessionManager.open(id);
		const held = this.sessionStateMap.get(id);
		return this.projectionOf(held ?? this.sessionStateOf(session), session, options);
	}

	/**
	 * 会话历史的一页：`before`（上一页最早一条的 entry id，或 baseline `history.oldestEntryId`）
	 * 所在链上严格在它之前的原始消息，旧→新，最多 `limit` 条。
	 *
	 * 原始链读法经会话服务（`SessionManager.getHistoryPage`）：切口之前的历史与被清空的 tool result
	 * 按文件里写下的原样交付——这是历史浏览的语义，不是发请求的语义。分支由游标自己携带（它落在哪条
	 * 链上，页就沿哪条链走），不需要单独指名。未知会话 404（`UnknownSessionError`）；未知游标以
	 * `Entry <id> not found` 拒绝，传输层把它应答成 400。
	 */
	sessionHistoryPage(id: string, before: string, limit: number): SessionHistory {
		return this.sessionManager.getHistoryPage(this.sessionManager.open(id), before, limit);
	}

	/**
	 * 给会话一个自己的名字，作为其 `.json` 快照上的 title 存储。
	 *
	 * 一个同步块——重放，然后是落盘的 setter——不取 hold：标题是关于会话的事实，不是关于其中某一条
	 * 路的事实，引擎从不读标题。运行中途重写快照落地而不惊动正在进行的轮次，且因为每次写入都是自己的
	 * 一次重放，这个写不可能带上另一个写者已经越过的值。什么也不指名的 id 在 store 的 `open` 内拒绝，
	 * 一直就是那个 404。
	 */
	setTitle(id: string, title: string): void {
		this.sessionManager.setTitle(this.sessionManager.open(id), title);
	}

	/**
	 * 把一个会话的一个分支复制成一份新的会话文件对，报出新 id。
	 *
	 * 先核查源存在，然后只读：它的文件不动，它自己的 leaf 不移，本进程正在运行的会话也从它正在写的
	 * 文件上 fork，所以没有 hold 被打扰，活跃轮次保住它原本在写的东西。新文件落在哪是新 id 在存储
	 * 实现里的布局（ADR-0110）。两个新文件在本函数返回之前同步写完，所以交回去的 id 在调用方拿到它
	 * 时就可以打开。什么都不注册：没人持有的 fork 没有 live 半可留，它的第一次触碰会给自己一个。
	 */
	forkFrom(sourceId: string, entryId: string | null): string {
		if (!this.sessionManager.hasSession(sourceId)) throw new Error(`Unknown session: ${sourceId}`);
		const cwd = this.sessionManager.recordOf(this.sessionManager.open(sourceId)).cwd;
		const sessionId = this.sessionManager.forkFrom(sourceId, entryId);
		try {
			this.workspaceManager.rememberSession(cwd, sessionId);
		} catch {
			// fork 的两个文件已经落盘，删除它们只为了让一次列表写入失败也把会话丢掉，代价更差；
			// 登记的悬空由第一次列表对账把文件收养回来。
		}
		return sessionId;
	}

	/**
	 * 让一个会话与它的第一条消息在同一个请求里原子出生，并启动这次运行（ADR-0021）。
	 *
	 * 服务端在第一条消息之前完全无状态：id、两个文件、模式指针、模型选择都在这一次调用里诞生。顺序
	 * 是承重的——`requireDirectory` 先敲定落点 → 出生要带的选择就地校验（模式名、模型选择的完整性，
	 * 都在铸造之前；失败发生在盘上与表里都还没有任何东西的时候）→ `createSession` 一次铸成完整的袋 →
	 * 装配进表 → 把第一条消息交给运行（入口的 `startRun` 在循环之前追加它，此刻文件出生，快照
	 * 序列化带着 mode/selection，ADR-0066、ADR-0080）。每一步都在使用下一步产出之物，而落盘发生在
	 * 进入循环之前：失败发生在它之前时，盘上什么都没有。
	 *
	 * `cwd` 是落点，不是已经校验过的前提：解析成绝对路径，不是现存目录的路径（包括本机已有会话的
	 * 目录被挪走的情形，ADR-0068）以 {@link InvalidDirectoryError} 拒绝。
	 * `content` 是第一条消息的内容——文本，或文本与图片块；role 与 timestamp 由这里构造，调用方不写
	 * 账本记录。`mode` 是模式指针。`modelSelection` 是随第一条消息出发的模型选择，必须点名一行的名字与
	 * wire id 两半——出生不替调用方挑默认行，默认值归调用方（前端）决定；缺了就报错。模式在这里校验后
	 * 随袋一起铸成快照。
	 *
	 * 这条消息只交给运行：出生写入由入口在循环之前做（`startRun`，ADR-0066、ADR-0080、ADR-0093），不排在
	 * 任何取走点上。输入写入或其余写盘抛错时把刚进表的状态删掉再 rethrow——失败的出生不向外递 id，
	 * 表里也不留一只指向半个会话的袋。运行自身的失败走引擎自己的失败处理（合成错误消息），不在这里。
	 */
	async createAndPrompt(
		cwd: string,
		userContent: UserContent,
		mode: string | undefined,
		modelSelection: ModelSelection | undefined,
	): Promise<string> {
		if (isEmptyUserContent(userContent)) throw new Error("`content` must not be empty");
		// 出生不替调用方挑默认行：选择必须给全（名字与 wire id），缺了就报错。默认值归调用方决定。
		if (modelSelection === undefined || modelSelection.model === undefined || modelSelection.modelId === undefined) {
			throw new Error("`modelSelection` must name a model and its wire id");
		}

		cwd = await this.requireDirectory(cwd);
		// 模式指针在这里校验落定：未知名字在这里抛出（调用方把它应答成 409），袋一次铸成、出生时
		// 就是完整的，没有「铸完再改」。
		const modes = this.toolManager.toolDefaults().modes ?? [];
		if (mode !== undefined && !modes.some((preset) => preset.name === mode)) {
			throw new Error(`Unknown mode: ${mode}`);
		}
		const session = this.sessionManager.createSession(cwd, mode, modelSelection);
		// 登记先于落盘：写入失败时盘上还没有会话，错误从出生请求原样出去；登记成功之后才让运行
		// 把第一条消息写成文件对。工作区因此不会出现「登记里有、盘上没有」的出生半成品（进程在
		// 两者之间死掉留下的那一拍由第一次列表对账收掉）。
		this.workspaceManager.rememberSession(cwd, session.sessionId);
		const sessionState = await this.assembleSessionState({ session });
		try {
			const message = this.userMessageOf(session, userContent);
			// 会话的出生写入由入口在循环之前做（ADR-0066、ADR-0080）：这条追加让 `.json` 快照与
			// `.jsonl` 账本同时落盘，快照带着出生就写好的选择。袋就是本地这只——此刻它还无法按 id
			// 重放（文件在写入之前不存在）。
			await this.startRun(sessionState, session, { prompt: message });
		} catch (error) {
			this.sessionStateMap.delete(session.sessionId);
			try {
				this.workspaceManager.forgetSession(session.sessionId);
			} catch {
				// 出生失败的收尾不该盖住真正的原因；悬空的 id 由下一次列表对账摘掉。
			}
			throw error;
		}
		return session.sessionId;
	}

	/**
	 * 出生落点的目录校验：解析成绝对路径，并要求它是一个已经存在的目录。
	 *
	 * 程序从不替用户创建目录（ADR-0068 撤掉 ADR-0065 的重建分支）：缺席的目录——哪怕是本机已有
	 * 会话的工作目录——一律以 {@link InvalidDirectoryError} 拒绝，用户把文件夹放回来即可；拼错的
	 * 路径不得变成一个没人要求的文件夹，挡在路上的非目录也不该被当成一次出生。fs 机械经端口交给
	 * infra，这里只有判定。
	 */
	private async requireDirectory(cwd: string): Promise<string> {
		const absRoot = resolvePath(cwd);
		const status = await this.agentRepository.directoryStatus(absRoot);
		if (status !== "directory") throw new InvalidDirectoryError(absRoot, status);
		return absRoot;
	}

	/**
	 * 删除 id 点名的会话：它在磁盘上的文件（若有），以及本进程为它持有的状态。一个操作，因为
	 * 「有没有文件？」「有没有在跑？」都不是调用方的问题——删除自己安顿一切。
	 *
	 * 删除是否决式，不再以「有人在用」为由失败：三道守卫换成三步动作。
	 *
	 * ① 运行在飞则中止并等引擎收尾，然后**复查到稳定（有界）**。复用的 {@link Agent.abort} 自带
	 *    等待——运行把正在写的落完（这些写入发生在第 ② 步的 rm 之前，顺序正确）——但一次 abort
	 *    不够：收尾窗口里可能有新启动的运行起步（
	 *    {@link Agent.respondApproval} 的 grant、被接受过的 prompt），所以循环复查 `isRunning`
	 *    直到连续看到空闲。循环有界：到界仍不稳也继续往下走——否决式，删除赢。每一轮之间让出一个
	 *    宏任务轮（{@link Agent.settle} 的同一教训：恢复运行在装配与注册之间存在真实的窗口，微任务
	 *    自旋会把那条路饿死）。复用 abort 的其余附带行为都无害：被砍运行的尾部随文件一起删除；
	 *    停驻的袋不出表没有关系，第 ③ 步无条件出表。
	 * ② {@link SessionManager.remove}：文件闸罩全程，先删 `.json` 提交标记、后删 `.jsonl` 流。
	 * ③ 出表（无条件）：用户已经删了这个会话，判据一概不适用——状态再没有什么可保护的了。排队与
	 *    在飞的一切随它而去，正如进程重启会杀掉它们一样。
	 *
	 * 两种情况，在这里裁决而不是交给调用方：磁盘上有文件的会话走上面的序；什么也不指名的 id——
	 * 内存态是它仅有的一切，只出表，表上也无所指时以 {@link UnknownSessionError} 拒绝，传输层把
	 * 它应答成 404。
	 *
	 * 这是表唯一的无条件出口，唯一的另一个删除者是运行自己的结束路径（空闲袋随运行出表）。
	 */
	async deleteSessionBySessionId(id: string): Promise<void> {
		const onDisk = this.sessionManager.hasSession(id);
		if (!onDisk) {
			if (this.sessionStateMap.delete(id)) return;
			throw new UnknownSessionError(id);
		}
		// ① 中止 + 等收尾 + 复查到稳定（有界）。每轮 abort 自身就在等运行安顿，这里不会自旋；复查
		//   覆盖收尾窗口里新起步的运行，上限到界即放弃等待——删除赢。
		for (let round = 0; round < DELETE_SETTLE_MAX_ROUNDS && this.isRunning(id); round += 1) {
			await this.abort(id);
			await new Promise((resolve) => setImmediate(resolve));
		}
		// ② 闸内删文件对。
		await this.sessionManager.remove(id);
		// ③ 出表，并从两份工作区登记里摘掉这个 id（登记只是列表事实，删除已经落地，摘不掉
		// 的 id 由下一次列表对账清掉）。
		this.sessionStateMap.delete(id);
		this.workspaceManager.forgetSession(id);
	}

	/**
	 * 这个 id 是否指名牌上已有文件的会话。
	 *
	 * 会话随第一条消息出生（ADR-0021），所以盘上没有文件的 id 就是本进程不知道的 id——这里的回答
	 * 只是 store 自己的存在性检查，文件叫什么、放在哪不归 domain（ADR-0110）。纯数据，不重放；fork
	 * 自己找源，从不经过这里。
	 */
	hasSession(id: string): boolean {
		return this.sessionManager.hasSession(id);
	}

	/**
	 * 这个会话的删除是否正跨着闸（ADR-0023 的否决式删除、`closing` 在场的那一拍）。
	 *
	 * state 可能还在盘上而 unlink 尚未落地——存在性检查必须把这一拍也答成「没有这个会话」，否则
	 * 202 应答先到之后落进窗口里的第二次删除会被答成 202 而不是规格承诺的 404。
	 */
	isDeletingSession(id: string): boolean {
		return this.sessionManager.isClosing(id);
	}

	/**
	 * 会话是否有在飞的运行——loop 正在跑，`SessionPhase` 的 `running` / `retrying` 由它作答。
	 * 本进程不知道不等于不在跑：没人运行的会话不可能正在轮次中间。
	 */
	private isRunning(id: string): boolean {
		return this.sessionStateMap.get(id)?.activeRun !== undefined;
	}

	/**
	 * 编排层的表里此刻为这个 id 持有活半吗。
	 *
	 * 与 {@link Agent.isRunning} 的差别是驻留的其余两种形状：排队的后续与停在审批闸门上的袋——
	 * 两者都不是运行，但它们让表为这个 id 保留着活的一半。反过来，账本上悬着调用的冷会话在这里
	 * 是 false：那个事实从盘上随时可重放，不为它驻留任何东西——所以它是"进程知道这个会话的
	 * 什么"与"盘上随时可重放的什么"之间的那条线，基线来源与行叠加都以它为准。
	 */
	private hasSessionState(id: string): boolean {
		return this.sessionStateMap.has(id);
	}

	/**
	 * 会话现行的标题：记录的那个，否则是分支的首条 user 消息。
	 *
	 * 每次读取都从 会话记录 现状派生，所以重命名与第一条消息的作答方式与快照相同——这是行与头部
	 * 唯一不许各执一词的规则。一次重放，发生在一个手势（重命名、挪分支）上而不是一帧上：追加的消息
	 * 在 `entry_appended` 上自带标题。
	 */
	private titleOf(id: string): string {
		return this.sessionManager.getTitle(this.sessionManager.open(id));
	}

	/**
	 * 本构建注册的每个工具名，按注册顺序。
	 *
	 * 这不是会话状态——它对每个会话都一样、进程活着就不过期——所以不在快照的合同里（ADR-0020）；
	 * 窗口从 `GET /api/tools` 启动时取一次。窄读，纯数据，与 `titleOf` 同类。
	 */
	getToolNameList(): string[] {
		return this.toolManager.getToolNameList();
	}

	// ---------------------------------------------------------------------------- 设置门面
	//
	// 配置转发，宿主曾直接在 manager 上做的每次调用对应一个。它们谁都不持有任何东西：每一个都是对
	// 各持有者文件的一次新读或新写，所以一次变更就是下一次读取的答案，没有需要失效的东西。设置归属
	// 重构（spec §6）后这里按簇路由——读是现读组装的一份视图，写是按字段名的逐簇分发，每簇独立
	// 原子落盘。

	/** 用户录入的模型，按设置面板里的顺序。 */
	getModelConfigList(): readonly ModelConfig[] {
		return this.modelManager.getModelConfigList();
	}

	/** 替换全部存储行。整表写入让名字与文件不漂移。 */
	replaceModels(models: readonly ModelConfig[]): void {
		this.modelManager.replaceRows(models);
	}

	/**
	 * 对设置应用部分变更，返回前写回各持有者自己的文件。
	 *
	 * 先按字段分组再逐簇分发（spec §6）：一次跨簇的补丁不在任何单文件上整体生效，每一簇自己的写入
	 * 是原子的。各持有者的写路径只动被点名的字段（值缺席的字段不是变更），所以空簇是零次落盘。
	 */
	applySettings(settingsPatch: SettingsPatch): void {
		this.toolManager.applyToolDefaults({
			...(settingsPatch.tools === undefined ? {} : { tools: settingsPatch.tools }),
			...(settingsPatch.modes === undefined ? {} : { modes: settingsPatch.modes }),
			...(settingsPatch.approval === undefined ? {} : { approval: settingsPatch.approval }),
			...(settingsPatch.bash === undefined ? {} : { bash: settingsPatch.bash }),
		} satisfies ToolDefaultsPatch);
		this.sessionManager.applySessionDefaults({
			// 新会话默认的模型/档位/模式（ADR-0044）：默认模型是会话簇的配置，wire 字段名（`model`）
			// 不因搬家而改口。
			...(settingsPatch.model === undefined ? {} : { model: settingsPatch.model }),
			...(settingsPatch.thinkingLevel === undefined ? {} : { thinkingLevel: settingsPatch.thinkingLevel }),
			...(settingsPatch.mode === undefined ? {} : { mode: settingsPatch.mode }),
			...(settingsPatch.steeringMode === undefined ? {} : { steeringMode: settingsPatch.steeringMode }),
			...(settingsPatch.followUpMode === undefined ? {} : { followUpMode: settingsPatch.followUpMode }),
		});
		this.modelManager.applyModelSettings({
			...(settingsPatch.defaultModelSeeded === undefined ? {} : { defaultModelSeeded: settingsPatch.defaultModelSeeded }),
		});
		if (settingsPatch.retry !== undefined) this.modelManager.applyRetry(settingsPatch.retry);
	}

	/**
	 * 当前生效的全部设置：从四个持有者现读、组装的一份 {@link GlobalSettings} 形状的视图。
	 *
	 * 这是设置面板的读模型，不是所有权壳——各簇真实的家在各自的持有者与文件里（UI 簇在客户端，
	 * ADR-0029）。可选字段按「未设置」保持 undefined，与各文件各自的缺席规则一致。
	 */
	getGlobalSettings(): GlobalSettings {
		const toolDefaults = this.toolManager.toolDefaults();
		const sessionDefaults = this.sessionManager.sessionDefaults();
		const modelSettings = this.modelManager.modelSettings();
		return {
			...(sessionDefaults.model === undefined ? {} : { model: sessionDefaults.model }),
			...(sessionDefaults.thinkingLevel === undefined ? {} : { thinkingLevel: sessionDefaults.thinkingLevel }),
			...(sessionDefaults.mode === undefined ? {} : { mode: sessionDefaults.mode }),
			...(modelSettings.defaultModelSeeded === undefined ? {} : { defaultModelSeeded: modelSettings.defaultModelSeeded }),
			...(toolDefaults.tools === undefined ? {} : { tools: toolDefaults.tools }),
			...(toolDefaults.modes === undefined ? {} : { modes: toolDefaults.modes }),
			approval: toolDefaults.approval,
			steeringMode: sessionDefaults.steeringMode,
			followUpMode: sessionDefaults.followUpMode,
			retry: this.modelManager.retrySettings(),
			bash: toolDefaults.bash,
		};
	}

	// ---------------------------------------------------------------------------- 存储扫描
	//
	// 发现类读取。门面只交出「行」的最终形态——冷半加活半；冷的那一半在方法体里就地取，不再包一层
	// 同义的私有转发。每个都从磁盘上的文件作答，不持有任何东西。

	/**
	 * `cwd` 存储的每个会话，按最近活动排序。
	 *
	 * 目录是必填的：客户端说它正在看哪个项目，服务端只答那一份。活字段在出口处统一现叠，
	 * 所以调用方拿到的「行」只有一种形态。
	 */
	async getSessionRowList(cwd?: string, signal?: AbortSignal): Promise<SessionRow[]> {
		const scanned = await this.sessionManager.getSessionRowList(cwd, signal);
		return scanned.map((sessionRow) => this.withLiveFields(sessionRow));
	}

	// ---------------------------------------------------------------------------- 工作区登记
	//
	// 侧栏的列表不再是「当前项目的会话」，而是「这台机器登记了哪些工作区、每个工作区有哪些会话」。
	// 登记住 `workspace.json` / `archive.json`，会话文件不动：归档只是把 id 从活动名单挪到归档
	// 名单。客户端先取登记，再按名单里的 id 批量要行——两步都在下面这几个方法上。

	/** 活动工作区登记（`workspace.json` 的形状，含成员对账）。 */
	async getWorkspaceRegistry(): Promise<WorkspaceRegistry> {
		return this.workspaceManager.getRegistry();
	}

	/** 归档工作区登记（`archive.json` 的形状）：同一个目录可能同时出现在两份里。 */
	async getArchivedWorkspaceRegistry(): Promise<WorkspaceRegistry> {
		return this.workspaceManager.getArchiveRegistry();
	}

	/** 按登记里的 id 批量取行：缺席的 id 跳过，顺序照名单。 */
	async getSessionRowListByIds(sessionIds: readonly string[], signal?: AbortSignal): Promise<SessionRow[]> {
		const scanned = await this.sessionManager.getSessionRowListByIds(sessionIds, signal);
		return scanned.map((sessionRow) => this.withLiveFields(sessionRow));
	}

	/**
	 * 把一个目录加进工作区列表：目录必须已经存在（ADR-0068），程序不建它。
	 *
	 * 与出生不同，这里不铸会话：空工作区是合法的列表条目，第一条消息到来时才诞生会话。
	 */
	async registerWorkspace(pathInput: string): Promise<Workspace> {
		return this.workspaceManager.registerWorkspace(pathInput);
	}

	/** 给工作区换显示名；未知 id 以 {@link UnknownWorkspaceError} 拒绝（传输层映射 404）。 */
	renameWorkspace(workspaceId: string, title: string): Workspace {
		return this.workspaceManager.renameWorkspace(workspaceId, title);
	}

	/**
	 * 归档一个会话：从活动列表移进归档列表。会话文件与活半都不动，所以它仍可按 id 打开；
	 * 未知 id 在到达这里之前由 controller 以 {@link UnknownSessionError} 拒绝。
	 */
	archiveSession(sessionId: string): void {
		this.workspaceManager.archiveSession(sessionId);
	}

	/** 取消归档：从归档列表移回活动列表的原工作区。 */
	unarchiveSession(sessionId: string): void {
		this.workspaceManager.unarchiveSession(sessionId);
	}

	// ---------------------------------------------------------------------------- 读取面

	/**
	 * id 所点名会话的状态，由每次读取都经过的那个唯一构造者构建。
	 *
	 * 这就是全部读取面：调用方曾按名字逐个去问的每个标量——行、档位、工具集、重试状态——都是这里的
	 * 一个字段，所以只有一个答案，而不是一个需要跟着它保持同步的逐字段 getter。
	 *
	 * 构造者是 `projectionOf`，发布所经的同一个函数，所以一帧与一次 REST
	 * 读不可能各执一词：只有活跃会话知道的那四个字段——`phase`、`queued`、`retryAttempt`、
	 * `pendingApprovals`——从 live 半上读，空闲状态则以它持有的空闲值作答。这是
	 * {@link Agent.snapshotOf} 的同步孪生：它在此刻重放 会话记录，因为它的调用方是同步的帧构建者。
	 */
	snapshot(id: string, options?: { historyTailLimit?: number }): SessionSnapshot {
		const session = this.sessionManager.open(id);
		return this.projectionOf(this.sessionStateMap.get(id) ?? this.sessionStateOf(session), session, options);
	}

	/**
	 * 这个会话的分支图：整棵树的 user 消息与离开活跃链的那些路（{@link BranchGraph}）。
	 *
	 * 不在快照里（ADR-0113）：它要整份 `.jsonl`，而打开会话的人多半从不开分支页。窗口在点开分支页
	 * 时经 `GET /api/sessions/{id}/branch-graph` 单独要一份，打开会话本身不再为它读一遍文件。
	 * 未知 id 沿 `open` 抛 {@link UnknownSessionError}。
	 */
	getBranchGraph(id: string): BranchGraph {
		return this.sessionManager.getBranchGraph(this.sessionManager.open(id));
	}

	// ---------------------------------------------------------------------------- 运行生命周期

	/**
	 * 追加一条用户消息，并运行引擎直到 agent 停下。
	 *
	 * `content` 是这条消息的内容——文本，或文本与图片块；账本里的角色与时间戳由这里构造。
	 * `model` / `modelId` 与 `thinkingLevel` 是输入框的选择，随消息而来、在这里折成一份 `ModelSelection`
	 * 应用、由随后的请求记录。它们都随消息而来、而不是作为自己的命令，所以从未随消息发出的选择无处可留。
	 *
	 * 运行正在流式时，消息被排队而不是被拒绝：`steer` 在当前轮次的下一个取走点注入，`followUp` 等
	 * agent 本要停下的那一刻。无论哪种，消息都以未写的状态交给引擎，取走它的那次 drain 才是 store
	 * 记录的——被取走的消息是这场对话已经抵达的，所以文件在模型遇见它的位置、在它打断的那个答案
	 * 之后获得它。运行从未取走的消息随运行被丢弃（fanout 的 `dropQueued`）：发送契约是 fire-and-forget，
	 * 排队从未许诺落盘。
	 *
	 * 不在飞时，同一条消息就是一次运行的起点：会话记录读一次，起步的 prompt 交给入口在循环之前写进
	 * 账本（{@link Agent.startRun}，ADR-0066、ADR-0080、ADR-0093），live 半也在这里出生——装配是它表内唯一
	 * 的出生地（ADR-0013），之后每一轮都在它已拥有的那只袋上走。出生与注册在同一条同步链上：空 live
	 * 半的装配是同步的，从这里到 runLoop 的注册之间没有 await，传输层的 202 契约（应答返回时运行已在
	 * 飞）与宿主的寿命（命令的 hold 释放时运行已在飞，收割等它而不是拆它）都由它保证。202 不承诺消息
	 * 已在盘上；完整的一次装配留给出生请求——createAndPrompt await 的是整个运行，没有这样的窗口。
	 */
	async prompt(
		id: string,
		userContent: UserContent,
		options: { behavior?: PromptBehavior; model?: string; modelId?: string; thinkingLevel?: string } = {},
	): Promise<void> {
		// 已知边界（票 03 检查点）：空内容的短路在 open 之前——空内容 + 未知 id 在这里静默返回而不
		// 是 404。空内容本就不改写任何东西，故不为此加预检查。
		if (isEmptyUserContent(userContent)) return;

		// 输入框的选择随消息抵达，所以这是两半各自唯一被应用的地方。一条到不了这里的消息——空的、
		// 被拒发的——什么也不挪动。
		const modelSelection = this.selectionFrom(options);
		if (modelSelection !== undefined) this.applyModelSelection(id, modelSelection);

		// 在飞的运行读表即可见——外界不创建，表上没有 live 半，或它上面没有运行，起点就由运行自己装配。
		// 在飞时不必为排队打开会话文件：排队的是内容，消息与它的戳要到取走点才成立（ADR-0092）。
		const held = this.sessionStateMap.get(id);
		if (held !== undefined && held.activeRun !== undefined) {
			this.enqueuePrompt(held, id, userContent, options.behavior);
			return;
		}

		// 停驻的 live 半 activeRun 为空，照常起步；没有活着的 live 半就按会话记录装配一份。
		const session = this.sessionManager.open(id);
		const sessionState = held ?? this.sessionStateOf(session);
		if (held === undefined) this.sessionStateMap.set(id, sessionState);
		await this.startRun(sessionState, session, { prompt: this.userMessageOf(session, userContent) });
	}

	/**
	 * 把一条到不了运行起点的消息排上袋上的队列：`steer` 在当前轮次的下一个取走点注入，`followUp` 等
	 * agent 本要停下的那一刻。发送契约是 fire-and-forget——排队从未许诺落盘，运行没取走的消息随
	 * 运行一起丢（fanout 的 `dropQueued`）。
	 *
	 * 收的是内容而不是消息：消息连同它的时间戳在取走点才成立（ADR-0092），所以这条路径不必打开账本，
	 * 也就没有一次重放要为它付账。发布因此只剩队列本身（`queue_update`）：快照的其余字段在入队时不
	 * 可能变——`phase` 由在飞运行算、`pendingApprovals` 在运行在飞时恒空、`resumable` 同理——整份重
	 * 投影只会发出与上一帧完全相同的内容。
	 */
	private enqueuePrompt(
		sessionState: SessionState,
		sessionId: string,
		userContent: UserContent,
		behavior: PromptBehavior | undefined,
	): void {
		const queue = behavior ?? "followUp";
		if (queue === "steer") sessionState.steeringQueue.enqueue(userContent);
		else {
			sessionState.followUpQueue.enqueue(userContent);
			this.publishQueueUpdate(sessionId, sessionState);
		}
	}

	/**
	 * 一条用户输入折成账本里的那条消息。
	 *
	 * `role` 恒为 user；`content` 原样——字符串按既有约定去掉首尾空白、折成单个文本块，blocks 内容
	 * （文本与图片）不动。`timestamp` 由这里盖：它是编排层的不变量（{@link Agent.nextStamp}），
	 * 调用方不该自己写。
	 *
	 * 两个调用点都是「消息即将落盘」的那一刻：运行起点的 prompt，与队列的取走点。入队处不再经过
	 * 这里——排队中的东西既没有时刻也没有账本可读（ADR-0092）。
	 */
	private userMessageOf(session: Session, userContent: UserContent): Message {
		return {
			role: "user",
			content: typeof userContent === "string" ? [{ type: "text", text: userContent.trim() }] : userContent,
			timestamp: this.nextStamp(session),
		};
	}

	// ---------------------------------------------------------------------------- 一次运行
	//
	// 一次运行的引擎与它的机械（ADR-0016）：这些方法是编排层自己的，读的接缝是 `this` 上的服务——
	// 三只 Manager、prompt builder、传输层——加上每次运行自己的局部变量（模型、abort
	// controller、重试包装的 transport）。事件出口不在这份清单里：它也是 `this` 上的一个方法
	// （`handleEvent`，ADR-0083），不作为值递进任何调用。方法在文件里按调用顺序排，读一次运行从上往下
	// 就是它跑的顺序。

	/**
	 * 引擎的编排半：把一次模型端口请求变成本次运行的那条流。
	 *
	 * 每次请求开一条 outer 流，重试泵骑在它上面（{@link Agent.pumpAttempts}）。有意不 await 泵：
	 * 运行拥有流的生命周期，无法重试的失败作为流上的 error 事件回来，而不是作为流函数的 rejection
	 * （引擎的契约本来就禁止它）。
	 */
	private requestAssistantStream(
		sessionState: SessionState,
		session: Session,
		model: Model,
		context: Context,
		options: ModelPortRequestOptions | undefined,
	): AssistantMessageEventStream {
		const assistantMessageEventStream = createAssistantMessageEventStream();
		void this.pumpAttempts(sessionState, session, assistantMessageEventStream, model, context, options);
		return assistantMessageEventStream;
	}

	/**
	 * 一次运行的唯一入口：清零、登记，每运行一次的准备，再把备好的值交给引擎，最后收尾。
	 *
	 * 三个入口——出生、被提示、审批恢复——都从这里进去，所以「拒绝在飞的第二次运行」与
	 * `sessionState.activeRun` 的注册只有这一处。清零也在同一个地方从零开始：一次运行既不继承上一次运行的
	 * 模型，也不替它的遗留 partial 或重试状态作答；`suspended` 是唯一有跨运行生命的标志——一次
	 * 恢复运行在它还被上一次运行置着的时候就开始了，所以它在这里、而不是结束路径里清。
	 *
	 * 注册与入口在同一条同步链上：从调用到 `sessionState.activeRun` 赋值之间没有 await，传输层的 202 契约
	 * 与宿主的寿命都由它保证。设置组合、模型与工具面也在这条同步链上派生一次——模型放进 live 槽位
	 * （循环与栈外快照从那里读，ADR-0071）。此后是起点的兑现，顺序由「谁需要什么」定：恢复遍只认
	 * 账本尾部与这一轮的工具面，所以先跑它；请求窗口（技能清单、项目指示与 system prompt，`Context`，
	 * ADR-0081）只有**请求**才需要，所以在恢复遍没有停驻之后才由 {@link Agent.prepareContext} 折一次；
	 * 起点消息的写与回显在两者之后、循环之前，然后才把会话状态与窗口交给 {@link Agent.runLoop}
	 * （ADR-0079、ADR-0080、ADR-0093、ADR-0095）。运行期间再改全局设置，下一次运行才生效（ADR-0069）。
	 *
	 * 错误处理与收尾也住这里：引擎的抛出在下面变成合成的失败消息（或原样穿给调用方），`finally`
	 * 退掉模型、丢弃没人会取走的队列、发布结束状态，并在没有后继时把 live 半出表。它们与运行同生共死，
	 * 所以没有一层只管收尾的外壳。
	 */
	private async startRun(sessionState: SessionState, session: Session, start: RunStart): Promise<void> {
		sessionState.partial = undefined;
		sessionState.model = undefined;
		sessionState.suspended = false;
		sessionState.retrying = false;
		sessionState.retryAttempt = 0;
		if (sessionState.activeRun !== undefined) {
			throw new Error(
				"A run is already in flight. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}

		const abortController = new AbortController();
		let settle = () => {};
		const promise = new Promise<void>((done) => {
			settle = done;
		});
		sessionState.activeRun = { promise, resolve: settle, abortController };
		const signal = abortController.signal;

		// —— 同步准备：设置只在这里读一次（ADR-0069）。模型放进 live 槽位——循环与栈外快照都从
		// 那里读（ADR-0071），不再作为入参旅行；其余派生只服务 prompt 的折叠，折叠完就丢。——
		const settings = resolveSettings(
			this.sessionManager.recordOf(session),
			session.entries,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
		const model = createModel(settings.model.config, settings.model.thinkingLevel);
		// live 半上的槽位是栈外快照读取运行模型的方式；运行期间不再变，`finally` 清空它。
		sessionState.model = model;
		// 这次运行的工具面——活跃名单与同一组合的声明数组，一次回调、一次派生（ADR-0016）。名单
		// 供 prompt 折叠点名；声明数组进请求窗口，也是执行链解析所依据的栈局部：解析只对着本请求
		// 声明过的工具（「模型被告知什么与它可以运行什么」从同一个对象作答）。
		const toolFace = this.activeToolsOf(settings);

		// 这次运行的请求窗口（ADR-0081、ADR-0107）：恢复遍跑完、确定要发请求之后由
		// `prepareContext` 折出来。声明的范围包住整个 `try`，因为失败路径也要把合成的失败消息推进
		// 窗口——窗口可能还没出生（恢复遍就失败 / abort），所以它是可选的。
		let context: Context | undefined;

		try {
			await this.handleEvent(sessionState, session, { type: "agent_start" });

			// —— 起点的兑现（ADR-0079、ADR-0080、ADR-0093、ADR-0095）：先把账本尾部收干净，再折请求窗口，
			// 最后写起点消息并进循环。恢复遍排在折叠之前：它要跑的是工具，只需要声明面与账本尾部，
			// 不需要 system prompt、项目指示或技能清单——那三样是**请求**的材料。于是纯「继续」停在闸门上
			// 时一次盘都不读，恢复遍执行工具时也不必先等那几笔读（ADR-0095）。
			//
			// 恢复遍的处置由这次运行的起点决定，所以这里就把它折成那一个变体：被提示的运行整批补上结果
			// （ADR-0094）、带答案的恢复按 `toolCallId` 配对（grant 重跑、deny 合成它的理由）、「继续」
			// 让调用走正常闸门（ADR-0070）。
			const recovery: RunRecoveryOptions =
				start.prompt !== undefined
					? { prompted: true }
					: start.resume === true
						? { resume: true }
						: { answers: start.answers };
			// 账本是这次运行的写目标（ADR-0084）：就是入口打开的这一只，不按 id 重开——副本写不到 leaf
			// 上，也带不走这次运行新挑的选择（ADR-0076）。
			// 恢复遍扫账本尾部（`session.entries` 的现算中间产物；并发的输入进的是队列，不是账本）。
			const dangling = danglingToolCallsOf(this.sessionManager.viewOf(session).messages);
			if (dangling.length > 0) {
				// 恢复遍收这次运行的起点与那几样事实：声明面、cwd、审批映射、signal 与事件出口都由这里
				// 一样一个实参递进工具服务（ADR-0082、ADR-0083、ADR-0089），恢复机件本身不再认会话。
				const recovered = await this.toolManager.recoverPendingToolCalls(
					dangling,
					recovery,
					toolFace.definitions,
					session.cwd,
					this.approvalsOf(this.sessionManager.open(session.sessionId)),
					signal,
					sessionState,
					session,
					// 事件出口就是 `this.handleEvent` 本身：它是类字段上的箭头函数，`this` 在构造时
					// 已绑定，工具服务裸调用也不会丢接收者（ADR-0083）。它**不带窗口**：恢复遍排在窗口
					// 诞生之前，它写下的行由紧接的 `prepareContext` 那次出生投影带进窗口（ADR-0107）。
					this.handleEvent,
				);
				// 恢复出的工具结果在 `handleEvent` 的 `message_end` 里写进账本（袋随之推进）；稍后折出的
				// 请求窗口会把它们一并投影进来，所以这里不收集它们——没有人读运行的产出（ADR-0085）。
				if (recovered.suspended === true) {
					// 恢复遍只在纯「继续」且仍有受闸调用时整批停驻（ADR-0090 决定 3 / 4）：`RunStart`
					// 保证这次运行没有任何 grant——带答案的恢复只走否决 / 半套答案整批关闭 / 整批执行
					// 三条路，不会带着 `suspended` 回来——而半套答案也已按 E3 整批关闭，被提示的运行更
					// 是整批补结果、一条都不停驻。所以这次运行以与上一次相同的方式结束，并为相同的理由
					// 留住队列：挂起位留在会话状态上、`agent_end` 照发、队列留给恢复运行，出口与循环里的
					// 挂起是同一个。
					sessionState.suspended = true;
					await this.handleEvent(sessionState, session, { type: "agent_end" });
					return;
				}
			}

			// —— 请求窗口（ADR-0081、ADR-0095）：到这里才折——恢复遍没有停驻，这次运行会走进循环发请求。
			// system prompt 已经由账本带来的就原样用它；没有的（会话的第一次运行）刚由这里拼好，要在
			// 起点消息之前写成账本的第一行（ADR-0108）。运行的整轮冻结值（system、工具定义）随之定下。
			const prepared = await this.prepareContext(session, start.prompt, toolFace, settings);
			context = prepared.context;
			// system prompt 是窗口的第一个元素，也是会话的第一行账：出生时落盘，此后从账本读（ADR-0108）。
			// 只有窗口里还没有它的时候才会拼出一条（`prepareContext`），而窗口有没有它取决于账本里有没有
			// 行：空链（这次运行就是出生，或 resetLeaf 之后的新根）由这一次追加写成第一行；已经有行却
			// 没有 system 行的会话（本次变更之前写下的老文件）只把它补进窗口最前、不落账——它的账本里
			// 没有 system 行，也不该为每一条旧会话改写文件。
			if (prepared.systemMessage !== undefined) {
				if (session.entries.length === 0) {
					try {
						this.appendMessageEntry(session, prepared.systemMessage, context.messages);
					} catch (error) {
						// 会话的出生写入失败：没有可报告的运行，合成一条 assistant 错误消息反而会把这次
						// 失败的出生写成一条以 assistant 开头的会话（ADR-0066）。与起点消息的失败同一条出口。
						this.publishFailure(session.sessionId, messageOf(error));
						throw new InputWriteError(error);
					}
				} else {
					context.messages.unshift(prepared.systemMessage);
				}
			}
			// 起点消息就是入口递进来的那条（点名不再改写它）；带答案的恢复与「继续」一个字都不写
			// （ADR-0079、ADR-0080）。
			const message = prepared.prompt;
			if (message !== undefined) {
				try {
					this.appendMessageEntry(session, message, context.messages);
				} catch (error) {
					// 第一条消息都没能落盘：这次运行没有任何账本可报告，合成一条 assistant 错误消息反而会把
					// 失败的出生写成一条以 assistant 开头的会话（ADR-0066）。发布失败帧（若有人看着）后原样
					// 穿出去，让调用方知道请求没被受理。
					this.publishFailure(session.sessionId, messageOf(error));
					throw new InputWriteError(error);
				}
				await this.handleEvent(sessionState, session, { type: "message_start", message });
				await this.handleEvent(sessionState, session, { type: "message_end", message });
			}

			// 选择记录：把本次运行所用的选择在快照上归一化（wire id 与规范化的档位）。放在第一次写入
			// 之后——出生会话的 `.json` 此刻才存在，`recordSelection` 按 id 重放它、与盘上的基线比较；
			// 出生时随 `createSession` 铸下的选择通常已经一致，这一步是空操作（ADR-0069）。
			this.recordSelection(session, settings.model.config, settings.model.thinkingLevel);

			await this.runLoop(sessionState, session, context, prepared.instructions);
		} catch (error) {
			// 出生写入失败（InputWriteError），或一次还没有任何账本行的会话在别处失败：没有可报告的
			// 运行——合成一条 assistant 错误消息反而会把这次失败的出生写成会话（ADR-0066）。原样穿
			// 出去，由调用方知道这条请求没被受理。
			if (error instanceof InputWriteError || session.entries.length === 0) throw error;
			// 引擎自身错误编码之外的一次抛出——引擎里的 bug，或逃出了自己处理的落盘——仍以完整的
			// 事件流浮现，让订阅者看到终态。
			try {
				await this.handleRunFailure(sessionState, session, model, error, signal.aborted, context?.messages);
			} catch (reportError) {
				// 报告失败的那条路（落盘）也坏了：死因写不进盘，就只剩不落盘的一帧能说。说原始错误——
				// 那才是运行死于其上的东西，`reportError` 只是它没能被写下来的原因。
				void reportError;
				this.publishFailure(session.sessionId, messageOf(error));
			}
			return;
		} finally {
			this.finishRun(sessionState);
			// 在运行的最后一刻被接受的消息——引擎已经决定不再找了之后——躺在一条无人会取走的队列上，
			// 所以在这里丢弃，而不是带进之后的某次运行。寻常的结束路径到这一步已经清空两条列表，这
			// 正是它对一次正常结束的运行成为空操作的原因。
			//
			// 被挂起的运行是例外：它的队列是恢复运行要取走的，这次运行流式期间有人打的字是他们的，
			// 不是这次运行该扔的。一次有东西被丢的 drop 是窗口尚未听说的队列变更，所以它是唯一在
			// 这里发布的结束路径；停驻的运行留住队列、一言不发。
			if (!sessionState.suspended && this.dropQueued(sessionState)) this.publishQueueUpdate(session.sessionId, sessionState);
			// 模型随运行一起下来：空闲会话重新从目录作答，这正是「在飞读运行、空闲读选择」成为一种
			// 状态而不是一次泄漏的原因。其余读数保持运行结束时的样子——被挂起运行的标志说的是会话
			// 在停驻，清掉它是恢复运行或弃置清扫的事，不是结束路径的。
			sessionState.model = undefined;
			// `finishRun` 之后运行不再在飞，所以这是第一个无物在飞的时刻，不在这里发布就永远没人报告它。
			// 它与下面的清扫都放在 `finally` 里而不是结果之后，因为运行的两种结束走的是两条路：正常结束
			// 直接落到这里，而自己的失败处理 reject 了——报告失败的那个落盘恰恰就是坏掉的那个——的运行
			// 以 rejection 的形态抵达这里，放在结果之后的发布会恰好被最需要那一帧的运行跳过。
			// 失败的出生也照样发布：没有账本、也没有一行的会话在侧栏没有行可更新，这一帧的增量字段
			// 对未知 id 是操作；有订阅者时才可能被看见，而失败的出生还没有 id 递出去（ADR-0066）。
			this.publishState(sessionState, session);
			// 空闲且没有后继的 live 半随运行一起出表。live 半是可重建的缓存（ADR-0013）：队列已排空、
			// 运行已安顿、partial 与重试读数在下一个 `startRun` 开头清零，下一次运行装配一份新的，
			// 什么都不丢。两类 live 半留住：停驻在审批闸门的——它的队列与悬空调用等恢复运行来排空；
			// 以及在上面的同步扇出里重新登记了运行的——那一下由它的结束路径带走这一份。删除不需要
			// 身份复查：live 半只由运行的装配进表（外界不创建），而运行在飞时出表的路（淘汰、删除会话）
			// 都被拒绝或被传输层挡下——表里这只 id 下只可能是本运行自己的 live 半。
			if (!sessionState.suspended && sessionState.activeRun === undefined) {
				this.sessionStateMap.delete(session.sessionId);
			}
		}
	}

	/**
	 * 一次运行的请求窗口：确定这次运行要发请求之后折一次，整轮固定（ADR-0069、ADR-0081、ADR-0095）。
	 *
	 * 「确定」的意思是恢复遍已经跑完、没有停驻（{@link Agent.startRun}）：被停驻的运行一个请求都不发，
	 * 所以它的项目指示与技能一笔都不用读。三样准备在这里收拢，各自的「读一次」都只到这次运行为止：
	 *
	 * - **system prompt**：不再每次运行从代码里拼（ADR-0108）。会话第一次运行时由这里拼一次，由入口
	 *   写成账本的第一行（`appendMessageEntry`）；此后每次运行从账本读出同一个对象——同一段文本跨运行
	 *   逐字节相同，prompt 缓存才有东西可命中。账本里没有 system 行的老会话（本次变更之前写的文件）
	 *   无处可插，退回旧行为：这次运行在内存里补一条，不落账。
	 * - **项目指示**：那一族文件是工作目录的事实，读一次、折成请求开头的那条 user 消息的正文
	 *   （{@link InstructionsManager.instructionsForRun}），随窗口一起交给循环——它不进 system
	 *   prompt，也不进账本（ADR-0096）。它每次运行都收：冻结的是 system 与工具面，不是它。
	 * - **技能**：只在真的要拼 system prompt 时才收集——它的清单段与点名指令只喂 prompt；prompt 已经
	 *   在账本里时，收集它没有读者。
	 *
	 * 窗口本身（`Context`）在这里**诞生**（ADR-0107）：它是账本在这一刻的重放投影（一次
	 * `sessionViewOf`，之后不再按请求重取）与工具定义的副本（元素是表里实例的声明半，ADR-0108）。
	 * 出生之后它就是这次运行的事实——每一次落账都同时就地改它，所以循环里的 `prepareRequest` 直接
	 * 发它（固定开销仍由每次请求的填充照它量一次，ADR-0051）。起点消息排在这一
	 * 次折出之后，由 `startRun` 的追加把它推进窗口。
	 *
	 * 返回的 `prompt` 就是入口递进来的那条运行消息，原引用、不改写——点名只改 system prompt 里的
	 * 那句话，不改用户说的话。`instructions` 是那一条上下文消息的正文，没有项目指示时 `undefined`
	 * ——它和窗口一样是这一次运行的冻结值，循环里每个请求都前置同一条。磁盘上的编辑在下一次运行
	 * 生效，与设置同一时刻。`systemMessage` 只在账本还没有 system 行时才有值，由入口决定落账
	 * （出生）还是只补进内存（老会话）。
	 */
	private async prepareContext(
		session: Session,
		message: Message | undefined,
		toolFace: ActiveTools,
		settings: Settings,
	): Promise<{
		context: Context;
		systemMessage: SystemMessage | undefined;
		prompt: Message | undefined;
		instructions: string | undefined;
	}> {
		const cwd = session.cwd;
		const instructions = await this.instructionsManager.instructionsForRun(cwd);
		// 窗口的第一次投影（ADR-0107）：system 行如果有，已经在窗口的第一个位置（投影负责把它提到
		// 最前，ADR-0108）。
		const context: Context = {
			messages: this.sessionManager.viewOf(session).messages,
			toolDefinitions: [...toolFace.definitions],
		};
		const systemMessage = getInitialSystemMessage(context.messages) === undefined
			? await this.buildSystemMessage(session, message, toolFace, settings)
			: undefined;
		return { context, systemMessage, prompt: message, instructions };
	}

	/**
	 * 拼出这个会话的 system prompt——只在账本还没有它的时候调用一次（ADR-0108）。
	 *
	 * 技能清单在这里收：它是 prompt 的一段，prompt 已经不重拼之后就没有别的读者。空 prompt 理论上不
	 * 会出现（身份段永远非空），`createSystemMessage` 的 undefined 是类型上的兜底。
	 */
	private async buildSystemMessage(
		session: Session,
		message: Message | undefined,
		toolFace: ActiveTools,
		settings: Settings,
	): Promise<SystemMessage | undefined> {
		const cwd = session.cwd;
		const skills = await this.skillManager.skillsForRun(cwd, message);
		const basePrompt = buildSystemPrompt({
			cwd,
			getToolNameList: toolFace.names,
			approvalTools: approvalToolsOf(settings.approval),
			skills: skills.section,
			designatedSkills: skills.designatedNames,
		});
		return createSystemMessage(basePrompt);
	}

	/**
	 * 引擎：一个入口、一个出口，只跑「一轮一轮」——双循环、每请求的填充、流与工具。
	 *
	 * 这段身体曾是 `packages/loop` 跑的东西，后来是 `Agent` 以自己方法跑的东西（ADR-0007），又抽成
	 * 对象再删掉（0012→0014→0022→0023），最终由 ADR-0016 并回本类——它是 `Agent` 的私有方法，读的
	 * 是 `this`。生命周期、收尾与起点的兑现住入口（{@link Agent.startRun}）——恢复遍在那里跑完，
	 * 起点消息在那里、循环之前写好并回显（ADR-0079、ADR-0080、ADR-0093）；每运行一次的冻结值在循环
	 * 开头就地派生（模型走 live 槽位、工具面从 `this` 与会话状态现取一次，ADR-0071；请求的固定开销
	 * 在每次请求的填充里量），语义仍是 ADR-0069 的「整轮冻结」：入参是会话状态、账本、整只请求窗口
	 * （ADR-0081、ADR-0082、ADR-0084）与项目指示那一条上下文消息的正文（ADR-0096），会话 id 与 cwd
	 * 从递进来的账本上现读。每个事件经 `this.handleEvent`——它落盘并扇出——每轮的填充是
	 * {@link Agent.prepareRequest}，两个取走点排空的都是本会话自己的队列。窗口（`context`）是这次运行
	 * 的事实（ADR-0107）：循环在开头把它绑进一只事件出口闭包，之后每一次落账都同时就地改它，所以填充
	 * 只量开销、不再重取投影。工具批本身归 `ToolManager`
	 * （ADR-0089）：循环只把本批的声明面、cwd、审批映射与事件出口打包成一只上下文递过去，事件仍旧从
	 * 这里出门；一个响应之后的那一批整段归 {@link Agent.handleToolCalls}——判定（校验 + 审批）、执行
	 * 与项目指示的懒加载都在那里，循环只收结果，`turn_end` 与取走点仍排在循环里，要不要再要一个响应
	 * 也在这里判。
	 * 跨过栈的是 live 半自己的槽位，供中途读 delta 的快照用。
	 *
	 * 循环不认识任何起点消息：起点消息由入口（{@link Agent.startRun}）在循环之前写进账本、也由
	 * 入口回显（ADR-0080、ADR-0093），所以循环只认识队列与请求——它在取走点回显的，是
	 * `drainTranscribed` 在取走那一刻已经写好的消息。它不返回任何东西：运行的产出没有读者
	 * （ADR-0085），落账即入窗（ADR-0081），循环之外的读者读的是账本与快照。
	 */
	private async runLoop(
		sessionState: SessionState,
		session: Session,
		context: Context,
		instructions: string | undefined,
	): Promise<void> {
		// —— 循环开头的就地派生：从 this 与会话状态上现取一次、整轮固定（ADR-0069 的冻结语义不变，
		// 住址从入口移到这里）。模型与在飞运行是入口在登记运行的同一条同步链上放好的，缺一就是引擎
		// 自己的 bug。账本是入口递进来的写目标（ADR-0084）；会话 id 与 cwd 都从它上面现读（ADR-0082）。
		const model = sessionState.model;
		const activeRun = sessionState.activeRun;
		if (model === undefined || activeRun === undefined) {
			// 只可能是引擎自己的 bug：入口 startRun 把模型与在飞运行备好之后才递进来。
			throw new Error("runLoop started without its per-run derivation from startRun");
		}
		const signal = activeRun.abortController.signal;
		// 账本是这次运行的写目标（ADR-0084）：循环只把它当写目标，消息一律从窗口 `context` 读写。会话 id
		// 只在这里取一次，供队列帧用；cwd 由调用点按会话现读（ADR-0082、ADR-0083）。
		const sessionId = session.sessionId;
		// 窗口是这次运行的事实（ADR-0107）：入口折出之后，账本的每一处推进都同时就地改它。工具批经
		// 闭包把窗口绑到事件出口上——`ToolEventOutlet` 仍是三参类型，闭包天然满足；恢复遍不走这里（它
		// 排在窗口诞生之前）。
		const outlet: ToolEventOutlet = (outletSessionState, outletSession, agentEvent) =>
			this.handleEvent(outletSessionState, outletSession, agentEvent, context.messages);

		// 取走点从空数组起步，由 drain 填充：每一轮——包括第一轮——都是 `turn_start`，然后一次 drain，
		// 然后一个请求。steer 在每轮结尾轮询，所以 steer 消息最早也是在第一个响应之后浮现。运行自己的
		// 那条消息不在任何队列上，由入口在循环之前写好（ADR-0080），循环看不到它。
		let pendingMessageList: Message[] = [];

		// 外层循环：agent 本要停下之后又来了排队的 follow-up 消息时继续。
		while (true) {
			let hasMoreToolCalls = true;
			// 闸门挂起一个批时置位：运行在那一轮结束，在取走点之前。
			let suspended = false;

			// 内层循环：处理工具调用与 steer 消息。
			while (hasMoreToolCalls || pendingMessageList.length > 0) {
				await this.handleEvent(sessionState, session, { type: "turn_start" });

				// 下一个 assistant 响应之前处理排队的消息。它们在 `drainTranscribed` 取走的那一刻已经写进
				// 账本（ADR-0002）并推进窗口，所以取走点只剩回显——下一个请求直接发窗口（ADR-0107）。
				for (const message of pendingMessageList) {
					await this.handleEvent(sessionState, session, { type: "message_start", message });
					await this.handleEvent(sessionState, session, { type: "message_end", message });
				}
				pendingMessageList = [];

				// 按请求的填充链（ADR-0005 §2）：超窗则压缩、组装本次请求。压缩就地施加到窗口上
				// （ADR-0107），模型、工具面与 prompt 来自入口的冻结，不再每请求从磁盘现算（ADR-0069）。
				const requestContext = await this.prepareRequest(context, sessionState, session, model, signal, instructions);

				// 请求构建期间运行可能被砍短——来自 `close()` 的 abort、来自窗口的 stop——而
				// `prepareRequest` 有自己的 await（一次压缩摘要）。在那之后发出的
				// 请求会走上一条已死的 signal：它返回的任何东西都用不上，而传输层对已中止的调用如何
				// 应答全凭它高兴。在这里结束，与流中途被 abort 的结束相同，只是早到一步。
				if (signal?.aborted === true) throw signal.reason ?? new Error("The run was aborted");

				// 流式读取 assistant 响应。请求经构造收进的模型端口发出：编排半在这里——每次请求开一条
				// outer 流、重试泵骑在它上面——而「发什么、发到哪」是端口的契约。事件出口是 `this`，
				// 没有为被动调用而现造的 sink 闭包（ADR-0083）。
				const message = await this.streamAssistantResponse(sessionState, session, requestContext, context.messages, model, signal);

				if (message.stopReason === "error" || message.stopReason === "aborted") {
					await this.handleEvent(sessionState, session, { type: "turn_end", message, toolResults: [] });
					await this.handleEvent(sessionState, session, { type: "agent_end" });
					return;
				}

				// 这一批有工具调用就再要一个响应；没有，这条链就到此为止（排队的消息仍能把它叫起来）。
				const toolCallList = message.content.filter((block): block is ToolCall => block.type === "toolCall");
				hasMoreToolCalls = toolCallList.length > 0;
				// 这一批没有调用时连批都不进——空批没有可判、可跑、可加载的，`turn_end` 仍要带着空结果
				// 落一次。
				let toolCallResultList: ToolResultMessage[] = [];
				if (hasMoreToolCalls) {
					// 一批三步（ADR-0090，0104 的注记）：判定（校验 + 审批）→ 执行 → 项目指示的懒加载。
					// 整段归 {@link Agent.handleToolCalls}，循环只收结果：这一批落下的结果消息，以及审批
					// 有没有把这一批停驻——停驻位在这里置上，这一轮在取走点之前结束（下面的 `break`）。
					const handleToolCallsResult = await this.handleToolCalls(sessionState, session, message, toolCallList, context, signal, outlet);
					toolCallResultList = handleToolCallsResult.toolCallResultList;
					suspended = handleToolCallsResult.suspendForApproval;
				}

				await this.handleEvent(sessionState, session, { type: "turn_end", message, toolResults: toolCallResultList });

				// 被挂起的批在此结束运行：取走点被跳过，所以没有任何新东西被取进闸门已经停下的运行
				// ——被接受的等在队列上、由调用方的运行末尾清扫写出，而对挂起调用的答案从任何运行
				// 之外抵达、启动下一次运行。
				if (suspended) break;

				pendingMessageList = await this.drainTranscribed(sessionState.steeringQueue, session, context.messages);
			}

			// 挂起连同运行的 follow-up 侧一起结束：排队的消息从未被取走，会回答它们的运行已经结束。
			if (suspended) break;

			// 运行本要在这里停下。取走 follow-up 队列里的一切。
			const followUpMessages = await this.drainTranscribed(sessionState.followUpQueue, session, context.messages);
			if (followUpMessages.length > 0) {
				// 置为 pending，让内层循环处理它们。
				pendingMessageList = followUpMessages;
				this.publishQueueUpdate(sessionId, sessionState);
				continue;
			}

			break;
		}

		await this.handleEvent(sessionState, session, { type: "agent_end" });
	}

	/**
	 * 一次响应之后的那一批工具调用（ADR-0090 的三步、ADR-0101 的懒加载）：判定（校验 + 审批）→ 执行
	 * → 项目指示的懒加载。
	 *
	 * 判定段（{@link Agent.beforeExecuteToolCalls}）只回答两个标志；停驻的批一条都没跑，所以执行与
	 * 懒加载都不发生，运行在取走点之前结束、等的答案从任何运行之外抵达——停驻位在这里置上，循环只读
	 * 交回的 {@link HandleToolCallsResult}（ADR-0090 决定 3）。`turn_end` 与「要不要再要一个响应」仍归
	 * 循环（{@link Agent.runLoop}）：前者要 assistant 消息本身，后者的判据是这一批有没有调用。
	 *
	 * 截断（`length`）的批参数按定义是断的、不能当路径用（ADR-0101）：这里从响应上读出来，判定段直接
	 * 把它标成参数错误，执行段逐个写「重新发」的错误结果，懒加载的门在
	 * {@link Agent.afterExecuteToolCall} 里。调用已经由循环从同一条响应上派生好（它还要用那组数组判
	 * `hasMoreToolCalls`），所以这里只收那一份、不再自己滤一遍。
	 *
	 * 收的是**非空**的一批：「这一批有没有调用」由调用点（{@link Agent.runLoop}）的
	 * `hasMoreToolCalls` 判过，空批值不得进这三步——判定段要重放一次账本来读审批映射，而空批没有任何
	 * 调用要问人。
	 */
	private async handleToolCalls(
		sessionState: SessionState,
		session: Session,
		message: AssistantMessage,
		toolCallList: readonly ToolCall[],
		context: Context,
		signal: AbortSignal | undefined,
		outlet: ToolEventOutlet,
	): Promise<HandleToolCallsResult> {
		// "length" 停止意味着输出被 token 上限截断：整批判失败，参数按定义也是断的、不能当路径用
		// （ADR-0101）。
		const truncated = message.stopReason === "length";
		const beforeToolCallResult = await this.beforeExecuteToolCalls(session, toolCallList, truncated, context, signal);
		// 审批停驻在执行之前就已经决定：这一批一条都没跑，执行与懒加载都不发生，这一轮只落一条
		// 空结果的 `turn_end`。
		if (beforeToolCallResult.suspended) {
			sessionState.suspended = true;
			return { toolCallResultList: [], suspendForApproval: true };
		}
		const executedToolCallBatch = await this.executeToolCalls(
			sessionState,
			session,
			toolCallList,
			beforeToolCallResult,
			truncated,
			context,
			signal,
			outlet,
		);
		// 批之后、取走点之前（ADR-0101）：截断与空批的门在 {@link Agent.afterExecuteToolCall} 里。
		await this.afterExecuteToolCall(session, toolCallList, truncated, context);
		return { toolCallResultList: executedToolCallBatch.messages, suspendForApproval: false };
	}

	/**
	 * 批的判定段（ADR-0090 的第一、二段）：只回答两件事——这一批要不要停驻、参数有没有错。
	 *
	 * 截断的批参数按定义是断的，不校验、不问人，直接标成参数错误（ADR-0101）；其余交给
	 * `ToolManager.beforeExecuteToolCalls` 做整批解析、校验与审批。这里**不产生任何结果**：错误结果、
	 * 停驻收尾都在执行段（{@link Agent.executeToolCalls}）按交回的两个标志产生。它也不改调用，所以
	 * 调用点手里的 `toolCallList` 原样就是执行段要的那一份。空批走不到这里：调用点
	 * （{@link Agent.runLoop}）在进三步之前就交回空结果。
	 */
	private async beforeExecuteToolCalls(
		session: Session,
		toolCallList: readonly ToolCall[],
		truncated: boolean,
		context: Context,
		signal: AbortSignal | undefined,
	): Promise<BeforeToolCallResult> {
		if (truncated) return { suspended: false, hasArgumentError: true };
		// 审批映射在这里现读一次、整批共用（ADR-0089 决定 4）；它只在判定段有读者，执行段不再看一眼。
		return this.toolManager.beforeExecuteToolCalls(
			toolCallList,
			context.toolDefinitions,
			this.approvalsOf(this.sessionManager.open(session.sessionId)),
			signal,
		);
	}

	/**
	 * 批的执行段（ADR-0090 的第三段与决定 2）：按判定段的两个标志选择整批全跑、整批作废写错误结果，
	 * 或（截断与中止）一条结果都不写。
	 *
	 * `turn_end` 与「要不要再要一个响应」仍归循环（{@link Agent.runLoop}）；批之后的项目指示懒加载在
	 * {@link Agent.afterExecuteToolCall}。
	 */
	private async executeToolCalls(
		sessionState: SessionState,
		session: Session,
		toolCallList: readonly ToolCall[],
		beforeToolCallResult: BeforeToolCallResult,
		truncated: boolean,
		context: Context,
		signal: AbortSignal | undefined,
		outlet: ToolEventOutlet,
	): Promise<ExecutedToolCallBatch> {
		// 截断的批：一条都不执行，逐个写「重新发」的错误结果（ADR-0101）。
		if (truncated) return this.toolManager.failToolCalls(toolCallList, sessionState, session, outlet);
		// 参数有错：整批作废，逐个写错误结果、不弹卡片（ADR-0090 决定 2）。
		if (beforeToolCallResult.hasArgumentError) {
			return this.toolManager.abortToolCallBatch(
				toolCallList,
				context.toolDefinitions,
				signal,
				sessionState,
				session,
				outlet,
			);
		}
		return this.toolManager.executeToolCalls(
			toolCallList,
			context.toolDefinitions,
			session.cwd,
			signal,
			sessionState,
			session,
			outlet,
		);
	}

	/**
	 * 批之后、取走点之前（ADR-0101）：这一批调用指名的目录链上还没加载过的项目指示折进账本，并就地
	 * 推进窗口——这一批新落下的指示行现在就可见（ADR-0107），下一个请求直接发它。
	 *
	 * 触发只看 tool call 本身：执行失败也算碰过（模型已经进入到那个目录了）。认哪三个工具、取
	 * `arguments.path`、按 `cwd` 解析在这里，收取与落账归 {@link Agent.loadNestedInstructions}。
	 * `length` 截断的批参数按定义是断的、不能当路径用，空批没有路径可加载——两道门在这里；停驻的
	 * 批一个工具都没跑过，由调用点（{@link Agent.handleToolCalls}）挡在外面。
	 */
	private async afterExecuteToolCall(
		session: Session,
		toolCallList: readonly ToolCall[],
		truncated: boolean,
		context: Context,
	): Promise<void> {
		if (truncated || toolCallList.length === 0) return;
		const absPaths = toolCallList.flatMap((toolCall) => {
			if (!NESTED_INSTRUCTION_TOOL_NAMES.has(toolCall.name)) return [];
			const pathArgument = toolCall.arguments.path;
			if (typeof pathArgument !== "string" || pathArgument.length === 0) return [];
			return [resolveToolPath(session.cwd, pathArgument)];
		});
		await this.loadNestedInstructions(session, absPaths, context.messages);
	}

	/**
	 * 把这一批已经解析过的路径所触达的目录链上、还没加载过的项目指示写进账本（ADR-0101 的懒加载半）。
	 *
	 * 收的是**绝对路径**：认哪三个工具、取 `arguments.path`、按 `cwd` 解析，都是调用点
	 * （{@link Agent.afterExecuteToolCall}）的事。这里做的是**策略**：从每条路径走出它
	 * `cwd` 之下的目录链（浅的先来，`cwd` 自己那一层属于启动集、不在其内），按 `PROJECT_INSTRUCTION_FILES`
	 * 的顺序逐目录点名候选文件，滤掉本会话已经加载过的与这一批里重复的，再逐个问
	 * {@link InstructionsManager.instructionAt}「这个文件里是什么」。
	 *
	 * 取哪一份、什么顺序、写过没有，都靠 `cwd` 与视图的 `loadedInstructions`——那两样只有编排层有，
	 * 所以它们不归 `InstructionsManager`。每条记录经 {@link SessionManager.recordInstructionLoaded}
	 * 落账（有文件的会话经端口写一行、袋随之推进），并宣布 `instruction_loaded`——事件带的是显示用
	 * 的相对路径（{@link InstructionsManager.labelOf}，ADR-0101 决定 6），账本正文里的标题才是绝对路径。
	 *
	 * `messages` 是这次运行的窗口（ADR-0107）：指示行落账成功之后由会话服务就地追加到窗口尾——那一
	 * 刻窗口尾正是触发它的那批结果，与重放投影给出的位置一致。
	 */
	private async loadNestedInstructions(session: Session, absPaths: readonly string[], messages: Message[]): Promise<void> {
		if (absPaths.length === 0) return;
		const seen = new Set(this.sessionManager.viewOf(session).loadedInstructions.map(instructionKeyOf));
		for (const directory of instructionDirectoriesOf(session.cwd, absPaths)) {
			for (const fileName of PROJECT_INSTRUCTION_FILES) {
				const absPath = join(directory, fileName);
				const key = instructionKeyOf(absPath);
				if (seen.has(key)) continue;
				const text = await this.instructionsManager.instructionAt(absPath);
				if (text === undefined) continue;
				seen.add(key);
				this.sessionManager.recordInstructionLoaded(session, { absPath, text }, messages);
				this.publishEvent(session.sessionId, {
					type: "instruction_loaded",
					path: this.instructionsManager.labelOf(absPath, session.cwd),
				});
			}
		}
	}

	/**
	 * 从模型流式读取一条 assistant 响应，进 会话记录、出事件。
	 *
	 * 请求经构造收进的模型端口发出（ADR-0053：模型不再自带传输，编排层把「开 outer 流 + 泵重试」
	 * 的编排半递给 {@link Agent.requestAssistantStream}）。工具作为参数、而不是作为消息抵达请求：请求
	 * 携带的是工具表里的实例，wire 自己读名字、描述与 schema（ADR-0100）。system prompt 留在调用方
	 * 放它的地方——开头的 system 消息——请求不带显式 `system` 时传输从那里读。
	 *
	 * 每个消息边界与每段 delta 都直接经 `this.handleEvent` 发出（ADR-0083：没有 sink 值在方法之间
	 * 旅行）；`requestContext` 只是这次请求的形状，落盘与扇出都和它无关。
	 *
	 * `messages` 是这次运行的窗口（ADR-0107）：`message_end` 时 `handleEvent` 把定稿的 assistant 消息
	 * **推进窗口**，而请求负载自发出之后一个字节都不再改——流的中间态只活在 `sessionState.partial` 与
	 * 事件里。窗口与请求负载是两只数组（后者由 `prepareRequest` 从前者拼出），所以这里没有「发出去的
	 * 数组又长了」这件事。
	 */
	private async streamAssistantResponse(
		sessionState: SessionState,
		session: Session,
		requestContext: Context,
		messages: Message[],
		model: Model,
		signal: AbortSignal | undefined,
	): Promise<AssistantMessage> {
		const assistantMessageEventStream = this.requestAssistantStream(
			sessionState,
			session,
			model,
			requestContext,
			{
				// 行的密钥，在这里说出而不是只由模型携带：这条请求走引擎路径——经 requestAssistantStream
				// 进编排半、重试泵（pumpAttempts）骑在流上——密钥从模型行抄进 options 随请求抵达端口。
				apiKey: model.apiKey,
				signal,
			},
		);
		// 记录被要求的档位，无论哪个流函数作了答。从请求所用的模型上读，所以 会话记录 不会报告一个
		// wire 从未携带过的强度。是 thunk 而不是值：流被抽干之后才有最终消息，下面两个出口都在循环见过
		// 终局事件之后要它。
		const settled = async () =>
			Object.assign(await assistantMessageEventStream.result(), { thinkingLevel: model.thinkingLevel ?? "off" });

		let partialMessage: AssistantMessage | null = null;
		let addedPartial = false;

		for await (const event of assistantMessageEventStream) {
			switch (event.type) {
				case "start":
					partialMessage = event.partial;
					addedPartial = true;
					await this.handleEvent(sessionState, session, { type: "message_start", message: { ...partialMessage } });
					break;

				case "text_start":
				case "text_delta":
				case "text_end":
				case "thinking_start":
				case "thinking_delta":
				case "thinking_end":
				case "toolcall_start":
				case "toolcall_delta":
				case "toolcall_end":
					if (partialMessage) {
						partialMessage = event.partial;
						await this.handleEvent(sessionState, session, {
							type: "message_update",
							assistantMessageEvent: event,
							message: { ...partialMessage },
						});
					}
					break;

				case "done":
				case "error": {
					const finalMessage = await settled();
					if (!addedPartial) {
						await this.handleEvent(sessionState, session, { type: "message_start", message: { ...finalMessage } });
					}
					await this.handleEvent(sessionState, session, { type: "message_end", message: finalMessage }, messages);
					return finalMessage;
				}
			}
		}

		const finalMessage = await settled();
		if (!addedPartial) {
			await this.handleEvent(sessionState, session, { type: "message_start", message: { ...finalMessage } });
		}
		await this.handleEvent(sessionState, session, { type: "message_end", message: finalMessage }, messages);
		return finalMessage;
	}

	/**
	 * 把一次运行死于其上的失败写成消息，并用它关闭运行的事件流。
	 *
	 * 消息是合成的而不是被报告的：抛出的运行没有 assistant 消息可指，而只见过 `agent_end` 的订阅者
	 * 将无从得知为什么什么都没回来。点名的模型是最后一个请求所用的那个。
	 */
	private async handleRunFailure(
		sessionState: SessionState,
		session: Session,
		model: Model,
		error: unknown,
		aborted: boolean,
		messages?: Message[],
	): Promise<void> {
		const failureMessage = {
			role: "assistant",
			content: [{ type: "text", text: "" }],
			api: model.api,
			model: model.id,
			usage: NO_USAGE,
			stopReason: aborted ? "aborted" : "error",
			errorMessage: error instanceof Error ? error.message : String(error),
			timestamp: Date.now(),
		} satisfies Message;
		await this.handleEvent(sessionState, session, { type: "message_start", message: failureMessage });
		await this.handleEvent(sessionState, session, { type: "message_end", message: failureMessage }, messages);
		await this.handleEvent(sessionState, session, { type: "turn_end", message: failureMessage, toolResults: [] });
		await this.handleEvent(sessionState, session, { type: "agent_end" });
	}

	/** 安顿运行：唤醒空闲等待者睡在其上的 promise，然后交出槽位（ADR-0084：账本不在这里）。 */
	private finishRun(sessionState: SessionState): void {
		sessionState.activeRun?.resolve();
		sessionState.activeRun = undefined;
	}

	// —— 运行的读写面 ——

	/** 本次请求活跃的工具名单与同一份组合投影出的工具定义，一次派生（ADR-0011、ADR-0108）。 */
	private activeToolsOf(settings: Settings): ActiveTools {
		const names = settings.tools;
		// 定义数组是名单在表上的投影，一次派生：数组每请求新建、元素是表里实例的声明半（ADR-0108）。
		return { names, definitions: this.toolManager.definitionsOf(names) };
	}

	/**
	 * 把本次运行所用的选择写进会话：对比盘上基线，需要时补写（ADR-0069：入口一次）。
	 *
	 * 请求所用的模型已经是生效中的选择——输入框挪动时已把它写上快照（ADR-0013）——所以这里只补
	 * 手势无从得知的部分：该行此刻应答的 wire id，与规范化后的档位。因此它通常是一次空操作，而非
	 * 空时也只有一两次补丁（ADR-0113）：`setModel` / `setThinkingLevel` 各自只陈述自己那一格，端口在
	 * 闸内读旧 record、合并、写回，盘上其余字段——包括这份快照上没有的那些——原样不动。袋不参与
	 * 这件事：这些值不在袋上，也没有「整份重写」需要一只新袋来凑齐。
	 *
	 * 它对比的基线是文件的、不是袋的——`recordedOnDisk` 读的是快照，所以同一选择上的多轮运行只花
	 * 一次读、零次写。没有行应答的选择不记录行（占位行的 wire id 不是可写的选择）：它所属的请求即将
	 * 被传输层拒绝而非发送。
	 */
	private recordSelection(session: Session, modelConfig: ModelConfig, thinkingLevel: string | undefined): void {
		const recorded = this.sessionManager.recordedOnDisk(session);
		const level = normalizeThinkingLevel(thinkingLevel) as ThinkingLevel;
		const hasRow = !isPlaceholderRow(modelConfig);
		if (
			level === recorded.thinkingLevel &&
			(!hasRow || (modelConfig.name === recorded.model?.name && modelConfig.id === recorded.model?.modelId))
		) {
			return;
		}
		if (hasRow) this.sessionManager.setModel(session, modelConfig.name, modelConfig.id);
		this.sessionManager.setThinkingLevel(session, level);
	}

	/**
	 * 从运行窗口到请求对象的按请求填充链：量非消息开销、决定压不压、压缩、组装。
	 *
	 * 顺序：先按窗口里的 system、声明数组与那条项目指示消息量一次非消息开销（三样都整轮冻结，量在
	 * 每次请求上），再与窗口的消息（就是这次运行一直在用的那只数组，ADR-0081、ADR-0107）一起决定压不
	 * 压缩（量的是整个请求，ADR-0051），压缩就地施加在窗口上并已由阶梯落盘，然后组装成本轮发送的
	 * 唯一请求对象。模型与窗口的另两样（system prompt、声明数组）都是循环开头冻结的值——运行期间不再
	 * 读磁盘——所以这里没有任何东西活得比请求久。
	 *
	 * 组装出的请求比窗口多一条消息：项目指示那一条（ADR-0096）。它只活在这一份请求里——账本、事件与
	 * 快照都看不见它，压缩也无从删掉它，所以每个请求都重新前置、永远在窗口前面。
	 */
	private async prepareRequest(
		context: Context,
		sessionState: SessionState,
		session: Session,
		model: Model,
		signal: AbortSignal | undefined,
		instructions: string | undefined,
	): Promise<Context> {
		// 窗口就是这次运行的事实（ADR-0107）：它由 `startRun` 折出一次，之后只被就地改，所以这里既不
		// 重取投影、也不重新赋值。压缩那一步直接在窗口上施加（`compactFor` 的 `messages` 实参），请求
		// 再从窗口拼出——两者不会各执一词。
		// 请求的前缀先拼出来（ADR-0100、ADR-0108）：窗口首条的 system 消息与项目指示那条 user 消息。
		// system 不是另造的一份：它就是窗口的第一个元素，所以两条请求的 system 文本逐字节相同。值整轮
		// 冻结，但量就在用它的这一行之前，与压缩的触发线同源（ADR-0051）。压缩也要它——摘要请求原样
		// 复用这份前缀，所以前缀必须先于压缩存在；压缩之后组装的请求用的是同一份。
		const systemMessage = getInitialSystemMessage(context.messages);
		const header: Message[] = systemMessage === undefined ? [] : [systemMessage];
		// 项目指示先于窗口的第一条消息（ADR-0096）：infra 的 wire 装配本来就把相邻的 user 消息折成
		// 一条（`mergeAdjacentUserMessages`，tool-result 之后跟 steering 文本走的是同一条路），所以它在
		// 模型那里读起来是「用户提问之前，应用先说了这个项目的规矩」。没有项目指示时请求逐字如旧。
		if (instructions !== undefined) header.push(contextMessageOf(instructions));
		// 请求里消息之外的固定开销在这一请求上量：工具定义与那条上下文消息整轮冻结，但量就在用它的
		// 这一行之前，与压缩的触发线同源（ADR-0051）。system prompt 不再在这里：它是窗口的第一条消息，
		// 已经由 `estimateTokens(messages)` 量进去（ADR-0108）。冻结的只是值，不是量测的住址。
		const overheadTokens = requestOverheadTokens(context.toolDefinitions, instructions);
		// 一趟决定请求携带什么、以及是否必须摘要：触发器、过期工具结果的清理、摘要读的都是同一只
		// 窗口（ADR-0107），所以决策与请求不可能对 prompt 有多大各执一词。它量的是整个请求——消息
		// 加上工具定义与那条上下文消息（ADR-0051）。前缀与工具定义一起递进去：摘要请求就是这只
		// 请求，只在末尾多一条指令（ADR-0100）。
		await this.compactFor(
			sessionState,
			session,
			Date.now(),
			signal,
			model,
			overheadTokens,
			{ messages: header, toolDefinitions: context.toolDefinitions },
			context.messages,
		);
		// 请求携带的工具结果按重放侧读取（袋的视图已应用账本自己的记录），所以没有按请求对它们的
		// 另一次遍历：账本里的工具结果已经是喂给模型的那个版本。前缀与账本的同一条装配路也服务摘要
		// 请求（ADR-0100），两处不可能漂移。
		return {
			messages: requestMessagesOf(header, context.messages),
			// 本次运行声明过的工具定义（ADR-0108）：元素是表里实例的声明半，模型只看到 name /
			// description / parameters。整轮冻结，执行链按名字回表解析，两者不可能漂移（ADR-0069）。
			toolDefinitions: [...context.toolDefinitions],
		};
	}

	// ---------------------------------------------------------------------------- 引擎簇（retry）
	//
	// 重试策略住模型簇（`models.json` 的 `retry` 键），私有面不进公开门面（spec §3/§5）：编排层
	// 自己的重试泵与门面读模型都直接向 `modelManager` 现读，`SettingsPatch.retry` 也直接路由过去
	// （spec §6）——没有中间一层同名的转发。

	/**
	 * 让一次供应商调用走一遍重试策略，把它泵进引擎读取的那条流。
	 *
	 * 重试住在传输层、引擎之下，因为错误应答是一条硬出口：流以 `stopReason: "error"` 结束的那一刻
	 * 引擎就发出 `turn_end` 与 `agent_end` 并返回，不存在一个更晚的轮次可供改写失败的 assistant
	 * 消息。在引擎之下，失败的尝试根本不是消息：会话记录 恰好获得一条 assistant 消息，store 不留
	 * 任何失败，下一个请求没有需要解释的遗留错误。
	 *
	 * `retryAssistantCall` 拥有分类、退避与 abort 规范化——睡梦中被中止会变成 aborted 消息——所以
	 * 这里既不数次数也不睡觉。它要 `() => Promise<AssistantMessage>`，所以每次尝试在这里被抽干、
	 * 它的事件随到随转发；只有终局事件在尝试之后裁决，因为决定这次尝试是不是引擎能保住的那一次的，
	 * 正是它。
	 *
	 * 引擎必须只见到一次 `start`：重试时失败的尝试已经往它的 context 放了一条 partial 消息，第二个
	 * `start` 会追加第二条 assistant 消息而不是替换被弃的那条。所以每个请求 `start` 只转发一次，
	 * 重试尝试的 delta 原地覆写同一个槽位。
	 */
	private async pumpAttempts(
		sessionState: SessionState,
		session: Session,
		assistantMessageEventStream: AssistantMessageEventStream,
		model: Model,
		context: Context,
		options: ModelPortRequestOptions | undefined,
	): Promise<void> {
		const modelPort = this.modelPort;
		let started = false;
		const produce = async (): Promise<AssistantMessage> => {
			// 没有行的会话没有可发送的东西，所以它以一句「该做什么」作答，而不是向占位端点发请求。
			const inner =
				this.getModelConfigList().find((userModel) => userModel.name === model.name) === undefined
					? unconfiguredStream(model)
					: modelPort.request(model, context, options);
			for await (const event of inner) {
				if (event.type === "done" || event.type === "error") continue;
				if (event.type === "start") {
					if (started) continue;
					started = true;
				}
				assistantMessageEventStream.push(event);
			}
			const message = await inner.result();
			if (message.stopReason === "error" && isContextOverflow(message, model.contextWindow)) {
				// 上下文溢出是压缩的问题、绝非瞬时的：在重试循环把它归类成值得再试的东西之前就拦住它。
				throw new ContextOverflow(message);
			}
			return message;
		};

		// 整个泵读一次：重试循环执行的策略与 `retry_start` 事件报告的 `maxAttempts` 是同一个答案，在
		// 调用点取而不是存起来——退避中途的设置编辑随下一个请求落地，而不是这一次。计数方式与
		// `retryAssistantCall` 自己的一致：数重试，不数调用。
		const retrySettings = this.modelManager.retrySettings();
		const maxAttempts = retrySettings.enabled ? retrySettings.maxRetries : 0;
		let assistantMessage: AssistantMessage;
		try {
			assistantMessage = await retryAssistantCall(
				produce,
				retrySettings,
				options?.signal,
				this.retryCallbacks(sessionState, session, maxAttempts),
			);
		} catch (error) {
			// 抛异常的流函数破坏了引擎的契约，所以在这里落成一条错误消息，而不是一个没人接的 rejected
			// promise。
			assistantMessage = error instanceof ContextOverflow ? error.message : failureMessage(model, error);
		}
		// 策略从未宣布结束的重试——运行在上方被砍短——仍要收口，否则 `retrying` 会活得比运行久。
		if (sessionState.retrying) this.endRetry(sessionState, session, false, sessionState.retryAttempt, assistantMessage.errorMessage);
		pushTerminal(assistantMessageEventStream, assistantMessage);
		assistantMessageEventStream.end();
	}

	/**
	 * `retryAssistantCall` 发出的三个通知，一一映射到会话事件。
	 *
	 * `maxAttempts` 由泵递入——这次运行的重试所依据的对策略的唯一一次读取——因为策略为 `retry_start`
	 * 调用的回调不自带策略，这里也不在事件之间存那个答案。
	 */
	private retryCallbacks(sessionState: SessionState, session: Session, maxAttempts: number): RetryCallbacks {
		return {
			onRetryScheduled: (attempt, scheduledMax, delayMs, errorMessage) => {
				sessionState.retrying = true;
				sessionState.retryAttempt = attempt;
				this.publishEvent(session.sessionId, {
					type: "retry_scheduled",
					attempt,
					maxAttempts: scheduledMax,
					delayMs,
					errorMessage,
				});
				this.publishState(sessionState, session);
			},
			onRetryAttemptStart: () => {
				this.publishEvent(session.sessionId, {
					type: "retry_start",
					attempt: sessionState.retryAttempt,
					maxAttempts,
				});
				this.publishState(sessionState, session);
			},
			onRetryFinished: (success, attempt, finalError) =>
				this.endRetry(sessionState, session, success, attempt, finalError),
		};
	}

	/** 退出重试状态，说明重试是如何结束的。 */
	private endRetry(
		sessionState: SessionState,
		session: Session,
		success: boolean,
		attempt: number,
		finalError?: string,
	): void {
		sessionState.retrying = false;
		sessionState.retryAttempt = 0;
		this.publishEvent(session.sessionId, { type: "retry_end", success, attempt, finalError });
		this.publishState(sessionState, session);
	}

	// ---------------------------------------------------------------------------- 压缩

	/**
	 * 在下一个请求之前收缩窗口（ADR-0107：窗口是事实，账本记决策）。
	 *
	 * 阶梯本体在 context 包的 `ContextManager.prepare`（ADR-0037）：触发计算、截短、清空与折叠都
	 * 住那里，记哪一行的决定也住那里——它构造 entry、经这里的回调交回来，落盘与袋的推进归会话服务
	 * （ADR-0106）；摘要经它构造时收进的模型端口（spec：模型端口，Summarize 接缝退场）。这里只剩
	 * 编排层自己的两件事：把会话现行设置解析出的模型值递进去——「用哪个模型」是编排层解析成值递入
	 * 的设置事实，端口不解析设置（ADR-0013 纪律不变）——以及**事件契约**，把 prepare 交回的 fact
	 * 翻成 `tool_call_args_trimmed` / `tool_results_cleared` / `compaction` / `compaction_failed`
	 * （ADR-0016）。
	 *
	 * `messages` 是这次运行的窗口，**就地**被阶梯施加：截短与清空由会话服务按行指名改那几条消息，
	 * 折叠由这里的回调重建整个窗口（`splice`，数组引用不变）。所以本方法不返回任何东西——调用方手里
	 * 那只数组就是施加之后的窗口。
	 *
	 * 行先落进袋、事件后发，让作出反应的监听者读回相同的数字。
	 *
	 * `overheadTokens` 是这次请求里消息之外的估算（system prompt 与工具声明）：触发线按整个请求
	 * 量，而阶梯自己只搬得动消息，所以调用方每次请求量一次、递进来（ADR-0051）。
	 */
	private async compactFor(
		sessionState: SessionState,
		session: Session,
		now: number,
		signal: AbortSignal | undefined,
		model: Model,
		overheadTokens: number,
		prefix: RequestPrefix,
		messages: Message[],
	): Promise<void> {
		const outcome = await this.contextManager.prepare(
			{
				// 窗口就是运行的这一份（ADR-0107）：阶梯就地施加它的每一步，不再用新对象作答。
				messages,
				// 这一请求的骨架：打头的 system 消息、项目指示那条 user 消息与工具实例。摘要请求原样
				// 复用它，前缀才与普通请求逐字节相同（ADR-0100）。
				prefix,
				// 触发线看整个请求，所以非消息那两处由调用方量好递进来——本方法只搬得动消息。
				overheadTokens,
				now,
				// 摘要与那一轮相同的模型：一次请求的配置就是模型本身（ADR-0071 起 ContextRequest 直接收
				// `Model`），递入的是运行冻结的那只，不是另起一份配置。
				model,
				// 阶梯造出的状态行挂在当前叶子之下：它是一个标量，不随投影走（ADR-0107）。
				leafId: leafIdOf(session),
				...(signal === undefined ? {} : { signal }),
			},
			// 阶梯只决定记哪一行；落盘、id 复核与叶子推进归会话服务（ADR-0106），窗口的推进也在同一处
			// （ADR-0107）：截短 / 清空按行指名就地改窗口，与重放投影共用同一批消息级函数。
			// 折叠是唯一换掉前缀的一步，所以它由**调用方**重建窗口：切口的定义仍然只有投影一份，代价是
			// 每压缩一次多一次 O(链)——那一次请求已经花了，这点重算可以忽略（ADR-0107）。
			(entry) => {
				this.sessionManager.adoptEntry(session, entry, messages);
				if (isCompactionEntry(entry)) messages.splice(0, messages.length, ...this.sessionManager.viewOf(session).messages);
			},
		);

		if (outcome.trimmed !== undefined) this.publishEvent(session.sessionId, { type: "tool_call_args_trimmed", ...outcome.trimmed });
		if (outcome.cleared !== undefined) this.publishEvent(session.sessionId, { type: "tool_results_cleared", ...outcome.cleared });
		// abort 不是压缩失败：运行正在结束。判断住在编排层，因为 signal 在这里、而 context 只报告
		// 结果。
		if (outcome.failure !== undefined && signal?.aborted !== true) {
			this.publishEvent(session.sessionId, { type: "compaction_failed", message: outcome.failure });
		}
		if (outcome.compaction !== undefined) this.publishEvent(session.sessionId, { type: "compaction", ...outcome.compaction });
	}

	/**
	 * 对一只袋点名的会话跑压缩阶梯——循环里的填充链与冒烟的手动演练都落在它上面。
	 *
	 * 填充链在每个请求里、循环内部跑同样三步；这个私有形状让编排层可以对着自己点名的会话驱动它们，
	 * 演练修剪阶梯的 smoke 经 `scripts/agent-internals.ts` 的 cast 做的正是这件事。模型值在这里现算：按会话现行的选择从目录解析（ADR-0013）。
	 *
	 * 非消息部分按 0 计：这条路不装配请求（没有 prompt、没有这一轮的声明数组），它演练的是阶梯
	 * 本身；真实运行的触发线还会加上那两处（{@link Agent.prepareRequest}，ADR-0051）。骨架也一样：
	 * 不传时 `messages` 与 `tools` 都为空——摘要请求于是没有 system、没有工具，与「这条路不装配
	 * 请求」同一纪律；冒烟要断言「骨架原样复用」时递一只合成 `RequestPrefix` 进来。
	 *
	 * 窗口由本方法自造（一次重放投影，ADR-0107）并交回：这条路没有运行中的窗口，返回值就是阶梯施加
	 * 之后的那一只（形状不变——冒烟拿它断言「请求会携带什么」）。
	 */
	private async compact(
		sessionState: SessionState,
		session: Session,
		now: number,
		signal?: AbortSignal,
		prefix: RequestPrefix = { messages: [], toolDefinitions: [] },
	): Promise<Message[]> {
		const resolved = resolveSettings(
			this.sessionManager.recordOf(session),
			session.entries,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
		const messages = this.sessionManager.viewOf(session).messages;
		await this.compactFor(
			sessionState,
			session,
			now,
			signal,
			createModel(resolved.model.config, resolved.model.thinkingLevel),
			0,
			prefix,
			messages,
		);
		return messages;
	}

	// ---------------------------------------------------------------------------- 运行的事件半

	/**
	 * 排空一条队列，把每条内容在取走的那一刻变成消息、盖戳、写进 会话记录。
	 *
	 * 盖章在这里而不是在入队处：`nextStamp` 的下限是账本的 `lastStamp`，而账本只有取走点手里有
	 * （ADR-0092）。逐条「造 → 写」而不是先全造后全写：一次 drain 可能取走多条（`mode: "all"`），
	 * 而 `lastStamp` 只在写入时抬升，先全造会让它们领到同一个戳。
	 *
	 * 写搭在 drain 上、而不是搭在引擎的回显上：把消息从队列上拿下来，正是运行对它担起责任的时刻，
	 * 所以账本在那里获得它，「既不在队列里也不在存储里」的缝隙永远不会打开。运行自己的那条 user 消息
	 * 不在这里写：入口在循环之前写它（`startRun`，ADR-0080、ADR-0093）；排队消息仍在各自的取走点写
	 * （ADR-0002）。回显从不落盘 user 消息，所以没有什么需要被标记为已写。
	 *
	 * `messages` 是这次运行的窗口（ADR-0107）：`appendMessageEntry` 落账成功后把那条消息推进它，所以
	 * 下一个请求直接发窗口，不必重放。
	 */
	private drainTranscribed(pendingMessageQueue: PendingMessageQueue, session: Session, messages: Message[]): Message[] {
		const drained: Message[] = [];
		for (const userContent of pendingMessageQueue.drain()) {
			const message = this.userMessageOf(session, userContent);
			this.appendMessageEntry(session, message, messages);
			drained.push(message);
		}
		return drained;
	}

	/**
	 * 停下会话当前的运行，并等它安顿。
	 *
	 * 安顿的意思是：引擎完成它正在进行的那一轮的落盘，包括工具结果。abort 落在运行的控制器上——运行
	 * 在运行时注册的那个——结束的运行把它在写的东西写完，所以被停下的轮次在磁盘上是一轮完整的轮次。
	 * 停止只停不弃（ADR-0070）：账本里没有结果的调用原样留下，下一次「继续」或普通 prompt 的恢复遍
	 * 会让它重新过闸门。被砍的轮次以 `aborted` 的 assistant 消息收尾，所以快照的 `resumable` 为真。
	 *
	 * 只在等退避走完的重试也被同一次调用取消：abort signal 正是 `retryAssistantCall` 睡觉所等的那个，
	 * 所以它返回一条 aborted 消息而不是睡到底。这里不必知道运行是活的还是在退避中。
	 */
	async abort(id: string): Promise<void> {
		// 表不持有的 id 无运行可停——跑完即散的 live 半正是这样离开的——无事可做。但「无事可做」只覆盖
		// 盘上有文件的会话（悬空的 abort 是正常情形，空闲即无事可停）；盘上也没有文件的 id 才是
		// 真正的无所指，以 UnknownSessionError 拒绝（实现检查点，票 03：hold 括号退场后，每个
		// mutating 命令的存在性 404 沿自己的路径提供）。core 的删除序先解析文件、只对在飞的运行
		// 调用这里，不经这条拒绝；停驻的 live 半自己留住（不清），非停驻的结束路径为被砍的调用合成结果，
		// 账本里没有无人认领的悬空。
		const sessionState = this.sessionStateMap.get(id);
		if (sessionState === undefined) {
			if (!this.sessionManager.hasSession(id)) throw new UnknownSessionError(id);
			return;
		}
		// 只读一次：运行在安顿时自己清掉自己的注册，而这个 promise 正是等待那次安顿的东西。
		const active = sessionState.activeRun;
		active?.abortController.abort();
		await (active?.promise ?? Promise.resolve());
		// 运行在自己的 `finally` 里——空闲 promise resolve 之后的那个微任务——丢掉自己的槽位；也要等
		// 那个，好让下面的清扫看到的是它定义所在的那个空闲会话。
		while (sessionState.activeRun !== undefined) await Promise.resolve();
		// 停止只停不弃（ADR-0070）：悬空调用留在账本里，由「继续」或下一条普通 prompt 的恢复遍
		// 处理。被停下的运行在自己的结束路径里已按账本写好 `resumable`；这里只清掉挂起位、丢掉
		// 不会再有人取走的队列。
		sessionState.suspended = false;
		const dropped = this.dropQueued(sessionState);
		if (dropped) this.publishQueueUpdate(id, sessionState);
		// 与一次正常结束的运行发布的是同一个结束、出于同样的理由：abort 正是一次没人要求停下的运行
		// 报告自己已停的方式。见 {@link Agent.prompt}。
		this.publishState(sessionState, this.sessionManager.open(id));
		// 空闲的 live 半随 abort 出表——与运行的结束路径同一规则（ADR-0013）：队列已排空、挂起位已清，
		// 留在表上的一个空活半没有下一个主人（下一次「继续」或 prompt 会重新装配它）。
		if (sessionState.activeRun === undefined) {
			this.sessionStateMap.delete(id);
		}
	}

	// ---------------------------------------------------------------------------- 配置挪动

	/**
	 * 把对话挪到自己这棵树的另一条分支上。
	 *
	 * store 从来就是一棵树——一条 entry 可以有任意多个孩子——而这是窗口在其中移动的唯一方式。leaf
	 * 落在 `entryId` 子树最新的尖端上，所以选择一个备选，会把它的整体带回它停下的那个点上，下一条
	 * prompt 从那里继续。什么都不删除：被离开的分支保有自己的 entry，仍可按 id 触达，从它们中的
	 * 任何一个 fork 仍复制它本来会复制的东西。
	 *
	 * `descend: false` 是同一手势的另一半——退回到某条消息本身，让下一条 prompt 在它那里开出一条
	 * *新的*备选，而不是延续已有的一条。在已存在的备选之间切换与退回以造一条新的，是一个操作的
	 * 两个端。
	 *
	 * 运行在飞时拒绝，因为运行向 leaf 追加：在它之下挪动，会把那一轮剩下的部分归入一个那一轮并没有
	 * 在回答的分支。
	 */
	branchTo(id: string, entryId: string, descend = true): string {
		if (this.sessionStateMap.get(id)?.activeRun !== undefined) {
			throw new Error("A run is in flight: the branch cannot move under it");
		}

		const session = this.sessionManager.open(id);
		// 分发只需要 id，投影读活的那一半——在飞已被上面拒绝，表内的与表外弃置的 live 半在此同形。
		const sessionState = this.sessionStateMap.get(id) ?? this.sessionStateOf(session);
		// descend 的解析（走到 tip）住 `SessionManager.branch`：一次 `readEntries` + domain 的纯计算
		// （ADR-0106，袋只持链，所以 tip 读盘）——移动与 tip 读同一份行、同一次索引，返回的叶子位置就是
		// 这次手势落下的地方。指名了已有行的移动必落到一个行 id 上。
		const leafId = this.sessionManager.branch(session, entryId, descend) ?? entryId;
		// 挪动不搭任何配置报告：模型、档位与工具选择如今是会话自己的值（`.json` 快照），挪 leaf 不改
		// 它们中的任何一个——不像它们还从分支的 entry 上重放的那些日子。事件只说「结构变了」：位置
		// 在随后那份新快照的链尾，不在事件里重复一遍（ADR-0112）。
		this.publishEvent(session.sessionId, { type: "branch_changed" });
		this.publishState(sessionState, this.sessionManager.open(id));
		return leafId;
	}

	/**
	 * 把随消息到达的选择字段折成一份 `ModelSelection`：全都缺席时整份缺席（`undefined`），让会话
	 * 按自己的默认值起步，而不是被一份空选择覆盖。
	 *
	 * `prompt` 的组装点——出生已直接收组装好的 `ModelSelection`，这里只服务一条普通消息。
	 */
	private selectionFrom(options: { model?: string; modelId?: string; thinkingLevel?: string }): ModelSelection | undefined {
		return options.model === undefined && options.modelId === undefined && options.thinkingLevel === undefined
			? undefined
			: {
					...(options.model === undefined ? {} : { model: options.model }),
					...(options.modelId === undefined ? {} : { modelId: options.modelId }),
					...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
				};
	}

	/**
	 * 选择点名的行：名字优先，只带 wire id 时按 id 查，两者都缺席落回回落名；对目录现查，查不到抛
	 * `Unknown model`——宿主把它应答成 409。{@link Agent.writeModelSelection} 的折算点。
	 */
	private rowOfChoice(name: string | undefined, fallbackName: string | undefined, id?: string): ModelConfig {
		const catalog = this.modelManager.getModelConfigList();
		if (name === undefined && id !== undefined) {
			const byId = catalog.find((candidate) => candidate.id === id);
			if (byId === undefined) throw new Error(`Unknown model: ${id}`);
			return byId;
		}
		const chosen = name ?? fallbackName;
		const row = catalog.find((candidate) => candidate.name === chosen);
		if (row === undefined) throw new Error(`Unknown model: ${chosen}`);
		return row;
	}

	/**
	 * 把本会话指向另一行、另一档，或两者。
	 *
	 * 选择是会话持有的一个值，所以在这里落到 `.json` 快照上——而且自 ADR-0013 起*立即*：调用之间
	 * 不留袋，未记录的选择无处可活，所以写入发生在手势上而不是下一个请求上。放弃的是「没人随消息
	 * 发出的选择不在文件里」；保住的是要紧的那条不变量：本次调用之后读快照，得到的就是新的模型与
	 * 档位，无论之后是否真的有请求。
	 *
	 * 所选模型没有容身的档位被拒绝而不是被钳制，因为调用方是输入框、它提供的就是它要挪去的那行的
	 * 档位；"off" 是例外，总是接受，因为它表示「这个模型最安静的样子」。
	 */
	private applyModelSelection(id: string, modelSelection: ModelSelection): void {
		// 什么都没点名就没有事可做，这正是调用方发普通消息的方式。
		if (
			modelSelection.model === undefined &&
			modelSelection.modelId === undefined &&
			modelSelection.thinkingLevel === undefined
		)
			return;

		const session = this.sessionManager.open(id);
		const sessionState = this.sessionStateMap.get(id) ?? this.sessionStateOf(session);
		const changes = this.writeModelSelection(session, modelSelection);
		this.publishState(sessionState, session);
		this.publishConfigChanged(id, changes);
	}

	/**
	 * 把一条模型选择落到一只会话袋点名的会话上：对比盘上 record，需要时补写快照。
	 *
	 * {@link Agent.applyModelSelection} 的写半——「名字 → 目录行」的折算与出生路径共用
	 * {@link Agent.rowOfChoice}，规则不复制；出生时的选择不经这里，它在铸造之前就地备齐、随
	 * `createSession` 一次登记（见 {@link Agent.createAndPrompt}）。写入只有文件（ADR-0113）：快照
	 * 写上的是补丁，不经过袋，事件帧与状态发布留给调用方。
	 *
	 * 现行的选择不只是记录的那个：没人选过模型的会话也有一条——设置的默认，组合方式与每次读取完全
	 * 一样（ADR-0013）——而只点名档位的手势必须连带指名那一行才记录得下来。所选模型没有容身的档位
	 * 被拒绝而不是被钳制，因为调用方是输入框、它提供的就是它要挪去的那行的档位；"off" 是例外，总是
	 * 接受，因为它表示「这个模型最安静的样子」。
	 *
	 * 返回只带变动字段的变更集：换名的行、挪动的档位，一个都没动时是空表——调用方据此保持沉默。
	 */
	private writeModelSelection(session: Session, modelSelection: ModelSelection): { model?: string; thinkingLevel?: string } {
		const sessionRecord = this.sessionManager.recordOf(session);
		const inForce = resolveSettings(
			sessionRecord,
			session.entries,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
		const previousName = sessionRecord.model?.name ?? inForce.model.config.name;
		const previousLevel = normalizeThinkingLevel(sessionRecord.thinkingLevel ?? inForce.model.thinkingLevel);

		const userModel = this.rowOfChoice(modelSelection.model, previousName, modelSelection.modelId);

		// 选择是客户端的选择，按到达时的原样写到会话自己的 record 上：行的名字、该行此刻应答的 wire id，
		// 以及调用方点名的档位或已在生效的那个。wire id 随写入一起走，因为这*就是*那次写入（ADR-0013）：
		// 磁盘格式只在两个名字都在场时才记一行——不带 id 的写入会让文件里根本没有模型，下一次重放会答
		// 「从未选择过」。补丁只陈述变动的键，其余字段在盘上原地不动。
		const nextLevel = modelSelection.thinkingLevel ?? normalizeThinkingLevel(sessionRecord.thinkingLevel);
		const renamed = previousName !== userModel.name;
		if (renamed || sessionRecord.model?.modelId !== userModel.id) {
			// 换名时连它所属的 wire id 一起丢掉；该行自己的 id 无论如何都会补上位置。
			this.sessionManager.setModel(session, userModel.name, userModel.id);
		}
		if (nextLevel !== sessionRecord.thinkingLevel) this.sessionManager.setThinkingLevel(session, nextLevel);

		return {
			...(renamed ? { model: userModel.name } : {}),
			...(normalizeThinkingLevel(nextLevel) === previousLevel ? {} : { thinkingLevel: nextLevel }),
		};
	}

	/**
	 * 更新设置并落盘。模式变更在下一个工具调用上生效。
	 *
	 * 补丁住在三个地方。模式指针是会话级的：写的是名字（或 `null`——指回全局默认），激活集与审批
	 * 基线随它活态解析，所以名字必须存在于该目录的 `modes` 表里，否则抛错（ADR-0018）。其余按字段名
	 * 路由到拥有它的持有者（设置归属重构 §6）——队列模式归会话簇——并落到运行时的队列上，队列在每次
	 * 取走时读模式。
	 *
	 * 模型与思考档位完全不属于补丁。它们在输入框里选、随属于它们的消息抵达（{@link ModelSelection}），
	 * 所以这里没有可应用的：没有请求跟上的配置变更就不是配置变更。
	 */
	applyConfig(id: string, configPatch: ConfigPatch): void {
		const session = this.sessionManager.open(id);
		const held = this.sessionStateMap.get(id);
		const seatBefore = resolveSettings(
			this.sessionManager.recordOf(session),
			session.entries,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		).mode;
		if (configPatch.mode !== undefined) {
			// `null` 是「回到默认」的手势：指针缺席就是默认模式的落盘形态。字符串必须是一个存在的
			// 预设——指向没人定义过的模式的补丁被说出来，而不是按全局默认悄悄跑。
			const mode = configPatch.mode === null ? undefined : configPatch.mode;
			if (mode !== undefined) {
				const modes = this.toolManager.toolDefaults().modes ?? [];
				if (!modes.some((preset) => preset.name === mode)) {
					throw new Error(`Unknown mode: ${mode}`);
				}
			}
			this.sessionManager.setMode(session, mode);
		}
		// 补丁的队列模式部分归会话簇（设置归属重构 §6）：写入落在 SessionManager 的 sessions.json 上，
		// 之后的每次读取——本会话的与任何其他会话的——都从它作答。模式指针是会话自己的，不带过去。
		this.sessionManager.applySessionDefaults({
			...(configPatch.steeringMode === undefined ? {} : { steeringMode: configPatch.steeringMode }),
			...(configPatch.followUpMode === undefined ? {} : { followUpMode: configPatch.followUpMode }),
		});
		const sessionDefaults = this.sessionManager.sessionDefaults();
		// 队列在 live 半上活着：表上有它才就地换模式；没有的会话什么都不用挪——下一次运行装配时，
		// 队列带着此刻的模式出生。
		if (held !== undefined) {
			held.steeringQueue.mode = sessionDefaults.steeringMode;
			held.followUpQueue.mode = sessionDefaults.followUpMode;
		}
		const after = this.sessionManager.open(id);
		const sessionState = held ?? this.sessionStateOf(after);
		this.publishState(sessionState, after);
		// 座位没动就不报告——重发现行值的补丁不得声称任何东西变了。`null` 显式携带「回到默认」，
		// 因为 JSON 丢掉 undefined。
		const seatAfter = resolveSettings(
			this.sessionManager.recordOf(after),
			after.entries,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		).mode;
		this.publishConfigChanged(id, {
			...(configPatch.mode === undefined || seatAfter === seatBefore ? {} : { mode: seatAfter ?? null }),
		});
	}

	// ---------------------------------------------------------------------------- 审批

	/**
	 * 会话记录 仍在等的**问题**，以审批流看到的形状：悬空调用里受闸的那些。
	 *
	 * 从账本派生、从不持有（ADR-0005 §5）：一个正在等的审批*就是*视图里一条悬空的、受闸的调用，
	 * 答案经 REST 抵达关闭它。受闸与否由本会话此刻生效的审批表现读（{@link approvalsOf}，
	 * {@link approvalToolsOf} 取其中带 true 的名字），所以停驻期间改模式，问题集跟着变。停驻的批里
	 * 未受闸的兄弟调用同样悬空，但它们不是问题：没有人为它们回答，端点也不会接受对它们的答案
	 * （ADR-0090 决定 5）。
	 *
	 * 运行在飞时一个都不报——在飞的调用是一个正在落地的结果，不是等人的问题；等答案的调用是那些
	 * 运行已经结束的。
	 */
	private danglingApprovals(session: Session): PendingApproval[] {
		return danglingApprovalsOf(
			this.sessionManager.viewOf(session).messages,
			new Set(approvalToolsOf(this.approvalsOf(session))),
		);
	}

	/**
	 * 本会话此刻在等的全部工具调用，以审批流看到的形状。只读。
	 *
	 * 与 {@link hasPendingApproval} 是同一份派生的两种读法；端点用它一次核对整批答案是否覆盖了
	 * 全部问题——三个调用一起停在门口时，三个答案必须一起回来：少答一个，恢复遍会把**整批**按
	 * 「未答」关闭（E3），用户按下的「允许」一个都不兑现。
	 */
	pendingApprovals(id: string): PendingApproval[] {
		if (this.sessionStateMap.get(id)?.activeRun !== undefined) return [];
		return this.danglingApprovals(this.sessionManager.open(id));
	}

	/**
	 * 这个 id 是否点着一个没人回答的工具调用。只读。
	 *
	 * 审批端点在回答之前检查它，因为检查必须在不回答的前提下发生：一个答案会启动关闭该调用的恢复
	 * 运行，而报告落定的帧正是从它落地时的变更构建的——先记录答案，正是让那一帧不被读回答案的人读成
	 * 一次 deny 的原因。未知 id 是端点的 409，不是无声的空操作：一个什么都不回答也不吭声的按钮，
	 * 比一个客户端能显示的错误更糟。
	 */
	hasPendingApproval(id: string, toolCallId: string): boolean {
		return this.pendingApprovals(id).some((call) => call.toolCallId === toolCallId);
	}

	/**
	 * 一起回答一批未答的工具调用，并恢复提出它们的那次运行。
	 *
	 * 结束重启链的应答半（ADR-0005 §5）：提出调用的运行已经结束，调用在账本里悬空，答案启动关闭它
	 * 的那次运行。引擎的恢复遍按 id 把答案与调用配对——grant 让调用穿过闸门与工具本身重跑，deny 用
	 * 「按下 deny」写下的那句话关闭它——运行从那里继续，所以模型看到调用已解决并在同一次运行里继续。
	 * grant 只放行这一次：调用重新过闸门，而闸门只看模式与全局默认解析出的审批表——同一工具的下一次
	 * 调用若仍被闸，会再次提问。
	 *
	 * 批是端点的单位，不是会话的单位：一次模型响应停在门口可以留下多个悬空调用，恢复遍按「批是
	 * 一个决定」收尾——答案少点名一个受闸调用，整批就按「未答」关闭（E3），grant 的也不执行；
	 * 没被点名的非受闸悬空调用不需要答案，恢复遍自动放行。所以端点把一批放在同一次调用里送进来，
	 * 运行从同一个恢复遍里为每个调用找到自己的答案。
	 *
	 * 问题集是悬空 ∩ 受闸（{@link danglingApprovals}，ADR-0090 决定 5）：停驻的批里未受闸的兄弟调用也
	 * 悬空，但它们不在 `pending` 里，答案里这些 id 会在这里被静默丢弃——端点会先一步以 409 拒绝这些
	 * 多发的 id，所以只有绕过端点的调用方看得到这一层。行为不变。
	 *
	 * 没有任何东西在等的 id 被忽略：调用方先检查过、又回答了它。答案没点名的受闸调用让恢复遍把整批
	 * 按「未答」关闭（E3）——这正是崩溃留下半套答案时，恢复后的请求仍对供应商合法的原因；非受闸的
	 * 漏答悬空调用会被自动放行，而不是当孤儿关闭。
	 */
	async respondApprovals(id: string, answers: Record<string, ToolCallAnswer>): Promise<void> {
		const session = this.sessionManager.open(id);
		// 停驻的袋通常已在表上；进程重启之后它不在——恢复运行在这里装配自己的那一份（外界不创建）。
		// 装配让出的窗口里若已有运行在飞，本答案保持沉默，与下面的在飞分支同一个答案。
		const sessionState = await this.assembleSessionState({ session });
		if (sessionState.activeRun !== undefined) return;
		// 一次重放服务整批：答案在它里面查，grant 让每个调用穿过闸门与工具本身重跑。
		const pending = new Set(this.danglingApprovals(session).map((call) => call.toolCallId));
		const accepted: Record<string, ToolCallAnswer> = {};
		for (const [toolCallId, answer] of Object.entries(answers)) {
			if (pending.has(toolCallId)) accepted[toolCallId] = answer;
		}
		if (Object.keys(accepted).length === 0) return;
		// 在运行开始之前说出：调用本身保持悬空，直到运行的恢复遍关闭它们。
		this.publishState(sessionState, session);
		await this.startRun(sessionState, session, { answers: accepted });
	}

	/**
	 * 回答一个未答的工具调用：{@link respondApprovals} 的单项形式。
	 *
	 * 住在这里是为了让只驱动一个调用的调用方（smoke、单步调试）不必手写一个只含一项的表；端点
	 * 与窗口走的是批的那条路。
	 */
	async respondApproval(id: string, toolCallId: string, approved: boolean): Promise<void> {
		await this.respondApprovals(id, {
			[toolCallId]: approved ? { approved: true } : { approved: false },
		});
	}

	/**
	 * 从账本重放出的上下文接着跑，不写任何用户消息（ADR-0070）。
	 *
	 * 第三种运行入口：出生、被提示、审批恢复之外的「继续」。它校验账本尾部确有没跑完的事
	 * （{@link resumableOf}），没有在飞运行、也没有**真有受闸的问题在等**的停驻运行，然后以
	 * `resume: true` 起步。尾部若有悬空调用，引擎的恢复遍让它们走**正常闸门**重新执行——需要审批
	 * 时再次挂起，所以「继续」不是一次授权；没有悬空调用时，第一个请求直接拿现有上下文再问一次
	 * 模型。
	 *
	 * 拒绝条件与「真的有问题在等」同源，而不是与停驻标志同源（ADR-0090 后果 · E4）：停驻期间改
	 * 模式，问题集（悬空 ∩ 受闸，{@link danglingApprovals}）变空之后卡片就消失了，侧边栏给的是
	 * 「继续」——这时若还按标志拒绝，界面给的那条路就是死的，而已经没有任何东西可答。放行之后
	 * `startRun` 在开头清掉标志，恢复遍把非受闸的悬空调用自动放行，所以这等于**不经过审批就执行了
	 * 它们**，与「停驻期间把闸打开」的语义一致；冷启动（标志为假）本来就走这条路（ADR-0070）。
	 *
	 * 同步起步：`sessionManager.open` 与装配、注册都在同一条同步链上，到 `startRun` 的第一次
	 * await 之前没有让出，所以 202 契约与 prompt 相同。未知 id 沿 `open` 抛
	 * {@link UnknownSessionError}；其余拒绝由 controller 映射成 409。
	 */
	resume(id: string): void {
		const session = this.sessionManager.open(id);
		const held = this.sessionStateMap.get(id);
		const sessionState = held ?? this.sessionStateOf(session);
		if (sessionState.activeRun !== undefined) {
			throw new Error("A run is already in flight: the session cannot be resumed");
		}
		// 停驻标志只说「这次运行停在闸门上结束了」；问题集空了就没有可答的东西——停驻期间改模式
		// 把它们从受闸改成不受闸，正是这个形状，此时「继续」必须可达（ADR-0090 后果 · E4）。
		if (sessionState.suspended && this.danglingApprovals(session).length > 0) {
			throw new Error("The session is waiting for an approval answer: answer it instead of resuming");
		}
		if (!resumableOf(this.sessionManager.viewOf(session).messages)) {
			throw new Error("The session has nothing to resume: its last run finished");
		}
		if (held === undefined) this.sessionStateMap.set(id, sessionState);
		void this.startRun(sessionState, session, { resume: true }).catch((error: unknown) => {
			this.publishFailure(id, messageOf(error));
		});
	}

	// ---------------------------------------------------------------------------- 等待与收尾

	/**
	 * 等当前运行结束、它的写入落盘，而不停下任何东西。已空闲的运行立即返回。
	 *
	 * 排队消息是接受它的那次运行的一部分，所以运行被取到尽头：一轮安顿时队列仍可能非空，而这正是
	 * 等「会话记录 已完整」的调用方绝不能在其上 resolve 的情况。{@link Agent.close} 先停运行，
	 * 这正是它能终止的原因。
	 *
	 * 停驻的运行视为已安顿、不被等待：它的队列留给恢复运行——排队消息只有在**会被某个运行取走**
	 * 时才是「忙」。停驻的会话把队列留给一次由人发起的运行，问题集空了也只是等待那次运行，不是
	 * 工作；所以判据是停驻位而不是问题集。问题集是「悬空 ∩ 受闸」，停驻期间把闸打开（ADR-0090
	 * 后果 · E4）它就会空，拿它当判据会让 `settle` / `closeAll` 永久等待。没有这条，一个停驻的
	 * 会话在安顿它的每个调用方眼里都像是忙的——首当其冲的是上面 hub 的收割。
	 *
	 * 待处理的重试同样是运行的一部分，所以等它而不是绕过它：重试在引擎正 await 的那条流里跑，这
	 * 让 agent 在整个退避期间都非空闲，条件放在这里，正是为了那件事万一变化时这一点仍然成立。
	 */
	private async settle(id: string): Promise<void> {
		// 表不持有的 id 无运行可等——跑完即散的 live 半正是这样离开的——立即返回，与 {@link Agent.close}
		// 对空无的读法相同。
		const sessionState = this.sessionStateMap.get(id);
		if (sessionState === undefined) return;
		// 经闭包读取：运行槽位在下面的 await 之间被重新赋值，在它们之前取的窄化会让检查器断定
		// 这个槽位在此处永远为空。
		const stillBusy = (): boolean =>
			(sessionState.followUpQueue.size > 0 && !sessionState.suspended) || sessionState.retrying === true;
		for (;;) {
			// 每一轮先读一次槽位：有运行就等它自己的 promise——被动的、不占任何循环的等待。运行
			// 需要宏任务推进它的 I/O，任何微任务自旋都会饿死它，所以这里绝不做 `while` 自旋：
			// 落定与清槽在 finishRun 里是同一拍（resolve 之后同步置空），await 的延续看见的必是
			// 清空之后的表。
			const run = sessionState.activeRun;
			if (run !== undefined) {
				await run.promise;
				await Promise.resolve();
				continue;
			}
			if (!stillBusy()) return;
			// 无运行但队列/重试仍忙：等下一个运行来取。让出一个宏任务轮而不是微任务——恢复
			// 运行在装配（盘上的 I/O）与注册之间存在真实的窗口，微任务自旋会把那条路饿死：
			// 自旋者与被等者互相等死，谁都不再前进。
			await new Promise((resolve) => setImmediate(resolve));
		}
	}

	/**
	 * 停下运行（若有），并等会话安静下来。
	 *
	 * 悬着的调用仍是一个问题：会话记录 是唯一的状态（ADR-0005 §5），重开时从账本派生并再次显示它，
	 * 那时抵达的答案启动关闭它的运行。close 不替用户作答——退出时曾写下的 deny 把弃置记录成选择，
	 * 继承它们的重开继承的是一句谎话。{@link Agent.abort} 是有意的停止，deny 是它的答案；进程关闭
	 * 与已经 deny 过的收割都会落到这里。
	 *
	 * 表不持有的 id 无运行可停、无事可等，所以对它立即返回——调用方从不先分支判断成员资格。这正是
	 * 吸收「是否还欠一次 close」复查的原因：某个驱逐边缘曾在问题与 close 之间把状态丢掉，而与它赛跑
	 * 的 close 不过是对着空无的 close。
	 */
	private async close(id: string): Promise<void> {
		const sessionState = this.sessionStateMap.get(id);
		if (sessionState === undefined) return;
		sessionState.activeRun?.abortController.abort();
		await this.settle(id);
	}

	/**
	 * 停掉每一只在飞的运行并落定每个会话。
	 *
	 * 关机动作的复数形式：运行比发起它的请求活得久（prompt 以 202 应答、hold 当场交还），所以进程
	 * 退出时是谁在跑，只有本表知道——按 id 点名的 {@link Agent.close} 需要调用方自己枚举，而枚举
	 * 恰恰是调用方没有的东西。对空表立即返回。
	 */
	async closeAll(): Promise<void> {
		await Promise.all([...this.sessionStateMap.keys()].map((id) => this.close(id)));
		// 进程收摊也带走订阅：每条观看中的流在这里收到告别，两张表随之清空（ADR-0047）。
		// 快照一份再遍历：`gone()` 里的观看者可能退订。两类缓冲随记录一起丢弃。
		for (const records of [...this.sessionSubscriberMap.values()]) {
			for (const record of [...records.values()]) {
				record.cancelled = true;
				record.sub.gone?.();
			}
		}
		this.sessionSubscriberMap.clear();
		// 全局半只标撤销、清表、resolve 在途首部——`closeAll` 不对全局调 `gone`，这一点不变。
		for (const record of this.globalSubscriberMap.values()) {
			record.cancelled = true;
			record.pending = [];
			record.finish();
		}
		this.globalSubscriberMap.clear();
	}

	// ---------------------------------------------------------------------------- 配置报告

	/** 只带变动字段地报告一次配置变更；一个都没动时保持沉默。 */
	private publishConfigChanged(
		sessionId: string,
		changes: {
			model?: string;
			thinkingLevel?: string;
			/** 新座位的名字；`null` 是「回到默认」——JSON 丢掉 undefined，所以默认必须显式携带。 */
			mode?: string | null;
		},
	): void {
		if (
			changes.model === undefined &&
			changes.thinkingLevel === undefined &&
			changes.mode === undefined
		) {
			return;
		}
		this.publishEvent(sessionId, { type: "config_changed", ...changes });
	}

	// ---------------------------------------------------------------------------- 事件契约
	//
	// 运行报告的每件事在这里落盘并扇出——循环直接调用它，与命令面的发布（abort /
	// branchTo）是同一份窗口契约的两半。引擎与其机件是本类的方法与本文件的
	// 文件级函数（ADR-0016）。

	/**
	 * 运行的事件出口：落盘运行报告的东西，并把它传下去。
	 *
	 * 动词成对：引擎 `handle` 进来（`await this.handleEvent(...)`），这里 `publishEvent` 出去——接收与
	 * 发布是两个词，进出两层不会读混（ADR-0102）。
	 *
	 * 落盘、清队列、投影的组合政策与命令面的发布（abort / branchTo）同住本文件
	 * ——它们是同一份窗口契约的两半，两个实现者分居两文件就会漂移。这是
	 * 运行唯一的监听者——loop await 它，这正是运行只在写入落地之后才算安顿的原因——运行的瞬态
	 * 是这个处理器的闭包，而不是会话上的任何东西。它也是引擎不需要自己的监听者注册表的原因。
	 * **它是类字段上的箭头函数，不是原型方法**：工具服务把它当事件出口原样收下、以裸函数调用，
	 * 所以 `this` 必须在构造时就绑定好，调用点才递得出去 `this.handleEvent` 本身而不必再 `bind`
	 * （ADR-0083）。
	 *
	 * 第四参 `messages` 是这次运行的窗口（ADR-0107）：`message_end` 落账成功后，非 user 消息被推进
	 * 窗口尾。它**可选**，因为工具服务的事件出口类型仍是三参（`ToolEventOutlet`）——循环在
	 * {@link Agent.runLoop} 里造一只闭包把窗口绑上去，恢复遍则继续递裸方法（它排在窗口诞生之前，写下的
	 * 行由 `startRun` 那次投影带进窗口）。
	 */
	private readonly handleEvent = async (
		sessionState: SessionState,
		session: Session,
		agentEvent: AgentEvent,
		messages?: Message[],
	): Promise<void> => {
		if (agentEvent.type === "message_update") {
			// 热路径：每个供应商 delta 一个事件。留住运行中的消息，供必须把错过的文本交给中途挂上来的
			// 用户的 baseline 使用；只发布自上一帧以来动了的部分。这里什么都不写——消息结束时才落盘。
			sessionState.partial = agentEvent.message;
			const delta = messageDeltaOf(agentEvent);
			if (delta !== undefined) this.publishEvent(session.sessionId, { type: "message_update", delta });
			return;
		}
		if (agentEvent.type === "message_end" || agentEvent.type === "agent_end") sessionState.partial = undefined;
		if (agentEvent.type === "message_end") {
			// 回显从不落盘 user 消息：每一条到达引擎时都已经写好——运行自己的那条 user 消息由入口在
			// 循环之前写（`startRun`，ADR-0080、ADR-0093），排队消息仍在各自的取走点写（ADR-0002）。引擎通告
			// 的其余东西没有别的写者，在这里按现状写下——落到这里时内容已是定稿（写边界是最后一次改写）。
			// 这也是「先通告、后入库」的分界：`message_start` 只发帧，`message_end` 才写账本。
			if (agentEvent.message.role !== "user") {
				this.appendMessageEntry(session, agentEvent.message, messages);
			}
		}
		if (agentEvent.type === "agent_end" && !sessionState.suspended) {
			// 仍在队列里的消息是运行从未抵达的——一次 abort、一场失败、一条恰在引擎停止寻找的时刻到达
			// 的 prompt。没有人会取走它，而发送契约是 fire-and-forget：它随运行而去，队列清空、深度
			// 归零，这正是 `settle()` 所等的。见 `dropQueued`。
			//
			// 被闸门结束的运行是唯一的例外，在这里检查而不只在 `runLoop` 的 `finally` 里，因为这里先触发：
			// 恢复运行会取走这一次留下的东西，所以深度保持不降、窗口继续显示它。
			if (this.dropQueued(sessionState)) this.publishQueueUpdate(session.sessionId, sessionState);
		}
		this.publishEvent(session.sessionId, agentEvent);
		if (agentEvent.type === "message_start" || agentEvent.type === "message_end" || agentEvent.type === "turn_end") {
			this.publishState(sessionState, session);
		}
	};
}

// ---------------------------------------------------------------------------- 写边界：一条工具结果落账前的最后一道长度闸
//
// 唯一读者是类里的 `finalizeToolResult`——工具执行完、结果定稿之后、写进账本之前那次裁决的
// 第二半（第一半是 `context/spill.ts` 的归档，`spilled ?? bound` 一行接起来）。它不值得一个文件：两个
// 常量、一个纯函数、零状态、没有第二个消费者，拆出去只让读者在两处之间来回跳（「事件投影」那一节的
// 同一条道理）。也不能进 context 包：这里复用 tool 包的 `truncate`（模型在哪被剪都读到同一句话），而
// 子包之间不许互指（R2）。
//
// 归档写不出去时它就是底线——不碰磁盘、只做算术，所以在只读目录、满了的盘上照样可用。

/**
 * 单个工具结果的会话级上限，以 UTF-8 字节计。
 *
 * 工具约束自己的输出（`tool/truncate.ts`，60,000 字符），所以守规矩的工具永远到不了这里。它是
 * spill（`context/spill.ts`）之下的底线——spill 会把超过 80,000 字符的结果归档进会话的工作目录而
 * 不是截断：当那份归档写不出来时，靠这个上限仍能保住上下文不被一个结果撑爆。有意远高于单工具
 * 预算（60,000 字符最坏折成中文的 180 KB），所以工具已经约束过的结果不会被二次截断。
 */
export const MAX_TOOL_RESULT_BYTES = 200_000;

/** 为 `truncate` 写出的提示留出的空间，让截断落在预算之内而不是刚好超出。 */
const NOTICE_RESERVE_BYTES = 64;

/**
 * 把一个工具结果约束到 {@link MAX_TOOL_RESULT_BYTES} 之内，已经放得下时返回 `undefined`。
 *
 * 文本用与工具相同的 `truncate` 截断，所以被告知输出被剪的模型无论在哪里被剪，读到的都是同一句话。
 * 图片块原样通过：这份预算只关于文本，图片里没有可剪的东西。
 */
export function boundToolContent(toolResultContent: ToolResultContent): ToolResultContent | undefined {
	if (contentBytes(toolResultContent) <= MAX_TOOL_RESULT_BYTES) return undefined;

	let remaining = MAX_TOOL_RESULT_BYTES;
	return toolResultContent.map((block) => {
		if (block.type !== "text") return block;
		const budget = Math.max(0, remaining - NOTICE_RESERVE_BYTES);
		const { text } = truncate(block.text, charsForBytes(block.text, budget));
		remaining = Math.max(0, remaining - Buffer.byteLength(text));
		return { ...block, text };
	});
}

function contentBytes(toolResultContent: ToolResultContent): number {
	let bytes = 0;
	for (const block of toolResultContent) if (block.type === "text") bytes += Buffer.byteLength(block.text);
	return bytes;
}

/** 按 `text` 自身的密度，UTF-8 形式能放进 `maxBytes` 的最长切片。 */
function charsForBytes(text: string, maxBytes: number): number {
	const bytes = Buffer.byteLength(text);
	if (bytes <= maxBytes) return text.length;
	return Math.floor((text.length * maxBytes) / bytes);
}

// ---------------------------------------------------------------------------- 事件投影
//
// 「这个引擎事实值得发多大一帧」的规则：一条 `message_update` 只发新到达的字符。纯函数：不持有
// 状态、不碰存储、不发事件。工具输出没有对应的半边——它在 `tool_execution_end` 上一次性到达
// （ADR-0091）。

/**
 * 引擎一条 `message_update` 值得的 delta，对不带字符的帧返回 `undefined`。
 *
 * start/end 帧和 tool call 的 delta 都被丢弃：block 边界不需要自己的帧——一个 block 的第一个
 * delta 就是它在窗口里打开的时刻——而 tool call 的卡片由 tool 事件构建，那些事件带的是参数和
 * result，不是正在拼装的 JSON。空 delta 同理被丢：它没有任何帧能携带的内容。
 *
 * 整条 partial 消息不进这个投影：它留给 `message_start` / `message_end`，以及中途接入时基线里的
 * `snapshot.partial`（`handleEvent` 用它填 `sessionState.partial`，窗口靠它画出后续 delta 要续写的那句话）。
 */
function messageDeltaOf(event: Extract<AgentEvent, { type: "message_update" }>): MessageDelta | undefined {
	const inner = event.assistantMessageEvent;
	if (inner.type !== "text_delta" && inner.type !== "thinking_delta") return undefined;
	if (inner.delta.length === 0) return undefined;
	const stamp = (event.message as { timestamp?: unknown }).timestamp;
	if (typeof stamp !== "number") return undefined;
	return {
		timestamp: stamp,
		kind: inner.type === "text_delta" ? "text" : "thinking",
		contentIndex: inner.contentIndex,
		text: inner.delta,
	};
}

// ---------------------------------------------------------------------------- 引擎机件
//
// 一次运行的机件（ADR-0016 随引擎一并搬入；工具批与恢复遍已随 ADR-0089 迁往 `ToolManager`，
// 引擎只剩打包执行上下文的那一处）。这里留下的是无属主的纯辅助：一轮的流、事件投影、解析与
// 合成，以及方法与它们之间传递的形状。

/**
 * 视图链尾那条可能带着悬空调用的 assistant 消息，以及它之后才落下的结果 id。
 *
 * 视图是根到 leaf 的一条链：链中间每条 assistant 消息的每个 call 都必有回答它的 result——否则
 * 当初那次请求过不去传输层，这条分支也长不出后续消息。悬空只在「运行结束于结果落地之前」时出现，
 * 而之后任何一次运行都在第一个请求之前把它们关闭（{@link danglingToolCallsOf} 的消费者），所以
 * 新的 assistant 不可能落在未答调用之后。压缩的切点钉在 turn 起点（compaction 的
 * `findCutPoint`）、截短与清空只改内容不删消息，都不拆这一对。于是从 leaf 往回扫，遇到的第一条
 * assistant 就是唯一可能悬空的那条；倒序收集还顺带收紧了语义：只有它*之后*落下的 result 才算
 * 回答它（信箱在闸门结束之后落盘，回答可能排在一两条 user 消息之后）。
 *
 * 两个派生共用这次扫描：恢复遍要关闭的调用（{@link danglingToolCallsOf}）与审批流要展示的调用
 * （{@link danglingApprovalsOf}）。哪天视图允许在一条 assistant 之后不先补结果就续写（例如一个
 * 跳过恢复的开关），这条假设失效，这里要退回全量遍历。
 */
function tailAssistantOf(
	messages: readonly Message[],
): { assistantMessage: AssistantMessage; answered: ReadonlySet<string> } | undefined {
	const answered = new Set<string>();
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "toolResult") {
			answered.add(message.toolCallId);
			continue;
		}
		if (message.role !== "assistant") continue;
		return { assistantMessage: message, answered };
	}
	return undefined;
}

/**
 * context 里没有工具结果消息回答的工具调用，按账本顺序——恢复遍在第一个请求之前要关闭的集合。
 *
 * 只扫链尾那条 assistant（{@link tailAssistantOf} 的不变量：链中间不可能有悬空）。调用悬空，
 * 是它的运行在结果落地之前就结束——一场崩溃，或结束重启的审批闸门有意让自己停下、调用无人回答；
 * 携带它的供应商请求非法，这正是每次运行都在第一个请求之前关闭它找到的东西的原因。
 *
 * 返回裸的调用块，不捎发出它的那条 assistant：唯一的消费者（恢复遍）只读调用本身，而「出自链尾
 * 那条 assistant」已经是这次扫描的前提，再带一份只是给想象出来的读者预付（ADR-0083 决定 5 的
 * 同一条判据——实参只带得动它真正读的东西）。
 */
export function danglingToolCallsOf(messages: readonly Message[]): ToolCall[] {
	const tail = tailAssistantOf(messages);
	if (tail === undefined) return [];
	const toolCallList: ToolCall[] = [];
	for (const block of tail.assistantMessage.content) {
		if (block.type !== "toolCall" || tail.answered.has(block.id)) continue;
		toolCallList.push(block);
	}
	return toolCallList;
}

/**
 * 同一个派生，收窄到**问题**：悬空调用里受闸的那些，以审批流看到的形状（`PendingApproval`）——
 * 横幅、端点的 409 检查、deny 清扫读它。
 *
 * 两个集合要分开（ADR-0005 §5 的派生化、ADR-0090 决定 5）：**悬空 = 链尾 assistant 里没被回答的全部调用**，
 * **问题 = 悬空 ∩ 受闸**。一批调用停在闸门上时，同批未受闸的兄弟也悬空（它们没有执行、也没有
 * 结果），但没有人会为它们回答，它们也不该出现在卡片上；`gatedToolNames` 就是那道筛子，由调用方
 * 从此刻生效的审批表现读后递进来。恢复遍仍读 {@link danglingToolCallsOf} 而不是本函数：它要关闭的
 * 是**全部**悬空调用，不只是问题。
 *
 * 与 {@link danglingToolCallsOf} 同一份不变量、同一次扫描（{@link tailAssistantOf}）。
 *
 * 派生态，从不持有（ADR-0005 §5）：一条等待中的审批*就是*悬空的调用——run 已结束、result 还没
 * 落盘、回答经 REST 到达来收尾——所以不养一份要和文件保持同步的内存清单。被清空的 result 不算
 * 悬空：清空只掏空模型看到的内容，消息本身还在视图里回答它的 call。运行在飞时不读——那是一个
 * 正在落地的结果，不是等人的问题，由调用点自己判断。
 */
function danglingApprovalsOf(messages: readonly Message[], gatedToolNames: ReadonlySet<string>): PendingApproval[] {
	const tail = tailAssistantOf(messages);
	if (tail === undefined) return [];
	const pendingApprovalList: PendingApproval[] = [];
	for (const block of tail.assistantMessage.content) {
		if (block.type !== "toolCall" || tail.answered.has(block.id) || !gatedToolNames.has(block.name)) continue;
		pendingApprovalList.push({
			toolCallId: block.id,
			toolName: block.name,
			args: block.arguments,
			summary: describeToolCall(block.name, block.arguments),
		});
	}
	return pendingApprovalList;
}

/** 由三件当前事实算出一个阶段；重试是「在跑」的子状态，闸门后的运行已经结束。 */
function phaseOf(running: boolean, retrying: boolean, pendingApprovals: number): SessionPhase {
	if (running) return retrying ? "retrying" : "running";
	return pendingApprovals > 0 ? "awaiting_approval" : "idle";
}

/**
 * 账本尾部有没有没跑完的事——「继续」按钮的唯一判据（ADR-0070）。
 *
 * 四种尾巴都可继续：尾部有悬空的工具调用（中断/崩溃/闸门留下的）、最后一条是 user 或 toolResult
 * （崩溃在回答之前、或工具批之后）、最后一条 assistant 以 `aborted` / `error` 收尾。自然收尾的
 * assistant（`stop` / `length`）与空账本没有可接着跑的东西。
 *
 * 只读账本视图，不写、不跑；调用方在自己的投影或冷读里把它折进快照。与 {@link danglingToolCallsOf}
 * 共用同一次尾部扫描。
 */
export function resumableOf(messages: readonly Message[]): boolean {
	if (danglingToolCallsOf(messages).length > 0) return true;
	const last = messages.at(-1);
	if (last === undefined) return false;
	if (last.role === "user" || last.role === "toolResult") return true;
	if (last.role !== "assistant") return false;
	return last.stopReason === "aborted" || last.stopReason === "error";
}

/**
 * 阶段是否表示有运行在飞。
 *
 * `retrying` 是 `running` 的子状态——退避结束后的重试仍在同一次运行里。窗口的"停止"按钮、
 * 分支移动的拒绝、脚本对"这次运行跑完了没有"的等待，问的都是这一个谓词。
 */
export function isBusyPhase(sessionPhase: SessionPhase): boolean {
	return sessionPhase === "running" || sessionPhase === "retrying";
}

/**
 * 从一次上下文溢出的尝试中抛出，让重试策略永远见不到它。
 *
 * `retryAssistantCall` 分类的是 `produce` 返回的东西，所以把溢出挡在重试预算之外的唯一办法就是不
 * 返回它：泵接住这个、以同样的错误消息结束运行，恰如它对待被分类器拒绝的失败那样。
 */
class ContextOverflow {
	readonly message: AssistantMessage;

	constructor(assistantMessage: AssistantMessage) {
		this.message = assistantMessage;
	}
}

/** 全零 `Usage`，给一条不是任何供应商产出的消息。 */
const NO_USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** 占位模型作答所用的全零 usage：流的内容与占位流同源，形状与任何传输层的流一致。 */
const UNCONFIGURED_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * 会自己解释的答案（编排层的占位流：catalog 检查住编排层，票 01 自 model-manager.ts 随词汇搬家
 * 归位——它依赖事件流工厂，工厂已归根共享内核）。
 *
 * 手写而成，因为没有请求可发：无行会话的全部意义，就是在用户正盯着看的会话记录里，以一句
 * 用户能照着行动的话失败。它的形状与任何传输层的流一致，引擎读它如同读一次真实的失败。
 */
export function unconfiguredStream(model: Model): AssistantMessageEventStream {
	const assistantMessageEventStream = createAssistantMessageEventStream();
	const assistantMessage: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		model: model.id,
		usage: UNCONFIGURED_USAGE,
		stopReason: "error",
		errorMessage: "No model is configured yet. Open Settings and add one, then pick it for this session.",
		timestamp: Date.now(),
	};
	// 异步推送，让在流结束之前就挂上来的调用方——引擎正是——能像看到传输层的失败那样看到它。
	queueMicrotask(() => {
		assistantMessageEventStream.push({ type: "error", reason: "error", error: assistantMessage });
		assistantMessageEventStream.end();
	});
	return assistantMessageEventStream;
}

/**
 * 运行自己的 prompt 没能写进账本（ADR-0066）。
 *
 * 第一条消息的写入就是会话的出生：它失败时没有可报告的运行，引擎的失败处理不能合成一条 assistant
 * 错误消息——那反而会把这次失败的出生写成一条以 assistant 开头的会话，并把 id 交出去。所以这个错误
 * 原样穿出引擎，由 `createAndPrompt` 的调用方看见（它删掉表里的 live 半并 rethrow）；对已经出生的会话，
 * 行为不变：发布失败帧后把错误交回调用方，而不是合成一条 assistant 消息。排队消息的写入不包这个
 * 类型：那些只会发生在已经出生的会话上，失败仍走引擎自己的失败处理。
 */
class InputWriteError extends Error {
	constructor(cause: unknown) {
		super(messageOf(cause), { cause });
		this.name = "InputWriteError";
	}
}

/** 一次抛了异常的流函数，以引擎结束运行的那个形状。 */
function failureMessage(model: Model, error: unknown): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		model: model.id,
		usage: NO_USAGE,
		stopReason: "error",
		errorMessage: messageOf(error),
		timestamp: Date.now(),
	};
}

/**
 * 以供应商会有的方式结束会话的流。
 *
 * 引擎的终局分支由这个事件驱动，而 `AssistantMessageEventStream.result()` 答的正是它携带的那条
 * 消息，所以这个事件从重试策略敲定的那条消息重建，而不是从产出它的那次尝试复制——被重试过的尝试
 * 自己的终局事件早已被丢弃。
 */
function pushTerminal(assistantMessageEventStream: AssistantMessageEventStream, assistantMessage: AssistantMessage): void {
	const { stopReason } = assistantMessage;
	if (stopReason === "error" || stopReason === "aborted" || stopReason === "pending") {
		// `pending` 意味着流根本没有终局事件就结束了；按它本来的失败报告，而不是当作一轮完成。
		assistantMessageEventStream.push({ type: "error", reason: stopReason === "pending" ? "error" : stopReason, error: assistantMessage });
		return;
	}
	assistantMessageEventStream.push({ type: "done", reason: stopReason, message: assistantMessage });
}

/**
 * 把一段应用注入的上下文装成请求里的一条 user 消息（ADR-0096）。
 *
 * 它只活在这一次请求里：不进账本、不发事件、不进快照——它就是「请求比窗口多出来的那一条」。外框
 * （`<system-reminder>`）由 instructions 子包套好，这里只给它一个发言的身份；`timestamp` 与 system
 * 消息一样取 0，因为它没有发生时刻——它不是谁在什么时候说的话。
 */
function contextMessageOf(text: string): Message {
	return { role: "user", content: text, timestamp: 0 };
}

/**
 * 一次请求里消息之外那部分的大小：工具定义与项目指示那一条上下文消息。
 *
 * 压缩的触发线要和 provider 算同一笔账，而 `estimateTokens` 只看得见消息（ADR-0051）；项目指示那条
 * 消息不在账本里，所以它必须在这里被量到，否则压缩会以为请求比实际小一整块。system prompt 不在这里
 * ——它是窗口的第一条消息，已经被 `estimateTokens(messages)` 量进去（ADR-0108）。工具定义就是真正
 * 发出去的那个形状（name / description / parameters），不需要再剥任何东西。调用点在
 * `prepareRequest` 的填充链开头，每次请求量一次——冻结的是定义数组，不是这个数。
 */
function requestOverheadTokens(toolDefinitions: readonly ToolDefinition[], contextBlock?: string): number {
	const block = contextBlock === undefined ? 0 : estimateTextTokens(contextBlock);
	return estimateTextTokens(JSON.stringify(toolDefinitions)) + block;
}

/**
 * 用户输入是不是「什么都没说」：文本去空白后为空、且一张图都没有。
 *
 * 文本与图片是并集：只带图不带字是合法的一条消息（截图往往就是一句话），所以空判定必须同时看两半，
 * 不能只对字符串 trim。
 */
function isEmptyUserContent(userContent: UserContent): boolean {
	if (typeof userContent === "string") return userContent.trim().length === 0;
	return !userContent.some((block) => block.type === "image" || block.text.trim().length > 0);
}

// ---------------------------------------------------------------------------- 设置组合：会话侧与两个持有者的一次现读
//
// 原 `settings.ts`（ADR-0040）：114 行、四个纯函数、调用方只有本文件里的两拨——`Agent` 各方法里的
// 现算与装配的 `assemble`。它不出包门面（不被任何子包 import、不隐藏实现），只是编排层自己要用的
// 取值逻辑，所以按 0039 的先例就地住进唯一调用方。
//
// 组合是**派生值**，与模型选择的解析同构（ADR-0013）：会话快照只存指针与选择（ADR-0018），激活
// 工具集、有效审批与完整模型行都在这里、从调用方现读的输入上现算——模式改了内容，指向它的会话
// 跟着变；模型行的一把密钥修正，下一次运行就生效（ADR-0069：运行入口读一次、整轮冻结）——没有任何
// 副本需要失效。产物只活在调用栈上，从不进任何袋、从不落盘。
//
// 输入是两个窄来源：`toolDefaults` 是 ToolManager 的一次现读（`tools.json` 补默认后的视图），
// `modelView` 是模型目录的一次现查（只含行），`sessionDefaults` 是会话簇默认的一次现读（ADR-0044）。
// 四个函数仍是纯函数——不读任何
// 文件、不持有任何东西，所以它们留在编排层不改变分层，也不改变可测性（smoke-settings 直接调）。

/** 审批表闸住的工具：表里每个带 true 值的名字。 */
export function approvalToolsOf(approval: Record<string, boolean>): string[] {
	return Object.keys(approval).filter((name) => approval[name]);
}

/**
 * 全局默认工具集，收窄到本构建认识的工具。
 *
 * 默认的每个消费方共享的唯一答案——模式指针的解析、装配——因为「默认」有三种拼法会让重置写入
 * 一套集合而解析按另一套进行。
 */
export function defaultToolNames(defaultTools: readonly string[] | undefined, known: readonly string[]): string[] {
	const configured = defaultTools === undefined ? known : defaultTools;
	return narrowToKnown(configured, known);
}

/**
 * 引用所指名的行：调用方要求的，其次内置默认，再其次第一行。
 *
 * 调用方传入的是 *ref* 而不是名字——修复脚本写下的 `global.model`，和 session 记录的模型
 * 选择——两者都拼成 `<name>/<model-id>`。名字才是标识行的东西，所以两种拼写都在这里解析，而不是
 * 在每个调用方各自解析；之前 ref 直接匹配不到任何行，session 会悄悄开在别人的行上。
 *
 * {@link DEFAULT_MODEL_NAME} 是第三级，硬编码而不是猜用户有哪家的 key：它是这个应用围绕构建的
 * 模型，所以默认值指名了一行已被删除的行、或设置文件什么都没指名时，session 仍然开在它上面。只有
 * 机器上没有那一行才落到 `rows[0]`，只有一行都没有的机器才得不到行——调用方以占位行的事实作答
 * （`rowOrPlaceholder`），因为 session 必须能构建出来，窗口才能打开到足以说出缺什么的地步。
 */
export function selectModelRow(rows: readonly ModelConfig[], ref: string | undefined): ModelConfig | undefined {
	const name = ref?.split("/")[0];
	if (name !== undefined) {
		const named = rows.find((row) => row.name === name);
		if (named) return named;
	}
	return rows.find((row) => row.name === DEFAULT_MODEL_NAME) ?? rows[0];
}

/**
 * 组合一个 session 的设置：快照的选择与各持有者的一次现读，现算成一份有效视图。
 *
 * 这是「这个会话此刻处于什么配置」的唯一答案，每次读取都现算一次——一次运行、一次请求、一次快照、
 * 一次审批读取各算各的，产物用完即丢（ADR-0013）。输入由调用方现取：`sessionRecord` 是盘上快照
 * （`SessionManager.recordOf` 的一次现读），`entries` 是它的链（只供模型选择的弱回落），
 * `toolDefaults` 是 ToolManager 的一次现读，`modelView` 是模型目录的一次现查（只含行——默认 ref 归
 * 会话簇，ADR-0044），`sessionDefaults` 是会话簇的一次现读（新会话默认：模型 ref、档位、模式指针），
 * `known` 是本构建认识的工具名。纯函数：它不读任何文件、不持有任何东西——袋上没有这些值了
 * （ADR-0113），所以它认的是「record + 链」，不是袋。
 *
 * 模型的回落链：会话记录的选择——模型以分支最后一条 assistant 消息作弱回落（`recordedSelectionOf`）
 * ——其次会话簇默认指名的（ADR-0044），再其次内置默认行，最后第一行。档位是记录的那个，没有记录
 * 则跟随会话簇默认；没有行应答的选择丢掉档位——它所属的请求即将被传输层拒绝而非发送。
 */
export function resolveSettings(
	sessionRecord: SessionRecord,
	entries: readonly SessionEntry[],
	toolDefaults: ToolDefaults,
	modelView: ModelView,
	sessionDefaultSetting: SessionDefaultSetting,
	known: readonly string[],
): Settings {
	// —— 工具集与审批基线：模式指针指向 `modes` 表的一个预设，缺席/悬空即内置「默认」 ——
	// 会话自己的指针缺席即跟随会话簇默认指针（ADR-0044）；指针悬空——模式被改名或删除——读作
	// 内置「默认」，但指针本身保留在来源上：模式再出生时，重新挂上。这是指针语义的一部分，不是
	// 一次清理。
	const globalTools = defaultToolNames(toolDefaults.tools, known);
	const modes = toolDefaults.modes ?? [];
	let tools = globalTools;
	let baseline: Record<string, boolean> = toolDefaults.approval;
	let mode: string | undefined;
	const pointer = sessionRecord.mode ?? sessionDefaultSetting.mode;
	if (pointer !== undefined && pointer !== DEFAULT_MODE_NAME) {
		const preset = modes.find((candidate) => candidate.name === pointer);
		if (preset !== undefined) {
			mode = preset.name;
			tools = narrowToKnown(preset.tools, known);
			// 具名模式的审批表就是一个选择，整体作为基线携带。
			baseline = { ...preset.approval };
		}
	}
	const approval = { ...baseline };

	// —— 模型：记录的选择 → 会话簇默认 → 内置默认行 → 第一行 ——
	const recorded = recordedSelectionOf(sessionRecord, entries);
	const recordedRef =
		recorded.model === undefined ? undefined : `${recorded.model.name}/${recorded.model.modelId}`;
	const ref = recordedRef ?? sessionDefaultSetting.model;
	const row = selectModelRow(modelView.rows, ref);
	const modelChoice: ModelChoice = row === undefined ? {} : { name: row.name };
	// 一台没有任何行的机器仍然给出格式完好的视图：占位行的事实，由传输层拒绝发送。这里不抛任何异常。
	const thinkingLevel = recorded.thinkingLevel ?? sessionDefaultSetting.thinkingLevel;
	return {
		tools,
		approval,
		...(mode === undefined ? {} : { mode }),
		model: {
			config: rowOrPlaceholder(modelChoice, modelView.rows),
			...(thinkingLevel === undefined ? {} : { thinkingLevel }),
		},
	};
}

// ---------------------------------------------------------------------------- 快照：一个会话此刻的状态，两半共用的唯一构造者
//
// 原 snapshot.ts，2026-11-22 并入本文件：九十来行、四个纯函数、两个调用方、不出门面——不够一个
// 文件，也不够一条 ADR（三条门槛逐条不过，账记在 docs/notes.md 第九节；0039 / 0040 的同一笔）。
// 两个读者都在本文件里，正是这两个：`Agent.projectionOf`（活半：run 的模型、partial、两条队列、
// 重试与悬空审批）与下面装配节的 `readSessionSnapshot`（冷半：没有 `Agent`，循环本该回答的五个字段
// 以空闲值给出）。同一份构造，所以窗口收到的一帧与一次 REST 冷读不可能各执一词。
//
// 纯函数，这正是意义所在：不构建 `Agent`、不读文件系统、不触碰任何循环。活的 session 从自己循环
// 正在做的事回答，而本进程*没有*在跑的 session 仅凭 session 文件回答。形状半（`UsageTotals` /
// `PendingApproval` / `SessionSnapshot` / `SnapshotInput`）住根 types.ts 的编排节（ADR-0033 类型
// 归拢），本节只有运行期值。
//
// **账本以行交付，不以消息交付**（ADR-0113）：链就在袋上，快照直接交它的一页行（截页按行），投影
// 交给客户端一次 `sessionViewOf(entries, usage)`。本节只为 `usage` 读一次账本投影
// （ADR-0106：`SessionManager.viewOf`——它的投影折好了用量汇总，ADR-0098），再补上
// `contextTokens` / `contextWindow`。分支图不在这里：它要整份文件，由 `Agent.getBranchGraph` 在
// 分支页打开时才取（ADR-0112、ADR-0113）。
//
// `addUsage` / `EMPTY_USAGE` 出包门面：窗口客户端在 `turn_end` 上按同一个加法增量折 usage（经 case
// 的 protocol 网关），它的数与服务端的总额对得上，正因为这是同一个函数。

export const EMPTY_USAGE: UsageTotals = {
	...EMPTY_USAGE_SUMMARY,
	contextTokens: 0,
	contextWindow: 0,
};

/** 把一条 assistant 消息的 usage 并进会话总计：汇总半沿用 `addUsageSummary`，再补上下文两个值。 */
export function addUsage(usageTotals: UsageTotals, usage: Usage, contextWindow: number): UsageTotals {
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	return {
		...addUsageSummary(usageTotals, usage),
		contextTokens: promptTokens + usage.output,
		contextWindow,
	};
}

/**
 * 一个 session 的状态，从它的会话记录和递进来的值读出。
 *
 * 纯函数，这正是意义所在：它不构建 `Agent`、不读文件系统、不触碰任何循环。活的 session 从自己循环
 * 正在做的事回答，而本进程*没有*在跑的 session 仅凭 session 文件回答——读一份会话记录不像跑
 * 一份那么贵，而且读取不会在 hub 里留下痕迹。
 *
 * 冷读者无法知道的四个字段——`phase`、`queued`、`retryAttempt`、
 * `pendingApprovals`——是输入而不是发现，这正是两种回答可比的原因：它们恰好只在这四处不同。
 */
export function sessionSnapshot(snapshotInput: SnapshotInput): SessionSnapshot {
	const sessionManager = snapshotInput.sessionManager;
	const session = snapshotInput.session;
	// 账本在这一刻的投影（ADR-0106）：用量从它读。链本身不再经它：快照以**行**交付（ADR-0113），
	// 行就在袋上，投影归客户端。
	const view = sessionManager.viewOf(session);
	// 链尾截页（打开会话的 baseline 半）：`entries` 只保留链上最后 N **行**，`history` 说明游标。
	// 分页单位是行而不是消息（ADR-0113）：状态行也占名额，所以同样 N 行能看到的对话比从前少——这是
	// 「快照交行」的既定代价。没截断即没有更早的东西可翻，`hasMore` 为假；`oldestEntryId` 就是页首
	// 那一行自己的 id，空页回答 null（全量交付不截页，字段缺席）。
	const tailLimit = snapshotInput.historyTailLimit;
	let entryList = session.entries;
	let history: SessionSnapshot["history"];
	if (tailLimit !== undefined) {
		const truncated = entryList.length > tailLimit;
		if (truncated) entryList = entryList.slice(-tailLimit);
		history = {
			hasMore: truncated,
			oldestEntryId: entryList[0]?.id ?? null,
		};
	}
	return {
		id: session.sessionId,
		cwd: snapshotInput.cwd,
		title: sessionManager.getTitle(session),
		model: snapshotInput.model.name,
		thinkingLevel: snapshotInput.model.thinkingLevel ?? "off",
		...(snapshotInput.mode === undefined ? {} : { mode: snapshotInput.mode }),
		entries: entryList,
		...(history === undefined ? {} : { history }),
		...(snapshotInput.partial === undefined ? {} : { partial: snapshotInput.partial }),
		phase: snapshotInput.phase,
		queued: snapshotInput.queued,
		retryAttempt: snapshotInput.retryAttempt,
		usage: sessionUsage(view, snapshotInput.model.contextWindow),
		pendingApprovals: snapshotInput.pendingApprovals,
	};
}

/**
 * 整个会话记录的用量合计，按文件顺序。
 *
 * 汇总半（`uncachedInput` / `cacheRead` / `output` / `totalTokens` / `cacheHitRate`）由 session 包的
 * 投影从整份账本折好（视图的 `usage`：assistant 消息、压缩的摘要调用与无归属的 usage 行三处来源，
 * ADR-0106），这里只补上下文两个值。这是对「总数意味着什么」的决定：在叶子早已离开的那趟树上烧掉的
 * token 同样是花掉的，压缩的摘要调用的 token 也是——记在它的行上，但没有 assistant 消息携带它。唯一
 * 保持分支相对的字段是 `contextTokens`，因为它根本不是求和：它是窗口此刻多满，这是叶子所在分支的
 * 属性，与别的无关。
 */
export function sessionUsage(sessionLedgerView: SessionLedgerView, contextWindow: number): UsageTotals {
	return { ...sessionLedgerView.usage, contextTokens: branchContextTokens(sessionLedgerView.messages), contextWindow };
}

/** 分支最后一条携带 usage 的 assistant 消息报告的 context 占用。 */
function branchContextTokens(messages: readonly Message[]): number {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role !== "assistant") continue;
		const usage = (message as { usage?: Usage }).usage;
		if (usage === undefined) continue;
		return usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
	}
	return 0;
}

// ---------------------------------------------------------------------------- 装配：会话是什么，与运行无关
//
// 装配契约的形状半（`OpenAgentOptions` / `AssembleSessionStateOptions`）自 2026-11-22 类型归拢起
// 住根 types.ts 的编排节；本节只留解析、冷读与两个装配出口的运行期值。

/**
 * 一个会话*是*什么，已解析但尚未激活：工作目录、设置、模型，以及它运行用的工具。
 *
 * 此刻没有编排层被激活，也没有追加任何 entry。让冷读（`readSessionSnapshot`）与活跃装配用相同的
 * 决定回答同一份 会话记录，而不是用一个可能各执一词的第二实现——这正是这两个出口共用
 * {@link assemble} 的原因。
 */
interface Assembled {
	/** 工作目录，绝对路径。 */
	cwd: string;
	/** 模型簇的持有者：装配的模型半从它现读目录与默认 ref。 */
	modelManager: ModelManager;
	/** 两半组合出的有效视图：活跃工具集、有效审批、模式座位与完整模型行（ADR-0019）。 */
	resolved: Settings;
	/** 本构建认识的工具：每进程一张表，这里只为读它的名字。 */
	toolManager: ToolManager;
	/** 会话服务，在这里只解析一次，让一次装配的每个消费者共享它。 */
	sessionManager: SessionManager;
}

/**
 * 解析一个会话是什么，而不激活它。
 *
 * 会话需要的一切，与运行无关的东西一样没有：不激活编排层，不往 会话记录 追加
 * entry。编排层的打开（{@link Agent.assembleSessionState} 的 seed 半）与
 * {@link readSessionSnapshot} 都经过这里，这才是要紧的性质——本进程未运行的会话，由与它本该被
 * 装配时相同的决定、相同的顺序描述。
 *
 * 服务是必填实参，不是带回落的 options：打开的服务按构造即其编排层自己的，冷读没有编排层可取，
 * 在下面解析一套新的。
 */
async function assemble(sessionManager: SessionManager, toolManager: ToolManager, modelManager: ModelManager, assembleOptions: AssembleSessionStateOptions): Promise<Assembled> {
	// cwd 变成绝对路径的唯一一处，让之后每次对该 entry `cwd` 的读取——工具的
	// run context、prompt、快照——都是同一个值。目录是 会话记录 自己的：`createSession` 种下时已
	// 解析、重放时恢复，所以这里没有覆盖——会话自己决定住在哪里，没有调用方递入第二个答案。
	const cwd = resolvePath(assembleOptions.session.cwd);
	// 两半组合出的有效视图（ADR-0019）：两个持有者的现读在这里各来一次，会话侧的选择来自
	// 盘上的 record 与它的链（ADR-0113：袋上没有那些值）。它是派生的而不是被存下的（ADR-0013），
	// 因为会话之后每次读取都得从同一对 record + 链回答同一个问题。没有行的会话照样打开，`Agent` 用
	// 一句「该加什么」替它作答：占位行在完全无名的状态下承担事实，拒绝发送的是传输层。
	const resolved = resolveSettings(
		sessionManager.recordOf(assembleOptions.session),
		assembleOptions.session.entries,
		toolManager.toolDefaults(),
		{ rows: modelManager.getModelConfigList() },
		sessionManager.sessionDefaults(),
		toolManager.getToolNameList(),
	);
	// 表的内容是行为而不是目录，所以一张表服务所有会话。这里同样不做任何选择：活跃集与审批已经
	// 组合在 `resolved` 里，之后的每次读取都重算一次。
	return { cwd, modelManager, resolved, toolManager, sessionManager };
}

/**
 * 不激活就读取一个会话的状态。
 *
 * {@link openAgent} 的冷半：走同一个 {@link assemble}，所以工作目录、模型、思考档位、工具集与
 * 审批映射，就是这份 会话记录 上的活跃会话本该有的——而且到此为止。没有 `Agent`，没有循环，
 * 没有循环；它本该回答的字段以它们本来的空闲值给出，因为没有运行可供报告。
 *
 * 与装配一样，它什么都不追加。读 会话记录 不得成为 会话记录 里的事件，否则打开一个会话的
 * 历史就与使用它无从区分了。
 */
export async function readSessionSnapshot(openAgentOptions: OpenAgentOptions): Promise<SessionSnapshot> {
	// 冷读没有编排层可取服务，回落的持有者在这里原地构造。新造的持有者行为完全一致：
	// 各持有者什么都不持有（ADR-0006 §2），所以调用方自己的端口改变的只是读*哪*份
	// 存储——hub 递入自己那份正是为此。端口是各持有者唯一的接缝（分层重构 spec §5.2）。
	const sessionManager = new SessionManager({
		agentRepository: openAgentOptions.agentRepository,
	});
	const toolManager = openAgentOptions.toolManager ?? createToolManager({ agentRepository: openAgentOptions.agentRepository });
	const modelManager = new ModelManager({ agentRepository: openAgentOptions.agentRepository });
	const { cwd, resolved } = await assemble(sessionManager, toolManager, modelManager, openAgentOptions);
	// 审批不属于冷读（ADR-0070：审批只属于活进程）；「继续」也不在服务端现算了（ADR-0113）——它由
	// 客户端从消息尾部用同一个 `resumableOf` 现算。
	return sessionSnapshot({
		sessionManager,
		session: openAgentOptions.session,
		cwd,
		// 快照只从模型上读名字、档位与窗口；请求对象在这里与在一次请求里一样是即抛的。用本次装配
		// 组合出的行现建，所以一次冷读只花文件一次。
		model: createModel(resolved.model.config, resolved.model.thinkingLevel),
		// 与活跃会话运行的是同一套组合（`resolveSettings`）：冷读与活跃快照在这里必须一致，否则
		// 会话一从打开变成仅读取，座位就会翻面。
		mode: resolved.mode,
		phase: "idle",
		queued: [],
		retryAttempt: 0,
		pendingApprovals: [],
	});
}

// ---------------------------------------------------------------------------- 编排层的两个出口：造它，与打开一个会话
//
// 原 session-factory.ts，2026-11-22 并入本文件（ADR-0039 的先例：一条没有策略的组合线住它的唯一
// 调用方里，不单占一个文件）。理由具体到这份：它需要的每一样东西——`Agent` 与四只 Manager、端口
// 类型、两个装配 options——本文件本来就在手里，而它拨的那扇私有装配门也住上面。于是「装配一个
// 会话」「冷读一个会话」「造一个编排层」排成了同一节的上下三段，三者本来就共用 `assemble`。

/**
 * 构建编排层：一个对象配它自己的几只 Manager 与设置簇持有者。
 *
 * 跑一个进程所有会话的宿主调用它一次；想要一个不与任何人共享的会话的调用方——smoke、测试——
 * 每个会话调用一次，并把该会话打开到它上面。无论哪条路，会话设置的两半都是同样的两半，所以宿主
 * 跑的与 smoke 驱动的不可能漂移开。
 *
 * 工具审批是引擎的显式一步（`ToolManager.toolCallIdsAwaitingApproval`，ADR-0087），不经过任何扩展点。
 */
export function createSessionAgent(createSessionAgentOptions: CreateSessionAgentOptions): Agent {
	// 只解析一次并交给编排层，它是读取一次运行可执行集合的唯一表，也是命令收窄的唯一表：在这里做
	// 第二次解析，会让调用方自己的工具到达其中一者而到不了另一者。
	const toolManager = createSessionAgentOptions.toolManager ?? createToolManager({ agentRepository: createSessionAgentOptions.agentRepository });
	const agent = new Agent({
		// 账本服务与各设置簇持有者（spec §8）：各持同一个端口（ADR-0036 的一只对象），消费方各取自己
		// 用到的那几行。它们什么都不持有，每次读取都是对端口背后存储的一次新读。
		sessionManager: new SessionManager({ agentRepository: createSessionAgentOptions.agentRepository }),
		// 上下文阶梯的服务（ADR-0037）：同一个模型端口、同一份装配纪律，只认「这一次请求装什么」；摘要
		// 经它构造时收进的模型端口（与 SessionManager 的两端口构造纪律同形）。
		contextManager: new ContextManager({ agentRepository: createSessionAgentOptions.agentRepository, modelPort: createSessionAgentOptions.modelPort }),
		modelManager: new ModelManager({ agentRepository: createSessionAgentOptions.agentRepository }),
		toolManager,
		// 模型端口的唯一正路（票 01）：必填、无缺省推导——domain 造不出实现，缺省推导
		// （`?? anthropicMessages`，ADR-0052 明文挂账的 wart）随端口统一整体消亡；组合根构造实现注入
		// （与存储端口同一性质），smoke 递假端口。谁想发就注入。
		modelPort: createSessionAgentOptions.modelPort,
		// 压缩与填充的算法半是 context 包的服务（ADR-0037，2026-11-21 曾并入 session、ADR-0031）：
		// 编排层持有一个无属性实例，每步的记录经同一个端口写 entry。
		// prompt 装配在 prepareContext 里就地串起 systemprompt + instructions 两个子包（ADR-0038；
		// 中间文件随 ADR-0039 退场）；项目指示不再是 system prompt 的一段，它随窗口交给循环、由
		// prepareRequest 前置成请求的第一条 user 消息（ADR-0096）。审批映射仍由编排层在调用前做
		// （settings 知识归 agent 根）。编排层自己持有端口（§4.3、ADR-0031），归档经写边界、项目
		// 指示在进入循环之前经 `InstructionsManager` 现收。
		agentRepository: createSessionAgentOptions.agentRepository,
	});
	// 构造之后没有「再装默认值」的第二步：审批是引擎自己的显式一步（`ToolManager.toolCallIdsAwaitingApproval`，ADR-0087），
	// 不住在注册表里。
	return agent;
}

/**
 * 打开一个会话，交回一个属于它自己的编排层。
 *
 * 调用方不与其他任何东西共享编排层时想要的组合方式：驱动脚本化传输层的 smoke，或手工打开一个
 * 目录的测试。跑很多会话的进程改为只构建一次编排层，并把每份会话记录打开到它上面——见 hub
 * ——保持诚实正是这个东西存在的理由：打开会话与恢复会话是同一个动作，无论走两条路中的哪一条。
 *
 * options 有意是一组必填端口加测试接缝：ports 直通工厂，会话记录与模型 options 交给
 * `assembleSessionState`，这里不构建任何编排层不留住的 Manager。
 */
export async function openAgent(openAgentOptions: OpenAgentOptions): Promise<Agent> {
	const agent = createSessionAgent({
		agentRepository: openAgentOptions.agentRepository,
		...(openAgentOptions.toolManager === undefined ? {} : { toolManager: openAgentOptions.toolManager }),
		modelPort: openAgentOptions.modelPort,
	});
	// 状态在这里进入编排层的表，走的是 hub 用的同一扇门——它如今是类私有的
	// （`assembleSessionState`）：调用方拼得出的动词是 `createAndPrompt` 与删除动词
	// （hold / release 已随计数上移 hub，不再是 core 的动词），而 TypeScript 没法说「core 内部」，所以这条唯一获批的组合之路像 smoke 够
	// 其他私有半一样够到这扇门。这个断言就是接缝，本文件是它在生产侧唯一的读者。
	const door = agent as unknown as { assembleSessionState(assembleOptions: AssembleSessionStateOptions): Promise<unknown> };
	await door.assembleSessionState(openAgentOptions);
	return agent;
}
