import { resolve as resolvePath } from "node:path";
// 重试分类/退避泵、ContextOverflow 判别与工具参数校验是编排层骑在机械上的三件工具：定义随票 02
// 的搬家从 model 子包收拢到 agent 根（消费者只有编排层，R2 不辖 agent 根文件）；传输机械本体已搬
// packages/infra/src/llm/。
import { isContextOverflow } from "./overflow.ts";
import { type RetryCallbacks, retryAssistantCall } from "./retry.ts";
import { validateToolArguments } from "./validation.ts";
// 编排的类型之家（2026-11-22 类型归拢）：本文件的导出类型——AgentConfig、运行契约、工具链、
// 悬空调用、两个装配 options——连同事件面、快照、live 半、设置组合一起住根 types.ts 的编排节；
// 这里集中取用。单主子包的类型（hooks 契约、会话行、重试策略）从各自的包导入（ADR-0043）。
// 词汇半（事件流与工厂、消息构造器、Model 纯记录与档位表）住根共享内核（model-wire.ts，R2
// 清单收它）；行与目录的管理词汇（行 helpers、占位行）住 model 子包（ADR-0054）；端口契约与窄选项
// 族住根 model-port.ts。发请求的机械与实现住 packages/infra/src/llm/（ADR-0053）。
import {
	createAssistantMessageEventStream,
	createModel,
	createSystemMessage,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type ModelChoice,
	normalizeThinkingLevel,
	toToolDeclaration,
} from "./model-wire.ts";
import { DEFAULT_MODEL_NAME, rowFor, rowOrPlaceholder } from "./model/index.ts";
import { type ModelPort, type ModelPortRequestOptions } from "./model-port.ts";
import type {
	ActiveTools,
	AgentConfig,
	AgentEvent,
	AgentRequestUpdate,
	AgentSessionEvent,
	AgentState,
	AssembleAgentStateOptions,
	AssistantMessage,
	ConfigPatch,
	CreateSessionAgentOptions,
	DanglingToolCall,
	GlobalSettings,
	JsonValue,
	Message,
	MessageDelta,
	ModelConfig,
	ModelSelection,
	ModelView,
	OpenAgentOptions,
	PendingApproval,
	PromptBehavior,
	QueuedPrompt,
	QueueMode,
	Settings,
	SettingsPatch,
	SessionHistory,
	SessionPhase,
	SessionSnapshot,
	SessionSubscription,
	GlobalSubscription,
	HookEvent,
	HookResult,
	Hooks,
	SessionRow,
	SubscriptionOwner,
	SnapshotInput,
	ThinkingLevel,
	Tool,
	ToolCall,
	ToolCallAnswer,
	ToolCallOutcome,
	ToolResult,
	ToolResultContent,
	ToolResultMessage,
	ToolRunContext,
	ToolChain,
	ToolUpdateCallback,
	RunInput,
	RunRecoveryOptions,
	RunStart,
	Usage,
	UsageTotals,
} from "./types.ts";
import { DEFAULT_MODE_NAME, SESSION_BASELINE_TAIL_LIMIT, describeToolCall } from "./types.ts";
import type { RetrySettings } from "./model-wire.ts";
import { ContextManager } from "./context/manager.ts";
import { estimateTextTokens } from "./context/compaction.ts";
import { UnknownSessionError, type AgentRepository } from "./agent-repository.ts";

// 接缝的注册表自 2026-11-22 住自己的子包（ADR-0041）；写边界的字节上限不值得一个文件，与 `truncate`
// 的复用一起住本文件的「写边界」一节（文件尾）。
import { createHooks } from "./hooks/index.ts";
import { truncate } from "./tool/truncate.ts";
// system prompt 的三个平级子包在这里、在编排层被串起来（ADR-0038、ADR-0039、ADR-0042）：它们互不
// import（R2），而「收项目指示与技能清单 → 各自折成段落 / 清单 → 塞进 system prompt」正好跨三个包。
// 接起来的这一行没有状态、没有策略，就是几次调用的顺序，所以它住在唯一的调用方里，不单占一个文件。
import { buildSystemPrompt } from "./systemprompt/index.ts";
import { InstructionsManager } from "./instructions/index.ts";
import { SkillManager } from "./skill/index.ts";
import { ModelManager } from "./model/index.ts";
import { createAgentState, createLive } from "./agent-state.ts";
import {
	createSession,
	recordedSelectionOf,
	SessionManager,
} from "./session/session-manager.ts";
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
	/** 这条订阅的目录（已由发起方 `resolvePath`）：首部与增量都按它过滤。 */
	cwd: string;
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
	onBaseline(snapshot: SessionSnapshot): void;
	/** 冷读取失败（含未知会话），恰好一次；活半不存在失败。此后不再有任何交付。 */
	onError(error: unknown): void;
}

/**
 * 本进程跑的每一段对话共有的编排服务。
 *
 * 这是无状态架构的编排层（ADR-0005 §1）：四个域是无状态单例，而跨域的顺序——应用输入框的选择、
 * 按 id 解析会话、写下消息、跑引擎、再报告动了什么——住在这里、别无他处，因为它不属于任何单个域。
 *
 * 一次运行的机械是这个类自己的私有方法（ADR-0016）：引擎（`run` / `runEngine`）、按请求的填充链、
 * 压缩阶梯、重试泵与两个工具调用闸门，读的接缝是 `this` 上的服务与每次运行自己的局部变量。三个
 * 运行入口各自把三件值（`agentState` / `session` / `start`，见 {@link RunInput}）递给 {@link Agent.run}。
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
	 * 会话分发所经的接缝，包括 `openAgent` 安装的默认处理器。
	 *
	 * 宿主加行为的路在组合根：`createHooks()` 交出的那只对象在构造时递进来，之后经
	 * {@link AgentConfig.hooks} 的同一份引用注册处理器——编排层自己不转发它，所以这里不公开。
	 */
	private readonly hooks: Hooks;

	private readonly toolManager: ToolManager;
	/**
	 * skill 的持有者（ADR-0042）：对外两个实例动词——`getSkillNameList`（前端弹列表要的名字）与
	 * `skillsForRun`（进循环前一次做完收集、清单段与 `/名字` 的点名展开）。没有静态动词，也不解析磁盘
	 * 文本（`SKILL.md` 的折取住 infra 的 `skill-file.ts`）。
	 *
	 * 无属性服务（ADR-0006）：构造只收端口（ADR-0036），每次调用收视图。
	 */
	private readonly skillManager: SkillManager;
	/**
	 * 项目指示的持有者（ADR-0038 的整合形态）：对外一个实例动词 `instructionsForRun`——进入循环之前
	 * 一次收集项目指示并折成 prompt 的第四段。没有静态动词，也不触盘（收集转发端口，遍历与读文件住
	 * infra）。
	 *
	 * 无属性服务（ADR-0006）：构造只收端口（ADR-0036），每次调用收视图。
	 */
	private readonly instructionsManager: InstructionsManager;
	/**
	 * 一次请求之前的上下文阶梯（ADR-0037）：触发、截短、清空、折叠与它们的记录动词都在这里。
	 *
	 * 无属性服务（ADR-0006）：构造只收端口，每次调用收视图；编排层只提供摘要回调与事件出口。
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
	 * 一个会话一只袋，它只装文件回答不了的东西：队列与在飞的运行。持久的那一半**不**在这里：需要
	 * 会话记录 的每个操作都现开它（一次运行在其开头开一次，一条命令按其长度开一次）然后丢掉，这正是
	 * 让陈旧的袋不可能存在的原因。状态经 {@link Agent.assembleAgentStateBySession} 进表——袋唯一
	 * 的出生地，只属于运行的起点（外界不创建）；由运行自己的结束路径与
	 * {@link Agent.deleteSessionBySessionId} 出表：一个写者、两个删除者，中间没有别的调用者。
	 */
	private readonly agentStateMap = new Map<string, AgentState>();

	constructor(config: AgentConfig) {
		this.sessionManager = config.sessionManager;
		this.modelManager = config.modelManager;
		this.toolManager = config.toolManager;
		this.contextManager = config.contextManager;
		this.skillManager = new SkillManager(config.agentRepository);
		this.instructionsManager = new InstructionsManager(config.agentRepository);
		this.hooks = config.hooks;
		this.modelPort = config.modelPort;
		this.agentRepository = config.agentRepository;
		// 这里不构建任何 per-session 的东西：状态由 `open` 在这些服务之上装配，id 在每个方法的开头
		// 对着下面的表现取。这里也不构建任何运行期对象：一次运行持有的一切都是它自己的局部变量。
	}

	// ---------------------------------------------------------------------------- 投影与发布

	/**
	 * global 与 session 两半组合出的有效视图（`resolveSettings`，ADR-0019）。
	 *
	 * 输入在这里现取——设置门的一次新读、目录的一次现查、表上现读的工具名——产物是一次调用的值，
	 * 调用方用完即丢：审批、工具集、座位与模型行都从这一份作答，谁都不许绕开它单独去读设置。
	 */
	private resolvedSettings(session: Session): Settings {
		return resolveSettings(
			session,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
	}

	/**
	 * 当前生效的审批表：两半组合出的那份映射。
	 *
	 * 闸门、快照、prompt 三者共同的唯一读取点——三者回答同一个问题，所以谁都不许绕开它单独去读设置。
	 */
	private approvalsOf(session: Session): Record<string, boolean> {
		return this.resolvedSettings(session).approval;
	}

	/**
	 * 这个 session 没有任何其他消息会与之重复的时间戳。
	 *
	 * `Date.now()` 不够：同一毫秒内排队的两条消息会无法区分，其中一条的 echo 会被误认成另一条。从
	 * 账本推导而不是持有计数器，所以重启——会忘掉所有计数器——也仍然发不出已有消息占用的戳：文件里
	 * 最新的消息时间戳就是下限（袋的 `lastStamp`，ADR-0035）。
	 */
	private nextStamp(session: Session): number {
		return Math.max(Date.now(), session.lastStamp + 1);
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
	private projectionOf(agentState: AgentState, session: Session, options?: { historyTailLimit?: number }): SessionSnapshot {
		const live = agentState.live;
		// 两半组合出的有效视图，本次投影用完即丢。与冷读、请求构建共用同一个组合（`resolveSettings`），
		// 所以窗口帧、REST 读取与下一条请求不可能各执一词。
		const resolved = this.resolvedSettings(session);
		// 一条等待中的审批*就是*账本里悬空的调用（ADR-0005 §5），所以它从消息现算；运行在飞时不读，
		// 那是一个正在落地的结果，不是等人的问题。
		const pendingApprovals = live.activeRun === undefined ? danglingApprovalsOf(session.messages) : [];
		return sessionSnapshot({
			sessionManager: this.sessionManager,
			session,
			cwd: session.settings.cwd,
			// run 自己的模型就是请求发出时用的那个，计量测的是答案真正针对的窗口。空闲的 session 没有
			// run 可问，所以在这里从组合出的行现建——和所有其他读者用的组合相同（ADR-0013），这也是
			// 没有一份会过期的种子副本的原因。
			model: live.model ?? createModel(resolved.model.config, resolved.model.thinkingLevel),
			// 座位就是快照的字段：记录的指针解析成功时是那个名字，缺席或悬空读作默认（ADR-0018）。
			mode: resolved.mode,
			...(live.partial === undefined ? {} : { partial: live.partial }),
			...(options?.historyTailLimit === undefined ? {} : { historyTailLimit: options.historyTailLimit }),
			phase: phaseOf(live.activeRun !== undefined, live.retrying, pendingApprovals.length),
			queued: live.followUpQueue.previews(),
			retryAttempt: live.retryAttempt,
			pendingApprovals,
		});
	}

	/**
	 * 把一个事件 fanout 出去。session 发布事件的唯一地点。
	 *
	 * 分发表曾在这只袋上，后来搬到宿主的订阅表、再随 hub 退场回到编排层自己身上（ADR-0013 的
	 * sink 条款、ADR-0047）：签名仍是 `(agentState, event)`——fanout 族读的是这只袋，分发就在
	 * 同一拍上完成：先把事件折成行增量扇给全局通道，再交给这条会话的订阅者。命令与运行的事件从
	 * 同一条路按序流出。
	 */
	private emitEvent(agentState: AgentState, event: AgentSessionEvent): void {
		const sessionId = agentState.sessionId;
		this.onRowEvent(sessionId, event);
		const records = this.sessionSubscriberMap.get(sessionId);
		if (records === undefined) return;
		for (const record of [...records.values()]) {
			// 分支移动改变整条会话记录，所以每条订阅用一帧新的 baseline 来回应它：先发事件、再发
			// baseline（与今天传输面的顺序一致）。已经欠着一份 baseline 时只把事件排进缓冲，不再要
			// 第二份——同一条流上不得出现两份未交付的 baseline。
			const owedBaseline = record.awaitingBaseline;
			this.deliverToSessionRecord(record, { kind: "event", event });
			if (event.type === "branch_changed" && !owedBaseline && !record.cancelled && record.sub.baseline !== undefined) {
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
	private emitQueueUpdate(agentState: AgentState): void {
		this.emitEvent(agentState, { type: "queue_update", queued: agentState.live.followUpQueue.previews() });
	}

	/**
	 * 追加一条消息条目并宣布它。
	 *
	 * 消息条目的两个写入方都经过这里——prompt 的乐观 user 写入，以及 run 自己的事件 sink 接引擎交回
	 * 的一切——所以跟随 `entry_appended` 的 listener 看到的是完整的对话，而不只是引擎那一半。
	 * 它也是写入边界：账本保留的 tool result 版本在这里一次性决定。
	 */
	private appendMessageEntry(agentState: AgentState, session: Session, message: Message): void {
		// 在已有后继的消息处追加是一条*新的*备选分支，而不是它末尾的延续——回退再问一次就是这样。树
		// 在那里多了一个分支点，所以要告诉窗口叶子在哪，和移动分支的做法一样：它们的分支点来自快照，
		// 而这次追加改变了它们。
		// 分支裁决随追加收据（ADR-0035）：infra 在落账前按当前叶子已有的孩子数（leaf 记录也算）
		// 回答 `branched`——原始子节点数，所以代价是多发一帧没有额外分支点的完整快照，无害。
		const receipt = this.sessionManager.appendMessage(session, this.finalizeToolResult(session, message));
		if (receipt.branched) this.emitEvent(agentState, { type: "branch_changed", leafId: receipt.id });
		this.emitEvent(agentState, {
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
	 * （`live.suspended`）。放弃清扫是这个例外的例外——`Agent.denyAllApprovals` 调用这里，因为不会有
	 * 恢复 run 来取它们。
	 */
	private dropQueued(agentState: AgentState): boolean {
		const dropped = agentState.live.steeringQueue.size > 0 || agentState.live.followUpQueue.size > 0;
		agentState.live.steeringQueue.clear();
		agentState.live.followUpQueue.clear();
		return dropped;
	}

	/** 告诉订阅者现在这个 session 长什么样，从调用方持有的袋读出。 */
	private publishState(agentState: AgentState, session: Session): void {
		const snapshot = this.projectionOf(agentState, session);
		const sessionId = agentState.sessionId;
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
	subscribe(owner: SubscriptionOwner, sessionId: string, sub: SessionSubscription): void {
		const records = this.sessionSubscriberMap.get(sessionId);
		const existing = records?.get(owner);
		if (existing !== undefined) {
			// 幂等：不新增记录、不新增事件流。已经欠着一份 baseline 时不再要第二份；否则用已注册的
			// 那条记录重发——同一个连接的两个 `open` 回调等价，不替换监听者。
			if (existing.awaitingBaseline || existing.sub.baseline === undefined) return;
			this.startBaseline(sessionId, existing);
			return;
		}

		const record: SessionSubscriptionRecord = {
			sub,
			awaitingBaseline: false,
			pending: [],
			cancelled: false,
		};
		const target = records ?? new Map<SubscriptionOwner, SessionSubscriptionRecord>();
		if (records === undefined) this.sessionSubscriberMap.set(sessionId, target);
		target.set(owner, record);
		if (sub.baseline !== undefined) this.startBaseline(sessionId, record);
	}

	/**
	 * 撤销一个 owner 对一个会话的订阅：标 `cancelled`、从会话 map 删除；空 map 连 sessionId 条目
	 * 一起删。
	 *
	 * 在途的冷交付由 `cancelled` 作废——`cancel` 之后迟到的 baseline 不会写进已经重开的流。
	 * 同一个会话的其他 owner 不受影响。
	 */
	unsubscribe(owner: SubscriptionOwner, sessionId: string): void {
		const records = this.sessionSubscriberMap.get(sessionId);
		const record = records?.get(owner);
		if (records === undefined || record === undefined) return;
		record.cancelled = true;
		records.delete(owner);
		if (records.size === 0) this.sessionSubscriberMap.delete(sessionId);
	}

	/**
	 * 撤销一个 owner 的全部订阅——会话侧与全局侧：断线走这一条，所以清理漏项成为不可能，而不是靠
	 * 遍历一张本地表（票 02 起全局半也收在这里）。
	 *
	 * 遍历每个会话 map，删掉该 owner 的记录并标 `cancelled`；顺手清理空 map。最后撤销全局订阅，
	 * 一并 resolve 在途的首部 promise。幂等：没有记录时每个分支都是空操作。
	 */
	unsubscribeAll(owner: SubscriptionOwner): void {
		for (const [sessionId, records] of [...this.sessionSubscriberMap]) {
			const record = records.get(owner);
			if (record === undefined) continue;
			record.cancelled = true;
			records.delete(owner);
			if (records.size === 0) this.sessionSubscriberMap.delete(sessionId);
		}
		this.unsubscribeGlobal(owner);
	}

	/**
	 * 为一条已注册的记录（重新）开始一次 baseline 交付。
	 *
	 * 欠着一份 baseline 时到达的一切先进 `pending`；交付成功时先回调 `sub.baseline`、再按序放。
	 * 失败时 `baselineFailed` 恰好一次，记录标 `cancelled` 并出表——此后不再有任何交付。
	 */
	private startBaseline(sessionId: string, record: SessionSubscriptionRecord): void {
		record.awaitingBaseline = true;
		record.pending = [];
		this.deliverBaseline(
			sessionId,
			{
				onBaseline: (snapshot) => {
					if (record.cancelled) return;
					// baseline 回调期间若又来了事件，它进 pending；先放 baseline，再按序冲刷。
					record.sub.baseline?.(snapshot);
					record.awaitingBaseline = false;
					this.flushSessionRecord(record);
				},
				onError: (error) => {
					if (record.cancelled) return;
					record.cancelled = true;
					record.awaitingBaseline = false;
					this.removeSessionRecord(sessionId, record);
					record.sub.baselineFailed?.(error);
				},
			},
			() => record.cancelled,
		);
	}

	/** 一条记录的统一投递：已撤销则丢，欠着 baseline 则扣住，否则直接交给对应回调。 */
	private deliverToSessionRecord(record: SessionSubscriptionRecord, delivery: PendingDelivery): void {
		if (record.cancelled) return;
		if (record.awaitingBaseline) {
			record.pending.push(delivery);
			return;
		}
		this.deliverNow(record, delivery);
	}

	/** 按序放掉 baseline 之前扣住的交付；撤销发生在中途时剩下的直接丢弃。 */
	private flushSessionRecord(record: SessionSubscriptionRecord): void {
		const pending = record.pending;
		record.pending = [];
		for (const delivery of pending) {
			if (record.cancelled) return;
			this.deliverNow(record, delivery);
		}
	}

	private deliverNow(record: SessionSubscriptionRecord, delivery: PendingDelivery): void {
		switch (delivery.kind) {
			case "event":
				record.sub.event?.(delivery.event);
				return;
			case "state":
				record.sub.state?.(delivery.snapshot);
				return;
			case "failure":
				record.sub.failure?.(delivery.message);
				return;
		}
	}

	/** 按记录身份把它移出表（失败出表用；记录本身不持有 owner）。 */
	private removeSessionRecord(sessionId: string, record: SessionSubscriptionRecord): void {
		const records = this.sessionSubscriberMap.get(sessionId);
		if (records === undefined) return;
		for (const [owner, candidate] of records) {
			if (candidate !== record) continue;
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
	private deliverBaseline(sessionId: string, sink: SubscriptionSink, cancelled?: () => boolean): void {
		let delivered = false;

		if (this.hasLiveHalf(sessionId)) {
			// 活半：判定与快照之间没有 await，交回的是袋里的在飞状态（包括正在写出的 partial），
			// 不是盘上上一次落定的状态。baseline 按链尾截页——打开长会话不必要地传输整份历史，
			// `history` 字段带着往前翻页的游标。
			delivered = true;
			sink.onBaseline(this.snapshot(sessionId, { historyTailLimit: SESSION_BASELINE_TAIL_LIMIT }));
			return;
		}

		// 冷半：读盘归这里。失败与成功共享同一组守门标志，恰好一次由构造成立。
		void this.snapshotOf(sessionId, { historyTailLimit: SESSION_BASELINE_TAIL_LIMIT }).then(
			(snapshot) => {
				if (delivered || cancelled?.()) return;
				delivered = true;
				sink.onBaseline(snapshot);
			},
			(error) => {
				if (delivered || cancelled?.()) return;
				delivered = true;
				sink.onError(error);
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
	subscribeGlobal(owner: SubscriptionOwner, sub: GlobalSubscription): Promise<void> {
		// 重登记：先作废旧记录，再按新 sub 注册。
		const previous = this.globalSubscriberMap.get(owner);
		if (previous !== undefined) {
			previous.cancelled = true;
			previous.pending = [];
			this.globalSubscriberMap.delete(owner);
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
		const record: GlobalSubscriptionRecord = {
			sub,
			cwd: sub.cwd,
			sessionIds: new Set(),
			awaitingBaseline: false,
			pending: [],
			cancelled: false,
			finish: settle,
		};
		this.globalSubscriberMap.set(owner, record);

		record.awaitingBaseline = true;
		void this.getSessionRowList(record.cwd).then(
			(rows) => {
				if (record.cancelled) return;
				for (const row of rows) record.sessionIds.add(row.id);
				// 首部回调期间若又来了行变化，它进 pending；先放首部，再按序冲刷。
				record.sub.baseline(rows);
				record.awaitingBaseline = false;
				this.flushGlobalRecord(record);
				settle();
			},
			(error: unknown) => {
				if (record.cancelled) return;
				record.cancelled = true;
				record.pending = [];
				this.removeGlobalRecord(owner, record);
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
	unsubscribeGlobal(owner: SubscriptionOwner): void {
		const record = this.globalSubscriberMap.get(owner);
		if (record === undefined) return;
		record.cancelled = true;
		record.pending = [];
		this.globalSubscriberMap.delete(owner);
		record.finish();
	}

	/** 一条全局记录的统一投递：已撤销则丢，欠着首部则扣住，否则直接交给对应回调。 */
	private deliverToGlobal(record: GlobalSubscriptionRecord, pending: PendingRow): void {
		if (record.cancelled) return;
		if (record.awaitingBaseline) {
			record.pending.push(pending);
			return;
		}
		this.deliverRowNow(record, pending);
	}

	/** 按序放掉首部之前扣住的行变化；撤销发生在中途时剩下的直接丢弃。 */
	private flushGlobalRecord(record: GlobalSubscriptionRecord): void {
		const pending = record.pending;
		record.pending = [];
		for (const delivery of pending) {
			if (record.cancelled) return;
			this.deliverRowNow(record, delivery);
		}
	}

	private deliverRowNow(record: GlobalSubscriptionRecord, pending: PendingRow): void {
		switch (pending.kind) {
			case "row": {
				const row = pending.row;
				// 完整行自带 `cwd`：它到得比增量早，也正是名单增长的地方。增量只带变化的字段，
				// 所以它是否属于这条订阅由名单回答。
				if (row.cwd !== undefined) {
					if (row.cwd !== record.cwd) {
						record.sessionIds.delete(row.id);
						return;
					}
					record.sessionIds.add(row.id);
				} else if (!record.sessionIds.has(row.id)) {
					return;
				}
				record.sub.rows?.(row);
				return;
			}
			case "gone":
				// 只有属于这条订阅的会话才道别：名单外的 id 从未进入这条流（首部之外、别的目录），
				// 它的删除也不该在这里露面。`delete` 的返回值就是「它在不在名单里」。
				if (!record.sessionIds.delete(pending.sessionId)) return;
				record.sub.gone?.(pending.sessionId);
				return;
		}
	}

	/** 扫盘失败：按记录身份把它移出表（记录本身不持有 owner）。 */
	private removeGlobalRecord(owner: SubscriptionOwner, record: GlobalSubscriptionRecord): void {
		if (this.globalSubscriberMap.get(owner) === record) this.globalSubscriberMap.delete(owner);
	}

	/**
	 * 一次运行死于其上、却连"死亡报告"都没能写下来的那句失败：直接推到会话的流上，不落盘。
	 *
	 * 这是本类的最后一条路，不是常规出口。常规出口是 {@link handleRunFailure}——它把死因写成一条
	 * assistant 消息、经 `emit` 落盘并扇出；而它能被走到这里，正是因为那次 `emit` 失败了。到这一步，
	 * 所有"先写盘、再分发"的路都不通，唯一还通的是不落盘的一帧。
	 *
	 * 由此它是私有的：谁在外面知道"这次运行没能收场"，谁也只是知道了一件 `emit` 已经该知道的事；
	 * 那句话该不该说、怎么说，不归调用方。没有订阅者就是无声——出生之前、或窗口早已离开，都不是错误。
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
	 * modifyTime、pendingApproval 标记），活半为每个活会话从袋里现叠——这正是让一行
	 * 能说"运行中"的原因，这个事实只存在于流内，磁盘上没有。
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
	private publishRow(row: SessionRow): void {
		for (const record of [...this.globalSubscriberMap.values()]) {
			this.deliverToGlobal(record, { kind: "row", row });
		}
	}

	/**
	 * 给一个冷行叠上活字段：活半在场的会话从袋里现读，不在的冷行自己就是答案。
	 *
	 * 行与 baseline 共用同一个活冷分岔（`hasLiveHalf`），两条路经过同一处判定，不可能漂移。
	 */
	private withLiveFields(sessionRow: SessionRow): SessionRow {
		if (!this.hasLiveHalf(sessionRow.id)) return sessionRow;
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
	private onRowEvent(sessionId: string, event: AgentSessionEvent): void {
		if (event.type === "branch_changed") {
			this.publishRow({ id: sessionId, title: this.titleOf(sessionId) });
			return;
		}
		if (event.type !== "entry_appended" || event.kind !== "message") return;
		this.publishRow({
			id: sessionId,
			...(event.at === undefined ? {} : { modifyTime: event.at }),
			// title 只在*用户*消息落到分支上时移动，因为那是唯一读 title 的消息——assistant 的回复不能给对话改名。
			...(event.role === "user" && event.title !== undefined ? { title: event.title } : {}),
		});
	}

	/**
	 * 账本保留的 tool result 版本，在写入边界一次性决定——时机是**工具执行完、`after_tool` 定稿
	 * 之后、写进账本之前**。
	 *
	 * 这是入口处没有任何东西限流的 result 的兜底——每个内置工具都给自己输出限流，`after_tool` 改写到
	 * 这里时已是最终版，剩下的只有忘记限流的工具。过大的 result 由 `ContextManager.spillIfOversized`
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
			cwd: session.settings.cwd,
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
	private async assembleAgentStateBySession(options: AssembleAgentStateOptions): Promise<AgentState> {
		const id = options.session.sessionId;
		const heldAgentState = this.agentStateMap.get(id);
		if (heldAgentState !== undefined) return heldAgentState;
		// seed 半（ADR-0005 §2）：live 半是空的——它的队列模式是会话簇此刻的答案，从 session manager
		// 实时读取；之后的 config 补丁原地挪动队列上的模式——会话记录 *不是*它的一部分（ADR-0013）。
		// 模型选择既不保留也不播种：每次读取都派生它（`session/model-choice.ts`），这是袋被丢掉之后唯一
		// 能幸存的形状。什么都不记录：打开后从未说话的会话不长 entry，打开在另一行或另一档的会话也不写
		// ——落笔发生在真正做出选择时（`applyModelSelection`）或第一个请求被构建时（`recordSelection`）。
		const defaults = this.sessionManager.sessionDefaults();
		const live = createLive(defaults.steeringMode, defaults.followUpMode);
		const agentState = createAgentState(id, live);
		this.insert(agentState);
		return this.agentStateMap.get(id) ?? agentState;
	}

	/** 先到先得的插入。{@link Agent.assembleAgentStateBySession} 是它唯一的调用者，这正是它的用途。 */
	private insert(agentState: AgentState): void {
		if (this.agentStateMap.has(agentState.sessionId)) return;
		this.agentStateMap.set(agentState.sessionId, agentState);
	}

	/**
	 * 一个会话的空 live 半。
	 *
	 * 队列模式按 会话记录 点名的目录定作用域，且经设置门实时读取，所以给一个会话 live 半，来自它
	 * 自己的一次小装配。它从不进表——表里的袋只由运行的装配出生（外界不创建）——只读的命令用它
	 * 应答投影与分发，用完即弃。
	 */
	private liveHalfOf(session: Session): AgentState {
		// 队列模式是会话簇此刻的答案，从 SessionManager 实时读取（设置归属重构 §6）。
		const defaults = this.sessionManager.sessionDefaults();
		return createAgentState(session.sessionId, createLive(defaults.steeringMode, defaults.followUpMode));
	}

	// ---------------------------------------------------------------------------- 会话门面
	//
	// 宿主操作会话所经的脸面：生命周期随被持有与冷的两条路在每个方法内部统一、取代
	// `agentState().session.*` 的窄状态读取，以及设置与模型目录的转发。这里的每个方法要么按 id 点名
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
		const heldAgentState = this.agentStateMap.get(id);
		return this.projectionOf(heldAgentState ?? this.liveHalfOf(session), session, options);
	}

	/**
	 * 会话历史的一页：`before`（上一页最早一条的 entry id，或 baseline `history.oldestEntryId`）
	 * 所在链上严格在它之前的原始消息，旧→新，最多 `limit` 条。
	 *
	 * 原始链读法经端口直达（`loadHistoryPage`）：切口之前的历史与被清空的 tool result 按文件里写下
	 * 的原样交付——这是历史浏览的语义，不是发请求的语义。分支由游标自己携带（它落在哪条链上，页就
	 * 沿哪条链走），不需要单独指名。未知会话 404（`UnknownSessionError`）；未知游标以
	 * `Entry <id> not found` 拒绝，传输层把它应答成 400。
	 */
	sessionHistoryPage(id: string, before: string, limit: number): SessionHistory {
		const absJsonl = this.sessionManager.getSessionFilePathById(id);
		if (absJsonl === undefined) throw new UnknownSessionError(id);
		return this.agentRepository.loadHistoryPage(absJsonl, { before, limit });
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
	 * 把一个会话的一个分支复制成源会话旁边的一个新会话，报出新 id。
	 *
	 * 先定位源，然后只读：它的文件不动，它自己的 leaf 不移，本进程正在运行的会话也从它正在写的文件
	 * 上 fork，所以没有 hold 被打扰，活跃轮次保住它原本在写的东西。两个新文件在本函数返回之前同步
	 * 写完，所以交回去的 id 在调用方拿到它时就可以打开。什么都不注册：没人持有的 fork 没有 live 半
	 * 可留，它的第一次触碰会给自己一个。
	 */
	forkFrom(sourceId: string, entryId: string | null): string {
		const absSourcePath = this.sessionManager.getSessionFilePathById(sourceId);
		if (absSourcePath === undefined) throw new Error(`Unknown session: ${sourceId}`);
		return this.sessionManager.forkFrom(absSourcePath, entryId).sessionId;
	}

	/**
	 * 让一个会话与它的第一条消息在同一个请求里原子出生，并启动这次运行（ADR-0021）。
	 *
	 * 服务端在第一条消息之前完全无状态：id、两个文件、模式指针、模型选择都在这一次调用里诞生。顺序
	 * 是承重的——`createSession` 铸 id → 对**本地袋**直接经 session manager 的 setter 落模式与选择
	 * → 装配进表 → 追加第一条消息（此刻文件出生，快照序列化带着 mode/selection）→ 引擎开跑。每一步
	 * 都在使用下一步产出之物，而落盘只发生在 append 这一步：失败发生在它之前时，盘上什么都没有。
	 *
	 * append 或写盘抛错时把刚进表的状态删掉再 rethrow——失败的出生不向外递 id，表里也不留一只指向
	 * 半个会话的袋。运行自身的失败走引擎自己的失败处理（合成错误消息），不在这里。
	 */
	async createAndPrompt(
		cwd: string,
		text: string,
		options: { behavior?: PromptBehavior; mode?: string; selection?: ModelSelection } = {},
	): Promise<string> {
		const trimmed = text.trim();
		if (trimmed.length === 0) throw new Error("`text` must be a non-empty string");

		const session = createSession(cwd, this.sessionManager.storeDir);
		// 出生请求里的选择在本类唯一的写法里落到会话记录上：模式指针直接校验落定（未知名字在这里抛出
		// ——调用方把它应答成 409），模型选择走与 `applyModelSelection` 同一条袋级规则。
		if (options.mode !== undefined) {
			const modes = this.toolManager.toolDefaults().modes ?? [];
			if (!modes.some((preset) => preset.name === options.mode)) {
				throw new Error(`Unknown mode: ${options.mode}`);
			}
			this.sessionManager.setMode(session, options.mode);
		}
		if (options.selection !== undefined) {
			const changes = this.writeModelSelection(session, options.selection);
			// 出生没有既成状态可报告：有变更也只落盘，不发事件帧——此刻还没有任何订阅者。
			void changes;
		}
		const agentState = await this.assembleAgentStateBySession({ session });
		try {
			const message: Message = {
				role: "user",
				content: [{ type: "text", text: trimmed }],
				timestamp: this.nextStamp(session),
			};
			// 会话的出生写入：这条追加让 `.json` 快照与 `.jsonl` 账本同时落盘，快照带着上面写下的
			// 选择。袋就是本地这只——此刻它还无法按 id 重放（文件在这一行之前不存在）。
			this.appendMessageEntry(agentState, session, message);
			this.publishState(agentState, session);
			await this.run({ agentState, session, start: { prompt: message } });
		} catch (error) {
			this.agentStateMap.delete(session.sessionId);
			throw error;
		}
		return agentState.sessionId;
	}

	/**
	 * 删除 id 点名的会话：它在磁盘上的文件（若有），以及本进程为它持有的状态。一个操作，因为
	 * 「有没有文件？」「有没有在跑？」都不是调用方的问题——删除自己安顿一切。
	 *
	 * 删除是否决式，不再以「有人在用」为由失败：三道守卫换成三步动作。
	 *
	 * ① 运行在飞则中止并等引擎收尾，然后**复查到稳定（有界）**。复用的 {@link Agent.abort} 自带
	 *    等待——运行把正在写的落完、被砍的调用由 denyAllApprovals 合成结果（这些写入发生在第 ②
	 *    步的 rm 之前，顺序正确）——但一次 abort 不够：收尾窗口里可能有新启动的运行起步（
	 *    {@link Agent.respondApproval} 的 grant、被接受过的 prompt），所以循环复查 `isRunning`
	 *    直到连续看到空闲。循环有界：到界仍不稳也继续往下走——否决式，删除赢。每一轮之间让出一个
	 *    宏任务轮（{@link Agent.settle} 的同一教训：恢复运行在装配与注册之间存在真实的窗口，微任务
	 *    自旋会把那条路饿死）。复用 abort 的其余附带行为都无害：deny 的合成结果本就该在 rm 之前
	 *    落账；停驻的袋不出表没有关系，第 ③ 步无条件出表。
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
		const onDisk = this.sessionManager.getSessionFilePathById(id) !== undefined;
		if (!onDisk) {
			if (this.agentStateMap.delete(id)) return;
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
		// ③ 出表。
		this.agentStateMap.delete(id);
	}

	/**
	 * 本会话 会话记录 所在的文件，还没有文件时为 `undefined`。
	 *
	 * 会话随第一条消息出生（ADR-0021），所以盘上没有文件的 id 就是本进程不知道的 id——这里的回答
	 * 只是 store 自己的查找。纯数据，不重放；fork 自己找源，从不经过这里。
	 */
	fileAbsPathOf(id: string): string | undefined {
		return this.sessionManager.getSessionFilePathById(id);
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
		return this.agentStateMap.get(id)?.live.activeRun !== undefined;
	}

	/**
	 * 编排层的表里此刻为这个 id 持有活半吗。
	 *
	 * 与 {@link Agent.isRunning} 的差别是驻留的其余两种形状：排队的后续与停在审批闸门上的袋——
	 * 两者都不是运行，但它们让表为这个 id 保留着活的一半。反过来，账本上悬着调用的冷会话在这里
	 * 是 false：那个事实从盘上随时可重放，不为它驻留任何东西——所以它是"进程知道这个会话的
	 * 什么"与"盘上随时可重放的什么"之间的那条线，基线来源与行叠加都以它为准。
	 */
	private hasLiveHalf(id: string): boolean {
		return this.agentStateMap.has(id);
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
	applySettings(patch: SettingsPatch): void {
		this.toolManager.applyToolDefaults({
			...(patch.tools === undefined ? {} : { tools: patch.tools }),
			...(patch.modes === undefined ? {} : { modes: patch.modes }),
			...(patch.approval === undefined ? {} : { approval: patch.approval }),
			...(patch.bash === undefined ? {} : { bash: patch.bash }),
		} satisfies ToolDefaultsPatch);
		this.sessionManager.applySessionDefaults({
			// 新会话默认的模型/档位/模式（ADR-0044）：默认模型是会话簇的配置，wire 字段名（`model`）
			// 不因搬家而改口。
			...(patch.model === undefined ? {} : { model: patch.model }),
			...(patch.thinkingLevel === undefined ? {} : { thinkingLevel: patch.thinkingLevel }),
			...(patch.mode === undefined ? {} : { mode: patch.mode }),
			...(patch.steeringMode === undefined ? {} : { steeringMode: patch.steeringMode }),
			...(patch.followUpMode === undefined ? {} : { followUpMode: patch.followUpMode }),
		});
		this.modelManager.applyModelSettings({
			...(patch.defaultModelSeeded === undefined ? {} : { defaultModelSeeded: patch.defaultModelSeeded }),
		});
		if (patch.retry !== undefined) this.modelManager.applyRetry(patch.retry);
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
	async getSessionRowList(cwd: string, signal?: AbortSignal): Promise<SessionRow[]> {
		const scanned = await this.sessionManager.getSessionRowList(cwd, signal);
		return scanned.map((sessionRow) => this.withLiveFields(sessionRow));
	}

	/**
	 * 是否有任何已存会话把 `cwd` 记为自己的——恢复一个文件系统已失去的工作目录时问的就是
	 * 这个。与其他 store 级读取一样是一次转发：store 的内容是 manager 的知识，在这里点名，让没有
	 * 调用方越过这门面去够它。随端口的 `getSessionPairList` 异步化（spec §4.1），REST 面不变——端点本就异步。
	 */
	async hasSessionsFor(cwd: string): Promise<boolean> {
		return this.sessionManager.hasSessionsFor(cwd);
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
		return this.projectionOf(this.agentStateMap.get(id) ?? this.liveHalfOf(session), session, options);
	}

	// ---------------------------------------------------------------------------- 运行生命周期

	/**
	 * 追加一条用户消息，并运行引擎直到 agent 停下。
	 *
	 * `selection` 是输入框的模型与档位，在这里应用、由随后的请求记录。两者都随消息而来、而不是作为
	 * 自己的命令，所以从未随消息发出的选择无处可留。
	 *
	 * 运行正在流式时，消息被排队而不是被拒绝：`steer` 在当前轮次的下一个取走点注入，`followUp` 等
	 * agent 本要停下的那一刻。无论哪种，消息都以未写的状态交给引擎，取走它的那次 drain 才是 store
	 * 记录的——被取走的消息是这场对话已经抵达的，所以文件在模型遇见它的位置、在它打断的那个答案
	 * 之后获得它。运行从未取走的消息随运行被丢弃（fanout 的 `dropQueued`）：发送契约是 fire-and-forget，
	 * 排队从未许诺落盘。
	 */
	async prompt(id: string, text: string, options: { behavior?: PromptBehavior; selection?: ModelSelection } = {}): Promise<void> {
		const trimmed = text.trim();
		// 已知边界（票 03 检查点）：空文本的短路在 open 之前——空文本 + 未知 id 在这里静默返回而不
		// 是 404。空文本本就不改写任何东西，故不为此加预检查。
		if (trimmed.length === 0) return;

		// 输入框的选择随消息抵达，所以这是两半各自唯一被应用的地方。一条到不了这里的消息——空的、
		// 被拒发的——什么也不挪动。
		if (options.selection !== undefined) this.applyModelSelection(id, options.selection);

		// 在飞的运行读表即可见——外界不创建，表上没有袋或袋上没有运行，起点就由运行自己装配。
		const agentState = this.agentStateMap.get(id);
		if (agentState !== undefined && agentState.live.activeRun !== undefined) {
			this.enqueuePrompt(agentState, this.sessionManager.open(id), trimmed, options.behavior);
			return;
		}

		await this.startPromptedRun(id, trimmed, options.behavior);
	}

	/**
	 * 把一条到不了运行起点的消息排上袋上的队列：`steer` 在当前轮次的下一个取走点注入，`followUp` 等
	 * agent 本要停下的那一刻。发送契约是 fire-and-forget——排队从未许诺落盘，运行没取走的消息随
	 * 运行一起丢（fanout 的 `dropQueued`）。
	 */
	private enqueuePrompt(
		agentState: AgentState,
		session: Session,
		trimmed: string,
		behavior: PromptBehavior | undefined,
	): void {
		const message: Message = {
			role: "user",
			content: [{ type: "text", text: trimmed }],
			timestamp: this.nextStamp(session),
		};
		const queue = behavior ?? "followUp";
		if (queue === "steer") agentState.live.steeringQueue.enqueue(message);
		else {
			agentState.live.followUpQueue.enqueue(message);
			this.emitQueueUpdate(agentState);
		}
		this.publishState(agentState, session);
	}

	/**
	 * 把被提示的消息写进 会话记录，然后在它之上运行。
	 *
	 * 袋在这里出生：装配是表里袋唯一的出生地，而它只属于运行的起点——会话记录 在这里读一次，把
	 * prompt 作为它的第一次写入，交给 {@link Agent.run}，让运行的任何一轮都不必再读它（ADR-0013）。
	 * 这就是「一次运行一次重放」的全部——普通 prompt 花的读与 open 曾经花的相同，之后的每一轮都是
	 * 在运行已拥有的那只袋上走。
	 *
	 * 袋在这里出生，且出生与注册在同一条同步链上：空 live 半的装配是同步的（队列模式从设置门现读），
	 * 会话记录由 {@link Agent.getSessionBySessionId} 打开，从这里到 runEngine 的注册之间没有
	 * await——传输层的 202 契约（应答返回时消息已落盘、running 已为真）与宿主的寿命（命令的 hold
	 * 释放时运行已在飞，收割等它而不是拆它）都由这条同步链保证。完整的一次装配留给出生请求：
	 * createAndPrompt await 的是整个运行，没有这样的窗口。
	 */
	private async startPromptedRun(id: string, trimmed: string, behavior: PromptBehavior | undefined): Promise<void> {
		const session = this.sessionManager.open(id);
		const held = this.agentStateMap.get(id);
		const agentState = held ?? this.liveHalfOf(session);
		if (held === undefined) this.agentStateMap.set(id, agentState);
		if (agentState.live.activeRun !== undefined) {
			// 停驻的袋 activeRun 为空，照常起步；只有真的在飞才改走排队。
			if (agentState.live.suspended) return this.startPromptedRunOn(agentState, session, trimmed);
			this.enqueuePrompt(agentState, session, trimmed, behavior);
			return;
		}
		return this.startPromptedRunOn(agentState, session, trimmed);
	}

	/** 被提示的运行的共同尾巴：写消息、发布、把引擎跑起来。 */
	private async startPromptedRunOn(agentState: AgentState, session: Session, trimmed: string): Promise<void> {
		const message: Message = {
			role: "user",
			content: [{ type: "text", text: trimmed }],
			timestamp: this.nextStamp(session),
		};
		try {
			this.appendMessageEntry(agentState, session, message);
		} catch (error) {
			// 第一条消息都没能落盘：这次运行不会有任何事件可发，窗口只能从流上听说。仍然抛给调用方
			// ——它需要知道这条请求没有被受理（内容没进账本）。
			this.publishFailure(agentState.sessionId, messageOf(error));
			throw error;
		}
		this.publishState(agentState, session);
		await this.run({ agentState, session, start: { prompt: message } });
	}

	// ---------------------------------------------------------------------------- 一次运行
	//
	// 一次运行的引擎与它的机械（ADR-0016）：这些方法是编排层自己的，读的接缝是 `this` 上的服务——
	// 三只 Manager、hooks、prompt builder、传输层——加上每次运行自己的局部变量（模型、abort
	// controller、事件 sink、重试包装的 transport）。方法在文件里按调用顺序排，读一次运行从上往下
	// 就是它跑的顺序。

	/**
	 * 在 会话记录 已有的一切之上，把引擎跑一次。
	 *
	 * 运行有两种起点。被提示的运行递入启动它的那条消息——编排层已持有它，引擎自己的回显绝不能被记录
	 * 两遍。恢复的运行递入审批答案：引擎的恢复遍把它们与上一次运行留下的悬空调用配对并从那里继续，
	 * 所以不写消息、也不回显。
	 *
	 * 运行就活在这里，这正是 loop 不持有运行状态的全部理由：传输层、重试作用域、事件处理器、引擎自己
	 * 的取走点，全部与运行一起构建、闭包在它的局部变量里、运行安顿时丢弃。跨过栈的恰是状态点名的
	 * 东西——队列、在飞运行、订阅者——以及 live 半本身，运行外的读者正是这样看到它的瞬态：运行边走
	 * 边把 partial、模型与重试状态写到 `agentState.live` 上。清零是运行的第一个动作，所以它绝不继承上一
	 * 次运行留下的东西；`finally` 只退掉模型，空闲会话重新从目录作答——其余读数保持运行结束时的
	 * 样子，停驻在闸门的会话正是这样被读成停驻，直到恢复运行或弃置清扫另作主张。运行所服务的会话
	 * 在开头解析一次，下面的每个闭包都穿同样的局部变量：没有哪个请求重新解析出另一只袋。
	 */
	private async run(runInput: RunInput): Promise<void> {
		const { agentState, start, session } = runInput;
		const live = agentState.live;
		// 运行的读数在同一个地方从零开始：一次运行既不继承上一次运行的模型，也不替它的遗留 partial
		// 或重试状态作答。suspended 是唯一有跨运行生命的标志——一次恢复运行在它还被上一次运行置着的
		// 时候就开始了，这正是重置放在这里而不是 `finally` 里的原因。
		live.partial = undefined;
		live.model = undefined;
		live.suspended = false;
		live.retrying = false;
		live.retryAttempt = 0;

		try {
			// 会话记录 与工具按运行构建——引擎不保有自己的状态——而且实际发出的那个请求反正会被
			// 填充链重建两者。引擎的取走点读的是本会话自己的队列，所以不需要任何接线。请求经构造收进
			// 的模型端口发出（票 01：per-run 的 transport 包装随端口统一退场——重试泵直接骑在
			// `this.modelPort.request` 返回的流上）。
			await this.runEngine(runInput);
		} finally {
			// 在运行的最后一刻被接受的消息——引擎已经决定不再找了之后——躺在一条无人会取走的队列上，
			// 所以在这里丢弃，而不是带进之后的某次运行。寻常的结束路径到这一步已经清空两条列表，这
			// 正是它对一次正常结束的运行成为空操作的原因。
			//
			// 被挂起的运行是例外：它的队列是恢复运行要取走的，这次运行流式期间有人打的字是他们的，
			// 不是这次运行该扔的。一次有东西被丢的 drop 是窗口尚未听说的队列变更，所以它是唯一在
			// 这里发布的结束路径；停驻的运行留住队列、一言不发。
			if (!live.suspended && this.dropQueued(agentState)) this.emitQueueUpdate(agentState);
			// 模型随运行一起下来：空闲会话重新从目录作答，这正是「在飞读运行、空闲读选择」成为一种
			// 状态而不是一次泄漏的原因。其余读数保持运行结束时的样子——被挂起运行的标志说的是会话
			// 在停驻，清掉它是恢复运行或弃置清扫的事，不是结束路径的。
			live.model = undefined;
			// 快照的显示缓存跟随运行结束时的标志：被挂起的运行写 true，其余每种结束写 false。这一下
			// 清扫覆盖每一次翻转——清掉标记的是恢复运行的结束，而不是启动它的那个答案。
			this.sessionManager.setPendingApproval(session, live.suspended);
			// 引擎的 `runEngine` resolve 之前运行不算结束——要等每个 await 了 `agent_end` 的监听者与
			// 引擎自己的 `finally`。所以这是第一个无物在飞的时刻，不在这里发布就永远没人报告它。
			//
			// 放在 `finally` 里而不是 `await` 之后，因为运行的两种结束走的是两条路：正常结束的运行
			// 直接落到这里，而自己的失败处理 reject 了——报告失败的那个落盘恰恰就是坏掉的那个——
			// 的运行以 rejection 的形态抵达这里，放在 `await` 之后的发布会恰好被最需要那一帧的运行
			// 跳过。运行有的每种结束路径都经过这一个块；可能先到的错误帧由得知 rejection 的调用方
			// 通告，不是由会话。
			this.publishState(agentState, session);
			// 空闲且没有后继的袋随运行一起出表。live 半是可重建的缓存（ADR-0013）：队列已排空、
			// 运行已安顿、partial 与重试读数在下一个 `run` 开头清零，下一次运行装配一只新的，
			// 什么都不丢。两类袋留住：停驻在审批闸门的——它的队列与悬空调用等恢复运行来排空；
			// 已经有后继运行在同一只袋上登记的——finishRun 在引擎自己的 finally 里交出槽位，
			// 所以这里看到的 activeRun 必是后继的，它的结束路径会带走这只袋。删除不需要身份
			// 复查：袋只由运行的装配进表（外界不创建），而运行在飞时出表的路（淘汰、删除会话）
			// 都被拒绝或被传输层挡下——表里这只 id 下只可能是本运行自己的袋。
			if (!live.suspended && live.activeRun === undefined) {
				this.agentStateMap.delete(agentState.sessionId);
			}
		}
	}

	/**
	 * 引擎的编排半：把一次模型端口请求变成本次运行的那条流。
	 *
	 * 每次请求开一条 outer 流，重试泵骑在它上面（{@link Agent.pumpAttempts}）。有意不 await 泵：
	 * 运行拥有流的生命周期，无法重试的失败作为流上的 error 事件回来，而不是作为流函数的 rejection
	 * （引擎的契约本来就禁止它）。
	 */
	private requestAssistantStream(
		agentState: AgentState,
		session: Session,
		model: Model,
		context: Context,
		options: ModelPortRequestOptions | undefined,
	): AssistantMessageEventStream {
		const assistantMessageEventStream = createAssistantMessageEventStream();
		void this.pumpAttempts(agentState, session, assistantMessageEventStream, model, context, options);
		return assistantMessageEventStream;
	}

	/**
	 * 引擎：一个入口、一个出口，对着现状的 context。
	 *
	 * 这段身体曾是 `packages/loop` 跑的东西，后来是 `Agent` 以自己方法跑的东西（ADR-0007），又抽成
	 * 对象再删掉（0012→0014→0022→0023），最终由 ADR-0016 并回本类——它是 `Agent` 的私有方法，读的
	 * 是 `this`。运行把自己注册到会话的 live 半上（`live.activeRun`，任何层的 abort 都落在那里），
	 * 每个事件经 `emit`——它落盘并扇出——每轮的填充是 {@link Agent.prepareRequest}，两个取走点
	 * 排空的都是本会话自己的队列。这里没有任何东西活得比栈久，这正是运行所用的模型是局部变量而不是
	 * 字段的原因：它是请求唯一可能换掉的东西，一个成员会把它递给第二个会话的运行。跨过栈的是 live
	 * 半自己的槽位，供中途读 delta 的快照用。
	 *
	 * 运行要么从一条 prompt 起步——它进入 会话记录 的第一个取走点，正是后来的 steer 消息在更晚
	 * 轮次进入的位置——要么是恢复：它对着现状的 会话记录 打开，第一个动作是对上一次运行留下的
	 * 悬空调用做恢复遍。返回运行产出的消息。
	 */
	private async runEngine(runInput: RunInput): Promise<Message[]> {
		const { agentState, start, session } = runInput;
		// 这次运行的值——目录与 bash 超时——收集一次、由运行发出的每次调用携带：它们是按请求的事实，
		// 如今作为一个值旅行，而不是被某个工具实例闭包（ADR-0011）。
		const run: ToolRunContext = this.runContext(session);
		const live = agentState.live;
		if (live.activeRun !== undefined) {
			throw new Error(
				"A run is already in flight. Use steer() or followUp() to queue messages, or wait for completion.",
			);
		}

		const abortController = new AbortController();
		let settle = () => {};
		const promise = new Promise<void>((done) => {
			settle = done;
		});
		live.activeRun = { promise, resolve: settle, abortController };
		const signal = abortController.signal;

		// 运行所在的那一行。以现状的组合播种；`prepareRequest` 用每个请求真正发送的那一行作答，所以
		// 即使运行死在第一个请求之前，合成的失败仍点着一个真实的模型。live 半上的槽位，是栈外快照读取
		// 它的方式，而不是回头去目录。
		const resolved = this.resolvedSettings(session);
		let model: Model = createModel(resolved.model.config, resolved.model.thinkingLevel);
		live.model = model;
		const emit: AgentEventSink = (event) => this.dispatchEvent(agentState, session, event);

		try {
			const newMessageList: Message[] = [];
			// 这次运行的工具面——活跃名单与同一组合的声明数组，一次回调、一次派生（ADR-0016）。声明
			// 数组是整条链解析调用所依据的栈局部：解析只对着本请求声明过的工具（「模型被告知什么与它
			// 可以运行什么」从同一个对象作答），按请求重新组合的数组在下面的请求边界换入。
			let declared: readonly Tool<any>[] = this.activeToolsOf(resolved).declared;
			// 一次运行的工具链：两个闸门、解析与执行，全部以箭头递进——批处理机件是文件级的、不
			// 持有会话，所以运行把自己需要的接缝递给它们。声明数组随每次请求的答案在下面换入。
			// grant 即授权：本次运行据以恢复的答案点名的调用不再过 before_tool——用户已经对这次
			// 调用做出了裁决，再问一遍只会让恢复遍原地打转（闸门仍闸着该工具，而 grant 只对这一次）。
			const grantedAnswers = start.answers ?? {};
			let chain: ToolChain = {
				sessionId: session.sessionId,
				declared,
				executeTool: (name, toolCallId, params, run, signal, onUpdate) =>
					this.toolManager.execute(name, toolCallId, params, run, signal, onUpdate),
				decideBeforeTool: (event) => {
					const answer = grantedAnswers[event.toolCallId];
					return answer !== undefined && answer.approved ? Promise.resolve({}) : this.decideBeforeTool(event);
				},
				decideAfterTool: (event) => this.decideAfterTool(event),
			};
			let currentContext: Context = {
				// 袋就是会话视图（ADR-0035）：活跃链投影后的消息，压缩切口/截短/清空都已应用。
				messages: [...session.messages],
				// 声明数组的副本：context 携带的是传输层声明用的实例，元素同一（ADR-0011），数组本身
				// 每次请求新建。
				tools: [...declared],
			};

			await emit({ type: "agent_start" });

			// 技能的填充在进入循环之前一次做完（不在循环的准备请求里）：点名与展开都只看打开这次
			// 运行的 prompt，展开后的 prompt 就是进账本与上下文的那一条；清单段由循环里的请求重建
			// 时从这份准备里带上。循环里的准备请求只剩压缩检查与按请求重建 prompt 的其余部分。
			const skills = await this.skillManager.skillsForRun(session.settings.cwd, start.prompt);
			// 项目指示同理：那一族文件是工作目录的事实，进入循环之前读一次、折一次，段落随每个请求
			// 重建的 prompt 原样带上。一次运行之内固定——磁盘上的编辑在下一次运行生效，与技能同一时刻。
			const instructionsSection = await this.instructionsManager.instructionsForRun(session.settings.cwd);

			// 恢复遍（ADR-0005 §5）：context 里没有工具结果回答的调用会让第一个请求非法，所以每次运行
			// 都在自己的第一轮之前关闭它找到的东西——grant 重跑该调用，deny 与孤儿得到合成的结果。
			// 这里若 suspend（本次运行据以恢复的 grant 没有真正过闸门）则在任何请求之前结束运行。
			let suspendedAtEntry = false;
			const dangling = danglingToolCallsOf(currentContext.messages);
			if (dangling.length > 0) {
				const recovered = await recoverPendingToolCalls(
					dangling,
					{ answers: start.answers },
					chain,
					run,
					signal,
					emit,
				);
				for (const message of recovered.messages) {
					currentContext.messages.push(message);
					newMessageList.push(message);
				}
				suspendedAtEntry = recovered.suspended === true;
			}
			if (suspendedAtEntry) {
				// 恢复遍仍在闸前停下（被 grant 的调用由上面的旁路放行，剩下的可能只有自定义 hook），
				// 所以这次运行以与上一次相同的方式结束——并为相同的理由留住队列。
				live.suspended = true;
				await emit({ type: "agent_end", messages: newMessageList });
				return newMessageList;
			}

			// 运行的 prompt 占据第一个取走点：每一轮——包括第一轮——都是 `turn_start`，然后一次
			// drain，然后一个请求。恢复的运行没有 prompt；它恢复出的结果已在 context 里。steer 在每轮
			// 结尾轮询，所以 steer 消息最早也是在第一个响应之后浮现。
			let pendingMessageList: Message[] = skills.prompt === undefined ? [] : [skills.prompt];

			// 外层循环：agent 本要停下之后又来了排队的 follow-up 消息时继续。
			while (true) {
				let hasMoreToolCalls = true;
				// 闸门挂起一个批时置位：运行在那一轮结束，在取走点之前。
				let suspended = false;

				// 内层循环：处理工具调用与 steer 消息。
				while (hasMoreToolCalls || pendingMessageList.length > 0) {
					await emit({ type: "turn_start" });

					// 下一个 assistant 响应之前处理排队的消息。运行自己的 prompt 在第一轮在这里排空，
					// 正是 steer 消息在更晚轮次排空的位置。
					for (const message of pendingMessageList) {
						await emit({ type: "message_start", message });
						await emit({ type: "message_end", message });
						currentContext.messages.push(message);
						newMessageList.push(message);
					}
					pendingMessageList = [];

					// 按请求的填充链（ADR-0005 §2）：收养实时的行，记录选择，把账本重放成视图，超窗则
					// 压缩，用实时的工具与审批答案构建 prompt，交回请求——在这里构建、用一次、丢弃。
					const requestUpdate = await this.prepareRequest(currentContext, signal, agentState, session, instructionsSection, skills.section);
					if (requestUpdate) {
						currentContext = requestUpdate.context ?? currentContext;
						model = requestUpdate.model ?? model;
						// 本次请求声明过的数组替换上一轮的，所以这条答案携带的调用按模型刚被告知的集合
						// 判断。可选的形式是 update 其余部分的：不在场的字段留下运行已有的东西。两者都在
						// `prepareRequest` 之后读取——用户在两轮之间挪动的集合在下一个答案上生效，绝不
						// 作用于已经在飞的调用。
						chain = { ...chain, declared: currentContext.tools };
						// 这个请求发出时所用的模型，正是运行期间拍下的快照该报告的、表计用来量答案的。
						live.model = model;
					}

					// 请求构建期间运行可能被砍短——来自 `close()` 的 abort、来自窗口的 stop——而
					// `prepareRequest` 有自己的 await（一次压缩摘要）。在那之后发出的
					// 请求会走上一条已死的 signal：它返回的任何东西都用不上，而传输层对已中止的调用如何
					// 应答全凭它高兴。在这里结束，与流中途被 abort 的结束相同，只是早到一步。
					if (signal?.aborted === true) throw signal.reason ?? new Error("The run was aborted");

					// 流式读取 assistant 响应。请求经构造收进的模型端口发出：编排半在这里——每次请求开一条
					// outer 流、重试泵骑在它上面——而「发什么、发到哪」是端口的契约。
					const message = await streamAssistantResponse(currentContext, model, signal, emit, (requestModel, requestContext, requestOptions) =>
						this.requestAssistantStream(agentState, session, requestModel, requestContext, requestOptions),
					);
					newMessageList.push(message);

					if (message.stopReason === "error" || message.stopReason === "aborted") {
						await emit({ type: "turn_end", message, toolResults: [] });
						await emit({ type: "agent_end", messages: newMessageList });
						return newMessageList;
					}

					const toolCalls = message.content.filter((block): block is ToolCall => block.type === "toolCall");

					const toolResultMessageList: ToolResultMessage[] = [];
					hasMoreToolCalls = false;
					if (toolCalls.length > 0) {
						// "length" 停止意味着输出被 token 上限截断，消息里的每个工具调用都可能带着被截断
						// 的参数。全部判失败，而不是执行可能已损坏的调用。
						const executedToolBatch =
							message.stopReason === "length"
								? await failToolCallsFromTruncatedMessage(toolCalls, emit)
								: await executeToolCalls(message, chain, run, signal, emit);
						toolResultMessageList.push(...executedToolBatch.messages);
						hasMoreToolCalls = !executedToolBatch.terminate;
						suspended = executedToolBatch.suspended === true;
						if (suspended) live.suspended = true;

						for (const result of toolResultMessageList) {
							currentContext.messages.push(result);
							newMessageList.push(result);
						}
					}

					await emit({ type: "turn_end", message, toolResults: toolResultMessageList });

					// 被挂起的批在此结束运行：取走点被跳过，所以没有任何新东西被取进闸门已经停下的运行
					// ——被接受的等在队列上、由调用方的运行末尾清扫写出，而对挂起调用的答案从任何运行
					// 之外抵达、启动下一次运行。
					if (suspended) break;

					pendingMessageList = await this.drainTranscribed(live.steeringQueue, agentState, session);
				}

				// 挂起连同运行的 follow-up 侧一起结束：排队的消息从未被取走，会回答它们的运行已经结束。
				if (suspended) break;

				// 运行本要在这里停下。取走 follow-up 队列里的一切。
				const followUpMessages = await this.drainTranscribed(live.followUpQueue, agentState, session);
				if (followUpMessages.length > 0) {
					// 置为 pending，让内层循环处理它们。
					pendingMessageList = followUpMessages;
					this.emitQueueUpdate(agentState);
					continue;
				}

				break;
			}

			await emit({ type: "agent_end", messages: newMessageList });
			return newMessageList;
		} catch (error) {
			// 引擎自身错误编码之外的一次抛出——引擎里的 bug，或逃出了自己处理的落盘——仍以完整的
			// 事件流浮现，让订阅者看到终态。
			try {
				await this.handleRunFailure(emit, model, error, signal.aborted);
			} catch (reportError) {
				// 报告失败的那条路（落盘）也坏了：死因写不进盘，就只剩不落盘的一帧能说。说原始错误——
				// 那才是运行死于其上的东西，`reportError` 只是它没能被写下来的原因。
				void reportError;
				this.publishFailure(agentState.sessionId, messageOf(error));
			}
			return [];
		} finally {
			this.finishRun(agentState);
		}
	}

	/**
	 * 把一次运行死于其上的失败写成消息，并用它关闭运行的事件流。
	 *
	 * 消息是合成的而不是被报告的：抛出的运行没有 assistant 消息可指，而只见过 `agent_end` 的订阅者
	 * 将无从得知为什么什么都没回来。点名的模型是最后一个请求所用的那个。
	 */
	private async handleRunFailure(
		emit: AgentEventSink,
		model: Model,
		error: unknown,
		aborted: boolean,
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
		await emit({ type: "message_start", message: failureMessage });
		await emit({ type: "message_end", message: failureMessage });
		await emit({ type: "turn_end", message: failureMessage, toolResults: [] });
		await emit({ type: "agent_end", messages: [failureMessage] });
	}

	/** 安顿运行：唤醒空闲等待者睡在其上的 promise，然后交出槽位。 */
	private finishRun(agentState: AgentState): void {
		agentState.live.activeRun?.resolve();
		agentState.live.activeRun = undefined;
	}

	// —— 运行的读写面 ——

	/** 本次请求活跃的工具名单与同一份组合查表所得的声明数组，一次派生（ADR-0011）。 */
	private activeToolsOf(resolved: Settings): ActiveTools {
		const names = resolved.tools;
		// 声明数组与名单是同一次派生的两半：按名字到唯一的表上取，元素是表自己的实例
		// （ADR-0011）。表只增，所以同一名字在两次请求间解析到同一实例。
		const declared: Tool<any>[] = [];
		for (const name of names) {
			const tool = this.toolManager.get(name);
			if (tool !== undefined) declared.push(tool);
		}
		return { names, declared };
	}

	/**
	 * 把本次请求所用的选择写进会话：对比盘上基线，需要时在表上开新袋补写。
	 *
	 * 请求所用的模型已经是生效中的选择——输入框挪动时已把它写上快照（ADR-0013）——所以这里只补
	 * 手势无从得知的部分：该行此刻应答的 wire id，与规范化后的档位。因此它通常是一次空操作，而非
	 * 空时，写入经过**全新的**袋而不是运行的那只：快照被整体重写，而在运行开始时打开的副本可能带着
	 * 某个其后被人挪过的选择。两个字段都显式设置，所以快照里的其他东西无论哪种情况都不被触碰。
	 *
	 * 它对比的基线是文件的、不是袋的——`recordedOnDisk` 读的是快照，所以同一选择上的多轮运行只花
	 * 一次读、零次写。没有行应答的选择不记录行：没有 wire id 可写，而它所属的请求即将被传输层拒绝
	 * 而非发送。开袋走 {@link Agent.getSessionBySessionId}——会话表是本类私有的。
	 */
	private recordSelection(session: Session, catalog: readonly ModelConfig[], choice: ModelChoice): void {
		const recorded = this.sessionManager.recordedOnDisk(session);
		const modelConfig = rowFor(choice, catalog);
		const level = normalizeThinkingLevel(choice.thinkingLevel) as ThinkingLevel;
		if (
			level === recorded.thinkingLevel &&
			(modelConfig === undefined ||
				(modelConfig.name === recorded.model?.name && modelConfig.id === recorded.model?.modelId))
		) {
			return;
		}
		const reopenedSession = this.sessionManager.open(session.sessionId);
		if (modelConfig !== undefined)
			this.sessionManager.setModel(reopenedSession, modelConfig.name, modelConfig.id);
		this.sessionManager.setThinkingLevel(reopenedSession, level);
		this.sessionManager.flushState(reopenedSession);
	}

	// —— 执行与两个闸门 ——

	/** 改写给供应商的内容。无处理器时 apply 以 undefined 作答，归一成空决定——这条归一是语义。 */
	private async rewriteContext(injected: HookEvent<"context">): Promise<HookResult<"context">> {
		return (await this.hooks.apply("context", injected)) ?? {};
	}

	/** 在工具调用之前裁决：阻止、精修参数、终止或挂起（审批闸门）。 */
	private async decideBeforeTool(event: HookEvent<"before_tool">): Promise<HookResult<"before_tool">> {
		return (await this.hooks.apply("before_tool", event)) ?? {};
	}

	/** 在工具结果上裁决：改写即定稿。 */
	private async decideAfterTool(event: HookEvent<"after_tool">): Promise<HookResult<"after_tool">> {
		return (await this.hooks.apply("after_tool", event)) ?? {};
	}

	/**
	 * 从账本到请求对象的按请求填充链。
	 *
	 * 顺序：模型从实时的行重新派生（一次编辑无需重开任何东西即生效），记录本次请求所用的选择——每次
	 * 挪动恰好一条 entry，所以从未随消息发出的选择不在文件里——prompt 先由进入循环之前折好的两段
	 * 文本（项目指示、技能清单）与实时的工具、审批答案拼成并量出非消息部分的大小，账本随后被重放成
	 * 视图、与那份大小一起决定压不压缩（量的是整个请求，ADR-0051），最后交给 hook 改写、组装成本轮
	 * 发送的唯一请求对象。这里没有任何东西活得比请求久。
	 */
	private async prepareRequest(
		context: Context,
		signal: AbortSignal | undefined,
		agentState: AgentState,
		session: Session,
		instructionsSection: string | undefined,
		skillsSection: string | undefined,
	): Promise<AgentRequestUpdate> {
		// 本次请求所用的两半组合，在任何东西读它之前现算，因为下面的压缩决策是按模型的上下文窗口
		// 计量的，而从片刻之前的窗口取的阈值会压缩错 会话记录。这正是「一次编辑无需重开任何东西即
		// 生效」的全部：端点、wire id、窗口、密钥在这里、从目录读，从不在会话装配时捕获。消失的行
		// ——被删的，或在正被使用时改名的——让选择保持原样，替它作答的是下面的占位流。
		const resolved = this.resolvedSettings(session);
		const model = createModel(resolved.model.config, resolved.model.thinkingLevel);
		// 本次请求所用的选择在这里、在由它构建请求的时刻抵达 会话记录——出生即第一条消息的会话由
		// 这次请求记录。它跑在下面的压缩决策之前，后者按本模型的窗口计量整份请求。
		this.recordSelection(session, this.getModelConfigList(), {
			name: resolved.model.config.name,
			...(resolved.model.thinkingLevel === undefined ? {} : { thinkingLevel: resolved.model.thinkingLevel }),
		});
		// 这次请求的两处非消息文本先拼好：prompt 与工具面既不依赖消息、也不被压缩改动，而压缩的触发
		// 线要按整个请求量——provider 把它们和消息一起计费。拼在判定之前，判定才看得见它们。
		// prompt 本身在这里重建、不被记住：`applyConfig` 能挪审批集、模式能挪工具集，而模型必须在
		// 下一个请求上被告知两者。两者都在此刻从同一份组合读取，所以刚落下的选择就是 prompt 描述的
		// 东西。两段来自磁盘的文本（项目指示、技能清单）在进入循环之前已经折好，这里只把它们与实时
		// 的工具、审批答案一起交给 systemprompt 拼五段；审批工具的映射也在这里做——settings 知识归
		// 编排层。串起来的这几行只能住在这里，它们不值得一个文件（ADR-0039）。技能的点名展开不在
		// 这里：它只在进入循环之前做一次，展开后的 prompt 进账本与上下文。
		const toolFace = this.activeToolsOf(resolved);
		const cwd = session.settings.cwd;
		const prompt = buildSystemPrompt({
			cwd,
			getToolNameList: toolFace.names,
			approvalTools: approvalToolsOf(resolved.approval),
			projectInstructions: instructionsSection,
			skills: skillsSection,
		});
		// 一趟决定请求携带什么、以及是否必须摘要：触发器、过期工具结果的清理、摘要读的都是同一袋
		// 消息（ADR-0035），所以决策与请求不可能对 prompt 有多大各执一词。它量的是整个请求——消息
		// 加上面那两处非消息文本（ADR-0051）。
		const messages = await this.compactFor(
			agentState,
			session,
			Date.now(),
			signal,
			resolved.model,
			requestOverheadTokens(prompt, toolFace.declared),
		);
		// 请求携带的工具结果按重放侧读取（袋的视图已应用账本自己的记录），所以没有按请求对它们的
		// 另一次遍历：账本里的工具结果已经是喂给模型的那个版本。
		const injected = { sessionId: session.sessionId, messages, systemPrompt: prompt };
		const rewritten = await this.rewriteContext(injected);
		// 开头的 system 消息被替换而不是追加，其余 system 消息被丢弃：prompt 在本次请求上整体重建，
		// 第二条会描述一个已经不存在状态。想改 prompt 的 hook 返回 `systemPrompt`；往 `messages` 里
		// push system 消息的 hook 会在这里失去它。
		const system = createSystemMessage(rewritten?.systemPrompt ?? injected.systemPrompt);
		// 压缩检查点已经是它所代表的那个 user 轮次——投影把摘要包进标签（施加半住 infra，ADR-0035）
		// ——所以 会话记录 原样交给供应商。
		const conversation = pairLateToolResults((rewritten?.messages ?? injected.messages).filter((message) => message.role !== "system"));
		return {
			// 在上面构建，来自本次请求所用的行：运行局部、用一次、丢弃。
			model,
			context: {
				...context,
				messages: system === undefined ? conversation : [system, ...conversation],
				// 本次请求声明的工具数组，元素是表自己的实例（ADR-0011）。引擎把声明放在请求上
				// （`toToolDeclaration`）而不是从 会话记录 里读，所以会话中途开启的工具在下一次请求
				// 上抵达模型；执行链对着同一个数组按名解析，两者不可能漂移。
				tools: [...toolFace.declared],
			},
		};
	}

	// ---------------------------------------------------------------------------- 引擎簇（retry）
	//
	// 重试策略住模型簇（`models.json` 的 `retry` 键），私有面不进公开门面（spec §3/§5）：编排层
	// 自己的重试泵与门面读模型都直接向 `modelManager` 现读，`SettingsPatch.retry` 也直接路由过去
	// （spec §6）——没有中间一层同名的转发。

	/**
	 * 这次运行的工具被调用时所用的值对象：从会话自己的 setting 上读的工作目录，以同样方式从设置上读
	 * 的 bash 超时。每次运行收集一次、由它发出的每次调用携带——这里没有任何东西活得比读它的那次
	 * 运行久。
	 */
	private runContext(session: Session): ToolRunContext {
		return {
			cwd: session.settings.cwd,
			// 实时读取，与其他每次设置读取一样：用户挪过的超时抵达下一次运行的调用，无需重开任何东西。
			bash: this.toolManager.toolDefaults().bash,
		};
	}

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
		agentState: AgentState,
		session: Session,
		outer: AssistantMessageEventStream,
		model: Model,
		context: Context,
		options: ModelPortRequestOptions | undefined,
	): Promise<void> {
		const modelPort = this.modelPort;
		const live = agentState.live;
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
				outer.push(event);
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
		let final: AssistantMessage;
		try {
			final = await retryAssistantCall(
				produce,
				retrySettings,
				options?.signal,
				this.retryCallbacks(agentState, session, maxAttempts),
			);
		} catch (error) {
			// 抛异常的流函数破坏了引擎的契约，所以在这里落成一条错误消息，而不是一个没人接的 rejected
			// promise。
			final = error instanceof ContextOverflow ? error.message : failureMessage(model, error);
		}
		// 策略从未宣布结束的重试——运行在上方被砍短——仍要收口，否则 `retrying` 会活得比运行久。
		if (live.retrying) this.endRetry(agentState, session, false, live.retryAttempt, final.errorMessage);
		pushTerminal(outer, final);
		outer.end();
	}

	/**
	 * `retryAssistantCall` 发出的三个通知，一一映射到会话事件。
	 *
	 * `maxAttempts` 由泵递入——这次运行的重试所依据的对策略的唯一一次读取——因为策略为 `retry_start`
	 * 调用的回调不自带策略，这里也不在事件之间存那个答案。
	 */
	private retryCallbacks(agentState: AgentState, session: Session, maxAttempts: number): RetryCallbacks {
		const live = agentState.live;
		return {
			onRetryScheduled: (attempt, scheduledMax, delayMs, errorMessage) => {
				live.retrying = true;
				live.retryAttempt = attempt;
				this.emitEvent(agentState, {
					type: "retry_scheduled",
					attempt,
					maxAttempts: scheduledMax,
					delayMs,
					errorMessage,
				});
				this.publishState(agentState, session);
			},
			onRetryAttemptStart: () => {
				this.emitEvent(agentState, {
					type: "retry_start",
					attempt: live.retryAttempt,
					maxAttempts,
				});
				this.publishState(agentState, session);
			},
			onRetryFinished: (success, attempt, finalError) =>
				this.endRetry(agentState, session, success, attempt, finalError),
		};
	}

	/** 退出重试状态，说明重试是如何结束的。 */
	private endRetry(
		agentState: AgentState,
		session: Session,
		success: boolean,
		attempt: number,
		finalError?: string,
	): void {
		agentState.live.retrying = false;
		agentState.live.retryAttempt = 0;
		this.emitEvent(agentState, { type: "retry_end", success, attempt, finalError });
		this.publishState(agentState, session);
	}

	// ---------------------------------------------------------------------------- 压缩

	/**
	 * 在下一个请求之前收缩上下文，以该请求应携带的消息作答（袋的对齐数组，ADR-0035）。
	 *
	 * 阶梯本体在 context 包的 `ContextManager.prepare`（ADR-0037）：触发计算、截短、清空与折叠都
	 * 住那里，记录动词也住那里——落盘会话经 `AgentRepository` 写 entry、infra 的重投影把施加带回，
	 * 不落盘的会话由它自己施加；摘要经它构造时收进的模型端口（spec：模型端口，Summarize 接缝
	 * 退场）。这里只剩编排层自己的两件事：把会话现行设置解析出的模型值递进去——「用哪个模型」是
	 * 编排层解析成值递入的设置事实，端口不解析设置（ADR-0013 纪律不变）——以及**事件契约**，把
	 * prepare 交回的 fact 翻成 `tool_call_args_trimmed` / `tool_results_cleared` / `compaction` /
	 * `compaction_failed`（ADR-0016）。
	 *
	 * 视图先收进袋、事件后发，让作出反应的监听者读回相同的数字。返回要发送的消息：没有任何一步
	 * 改变东西时是袋原样的那些，走完足够的一步后是 prepare 带回的视图。
	 *
	 * `overheadTokens` 是这次请求里消息之外的估算（system prompt 与工具声明）：触发线按整个请求
	 * 量，而阶梯自己只搬得动消息，所以调用方在拼好那两处之后把它递进来（ADR-0051）。
	 */
	private async compactFor(
		agentState: AgentState,
		session: Session,
		now: number,
		signal: AbortSignal | undefined,
		modelValues: Settings["model"],
		overheadTokens: number,
	): Promise<Message[]> {
		const outcome = await this.contextManager.prepare({
			// 袋与端口交出的会话视图同形（ADR-0035）；prepare 只读它、用新对象作答。
			view: session,
			// 还没诞生的会话没有 entry 可写，由 context 自己施加（与 SessionManager.onDisk 同一判据）。
			absJsonl: this.sessionManager.ledgerPathOf(session),
			// 它只借窗口与预算两个数字：超窗判定与摘要的最大输出。端点与密钥骑在配置行上、随值旅行。
			contextWindow: modelValues.config.contextWindow,
			// 触发线看整个请求，所以非消息那两处由调用方量好递进来——本方法只搬得动消息。
			overheadTokens,
			maxTokens: modelValues.config.maxTokens,
			now,
			// 摘要与那一轮相同的模型：配置行就是本请求构建所用的那一份（上面刚解析的
			// `resolved.model`），不是另起一份配置。档位在这里规范化，与模型的档位纪律一致。
			model: modelValues.config,
			...(modelValues.thinkingLevel === undefined
				? {}
				: { thinkingLevel: normalizeThinkingLevel(modelValues.thinkingLevel) }),
			...(signal === undefined ? {} : { signal }),
		});

		if (outcome.view !== undefined) this.sessionManager.adoptView(session, outcome.view);
		if (outcome.trimmed !== undefined) this.emitEvent(agentState, { type: "tool_call_args_trimmed", ...outcome.trimmed });
		if (outcome.cleared !== undefined) this.emitEvent(agentState, { type: "tool_results_cleared", ...outcome.cleared });
		// abort 不是压缩失败：运行正在结束。判断住在编排层，因为 signal 在这里、而 context 只报告
		// 结果。
		if (outcome.failure !== undefined && signal?.aborted !== true) {
			this.emitEvent(agentState, { type: "compaction_failed", message: outcome.failure });
		}
		if (outcome.compaction !== undefined) this.emitEvent(agentState, { type: "compaction", ...outcome.compaction });
		return outcome.messages;
	}

	/**
	 * 对一只袋点名的会话跑压缩阶梯——循环里的填充链与冒烟的手动演练都落在它上面。
	 *
	 * 填充链在每个请求里、循环内部跑同样三步；这个私有形状让编排层可以对着自己点名的会话驱动它们，
	 * 演练修剪阶梯的 smoke 经 `scripts/agent-internals.ts` 的 cast 做的正是这件事。模型值在这里现算：按会话现行的选择从目录解析（ADR-0013）。
	 *
	 * 非消息部分按 0 计：这条路不装配请求（没有 prompt、没有这一轮的声明数组），它演练的是阶梯
	 * 本身；真实运行的触发线还会加上那两处（{@link Agent.prepareRequest}，ADR-0051）。
	 */
	private async compact(
		agentState: AgentState,
		session: Session,
		now: number,
		signal?: AbortSignal,
	): Promise<Message[]> {
		const resolved = this.resolvedSettings(session);
		return this.compactFor(agentState, session, now, signal, resolved.model, 0);
	}

	// ---------------------------------------------------------------------------- 运行的事件半

	/**
	 * 排空一条队列，把每条消息在取走的那一刻写进 会话记录。
	 *
	 * 写搭在 drain 上、而不是搭在引擎的回显上：把消息从队列上拿下来，正是运行对它担起责任的时刻，
	 * 所以账本在那里获得它，「既不在队列里也不在存储里」的缝隙永远不会打开。回显从不落盘 user 消息，
	 * 所以没有什么需要被标记为已写。
	 */
	private drainTranscribed(queue: PendingMessageQueue, agentState: AgentState, session: Session): Message[] {
		const messages = queue.drain();
		for (const message of messages) {
			this.appendMessageEntry(agentState, session, message);
		}
		return messages;
	}

	/**
	 * 停下会话当前的运行，并等它安顿。
	 *
	 * 安顿的意思是：引擎完成它正在进行的那一轮的落盘，包括工具结果。abort 落在运行的控制器上——运行
	 * 在运行时注册的那个——结束的运行把它在写的东西写完，所以被停下的轮次在磁盘上是一轮完整的轮次。
	 * 会话记录 本会显示为没有结果的调用由 {@link Agent.denyAllApprovals} 关闭，所以 abort 不会留下
	 * 下一个请求无法再问的问题。
	 *
	 * 只在等退避走完的重试也被同一次调用取消：abort signal 正是 `retryAssistantCall` 睡觉所等的那个，
	 * 所以它返回一条 aborted 消息而不是睡到底。这里不必知道运行是活的还是在退避中。
	 */
	async abort(id: string): Promise<void> {
		// 表不持有的 id 无运行可停——跑完即散的袋正是这样离开的——无事可做。但「无事可做」只覆盖
		// 盘上有文件的会话（悬空的 abort 是正常情形，空闲即无事可停）；盘上也没有文件的 id 才是
		// 真正的无所指，以 UnknownSessionError 拒绝（实现检查点，票 03：hold 括号退场后，每个
		// mutating 命令的存在性 404 沿自己的路径提供）。core 的删除序先解析文件、只对在飞的运行
		// 调用这里，不经这条拒绝；停驻的袋自己留住（不清），非停驻的结束路径为被砍的调用合成结果，
		// 账本里没有无人认领的悬空。
		const agentState = this.agentStateMap.get(id);
		if (agentState === undefined) {
			if (this.sessionManager.getSessionFilePathById(id) === undefined) throw new UnknownSessionError(id);
			return;
		}
		// 只读一次：运行在安顿时自己清掉自己的注册，而这个 promise 正是等待那次安顿的东西。
		const active = agentState.live.activeRun;
		active?.abortController.abort();
		await (active?.promise ?? Promise.resolve());
		// 运行在自己的 `finally` 里——空闲 promise resolve 之后的那个微任务——丢掉自己的槽位；也要等
		// 那个，好让下面的清扫看到的是它定义所在的那个空闲会话。
		while (agentState.live.activeRun !== undefined) await Promise.resolve();
		this.denyAllApprovals(id, "The run was aborted.");
		// 与一次正常结束的运行发布的是同一个结束、出于同样的理由：abort 正是一次没人要求停下的运行
		// 报告自己已停的方式。见 {@link Agent.prompt}。
		this.publishState(agentState, this.sessionManager.open(id));
		// 空闲的袋随 abort 出表——与运行的结束路径同一规则（ADR-0013）：上面的弃置清扫已经把队列
		// 排空、标志清掉，留在表上的一个空活半没有下一个主人。中途被砍的运行在自己的结束路径里
		// 已经散过，这里的删除只服务停驻在闸门上的那一只。
		if (!agentState.live.suspended && agentState.live.activeRun === undefined) {
			this.agentStateMap.delete(id);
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
		if (this.agentStateMap.get(id)?.live.activeRun !== undefined) {
			throw new Error("A run is in flight: the branch cannot move under it");
		}

		const session = this.sessionManager.open(id);
		// 分发只需要 id，投影读活的那一半——在飞已被上面拒绝，表内袋与表外弃置袋在此同形。
		const agentState = this.agentStateMap.get(id) ?? this.liveHalfOf(session);
		// descend 的解析（走到 tip）住端口的 moveLeaf（ADR-0035）：移动与 tip 是同一次读改写，
		// 返回的叶子位置就是这次手势落下的地方。指名了已有行的移动必落到一个行 id 上。
		const leafId = this.sessionManager.branch(session, entryId, descend) ?? entryId;
		// 挪动不搭任何配置报告：模型、档位与工具选择如今是会话自己的值（`.json` 快照），挪 leaf 不改
		// 它们中的任何一个——不像它们还从分支的 entry 上重放的那些日子。
		this.emitEvent(agentState, { type: "branch_changed", leafId });
		this.publishState(agentState, this.sessionManager.open(id));
		return leafId;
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
	private applyModelSelection(id: string, selection: ModelSelection): void {
		// 什么都没点名就没有事可做，这正是调用方发普通消息的方式。
		if (selection.model === undefined && selection.thinkingLevel === undefined) return;

		const session = this.sessionManager.open(id);
		const agentState = this.agentStateMap.get(id) ?? this.liveHalfOf(session);
		const changes = this.writeModelSelection(session, selection);
		this.publishState(agentState, session);
		this.emitConfigChanged(agentState, changes);
	}

	/**
	 * 把一条模型选择落到一只会话袋上：对比现行值，需要时改写袋并整体重写快照。
	 *
	 * {@link Agent.applyModelSelection} 与 {@link Agent.createAndPrompt} 共用的核心——两处以同一套
	 * 规则记录选择，规则不复制。这里的写入只有袋与文件：快照从袋上整体重写（`flushState`），事件帧
	 * 与状态发布留给调用方——出生时的选择没有可报告的听众。
	 *
	 * 现行的选择不只是记录的那个：没人选过模型的会话也有一条——设置的默认，组合方式与每次读取完全
	 * 一样（ADR-0013）——而只点名档位的手势必须连带指名那一行才记录得下来。所选模型没有容身的档位
	 * 被拒绝而不是被钳制，因为调用方是输入框、它提供的就是它要挪去的那行的档位；"off" 是例外，总是
	 * 接受，因为它表示「这个模型最安静的样子」。
	 *
	 * 返回只带变动字段的变更集：换名的行、挪动的档位，一个都没动时是空表——调用方据此保持沉默。
	 */
	private writeModelSelection(session: Session, selection: ModelSelection): { model?: string; thinkingLevel?: string } {
		const setting = session.settings;
		const inForce = this.resolvedSettings(session);
		const previousName = setting.model?.name ?? inForce.model.config.name;
		const previousLevel = normalizeThinkingLevel(setting.model?.thinkingLevel ?? inForce.model.thinkingLevel);

		const name = selection.model ?? previousName;
		const userModel = this.modelManager.getModelConfigList().find((userModel) => userModel.name === name);
		if (userModel === undefined) throw new Error(`Unknown model: ${name}`);

		// 选择是客户端的选择，按到达时的原样写到会话自己的 setting 上：行的名字、该行此刻应答的
		// wire id，以及调用方点名的档位或已在生效的那个。wire id 随写入一起走，因为这*就是*那次写入
		// （ADR-0013）：载着它的袋在本函数返回的那一刻就被丢掉，而磁盘格式只在两个名字都在场时才记
		// 一行——不带 id 的写入会让文件里根本没有模型，下一次重放会答「从未选择过」。
		const renamed = previousName !== userModel.name;
		setting.model = {
			// 换名时连它所属的 wire id 一起丢掉；该行自己的 id 无论如何都会在下面补上位置。
			...(renamed ? {} : setting.model),
			name: userModel.name,
			modelId: userModel.id,
			thinkingLevel: selection.thinkingLevel ?? normalizeThinkingLevel(setting.model?.thinkingLevel),
		};
		// 快照从袋上整体重写，这就是为什么一次调用就是完整的写入：上面那个 setter 留在袋上的，正是
		// 文件此后必须持有的东西。
		this.sessionManager.flushState(session);

		return {
			...(setting.model.name === previousName ? {} : { model: userModel.name }),
			...(normalizeThinkingLevel(setting.model.thinkingLevel) === previousLevel
				? {}
				: { thinkingLevel: setting.model.thinkingLevel }),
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
	applyConfig(id: string, patch: ConfigPatch): void {
		const session = this.sessionManager.open(id);
		const held = this.agentStateMap.get(id);
		const seatBefore = this.resolvedSettings(session).mode;
		if (patch.mode !== undefined) {
			// `null` 是「回到默认」的手势：指针缺席就是默认模式的落盘形态。字符串必须是一个存在的
			// 预设——指向没人定义过的模式的补丁被说出来，而不是按全局默认悄悄跑。
			const mode = patch.mode === null ? undefined : patch.mode;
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
			...(patch.steeringMode === undefined ? {} : { steeringMode: patch.steeringMode }),
			...(patch.followUpMode === undefined ? {} : { followUpMode: patch.followUpMode }),
		});
		const sessionDefaults = this.sessionManager.sessionDefaults();
		// 队列在袋上活着：有袋才就地换模式；表上没有袋的会话什么都不用挪——下一次运行装配时，
		// 队列带着此刻的模式出生。
		if (held !== undefined) {
			held.live.steeringQueue.mode = sessionDefaults.steeringMode;
			held.live.followUpQueue.mode = sessionDefaults.followUpMode;
		}
		const after = this.sessionManager.open(id);
		const agentState = held ?? this.liveHalfOf(after);
		this.publishState(agentState, after);
		// 座位没动就不报告——重发现行值的补丁不得声称任何东西变了。`null` 显式携带「回到默认」，
		// 因为 JSON 丢掉 undefined。
		const seatAfter = this.resolvedSettings(after).mode;
		this.emitConfigChanged(agentState, {
			...(patch.mode === undefined || seatAfter === seatBefore ? {} : { mode: seatAfter ?? null }),
		});
	}

	// ---------------------------------------------------------------------------- 审批

	/**
	 * 会话记录 仍在等的工具调用，以审批流看到的形状。
	 *
	 * 从账本派生、从不持有（ADR-0005 §5）：一个正在等的审批*就是*视图里的悬空调用，答案经 REST 抵达
	 * 关闭它。运行在飞时一个都不报——在飞的调用是一个正在落地的结果，不是等人的问题；等答案的调用
	 * 是那些运行已经结束的。
	 */
	private danglingApprovals(session: Session): PendingApproval[] {
		return danglingApprovalsOf(session.messages);
	}

	/**
	 * 本会话此刻在等的全部工具调用，以审批流看到的形状。只读。
	 *
	 * 与 {@link hasPendingApproval} 是同一份派生的两种读法；端点用它一次核对整批答案是否覆盖了
	 * 全部问题——三个调用一起停在门口时，三个答案必须一起回来，否则恢复遍会把没答的那些当作孤儿
	 * 关闭，用户按下的「允许」就只兑现了三分之一。
	 */
	pendingApprovals(id: string): PendingApproval[] {
		if (this.agentStateMap.get(id)?.live.activeRun !== undefined) return [];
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
	 * 批是端点的单位，不是会话的单位：一次模型响应停在门口可以留下多个悬空调用，而恢复遍只认这次
	 * 答案点名的那些，其余一律当孤儿关闭。所以端点把一批放在同一次调用里送进来，运行从同一个恢复遍
	 * 里为每个调用找到自己的答案。
	 *
	 * 没有任何东西在等的 id 被忽略：调用方先检查过、又回答了它。答案没有点名的悬空调用由恢复遍作为
	 * 孤儿关闭——这正是崩溃留下多个调用时，恢复后的请求仍对供应商合法的原因。
	 */
	async respondApprovals(id: string, answers: Record<string, ToolCallAnswer>): Promise<void> {
		const session = this.sessionManager.open(id);
		// 停驻的袋通常已在表上；进程重启之后它不在——恢复运行在这里装配自己的袋（外界不创建）。
		// 装配让出的窗口里若已有运行在飞，本答案保持沉默，与下面的在飞分支同一个答案。
		const agentState = await this.assembleAgentStateBySession({ session });
		if (agentState.live.activeRun !== undefined) return;
		// 一次重放服务整批：答案在它里面查，grant 让每个调用穿过闸门与工具本身重跑。
		const pending = new Set(this.danglingApprovals(session).map((call) => call.toolCallId));
		const accepted: Record<string, ToolCallAnswer> = {};
		for (const [toolCallId, answer] of Object.entries(answers)) {
			if (pending.has(toolCallId)) accepted[toolCallId] = answer;
		}
		if (Object.keys(accepted).length === 0) return;
		// 在运行开始之前说出：调用本身保持悬空，直到运行的恢复遍关闭它们。
		this.publishState(agentState, session);
		await this.run({ agentState, session, start: { answers: accepted } });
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
	 * 用「无人回答」的理由关闭每一个未答的工具调用。
	 *
	 * 理由随答案进入 会话记录：每个被关闭调用的工具结果说的是实际发生了什么——运行被中止、没有
	 * 窗口回答——而不是「按下 deny」写下的同一句话，那会把一次弃置记录成一个选择。
	 *
	 * 只有空闲的会话关闭任何东西：运行中途悬空的调用是引擎自己正要写的结果，在这里关闭会把答案写
	 * 两遍。
	 *
	 * 队列随之清空。被挂起的运行保有自己的队列，因为它等的那次恢复运行正是会取走它们的；本函数就是
	 * 「不会有恢复运行了」的通告，所以被接受的东西将永远无人取走——一个没人会降低的深度，是会话在
	 * `settle` 上永远等不完的原因。
	 */
	private denyAllApprovals(id: string, reason: string): void {
		// 表不持有的 id 无袋可写——abort 等待运行安顿的窗口里，跑完的袋可能已经出表——而那种
		// 结束路径为被砍的调用合成过结果，没有悬空可 deny。立即返回。
		const agentState = this.agentStateMap.get(id);
		if (agentState === undefined) return;
		if (agentState.live.activeRun !== undefined) return;
		const session = this.sessionManager.open(id);
		const dangling = this.danglingApprovals(session);
		if (dangling.length === 0) return;
		for (const call of dangling) this.appendDanglingResult(agentState, session, call, { approved: false, reason });
		// 弃置清扫是一个停驻会话的阅读终点：不会再有恢复运行，suspended 标志再没有可说的——而它若
		// 一直立着，会让状态自己的驱逐永远被拒（判据读这个标志）。
		agentState.live.suspended = false;
		// 快照的显示缓存跟随标志：这里没有运行来清扫它。
		this.sessionManager.setPendingApproval(session, false);
		if (this.dropQueued(agentState)) this.emitQueueUpdate(agentState);
		this.publishState(agentState, session);
	}

	/** 写下关闭一个悬空调用的结果，并像一次真实的执行那样说出它的开始与结束。 */
	private appendDanglingResult(
		agentState: AgentState,
		session: Session,
		call: PendingApproval,
		answer: { approved: boolean; reason?: string },
	): void {
		const text = answer.approved
			? `The user approved running ${call.toolName}. Issue the call again to run it.`
			: answer.reason ?? `The user denied permission to run ${call.toolName}.`;
		// 关闭这件事必须自己说话：批量拒绝没有恢复运行跟着，而窗口的等待卡片由执行事件收尾——
		// 没有这两个事件，那张卡片将无所等待地等下去。与恢复遍的合成结果同形：先开始，后结束。
		this.emitEvent(agentState, {
			type: "tool_execution_start",
			toolCallId: call.toolCallId,
			toolName: call.toolName,
			args: call.args,
		});
		const message: Message = {
			role: "toolResult",
			toolCallId: call.toolCallId,
			toolName: call.toolName,
			content: [{ type: "text", text }],
			details: {},
			isError: !answer.approved,
			timestamp: Date.now(),
		};
		this.appendMessageEntry(agentState, session, message);
		this.emitEvent(agentState, {
			type: "tool_execution_end",
			toolCallId: call.toolCallId,
			toolName: call.toolName,
			result: createErrorToolResult(text),
			isError: true,
		});
	}

	/**
	 * 被设置标记为需要审批的工具是否仍需要用户的答案。
	 *
	 * 这是闸门的裁决，不是它的措辞：返回的只是这个调用此刻可否运行。在结束重启语义下，需要答案的
	 * 调用既得不到 block 也得不到结果——`before_tool` 闸门把这个答案变成结束运行、让调用在账本里
	 * 悬空的 suspend，答案经 REST 抵达、启动关闭它的恢复运行。映射不闸的工具不经询问直接运行。
	 */
	async authorize(id: string, name: string, _toolCallId: string, _args: unknown): Promise<boolean> {
		return this.approvalsOf(this.sessionManager.open(id))[name] === true;
	}

	// ---------------------------------------------------------------------------- 等待与收尾

	/**
	 * 等当前运行结束、它的写入落盘，而不停下任何东西。已空闲的运行立即返回。
	 *
	 * 排队消息是接受它的那次运行的一部分，所以运行被取到尽头：一轮安顿时队列仍可能非空，而这正是
	 * 等「会话记录 已完整」的调用方绝不能在其上 resolve 的情况。{@link Agent.close} 先停运行，
	 * 这正是它能终止的原因。
	 *
	 * 被闸门结束的运行视为已安顿、不被等待：它的队列留给恢复运行，`stillBusy` 把悬空调用读作
	 * 「一个问题，不是工作」——与 {@link Agent.close} 把可停驻的调用留给人的读法相同。没有这条，一
	 * 个停驻的会话在安顿它的每个调用方眼里都像是忙的——首当其冲的是上面 hub 的收割。
	 *
	 * 待处理的重试同样是运行的一部分，所以等它而不是绕过它：重试在引擎正 await 的那条流里跑，这
	 * 让 agent 在整个退避期间都非空闲，条件放在这里，正是为了那件事万一变化时这一点仍然成立。
	 */
	private async settle(id: string): Promise<void> {
		// 表不持有的 id 无运行可等——跑完即散的袋正是这样离开的——立即返回，与 {@link Agent.close}
		// 对空无的读法相同。
		const agentState = this.agentStateMap.get(id);
		if (agentState === undefined) return;
		// 经闭包读取：运行槽位在下面的 await 之间被重新赋值，在它们之前取的窄化会让检查器断定
		// 这个槽位在此处永远为空。
		const stillBusy = (): boolean =>
			(agentState.live.followUpQueue.size > 0 && this.danglingApprovals(this.sessionManager.open(id)).length === 0) ||
			agentState.live.retrying === true;
		for (;;) {
			// 每一轮先读一次槽位：有运行就等它自己的 promise——被动的、不占任何循环的等待。运行
			// 需要宏任务推进它的 I/O，任何微任务自旋都会饿死它，所以这里绝不做 `while` 自旋：
			// 落定与清槽在 finishRun 里是同一拍（resolve 之后同步置空），await 的延续看见的必是
			// 清空之后的表。
			const run = agentState.live.activeRun;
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
		const agentState = this.agentStateMap.get(id);
		if (agentState === undefined) return;
		agentState.live.activeRun?.abortController.abort();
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
		await Promise.all([...this.agentStateMap.keys()].map((id) => this.close(id)));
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
	private emitConfigChanged(
		agentState: AgentState,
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
		this.emitEvent(agentState, { type: "config_changed", ...changes });
	}

	// ---------------------------------------------------------------------------- 事件契约
	//
	// 运行报告的每件事在这里落盘并扇出——引擎经自己的 `emit` sink 调用它，与命令面的发布（abort /
	// branchTo / denyAllApprovals）是同一份窗口契约的两半。引擎与其机件是本类的方法与本文件的
	// 文件级函数（ADR-0016）。

	/**
	 * 运行的事件 sink：落盘运行报告的东西，并把它传下去。
	 *
	 * 落盘、清队列、投影的组合政策与命令面的发布（abort / branchTo / denyAllApprovals）同住本文件
	 * ——它们是同一份窗口契约的两半，两个实现者分居两文件就会漂移。这是
	 * 运行唯一的监听者——loop await 它，这正是运行只在写入落地之后才算安顿的原因——运行的瞬态
	 * 是这个处理器的闭包，而不是会话上的任何东西。它也是引擎不需要自己的监听者注册表的原因。
	 */
	private async dispatchEvent(agentState: AgentState, session: Session, event: AgentEvent): Promise<void> {
		const live = agentState.live;
		if (event.type === "message_update") {
			// 热路径：每个供应商 delta 一个事件。留住运行中的消息，供必须把错过的文本交给中途挂上来的
			// 用户的 baseline 使用；只发布自上一帧以来动了的部分。这里什么都不写——消息结束时才落盘。
			live.partial = event.message;
			const delta = messageDeltaOf(event);
			if (delta !== undefined) this.emitEvent(agentState, { type: "message_update", delta });
			return;
		}
		if (event.type === "message_end" || event.type === "agent_end") live.partial = undefined;
		if (event.type === "message_end") {
			// 回显从不落盘 user 消息：每一条到达引擎时都已经写好——运行开始前的 prompt，取走时的排队
			// 消息。引擎通告的其余东西没有别的写者，在这里按现状写下——落到这里时内容已是定稿（写边界
			// 是最后一次改写）。
			if (event.message.role !== "user") {
				this.appendMessageEntry(agentState, session, event.message);
			}
		}
		if (event.type === "agent_end" && !live.suspended) {
			// 仍在队列里的消息是运行从未抵达的——一次 abort、一场失败、一条恰在引擎停止寻找的时刻到达
			// 的 prompt。没有人会取走它，而发送契约是 fire-and-forget：它随运行而去，队列清空、深度
			// 归零，这正是 `settle()` 所等的。见 `dropQueued`。
			//
			// 被闸门结束的运行是唯一的例外，在这里检查而不只在 `run` 的 `finally` 里，因为这里先触发：
			// 恢复运行会取走这一次留下的东西，所以深度保持不降、窗口继续显示它。
			if (this.dropQueued(agentState)) this.emitQueueUpdate(agentState);
		}
		this.emitEvent(agentState, event);
		if (event.type === "message_start" || event.type === "message_end" || event.type === "turn_end") {
			this.publishState(agentState, session);
		}
	}
}

// ---------------------------------------------------------------------------- 写边界：一条工具结果落账前的最后一道长度闸
//
// 唯一读者是类里的 `finalizeToolResult`——工具执行完、`after_tool` 定稿之后、写进账本之前那次裁决的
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
export function boundToolContent(content: ToolResultContent): ToolResultContent | undefined {
	if (contentBytes(content) <= MAX_TOOL_RESULT_BYTES) return undefined;

	let remaining = MAX_TOOL_RESULT_BYTES;
	return content.map((block) => {
		if (block.type !== "text") return block;
		const budget = Math.max(0, remaining - NOTICE_RESERVE_BYTES);
		const { text } = truncate(block.text, charsForBytes(block.text, budget));
		remaining = Math.max(0, remaining - Buffer.byteLength(text));
		return { ...block, text };
	});
}

function contentBytes(content: ToolResultContent): number {
	let bytes = 0;
	for (const block of content) if (block.type === "text") bytes += Buffer.byteLength(block.text);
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
// 「这个引擎事实值得发多大一帧」这条规则的两半：消息的字符与工具输出的字符。两个消费者都在本文件
// 里（`dispatchEvent` 的热路径与它的工具 update sink），所以它们住在这里而不是单独一个文件——同一
// 条规则的两半被拆到两个文件里，下一次改一条流的帧形状时另一条不会跟着动。纯函数：不持有状态、
// 不碰存储、不发事件。唯一的状态——工具两次发布之间窗口显示的那个字符串（`shown`）——活在
// `emitToolExecutionUpdate` 的闭包里，因为它只活一次调用的长度。

/**
 * 引擎一条 `message_update` 值得的 delta，对不带字符的帧返回 `undefined`。
 *
 * start/end 帧和 tool call 的 delta 都被丢弃：block 边界不需要自己的帧——一个 block 的第一个
 * delta 就是它在窗口里打开的时刻——而 tool call 的卡片由 tool 事件构建，那些事件带的是参数和
 * result，不是正在拼装的 JSON。空 delta 同理被丢：它没有任何帧能携带的内容。
 *
 * 整条 partial 消息不进这个投影：它留给 `message_start` / `message_end`，以及中途接入时基线里的
 * `snapshot.partial`（`dispatchEvent` 用它填 `live.partial`，窗口靠它画出后续 delta 要续写的那句话）。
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
// 一次运行的文件级机件（ADR-0016 随引擎一并搬入）：一轮的流、一个工具批、恢复遍，以及它们之间
// 传递的形状。它们不持有会话，把两个工具调用闸门当作运行递进来的那对回调（{@link ToolChain}），
// 这正是它们是一组函数而不是方法的原因。恢复机件被导出，因为它是 smoke 直接驱动的契约
// （ADR-0005 §5）；其余为本模块私有。

/** 一次运行的事件去向。被 await，所以运行只在它发出的东西被处理完之后才安顿。 */
type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
	/**
	 * 闸门挂起了这个批：它停下的那个调用与其后的每个调用都没有结果，运行不再发请求就结束——闸门
	 * 等的答案从任何运行之外抵达，宿主经一次恢复运行续上这些调用。
	 */
	suspended?: boolean;
};

/**
 * 一个过了闸门与 schema 的调用：跑什么、用哪些参数。
 *
 * 它点名工具并携带参数；不携带工具对象。执行时名字经 {@link ToolChain.executeTool} 到表上再解析
 * 一次，所以跑的是表的实例而不是早先取到的引用（表是只增的，两者本就是同一对象——`ToolManager`
 * 自己的 `execute`，ADR-0011）。
 */
type PreparedToolCall = {
	kind: "prepared";
	toolCall: ToolCall;
	args: unknown;
};

type SuspendedToolCall = {
	kind: "suspended";
};

type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: ToolResult<unknown>;
	isError: boolean;
};

type ExecutedToolCallOutcome = {
	result: ToolResult<unknown>;
	isError: boolean;
};

type ToolUpdateSink = (partialResult: ToolResult<unknown>) => Promise<void> | void;

type FinalizedToolCallEntry = ToolCallOutcome | (() => Promise<ToolCallOutcome>);

/**
 * 从模型流式读取一条 assistant 响应，进 会话记录、出 sink。
 *
 * 请求经模型端口发出（票 01：模型不再自带传输，编排层把「开 outer 流 + 泵重试」的编排半以
 * `requestStream` 递进来）。工具作为参数、而不是作为消息抵达请求，所以这次请求提供的集合在这里
 * 声明：`toToolDeclaration` 保留名字、描述与 schema，丢掉其余。system prompt 留在调用方放它的地方
 * ——开头的 system 消息——请求不带显式 `system` 时传输从那里读。
 */
async function streamAssistantResponse(
	context: Context,
	model: Model,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	requestStream: (
		model: Model,
		context: Context,
		options: ModelPortRequestOptions | undefined,
	) => AssistantMessageEventStream,
): Promise<AssistantMessage> {
	const requestContext: Context = {
		messages: context.messages,
		tools: context.tools.map((tool) => toToolDeclaration(tool)),
	};

	const assistantMessageEventStream = requestStream(model, requestContext, {
		// 行的密钥，在这里说出而不是只由模型携带：这条请求走引擎路径——经 requestStream 进编排半、
		// 重试泵（pumpAttempts）骑在流上——密钥从模型行抄进 options 随请求抵达端口。
		apiKey: model.apiKey,
		signal,
	});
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
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: { ...partialMessage } });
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
					context.messages[context.messages.length - 1] = partialMessage;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage },
					});
				}
				break;

			case "done":
			case "error": {
				const finalMessage = await settled();
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emit({ type: "message_start", message: { ...finalMessage } });
				}
				await emit({ type: "message_end", message: finalMessage });
				return finalMessage;
			}
		}
	}

	const finalMessage = await settled();
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emit({ type: "message_start", message: { ...finalMessage } });
	}
	await emit({ type: "message_end", message: finalMessage });
	return finalMessage;
}

/**
 * 判一条被输出 token 上限截断的 assistant 消息里所有工具调用失败。
 *
 * 流式工具调用参数由尽力而为的 JSON 抢救解析器定稿，所以被截断的消息可能给出参数能解析、能过校验、
 * 但暗中不完整的工具调用。它们没有一个可以安全执行；逐个报错，让模型重新发出。
 */
async function failToolCallsFromTruncatedMessage(
	toolCalls: ToolCall[],
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolResultMessageList: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const finalized: ToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		toolResultMessageList.push(toolResultMessage);
	}
	return { messages: toolResultMessageList, terminate: false };
}

/**
 * 一个运行可凭这个名字调用的实例，前提是本请求声明过它。
 *
 * 解析只对着 {@link ToolChain.declared} 按名查——「模型被告知什么与它可以运行什么」的不变量更硬：
 * 调用只能解析到本请求声明过的工具。声明的元素是表自己的实例（ADR-0011），所以这里拿到的与
 * `ToolManager.execute` 内部解析到的是同一个对象。`undefined` 是两个调用方都当作「不是本次运行会
 * 做的调用」的答案：一个以未知名字一贯得到的那条错误关闭它，另一个让它的模式不参与批的调度决策。
 */
function declaredToolOf(declared: readonly Tool<any>[], name: string): Tool<any> | undefined {
	return declared.find((tool) => tool.name === name);
}

/**
 * context 里没有工具结果消息回答的工具调用，按 会话记录 顺序。
 *
 * 调用悬空，是它的运行在结果落地之前就结束——一场崩溃，或结束重启的审批闸门，它有意让自己停下的
 * 调用无人回答。无论哪种，携带它的供应商请求都是非法的，这正是每次运行都在第一个请求之前关闭它
 * 找到的东西的原因。
 */
export function danglingToolCallsOf(messages: Message[]): DanglingToolCall[] {
	const danglingToolCallList: DanglingToolCall[] = [];
	const answered = new Set<string>();
	for (const message of messages) {
		if (message.role === "toolResult") {
			answered.add(message.toolCallId);
			continue;
		}
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			danglingToolCallList.push({ toolCall: block, assistantMessage: message });
		}
	}
	return danglingToolCallList.filter(({ toolCall }) => !answered.has(toolCall.id));
}

/**
 * 同一个派生，以审批流看到的形状（`PendingApproval`）：横幅、端点的 409 检查、deny 清扫读它。
 *
 * 与上面那个不同，这里只扫链尾。视图是根到 leaf 的一条链，链中间每条 assistant 消息的每个 call
 * 都必有回答它的 result——否则当初那次请求过不去传输层，这条分支也长不出后续消息；压缩的切点钉在
 * turn 起点（compaction 的 `findCutPoint`）、截短与清空只改内容不删消息，都不拆这一对。所以从
 * leaf 往回扫，遇到的第一条 assistant 就是唯一可能悬空的那条，在它身上收工即可。
 * `danglingToolCallsOf` 没有这个自由：它要完整集合，漏一个，恢复遍之后的第一个请求就是非法的。
 * 哪天视图允许在一条 assistant 之后不先补结果就续写（例如一个跳过恢复的开关），这条假设失效，
 * 这里要退回全量遍历。
 *
 * 派生态，从不持有（ADR-0005 §5）：一条等待中的审批*就是*悬空的调用——run 已结束、result 还没
 * 落盘、回答经 REST 到达来收尾——所以不养一份要和文件保持同步的内存清单。被清空的 result 不算
 * 悬空：清空只掏空模型看到的内容，消息本身还在视图里回答它的 call。倒序收集还顺带收紧了一处
 * 语义：只有 call *之后*落下的 result 才算回答它。运行在飞时不读——那是一个正在落地的结果，不是
 * 等人的问题，由调用点自己判断。
 */
function danglingApprovalsOf(messages: readonly Message[]): PendingApproval[] {
	const answered = new Set<string>();
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		if (message.role === "toolResult") {
			answered.add(message.toolCallId);
			continue;
		}
		if (message.role !== "assistant") continue;

		const pendingApprovalList: PendingApproval[] = [];
		for (const block of message.content) {
			if (block.type !== "toolCall" || answered.has(block.id)) continue;
			pendingApprovalList.push({
				toolCallId: block.id,
				toolName: block.name,
				args: block.arguments,
				summary: describeToolCall(block.name, block.arguments),
			});
		}
		return pendingApprovalList;
	}
	return [];
}

/** 由三件当前事实算出一个阶段；重试是「在跑」的子状态，闸门后的运行已经结束。 */
function phaseOf(running: boolean, retrying: boolean, pendingApprovals: number): SessionPhase {
	if (running) return retrying ? "retrying" : "running";
	return pendingApprovals > 0 ? "awaiting_approval" : "idle";
}

/**
 * 阶段是否表示有运行在飞。
 *
 * `retrying` 是 `running` 的子状态——退避结束后的重试仍在同一次运行里。窗口的"停止"按钮、
 * 分支移动的拒绝、脚本对"这次运行跑完了没有"的等待，问的都是这一个谓词。
 */
export function isBusyPhase(phase: SessionPhase): boolean {
	return phase === "running" || phase === "retrying";
}

/**
 * 在第一个请求之前，关闭运行带着进来的悬空调用。
 *
 * 结束重启架构的恢复机件（ADR-0005 §5）：答案用它自己关闭调用——grant 让调用走与活跃批相同的步骤
 * 重跑（闸门、校验、执行、`afterToolCall`），所以恢复的调用与模型刚发出的无从区分；deny 合成它的
 * reason 点名的结果。没有答案点名的调用，在 `enablePendingToolRecovery` 允许时以合成的错误结果
 * 关闭。每个被关闭的调用发出活跃批中的对应者会发出的事件，所以窗口与 store 获知它的方式与其他
 * 工具结果一样。
 *
 * 恢复中途再次挂起的闸门——本次运行据以恢复的 grant 并未真正过闸——让恢复原地停下：其余调用保持
 * 悬空、调用方不发请求结束运行，恰如活跃批的 suspend。
 *
 * 导出，因为它是引擎里宿主可以不用一次运行就驱动的唯一部分：钉住这份契约的 smoke 用一组悬空调用、
 * 一组答案、与一次运行的工具链调用它——没有编排层、没有自己的运行。恢复本身是一次运行，所以闸门、
 * 解析与执行像这条链上处处一样以 {@link ToolChain} 抵达：不经过 context。
 */
export async function recoverPendingToolCalls(
	dangling: DanglingToolCall[],
	recovery: RunRecoveryOptions | undefined,
	chain: ToolChain,
	run: ToolRunContext,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const answers = recovery?.answers ?? {};
	const enabled = recovery?.enablePendingToolRecovery !== false;
	const toolResultMessageList: ToolResultMessage[] = [];

	for (const { toolCall } of dangling) {
		const answer = answers[toolCall.id];
		if (answer !== undefined && answer.approved) {
			const preparation = await prepareToolCall(chain, toolCall, signal);
			if (preparation.kind === "suspended") {
				return { messages: toolResultMessageList, terminate: true, suspended: true };
			}
			await emit({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			});
			let finalized: ToolCallOutcome;
			if (preparation.kind === "immediate") {
				finalized = { toolCall, result: preparation.result, isError: preparation.isError };
			} else {
				const executed = await executePreparedToolCall(
					preparation,
					chain,
					run,
					signal,
					emitToolExecutionUpdate(toolCall, emit),
				);
				finalized = await finalizeExecutedToolCall(preparation, executed, chain);
			}
			await emitToolExecutionEnd(finalized, emit);
			const toolResultMessage = createToolResultMessage(finalized);
			await emitToolResultMessage(toolResultMessage, emit);
			toolResultMessageList.push(toolResultMessage);
			continue;
		}
		// 关掉开关是宿主亲自接管这些调用：它们原样发给供应商，这里不为它们合成任何东西。
		if (answer === undefined && !enabled) continue;
		const text =
			answer !== undefined
				? answer.reason ?? `The user denied permission to run ${toolCall.name}.`
				: `Tool call "${toolCall.name}" was left unanswered: the run that issued it ended before a result landed. Issue the call again if it is still needed.`;
		toolResultMessageList.push(await synthesizeToolResult(toolCall, text, emit));
	}
	return { messages: toolResultMessageList, terminate: true };
}

/** 用合成的错误结果关闭一个未答调用，带上活跃批会带的事件。 */
async function synthesizeToolResult(
	toolCall: ToolCall,
	text: string,
	emit: AgentEventSink,
): Promise<ToolResultMessage> {
	await emit({
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: toolCall.arguments,
	});
	const finalized: ToolCallOutcome = {
		toolCall,
		result: createErrorToolResult(text),
		isError: true,
	};
	await emitToolExecutionEnd(finalized, emit);
	const toolResultMessage = createToolResultMessage(finalized);
	await emitToolResultMessage(toolResultMessage, emit);
	return toolResultMessage;
}

/**
 * 执行一条 assistant 消息发出的工具调用：其中任何一个如此说时就串行，否则并行。两条路径都按源顺序
 * 准备调用、把结果写成消息。
 *
 * 模式从声明的实例上读：一个调用的行为是工具的属性，而实例是本请求声明过的东西（ADR-0016 的解析
 * 不变量）。只为本次运行可调用的调用读它——会话已关掉的名字在开始之前就以错误作答，否则让它的模式
 * 参与调度，会让整批围绕一个永不运行的调用安排（一个被禁用的 `bash` 把读批变成串行，正是让它成为
 * 一个判断而非一次查找的案例）。
 */
async function executeToolCalls(
	assistantMessage: AssistantMessage,
	chain: ToolChain,
	run: ToolRunContext,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((block): block is ToolCall => block.type === "toolCall");
	const hasSequentialToolCall = toolCalls.some(
		(tc) => declaredToolOf(chain.declared, tc.name)?.executionMode === "sequential",
	);
	if (hasSequentialToolCall) {
		return executeToolCallsSequential(assistantMessage, toolCalls, chain, run, signal, emit);
	}
	return executeToolCallsParallel(assistantMessage, toolCalls, chain, run, signal, emit);
}

async function executeToolCallsSequential(
	assistantMessage: AssistantMessage,
	toolCalls: ToolCall[],
	chain: ToolChain,
	run: ToolRunContext,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCallOutcomeList: ToolCallOutcome[] = [];
	const toolResultMessageList: ToolResultMessage[] = [];

	for (const toolCall of toolCalls) {
		// 在被通告之前准备：被挂起的调用从不被通告——闸门在它那里结束了运行，不写结果，事件保持
		// 沉默，窗口不会为一个从未运行的调用显示卡片。该调用与批中它之后的一切保持未答。
		const preparation = await prepareToolCall(chain, toolCall, signal);
		if (preparation.kind === "suspended") {
			return { messages: toolResultMessageList, terminate: true, suspended: true };
		}
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		let finalized: ToolCallOutcome;
		if (preparation.kind === "immediate") {
			finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			};
		} else {
			const executed = await executePreparedToolCall(
				preparation,
				chain,
				run,
				signal,
				emitToolExecutionUpdate(toolCall, emit),
			);
			finalized = await finalizeExecutedToolCall(preparation, executed, chain);
		}

		await emitToolExecutionEnd(finalized, emit);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		toolCallOutcomeList.push(finalized);
		toolResultMessageList.push(toolResultMessage);

		if (signal?.aborted) {
			break;
		}
	}

	return {
		messages: toolResultMessageList,
		terminate: shouldTerminateToolBatch(toolCallOutcomeList),
	};
}

async function executeToolCallsParallel(
	assistantMessage: AssistantMessage,
	toolCalls: ToolCall[],
	chain: ToolChain,
	run: ToolRunContext,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedToolCallEntryList: FinalizedToolCallEntry[] = [];
	let suspended = false;

	for (const toolCall of toolCalls) {
		// 与串行路径一样在被通告之前准备：被挂起的调用得不到事件也得不到结果，其后的调用也不再准备。
		// 上面已排队的调用跑完自己——闸门作答时它们已在途中。
		const preparation = await prepareToolCall(chain, toolCall, signal);
		if (preparation.kind === "suspended") {
			suspended = true;
			break;
		}
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
			} satisfies ToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit);
			finalizedToolCallEntryList.push(finalized);
			if (signal?.aborted) {
				break;
			}
			continue;
		}

		finalizedToolCallEntryList.push(async () => {
			if (signal?.aborted) {
				const finalized = {
					toolCall,
					result: createErrorToolResult("Operation aborted"),
					isError: true,
				} satisfies ToolCallOutcome;
				await emitToolExecutionEnd(finalized, emit);
				return finalized;
			}
			const executed = await executePreparedToolCall(
				preparation,
				chain,
				run,
				signal,
				emitToolExecutionUpdate(toolCall, emit),
			);
			const finalized = await finalizeExecutedToolCall(preparation, executed, chain);
			await emitToolExecutionEnd(finalized, emit);
			return finalized;
		});
		if (signal?.aborted) {
			break;
		}
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedToolCallEntryList.map((entry) => (typeof entry === "function" ? entry() : Promise.resolve(entry))),
	);
	const toolResultMessageList: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		toolResultMessageList.push(toolResultMessage);
	}

	return {
		messages: toolResultMessageList,
		terminate: suspended || shouldTerminateToolBatch(orderedFinalizedCalls),
		suspended: suspended || undefined,
	};
}

function shouldTerminateToolBatch(finalizedCalls: ToolCallOutcome[]): boolean {
	return finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true);
}

function prepareToolCallArguments(tool: Tool<any>, toolCall: ToolCall): ToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

/**
 * 解析一个调用的工具，带它走完执行之前的各步。
 *
 * 实例来自 {@link declaredToolOf}，先按名查本请求的声明数组：会话已关掉或本请求未声明的名字在这里
 * 解析成空、以未知名字一贯得到的那句话拒绝——产生它的唯一地方在闸门之前，因为没人能运行的调用不是
 * 该去请求许可的调用。`prepareArguments` 与 schema 校验随后读已解析实例的字段，所以模型参数被它
 * 塑形的 shim 与运行它们的代码是同一个对象。
 *
 * `before_tool` 闸门是运行自己的那条回调（ADR-0016）：suspend 在这个调用处结束运行——这里不为它
 * 写结果，调用方在批上看到 `suspended`、结束运行，恢复运行以稍后抵达的答案关闭调用；与它并存的
 * `block` 会写结果，所以 suspend 胜出。裁决归一化（闸门答案 → 引擎的机械）就住在这里。
 */
async function prepareToolCall(
	chain: ToolChain,
	toolCall: ToolCall,
	signal: AbortSignal | undefined,
): Promise<PreparedToolCall | ImmediateToolCallOutcome | SuspendedToolCall> {
	const tool = declaredToolOf(chain.declared, toolCall.name);
	if (!tool) {
		return {
			kind: "immediate",
			result: createErrorToolResult(`Tool ${toolCall.name} not found`),
			isError: true,
		};
	}

	try {
		const preparedToolCall = prepareToolCallArguments(tool, toolCall);
		const validatedArgs = validateToolArguments(tool, preparedToolCall);
		const decided = await chain.decideBeforeTool({
			sessionId: chain.sessionId,
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: validatedArgs,
		});
		if (signal?.aborted) {
			return {
				kind: "immediate",
				result: createErrorToolResult("Operation aborted"),
				isError: true,
			};
		}
		// 闸门在这个调用处结束了运行：这里不为它写结果——调用方在批上看到 `suspended`、结束运行，
		// 恢复运行以稍后抵达的答案关闭调用。与它并存的 `block` 会写结果，所以 suspend 胜出。
		if (decided?.suspend === true) {
			return { kind: "suspended" };
		}
		if (decided?.block !== undefined) {
			const result = createErrorToolResult(decided.block.reason || "Tool execution was blocked");
			if (decided.terminate === true) {
				result.terminate = true;
			}
			return {
				kind: "immediate",
				result,
				isError: true,
			};
		}
		if (signal?.aborted) {
			return {
				kind: "immediate",
				result: createErrorToolResult("Operation aborted"),
				isError: true,
			};
		}
		return {
			kind: "prepared",
			toolCall,
			args: validatedArgs,
		};
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	}
}

/**
 * 一条 `tool_execution_update` 里能安全差分出去的文本，不能差分时返回 `undefined`。
 *
 * 纯文本 content 上这里的拼接与窗口的 `contentToText` 逐字相同（空块按空串算），所以调用方可以
 * 只发后缀、让窗口追加在它已有的输出后面。掺进推理、图片或工具调用块之后就不再是了——窗口那边
 * 会插标记（`[思考]`、`[图片]`）——那些帧的回答必须是「不知道」，退回完整快照。
 *
 * 与 {@link messageDeltaOf} 是同一条契约的两半：能增量就别重发，判断不了就全量。
 */
function appendableTextOf(content: unknown): string | undefined {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	let text = "";
	for (const block of content) {
		if (typeof block !== "object" || block === null) return undefined;
		const typed = block as { type?: unknown; text?: unknown };
		if (typed.type !== "text") return undefined;
		text += String(typed.text ?? "");
	}
	return text;
}

/**
 * 一次工具调用的 update sink：把工具报的「此刻的全部输出」折成字符增量再发。
 *
 * 工具报的是累积快照（`bash` 每 150ms 一次全串），原样转发等于一次长输出的线上字节随输出长度
 * 平方增长，窗口还得每帧整卡重排——`message_update` 早为同一个病发了 delta，这是它的另一半。
 * 只有「新文本以旧文本开头」才发后缀：回退、替换、以及掺了非文本块的 result 都走完整快照。
 *
 * 基线是**上一帧让窗口显示的那个字符串**，不是上一次报的：一帧非纯文本的全量之后窗口的文本不再
 * 可知（`undefined`），紧接着那次必须再发全量，差分只从一次纯文本全量之后开始。文本没动则什么也
 * 不发——重复报同一个计数（`glob` 的「N matches」）不该占一帧。闭包的生命就是这次调用：三个调用
 * 点都现造一个 sink，所以没有跨调用、跨会话的残留。
 */
function emitToolExecutionUpdate(toolCall: ToolCall, emit: AgentEventSink): ToolUpdateSink {
	let shown: string | undefined;
	return (partialResult) => {
		const text = appendableTextOf(partialResult.content);
		if (text !== undefined) {
			if (text === shown) return;
			if (shown !== undefined && text.startsWith(shown)) {
				const textDelta = text.slice(shown.length);
				shown = text;
				return emit({
					type: "tool_execution_update",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					args: toolCall.arguments,
					textDelta,
				});
			}
		}
		shown = text;
		return emit({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
	};
}

/** {@link runToolCall} 的 options。 */
interface RunToolCallOptions {
	/** 一次运行的工具链：闸门、解析与执行（ADR-0016）。 */
	chain: ToolChain;
	/** 本调用自己的运行值：它施展的目录与它运行在下的 bash 超时。 */
	run: ToolRunContext;
	signal?: AbortSignal;
	onUpdate?: ToolUpdateSink;
}

/**
 * 让一个工具调用走与模型发出的调用相同的步骤：参数准备、schema 校验、`before_tool` 闸门、执行、
 * `after_tool` 闸门。不发事件、不加消息。会调用其他工具的工具用它，让闸门（例如权限检查）也作用于
 * 那些调用。
 *
 * 工具失败从不 reject：未知工具、校验错误、被阻止的调用、抛出的错误都以 `isError: true` 返回。
 * 本构建尚无任何东西调用它——想嵌套另一个调用的工具会——所以它留在本文件内部而不导出。
 */
async function runToolCall(toolCall: ToolCall, options: RunToolCallOptions): Promise<ToolCallOutcome> {
	const { chain, run, signal } = options;
	const preparation = await prepareToolCall(chain, toolCall, signal);
	if (preparation.kind === "immediate") {
		return { toolCall, result: preparation.result, isError: preparation.isError };
	}
	// 嵌套调用没有批可挂起、也没有自己的运行可结束，所以 suspend 以它本来的错误结果回来：工具没有
	// 运行，调用方看得到原因。
	if (preparation.kind === "suspended") {
		return {
			toolCall,
			result: createErrorToolResult(`Tool call "${toolCall.name}" was suspended before it ran`),
			isError: true,
		};
	}
	const executed = await executePreparedToolCall(
		preparation,
		chain,
		run,
		signal,
		options.onUpdate ?? (() => {}),
	);
	return finalizeExecutedToolCall(preparation, executed, chain);
}

/**
 * 运行一个过了闸门的调用，经 {@link ToolChain.executeTool} 执行。
 *
 * 名字在这里解析、不随 `prepared` 携带，所以生产代码里唯一的 `Tool.execute` 调用就是表自己的
 * （`ToolManager.execute`，ADR-0011）：引擎拥有的是围绕一次调用的编排——update sink、abort signal、
 * 以及把一次抛出变成模型可读的错误结果。此时仍未知的名字是上游的 bug（闸门先解析），落在同一个
 * catch 里、同样以错误结果收场。
 */
async function executePreparedToolCall(
	prepared: PreparedToolCall,
	chain: ToolChain,
	run: ToolRunContext,
	signal: AbortSignal | undefined,
	onUpdate: ToolUpdateSink,
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];
	let acceptingUpdates = true;

	try {
		const result = await chain.executeTool(
			prepared.toolCall.name,
			prepared.toolCall.id,
			prepared.args,
			run,
			signal,
			(partialResult) => {
				if (!acceptingUpdates) return;
				updateEvents.push(Promise.resolve(onUpdate(partialResult)));
			},
		);
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return { result, isError: result.isError === true };
	} catch (error) {
		acceptingUpdates = false;
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
		};
	} finally {
		acceptingUpdates = false;
	}
}

/**
 * `after_tool` 闸门之后一次工具调用的定稿。闸门的改写即定稿（ADR-0016）：消息带着恰是那个内容
 * 写下——改写是对这个结果唯一会存在的版本的一次裁决，在结果诞生的那一刻作出。
 *
 * 闸门的答案是回调、不是包装方法，所以这里只剩它真正能改的那一件事：content。想约束结果的 hook
 * 自己归档全文（`archiveToolResult`、`context/spill.ts`）并把路径放进它返回的东西；写边界的兜底
 * （fanout 的 `finalizeToolResult`）仍会接住没人约束过的结果。
 */
async function finalizeExecutedToolCall(
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	chain: ToolChain,
): Promise<ToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;

	try {
		const decided = await chain.decideAfterTool({
			sessionId: chain.sessionId,
			toolCallId: prepared.toolCall.id,
			toolName: prepared.toolCall.name,
			content: result.content,
			isError,
		});
		if (decided?.content !== undefined) {
			// 结构化内容没有随 content 一起被替换，可能已与它不再匹配。
			result = { ...result, content: decided.content };
			delete result.structuredContent;
		}
	} catch (error) {
		result = createErrorToolResult(error instanceof Error ? error.message : String(error));
		isError = true;
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
	};
}

function createErrorToolResult(message: string): ToolResult<unknown> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(finalized: ToolCallOutcome, emit: AgentEventSink): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
	});
}

function createToolResultMessage(finalized: ToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		// 无类型工具可以返回没有 content 的结果；规范化，让 null 从不进入会话历史或供应商载荷。
		content: finalized.result.content ?? [],
		// 工具的 details 是账本逐字存储的任意 JSON，所以本文件做的唯一收窄在这里：会话记录 的消息
		// 形状说 `JsonValue`，而工具自己的 `details` 有意无类型。
		details: finalized.result.details as JsonValue | undefined,
		usage: finalized.result.usage,
		isError: finalized.isError,
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}

/**
 * 从一次上下文溢出的尝试中抛出，让重试策略永远见不到它。
 *
 * `retryAssistantCall` 分类的是 `produce` 返回的东西，所以把溢出挡在重试预算之外的唯一办法就是不
 * 返回它：泵接住这个、以同样的错误消息结束运行，恰如它对待被分类器拒绝的失败那样。
 */
class ContextOverflow {
	readonly message: AssistantMessage;

	constructor(message: AssistantMessage) {
		this.message = message;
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
	const message: AssistantMessage = {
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
		assistantMessageEventStream.push({ type: "error", reason: "error", error: message });
		assistantMessageEventStream.end();
	});
	return assistantMessageEventStream;
}

/** 一次失败的文案：错误对象有 message 就用它，别的一律字符串化。 */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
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
function pushTerminal(assistantMessageEventStream: AssistantMessageEventStream, message: AssistantMessage): void {
	const { stopReason } = message;
	if (stopReason === "error" || stopReason === "aborted" || stopReason === "pending") {
		// `pending` 意味着流根本没有终局事件就结束了；按它本来的失败报告，而不是当作一轮完成。
		assistantMessageEventStream.push({ type: "error", reason: stopReason === "pending" ? "error" : stopReason, error: message });
		return;
	}
	assistantMessageEventStream.push({ type: "done", reason: stopReason, message });
}

/**
 * 把每条迟到的工具结果挪回它所回答的调用旁边。
 *
 * 账本只增不改，所以一个结果可能站在它的调用从未见过的消息之后：一次编排层在运行的恢复遍关闭调用
 * 之前写下的 prompt，或闸门已让调用悬空之后运行在末尾 flush 的一条消息。在磁盘上那个顺序是诚实的
 * ——prompt 确实先于答案——但携带它的供应商请求并不合法：wire 要求每个工具结果待在紧随其自身
 * assistant 消息的 user 轮次里，两轮之后才被回答的调用读起来就像从未被回答。
 *
 * 修补是请求的、绝不是文件的：结果迟到，当它的调用被发出、隔着一条非结果消息未获回答、事后才被
 * 回答；每条迟到结果被提升到携带其调用的 assistant 消息之后，按调用发出的顺序。其余一切留在账本
 * 放它的地方。
 */
function pairLateToolResults(messages: readonly Message[]): Message[] {
	// 哪些结果迟到：一条非结果消息到达时仍开着的调用，被其后任何东西回答都太晚，因为 wire 已经
	// 往前走了。
	const lateIds = new Set<string>();
	{
		const open = new Set<string>();
		for (const message of messages) {
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") open.add(block.id);
				}
			} else if (message.role === "toolResult") {
				open.delete(message.toolCallId);
			} else if (open.size > 0) {
				for (const id of open) lateIds.add(id);
			}
		}
	}
	if (lateIds.size === 0) return messages as Message[];

	// 迟到的结果，按调用 id 分组，保持账本给出的顺序。
	const late = new Map<string, Message[]>();
	for (const message of messages) {
		if (message.role === "toolResult" && lateIds.has(message.toolCallId)) {
			const grouped = late.get(message.toolCallId) ?? [];
			grouped.push(message);
			late.set(message.toolCallId, grouped);
		}
	}

	const messageList: Message[] = [];
	for (const message of messages) {
		if (message.role === "toolResult" && lateIds.has(message.toolCallId)) continue;
		messageList.push(message);
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				const grouped = late.get(block.id);
				if (grouped !== undefined) messageList.push(...grouped);
			}
		}
	}
	return messageList;
}

/**
 * 一次请求里消息之外那部分的大小：system prompt 与工具声明。
 *
 * 压缩的触发线要和 provider 算同一笔账，而 `estimateTokens` 只看得见消息（ADR-0051）。声明先经
 * `toToolDeclaration` 剥掉可执行字段，量的就是真正发出去的那个形状。
 */
function requestOverheadTokens(prompt: string, declared: readonly Tool<any>[]): number {
	const declarations = declared.map((tool) => toToolDeclaration(tool));
	return estimateTextTokens(prompt) + estimateTextTokens(JSON.stringify(declarations));
}

// ---------------------------------------------------------------------------- 设置组合：会话侧与两个持有者的一次现读
//
// 原 `settings.ts`（ADR-0040）：114 行、四个纯函数、调用方只有本文件里的两处——类上的
// `resolvedSettings` 与装配的 `assemble`。它不出包门面（不被任何子包 import、不隐藏实现），只是
// 编排层自己要用的取值逻辑，所以按 0039 的先例就地住进唯一调用方。
//
// 组合是**派生值**，与模型选择的解析同构（ADR-0013）：会话快照只存指针与选择（ADR-0018），激活
// 工具集、有效审批与完整模型行都在这里、从调用方现读的输入上现算——模式改了内容，指向它的会话
// 跟着变；模型行的一把密钥修正，下一次请求就生效——没有任何副本需要失效。产物只活在调用栈上，
// 从不进任何袋、从不落盘。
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
 * 一次审批读取各算各的，产物用完即丢（ADR-0013）。输入由调用方现取：`toolDefaults` 是 ToolManager
 * 的一次现读，`modelView` 是模型目录的一次现查（只含行——默认 ref 归会话簇，ADR-0044），
 * `sessionDefaults` 是会话簇的一次现读（新会话默认：模型 ref、档位、模式指针），`session` 是
 * 重放出的那只袋，`known` 是本构建认识的工具名。纯函数：它不读任何文件、不持有任何东西。
 *
 * 模型的回落链：会话记录的选择——模型以分支最后一条 assistant 消息作弱回落（`recordedSelectionOf`）
 * ——其次会话簇默认指名的（ADR-0044），再其次内置默认行，最后第一行。档位是记录的那个，没有记录
 * 则跟随会话簇默认；没有行应答的选择丢掉档位——它所属的请求即将被传输层拒绝而非发送。
 */
export function resolveSettings(
	session: Session,
	toolDefaults: ToolDefaults,
	modelView: ModelView,
	sessionDefaults: SessionDefaultSetting,
	known: readonly string[],
): Settings {
	const selection = session.settings;

	// —— 工具集与审批基线：模式指针指向 `modes` 表的一个预设，缺席/悬空即内置「默认」 ——
	// 会话自己的指针缺席即跟随会话簇默认指针（ADR-0044）；指针悬空——模式被改名或删除——读作
	// 内置「默认」，但指针本身保留在来源上：模式再出生时，重新挂上。这是指针语义的一部分，不是
	// 一次清理。
	const globalTools = defaultToolNames(toolDefaults.tools, known);
	const modes = toolDefaults.modes ?? [];
	let tools = globalTools;
	let baseline: Record<string, boolean> = toolDefaults.approval;
	let mode: string | undefined;
	const pointer = selection.mode ?? sessionDefaults.mode;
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
	const recorded = recordedSelectionOf(session);
	const recordedRef =
		recorded.model === undefined ? undefined : `${recorded.model.name}/${recorded.model.modelId}`;
	const ref = recordedRef ?? sessionDefaults.model;
	const row = selectModelRow(modelView.rows, ref);
	const choice: ModelChoice = row === undefined ? {} : { name: row.name };
	// 一台没有任何行的机器仍然给出格式完好的视图：占位行的事实，由传输层拒绝发送。这里不抛任何异常。
	const thinkingLevel = recorded.thinkingLevel ?? sessionDefaults.thinkingLevel;
	return {
		tools,
		approval,
		...(mode === undefined ? {} : { mode }),
		model: {
			config: rowOrPlaceholder(choice, modelView.rows),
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
// 归拢），本节只有运行期值。快照直读袋（ADR-0035）：messages / messageIds / usageRecords 都是袋
// 自己的对齐数组，条目级的解包（`entryUsage`）随视图下沉 infra。
//
// `addUsage` / `EMPTY_USAGE` 出包门面：窗口客户端在 `turn_end` 上按同一个加法增量折 usage（经 case
// 的 protocol 网关），它的数与服务端的总额对得上，正因为这是同一个函数。

export const EMPTY_USAGE: UsageTotals = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	cost: 0,
	contextTokens: 0,
	contextWindow: 0,
};

/** 把一条 assistant 消息的 usage 并进会话总计。 */
export function addUsage(totals: UsageTotals, usage: Usage, contextWindow: number): UsageTotals {
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	return {
		input: totals.input + usage.input,
		output: totals.output + usage.output,
		cacheRead: totals.cacheRead + usage.cacheRead,
		cacheWrite: totals.cacheWrite + usage.cacheWrite,
		cost: totals.cost + usage.cost.total,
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
	// `.json` 快照：身份和当前选择，已在袋里。
	const state = sessionManager.getState(session);
	// 链尾截页（打开会话的 baseline 半）：`messages` 只保留最后 N 条，`history` 说明游标。
	// hasMore 的两个判据都读袋的**全量**投影视图——截断发生即有更多；没截断而视图头是压缩检查点
	// 投影出的消息（entry id 为 null），说明切口之前还有原始历史。视图头不是 null 时，它就是链头
	// （投影视图 = 摘要消息(若有) + 切口后的全部消息），再往前没有东西。游标取页里最早的真实行
	// id；整页只有摘要消息（切口之后还没有新消息）时回落到检查点行自己的 id——切口前的历史照常
	// 可翻，null 只剩「没有切口也没有历史」一种。
	const tailLimit = snapshotInput.historyTailLimit;
	let messageList = session.messages;
	let messageIdList = session.messageIds;
	let history: SessionSnapshot["history"];
	if (tailLimit !== undefined) {
		const truncated = messageList.length > tailLimit;
		const headIsFolded = messageIdList[0] === null && messageList.length > 0;
		if (truncated) {
			messageList = messageList.slice(-tailLimit);
			messageIdList = messageIdList.slice(-tailLimit);
		}
		const firstNonNullIndex = messageIdList.findIndex((id) => id !== null);
		history = {
			hasMore: truncated || headIsFolded,
			oldestEntryId:
				firstNonNullIndex === -1 ? (session.checkpointRowId ?? null) : messageIdList[firstNonNullIndex]!,
		};
	}
	return {
		id: session.sessionId,
		cwd: snapshotInput.cwd,
		createTime: new Date(state.timestamp).getTime(),
		title: sessionManager.getTitle(session),
		model: snapshotInput.model.name,
		thinkingLevel: snapshotInput.model.thinkingLevel ?? "off",
		...(snapshotInput.mode === undefined ? {} : { mode: snapshotInput.mode }),
		messages: messageList,
		// 消息背后的行 id 与 messages 逐位对齐（ADR-0035）：压缩摘要没有属于自己的消息条目，那些位读 null。
		messageEntryIds: messageIdList,
		...(history === undefined ? {} : { history }),
		branchGraph: sessionManager.getBranchGraph(session),
		leafId: session.leafId,
		...(snapshotInput.partial === undefined ? {} : { partial: snapshotInput.partial }),
		phase: snapshotInput.phase,
		queued: snapshotInput.queued,
		retryAttempt: snapshotInput.retryAttempt,
		usage: sessionUsage(session, snapshotInput.model.contextWindow),
		pendingApprovals: snapshotInput.pendingApprovals,
	};
}

/**
 * 整个会话记录的 usage 合计，按文件顺序。
 *
 * 求和遍历整份文件的 usage 事实（袋的 `usageRecords`：assistant 消息、压缩的摘要调用与无归属的
 * usage 行三处来源），而不是活跃分支的消息，这是对「总数意味着什么」的决定：在叶子早已离开
 * 的那趟树上烧掉的 token 同样是花掉的，压缩的摘要调用的 token 也是——记在它的行上，但没有 assistant
 * 消息携带它。唯一保持分支相对的字段是 `contextTokens`，因为它根本不是求和：它是窗口此刻多满，这是
 * 叶子所在分支的属性，与别的无关。
 */
export function sessionUsage(session: Session, contextWindow: number): UsageTotals {
	let totals: UsageTotals = { ...EMPTY_USAGE, contextWindow };
	for (const usage of session.usageRecords) {
		totals = addUsage(totals, usage, contextWindow);
	}
	return { ...totals, contextTokens: branchContextTokens(session.messages) };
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
// 装配契约的形状半（`OpenAgentOptions` / `AssembleAgentStateOptions`）自 2026-11-22 类型归拢起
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
 * 会话需要的一切，与运行无关的东西一样没有：不激活编排层，不安装 hook，不往 会话记录 追加
 * entry。编排层的打开（{@link Agent.assembleAgentStateBySession} 的 seed 半）与
 * {@link readSessionSnapshot} 都经过这里，这才是要紧的性质——本进程未运行的会话，由与它本该被
 * 装配时相同的决定、相同的顺序描述。
 *
 * 服务是必填实参，不是带回落的 options：打开的服务按构造即其编排层自己的，冷读没有编排层可取，
 * 在下面解析一套新的。
 */
async function assemble(sessionManager: SessionManager, toolManager: ToolManager, modelManager: ModelManager, options: AssembleAgentStateOptions): Promise<Assembled> {
	// cwd 变成绝对路径的唯一一处，让之后每次对该 entry `cwd` 的读取——工具的
	// run context、prompt、快照——都是同一个值。目录是 会话记录 自己的：`createSession` 种下时已
	// 解析、重放时恢复，所以这里没有覆盖——会话自己决定住在哪里，没有调用方递入第二个答案。
	const cwd = resolvePath(options.session.settings.cwd);
	// 两半组合出的有效视图（ADR-0019）：两个持有者的现读在这里各来一次，会话侧的选择来自
	// 袋自己。它是派生的而不是被存下的（ADR-0013），因为会话之后每次读取都得从刚重放的那只袋回答
	// 同一个问题。没有行的会话照样打开，`Agent` 用一句「该加什么」替它作答：占位行在完全无名的状态
	// 下承担事实，拒绝发送的是传输层。
	const resolved = resolveSettings(
		options.session,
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
 * 没有 hooks；循环本该回答的字段以它们本来的空闲值给出，因为没有运行可供报告。
 *
 * 与装配一样，它什么都不追加。读 会话记录 不得成为 会话记录 里的事件，否则打开一个会话的
 * 历史就与使用它无从区分了。
 */
export async function readSessionSnapshot(options: OpenAgentOptions): Promise<SessionSnapshot> {
	// 冷读没有编排层可取服务，回落的持有者在这里原地构造。新造的持有者行为完全一致：
	// 各持有者什么都不持有（ADR-0006 §2），所以调用方自己的端口改变的只是读*哪*份
	// 存储——hub 递入自己那份正是为此。端口是各持有者唯一的接缝（分层重构 spec §5.2）。
	const sessionManager = new SessionManager({
		agentRepository: options.agentRepository,
	});
	const toolManager = options.toolManager ?? createToolManager({ agentRepository: options.agentRepository });
	const modelManager = new ModelManager({ agentRepository: options.agentRepository });
	const { cwd, resolved } = await assemble(sessionManager, toolManager, modelManager, options);
	// 与活跃会话完全一样地从账本派生：一次已结束的运行——闸门的或崩溃的——留下的悬空调用，冷读
	// 也显示它，因为关闭它的答案经 REST 抵达，送给碰巧在运行该会话的那个进程。
	const pendingApprovals = danglingApprovalsOf(options.session.messages);
	return sessionSnapshot({
		sessionManager,
		session: options.session,
		cwd,
		// 快照只从模型上读名字、档位与窗口；请求对象在这里与在一次请求里一样是即抛的。用本次装配
		// 组合出的行现建，所以一次冷读只花文件一次。
		model: createModel(resolved.model.config, resolved.model.thinkingLevel),
		// 与活跃会话运行的是同一套组合（`resolveSettings`）：冷读与活跃快照在这里必须一致，否则
		// 会话一从打开变成仅读取，座位就会翻面。
		mode: resolved.mode,
		phase: pendingApprovals.length > 0 ? "awaiting_approval" : "idle",
		queued: [],
		retryAttempt: 0,
		pendingApprovals,
	});
}

// ---------------------------------------------------------------------------- 编排层的两个出口：造它，与打开一个会话
//
// 原 session-factory.ts，2026-11-22 并入本文件（ADR-0039 的先例：一条没有策略的组合线住它的唯一
// 调用方里，不单占一个文件）。理由具体到这份：它需要的每一样东西——`Agent` 与四只 Manager、端口
// 类型、两个装配 options——本文件本来就在手里，而它拨的那扇私有装配门也住上面。于是「装配一个
// 会话」「冷读一个会话」「造一个编排层」排成了同一节的上下三段，三者本来就共用 `assemble`。

/**
 * 构建编排层：一个对象配它自己的几只 Manager 与设置簇持有者，装好它分发所经的接缝。
 *
 * 跑一个进程所有会话的宿主调用它一次；想要一个不与任何人共享的会话的调用方——smoke、测试——
 * 每个会话调用一次，并把该会话打开到它上面。无论哪条路，会话设置的两半都是同样的两半，所以宿主
 * 跑的与 smoke 驱动的不可能漂移开。
 *
 * 默认处理器安装在调用方拿回来的那个面上，而不是硬编码进类里，宿主得以在它们之后加处理器、在
 * 它们的决定上精修。见 {@link installDefaultHooks}。
 */
export function createSessionAgent(options: CreateSessionAgentOptions): Agent {
	const hooks = createHooks();
	// 只解析一次并交给编排层，它是读取一次运行可执行集合的唯一表，也是命令收窄的唯一表：在这里做
	// 第二次解析，会让调用方自己的工具到达其中一者而到不了另一者。
	const toolManager = options.toolManager ?? createToolManager({ agentRepository: options.agentRepository });
	const agent = new Agent({
		// 账本服务与各设置簇持有者（spec §8）：各持同一个端口（ADR-0036 的一只对象），消费方各取自己
		// 用到的那几行。它们什么都不持有，每次读取都是对端口背后存储的一次新读。
		sessionManager: new SessionManager({ agentRepository: options.agentRepository }),
		// 上下文阶梯的服务（ADR-0037）：同一个模型端口、同一份装配纪律，只认「这一次请求装什么」；摘要
		// 经它构造时收进的模型端口（与 SessionManager 的两端口构造纪律同形）。
		contextManager: new ContextManager({ agentRepository: options.agentRepository, modelPort: options.modelPort }),
		modelManager: new ModelManager({ agentRepository: options.agentRepository }),
		toolManager,
		hooks,
		// 模型端口的唯一正路（票 01）：必填、无缺省推导——domain 造不出实现，缺省推导
		// （`?? anthropicMessages`，ADR-0052 明文挂账的 wart）随端口统一整体消亡；组合根构造实现注入
		// （与存储端口同一性质），smoke 递假端口。谁想发就注入。
		modelPort: options.modelPort,
		// 压缩与填充的算法半是 context 包的服务（ADR-0037，2026-11-21 曾并入 session、ADR-0031）：
		// 编排层持有一个无属性实例，每步的记录经同一个端口写 entry。
		// prompt 装配在 prepareRequest 里就地串起 systemprompt + instructions 两个子包（ADR-0038；
		// 中间文件随 ADR-0039 退场）；审批映射仍由编排层在调用前做（settings 知识归 agent 根）。
		// 编排层自己持有端口（§4.3、ADR-0031），归档经写边界、项目指示在进入循环之前经
		// `InstructionsManager` 现收。
		agentRepository: options.agentRepository,
	});
	// 闸门安装在调用方拿回来的面上、在构造之后，因为它经它所属的编排层分发（`session.authorize`）
	// ——内建在类里的处理器只能够到它所需的一半。
	installDefaultHooks(hooks, agent);
	return agent;
}

/**
 * 每个编排层分发所经的默认处理器。
 *
 * `before_tool` 就是审批闸门。会话记录还在等什么、以及回答它的 UI，这些簿记归会话所有；这个
 * hook 只把一个未获回答的审批翻译成结束运行的 suspend（ADR-0005 §5）：调用在账本里悬空、没有
 * 结果——横幅正是从它派生的——答案经 REST 抵达，启动把它配对并续跑的恢复运行。
 *
 * 没有默认的 `after_tool`：那里的改写是定稿——账本保存的正是 hooks 返回的内容——所以这条接缝
 * 属于有理由改写的人。曾经住在这里的输出兜底搬去了写边界（{@link Agent} 的 `finalizeToolResult`），
 * 在那里接住没人约束过的结果而不必花一个 hook；想自己约束结果的 hook 用 `archiveToolResult`（context
 * 包，ADR-0037 自 session 搬入）归档全文并把路径放进返回的 content。
 */
function installDefaultHooks(hooks: Hooks, agent: Agent): void {
	hooks.on("before_tool", async ({ sessionId, toolCallId, toolName, args }) => {
		const needsApproval = await agent.authorize(sessionId, toolName, toolCallId, args);
		return needsApproval ? { suspend: true } : undefined;
	});
}

/**
 * 打开一个会话，交回一个属于它自己的编排层。
 *
 * 调用方不与其他任何东西共享编排层时想要的组合方式：驱动脚本化传输层的 smoke，或手工打开一个
 * 目录的测试。跑很多会话的进程改为只构建一次编排层，并把每份会话记录打开到它上面——见 hub
 * ——保持诚实正是这个东西存在的理由：打开会话与恢复会话是同一个动作，无论走两条路中的哪一条。
 *
 * options 有意是一组必填端口加测试接缝：ports 直通工厂，会话记录与模型 options 交给
 * `assembleAgentStateBySession`，这里不构建任何编排层不留住的 Manager。
 */
export async function openAgent(options: OpenAgentOptions): Promise<Agent> {
	const agent = createSessionAgent({
		agentRepository: options.agentRepository,
		...(options.toolManager === undefined ? {} : { toolManager: options.toolManager }),
		modelPort: options.modelPort,
	});
	// 状态在这里进入编排层的表，走的是 hub 用的同一扇门——它如今是类私有的
	// （`assembleAgentStateBySession`）：调用方拼得出的动词是 `createAndPrompt` 与删除动词
	// （hold / release 已随计数上移 hub，不再是 core 的动词），而 TypeScript 没法说「core 内部」，所以这条唯一获批的组合之路像 smoke 够
	// 其他私有半一样够到这扇门。这个断言就是接缝，本文件是它在生产侧唯一的读者。
	const door = agent as unknown as { assembleAgentStateBySession(options: AssembleAgentStateOptions): Promise<unknown> };
	await door.assembleAgentStateBySession(options);
	return agent;
}
