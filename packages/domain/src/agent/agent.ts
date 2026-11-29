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
	getSystemMessageText,
	type AssistantMessageEventStream,
	type Context,
	type Model,
	type ModelChoice,
	normalizeThinkingLevel,
	toToolDeclaration,
} from "./model-wire.ts";
import { DEFAULT_MODEL_NAME, isPlaceholderRow, rowOrPlaceholder } from "./model/index.ts";
import { type ModelPort, type ModelPortRequestOptions } from "./model-port.ts";
import type {
	ActiveTools,
	AgentConfig,
	AgentEvent,
	AgentEventSink,
	AgentSessionEvent,
	AssembleSessionStateOptions,
	AssistantMessage,
	ConfigPatch,
	CreateSessionAgentOptions,
	DanglingToolCall,
	GlobalSettings,
	JsonValue,
	SessionState,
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
	ToolUpdateCallback,
	RunInput,
	RunRecoveryOptions,
	RunStart,
	Usage,
	UsageTotals,
	UserContent,
} from "./types.ts";
import { DEFAULT_MODE_NAME, SESSION_BASELINE_TAIL_LIMIT, describeToolCall } from "./types.ts";
import type { RetrySettings } from "./model-wire.ts";
import { ContextManager } from "./context/manager.ts";
import { estimateTextTokens } from "./context/compaction.ts";
import { InvalidDirectoryError, UnknownSessionError, type AgentRepository } from "./agent-repository.ts";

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
import { createSessionState } from "./session-state.ts";
import {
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
	onBaseline(sessionSnapshot: SessionSnapshot): void;
	/** 冷读取失败（含未知会话），恰好一次；活半不存在失败。此后不再有任何交付。 */
	onError(error: unknown): void;
}

/**
 * 本进程跑的每一段对话共有的编排服务。
 *
 * 这是无状态架构的编排层（ADR-0005 §1）：四个域是无状态单例，而跨域的顺序——应用输入框的选择、
 * 按 id 解析会话、写下消息、跑引擎、再报告动了什么——住在这里、别无他处，因为它不属于任何单个域。
 *
 * 一次运行的机械是这个类自己的私有方法（ADR-0016）：引擎（`runLoop`）、按请求的填充链、
 * 压缩阶梯、重试泵与两个工具调用闸门，读的接缝是 `this` 上的服务与每次运行自己的局部变量。三个
 * 运行入口都从 `startRun` 进去、由 `runFromStart` 兑现起点（恢复遍 + 写起点消息），只把三槽入参
 * （见 {@link RunInput}）递给 {@link Agent.runLoop}——清零、登记、每运行一次的准备与收尾都在入口
 * 完成，循环只消费（ADR-0069、ADR-0079、ADR-0080）。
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
		this.toolManager = agentConfig.toolManager;
		this.contextManager = agentConfig.contextManager;
		this.skillManager = new SkillManager(agentConfig.agentRepository);
		this.instructionsManager = new InstructionsManager(agentConfig.agentRepository);
		this.hooks = agentConfig.hooks;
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
			session,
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
	private projectionOf(sessionState: SessionState, session: Session, options?: { historyTailLimit?: number }): SessionSnapshot {
		// 两半组合出的有效视图，本次投影用完即丢。与冷读、运行入口共用同一个组合（`resolveSettings`），
		// 所以窗口帧、REST 读取与下一次运行不可能各执一词。
		const resolved = resolveSettings(
			session,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
		// 一条等待中的审批*就是*账本里悬空的调用（ADR-0005 §5），但它只属于**本进程内真正停在
		// 闸门上、且已经安顿的运行**（ADR-0070）：冷启动或中断留下的悬空调用不在此列，它们点亮的是
		// `resumable`，由「继续」重新过闸门。运行在飞时（包括挂起那一拍还在落盘的 turn_end）也不读，
		// 那是一个正在落地的结果，不是等人的问题。
		const pendingApprovals = sessionState.suspended && sessionState.activeRun === undefined ? danglingApprovalsOf(session.messages) : [];
		// 继续只在没有运行在飞时成立；挂起的运行也留下可继续的尾巴，但界面用审批表非空让它让位。
		const resumable = sessionState.activeRun === undefined && resumableOf(session.messages);
		return sessionSnapshot({
			sessionManager: this.sessionManager,
			session,
			cwd: session.settings.cwd,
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
			resumable,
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
	private emitEvent(sessionId: string, agentSessionEvent: AgentSessionEvent): void {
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
	private emitQueueUpdate(sessionId: string, sessionState: SessionState): void {
		this.emitEvent(sessionId, { type: "queue_update", queued: sessionState.followUpQueue.previews() });
	}

	/**
	 * 追加一条消息条目并宣布它。
	 *
	 * 消息条目的每一处写入都经过这里——运行自己的那条消息在入口、循环之前写（`runFromStart`，
	 * ADR-0080），排队消息在各自的取走点写（ADR-0002），assistant 与 toolResult 由 run 自己的事件 sink
	 * 接引擎交回的一切——所以跟随 `entry_appended` 的 listener 看到的是完整的对话，而不只是引擎那一半。
	 * 它也是写入边界：账本保留的 tool result 版本在这里一次性决定。
	 */
	private appendMessageEntry(session: Session, message: Message): void {
		// 在已有后继的消息处追加是一条*新的*备选分支，而不是它末尾的延续——回退再问一次就是这样。树
		// 在那里多了一个分支点，所以要告诉窗口叶子在哪，和移动分支的做法一样：它们的分支点来自快照，
		// 而这次追加改变了它们。
		// 分支裁决随追加收据（ADR-0035）：infra 在落账前按当前叶子已有的孩子数（leaf 记录也算）
		// 回答 `branched`——原始子节点数，所以代价是多发一帧没有额外分支点的完整快照，无害。
		const receipt = this.sessionManager.appendMessage(session, this.finalizeToolResult(session, message));
		const sessionId = session.sessionId;
		if (receipt.branched) this.emitEvent(sessionId, { type: "branch_changed", leafId: receipt.id });
		this.emitEvent(sessionId, {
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
		const snapshot = this.projectionOf(sessionState, session);
		const sessionId = session.sessionId;
		// 行的活字段与任何观看者无关：无人在看时一个会话的行也照样更新。
		this.publishRow({ id: sessionId, phase: snapshot.phase, resumable: snapshot.resumable });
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
					if (row.cwd !== globalSubscriptionRecord.cwd) {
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
	 * modifyTime、resumable 标记），活半为每个活会话从那份 live 半现叠——这正是让一行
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
		const snapshot = this.snapshot(sessionRow.id);
		return { ...sessionRow, phase: snapshot.phase, resumable: snapshot.resumable };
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
		this.publishRow({
			id: sessionId,
			...(agentSessionEvent.at === undefined ? {} : { modifyTime: agentSessionEvent.at }),
			// title 只在*用户*消息落到分支上时移动，因为那是唯一读 title 的消息——assistant 的回复不能给对话改名。
			...(agentSessionEvent.role === "user" && agentSessionEvent.title !== undefined ? { title: agentSessionEvent.title } : {}),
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
	 * 是承重的——`requireDirectory` 先敲定落点 → 出生要带的选择就地校验（模式名、模型选择的完整性，
	 * 都在铸造之前；失败发生在盘上与表里都还没有任何东西的时候）→ `createSession` 一次铸成完整的袋 →
	 * 装配进表 → 把第一条消息交给运行（入口的 `runFromStart` 在循环之前追加它，此刻文件出生，快照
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
	 * 这条消息只交给运行：出生写入由入口在循环之前做（`runFromStart`，ADR-0066、ADR-0080），不排在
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
		const sessionState = await this.assembleSessionState({ session });
		try {
			const message = this.userMessageOf(session, userContent);
			// 会话的出生写入由入口在循环之前做（ADR-0066、ADR-0080）：这条追加让 `.json` 快照与
			// `.jsonl` 账本同时落盘，快照带着出生就写好的选择。袋就是本地这只——此刻它还无法按 id
			// 重放（文件在写入之前不存在）。
			await this.startRun(sessionState, session, { prompt: message });
		} catch (error) {
			this.sessionStateMap.delete(session.sessionId);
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
		const onDisk = this.sessionManager.getSessionFilePathById(id) !== undefined;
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
		// ③ 出表。
		this.sessionStateMap.delete(id);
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
	async getSessionRowList(cwd: string, signal?: AbortSignal): Promise<SessionRow[]> {
		const scanned = await this.sessionManager.getSessionRowList(cwd, signal);
		return scanned.map((sessionRow) => this.withLiveFields(sessionRow));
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
		const sessionState = this.sessionStateMap.get(id);
		if (sessionState !== undefined && sessionState.activeRun !== undefined) {
			this.enqueuePrompt(sessionState, this.sessionManager.open(id), userContent, options.behavior);
			return;
		}

		await this.startPromptedRun(id, userContent, options.behavior);
	}

	/**
	 * 把一条到不了运行起点的消息排上袋上的队列：`steer` 在当前轮次的下一个取走点注入，`followUp` 等
	 * agent 本要停下的那一刻。发送契约是 fire-and-forget——排队从未许诺落盘，运行没取走的消息随
	 * 运行一起丢（fanout 的 `dropQueued`）。
	 */
	private enqueuePrompt(
		sessionState: SessionState,
		session: Session,
		userContent: UserContent,
		behavior: PromptBehavior | undefined,
	): void {
		const message = this.userMessageOf(session, userContent);
		const queue = behavior ?? "followUp";
		if (queue === "steer") sessionState.steeringQueue.enqueue(message);
		else {
			sessionState.followUpQueue.enqueue(message);
			this.emitQueueUpdate(session.sessionId, sessionState);
		}
		this.publishState(sessionState, session);
	}

	/**
	 * 把被提示的消息交给运行，由入口在循环之前写进 会话记录。
	 *
	 * live 半在这里出生：装配是它表内唯一的出生地，而它只属于运行的起点——会话记录 在这里读一次，把
	 * prompt 交给入口的起点兑现（{@link Agent.runFromStart}），让运行的任何一轮都不必再读它
	 * （ADR-0013）。这就是「一次运行一次重放」的全部——普通 prompt 花的读与 open 曾经花的相同，之后的
	 * 每一轮都是在运行已拥有的那只袋上走。
	 *
	 * live 半在这里出生，且出生与注册在同一条同步链上：空 live 半的装配是同步的（队列模式从设置门现读），
	 * 会话记录由 {@link Agent.getSessionBySessionId} 打开，从这里到 runLoop 的注册之间没有
	 * await——传输层的 202 契约（应答返回时运行已在飞）与宿主的寿命（命令的 hold 释放时运行已在飞，
	 * 收割等它而不是拆它）都由这条同步链保证；运行自己的那条消息在循环之前、入口里落盘
	 * （ADR-0066、ADR-0080），202 不承诺它已在盘上。完整的一次装配留给出生请求：createAndPrompt await
	 * 的是整个运行，没有这样的窗口。
	 */
	private async startPromptedRun(id: string, userContent: UserContent, behavior: PromptBehavior | undefined): Promise<void> {
		const session = this.sessionManager.open(id);
		const held = this.sessionStateMap.get(id);
		const sessionState = held ?? this.sessionStateOf(session);
		if (held === undefined) this.sessionStateMap.set(id, sessionState);
		if (sessionState.activeRun !== undefined) {
			// 停驻的 live 半 activeRun 为空，照常起步；只有真的在飞才改走排队。
			if (sessionState.suspended) return this.startPromptedRunOn(sessionState, session, userContent);
			this.enqueuePrompt(sessionState, session, userContent, behavior);
			return;
		}
		return this.startPromptedRunOn(sessionState, session, userContent);
	}

	/** 被提示的运行的共同尾巴：把消息交给引擎，由它写进账本并跑起来。 */
	private async startPromptedRunOn(sessionState: SessionState, session: Session, userContent: UserContent): Promise<void> {
		await this.startRun(sessionState, session, { prompt: this.userMessageOf(session, userContent) });
	}

	/**
	 * 一条用户输入折成账本里的那条消息。
	 *
	 * `role` 恒为 user；`content` 原样——字符串按既有约定去掉首尾空白、折成单个文本块，blocks 内容
	 * （文本与图片）不动。`timestamp` 由这里盖：它是编排层的不变量（{@link Agent.nextStamp}），
	 * 调用方不该自己写。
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
	// 三只 Manager、hooks、prompt builder、传输层——加上每次运行自己的局部变量（模型、abort
	// controller、事件 sink、重试包装的 transport）。方法在文件里按调用顺序排，读一次运行从上往下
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
	 * （循环与栈外快照从那里读，ADR-0071）；磁盘上的两段文本（技能清单、项目指示）与 system prompt
	 * 在 `agent_start` 之后收一次，连同声明数组折成请求窗口（`Context`，ADR-0081），随 {@link RunInput}
	 * 经 `runFromStart` 交给 {@link Agent.runLoop}。运行期间再改全局设置，下一次运行才生效（ADR-0069）。
	 *
	 * 错误处理与收尾也住这里：引擎的抛出在下面变成合成的失败消息（或原样穿给调用方），`finally`
	 * 退掉模型、丢弃没人会取走的队列、发布结束状态，并在没有后继时把 live 半出表。它们与运行同生共死，
	 * 所以没有一层只管收尾的外壳。
	 */
	private async startRun(sessionState: SessionState, session: Session, start: RunStart): Promise<Message[]> {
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
		// 账本也是这次运行的东西（ADR-0081）：与在飞运行同一行放进会话状态，收尾时由
		// {@link Agent.finishRun} 一起拿掉——于是循环与 `prepareRequest` 不必再各收一个袋实参。
		sessionState.session = session;
		const signal = abortController.signal;

		// —— 同步准备：设置只在这里读一次（ADR-0069）。模型放进 live 槽位——循环与栈外快照都从
		// 那里读（ADR-0071），不再作为入参旅行；其余派生只服务 prompt 的折叠，折叠完就丢。——
		const settings = resolveSettings(
			session,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
		const cwd = session.settings.cwd;
		const model = createModel(settings.model.config, settings.model.thinkingLevel);
		// live 半上的槽位是栈外快照读取运行模型的方式；运行期间不再变，`finally` 清空它。
		sessionState.model = model;
		// 这次运行的工具面——活跃名单与同一组合的声明数组，一次回调、一次派生（ADR-0016）。名单
		// 供 prompt 折叠点名；声明数组进请求窗口，也是执行链解析所依据的栈局部：解析只对着本请求
		// 声明过的工具（「模型被告知什么与它可以运行什么」从同一个对象作答）。
		const toolFace = this.activeToolsOf(settings);
		const emit: AgentEventSink = (event) => this.dispatchEvent(sessionState, event);

		try {
			await emit({ type: "agent_start" });

			// 技能的填充在进入循环之前一次做完（不在循环的准备请求里）：点名与展开都只看打开这次
			// 运行的 prompt，展开后的 prompt 就是进账本与上下文的那一条；清单段随整轮固定的
			// system prompt 带上。
			const skills = await this.skillManager.skillsForRun(cwd, start.prompt);
			// 项目指示同理：那一族文件是工作目录的事实，进入循环之前读一次、折一次。一次运行之内
			// 固定——磁盘上的编辑在下一次运行生效，与技能同一时刻。
			const instructionsSection = await this.instructionsManager.instructionsForRun(cwd);
			// prompt 在这里拼五段、整轮固定：审批集与工具集都来自入口读的那一份设置，运行期间再
			// 挪它们，下一次运行才生效（ADR-0069）。
			const basePrompt = buildSystemPrompt({
				cwd,
				getToolNameList: toolFace.names,
				approvalTools: approvalToolsOf(settings.approval),
				projectInstructions: instructionsSection,
				skills: skills.section,
			});
			// 请求窗口在这里拼齐（ADR-0081）：账本投影的那只消息数组（**同一只**，不是副本）、折好的
			// system prompt 与声明数组。循环只认这一只窗口——之后每一次落账都由 `adoptAppend` 原地
			// 推进它，压缩由 `prepareRequest` 把窗口重新指向新视图。固定开销由循环开头照它量一次
			// （ADR-0051）。
			const context: Context = {
				messages: session.messages,
				system: createSystemMessage(basePrompt),
				// 声明数组的副本：context 携带的是传输层声明用的实例，元素同一（ADR-0011），数组本身
				// 每次请求新建。
				tools: [...toolFace.declared],
			};
			// 选择记录：只对已有账本的会话归一化 wire id/level。出生会话的选择由 createSession 写成
			// 快照，此刻还无法按 id 重放（文件在写入之前不存在）。
			if (session.fileCreated) this.recordSelection(session, settings.model.config, settings.model.thinkingLevel);

			return await this.runFromStart(
				start,
				// 起点里的消息换成技能点名展开后的那条（`skillsForRun` 对 undefined 原样返回
				// undefined，所以未命中时回落原消息是同一引用）；另外两个变体没有消息要写
				// （ADR-0079）。
				start.prompt === undefined ? undefined : (skills.prompt ?? start.prompt),
				{
					sessionId: session.sessionId,
					cwd,
					context,
				},
				sessionState,
				signal,
				emit,
			);
		} catch (error) {
			// 出生写入失败（InputWriteError），或一个还没出生、也没有账本的会话在别处失败：没有可
			// 报告的运行——合成一条 assistant 错误消息反而会把这次失败的出生写成会话（ADR-0066）。
			// 原样穿出去，由调用方知道这条请求没被受理。
			if (error instanceof InputWriteError || (session.persist && !session.fileCreated)) throw error;
			// 引擎自身错误编码之外的一次抛出——引擎里的 bug，或逃出了自己处理的落盘——仍以完整的
			// 事件流浮现，让订阅者看到终态。
			try {
				await this.handleRunFailure(emit, model, error, signal.aborted);
			} catch (reportError) {
				// 报告失败的那条路（落盘）也坏了：死因写不进盘，就只剩不落盘的一帧能说。说原始错误——
				// 那才是运行死于其上的东西，`reportError` 只是它没能被写下来的原因。
				void reportError;
				this.publishFailure(session.sessionId, messageOf(error));
			}
			return [];
		} finally {
			this.finishRun(sessionState);
			// 在运行的最后一刻被接受的消息——引擎已经决定不再找了之后——躺在一条无人会取走的队列上，
			// 所以在这里丢弃，而不是带进之后的某次运行。寻常的结束路径到这一步已经清空两条列表，这
			// 正是它对一次正常结束的运行成为空操作的原因。
			//
			// 被挂起的运行是例外：它的队列是恢复运行要取走的，这次运行流式期间有人打的字是他们的，
			// 不是这次运行该扔的。一次有东西被丢的 drop 是窗口尚未听说的队列变更，所以它是唯一在
			// 这里发布的结束路径；停驻的运行留住队列、一言不发。
			if (!sessionState.suspended && this.dropQueued(sessionState)) this.emitQueueUpdate(session.sessionId, sessionState);
			// 模型随运行一起下来：空闲会话重新从目录作答，这正是「在飞读运行、空闲读选择」成为一种
			// 状态而不是一次泄漏的原因。其余读数保持运行结束时的样子——被挂起运行的标志说的是会话
			// 在停驻，清掉它是恢复运行或弃置清扫的事，不是结束路径的。
			sessionState.model = undefined;
			// 快照的显示缓存跟随账本尾部的实际状态：挂起、中断与失败都留下可继续的尾巴，自然收尾
			// 写 false（ADR-0070）。从账本现算而不是照抄 `sessionState.suspended`，因为 abort 之后运行已经
			// 停下、账本却仍留着没跑完的尾巴。
			this.sessionManager.setResumable(session, resumableOf(session.messages));
			// `finishRun` 之后运行不再在飞，所以这是第一个无物在飞的时刻，不在这里发布就永远没人报告它。
			// 它与下面的清扫都放在 `finally` 里而不是结果之后，因为运行的两种结束走的是两条路：正常结束
			// 直接落到这里，而自己的失败处理 reject 了——报告失败的那个落盘恰恰就是坏掉的那个——的运行
			// 以 rejection 的形态抵达这里，放在结果之后的发布会恰好被最需要那一帧的运行跳过。
			// 只有已经出生的会话有状态可发布：失败的出生没有账本、也没有一行，发布它只会在侧栏
			// 留下一只幻影行（ADR-0066）。
			if (session.fileCreated) this.publishState(sessionState, session);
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
	 * 运行的开头：把起点兑现成一份干净的账本与一次回显，再把循环本身交出去。
	 *
	 * 恢复遍（ADR-0005 §5）住在这里、不在循环里（ADR-0079）：它回答的是「这次运行怎么开始」，
	 * 与「一轮一轮怎么跑」是两件事。账本里没有工具结果回答的调用会让第一个请求非法，所以每次
	 * 运行都在自己的第一轮之前关闭它找到的东西——三个起点变体的**恢复行为**在这里分道：带答案的
	 * 恢复按 `toolCallId` 配对（grant 重跑、deny 合成它的理由），「继续」让调用走正常闸门，被提示的
	 * 运行为它没等到的调用收尾（ADR-0070）。恢复遍扫的是**运行窗口**（`input.context.messages`，就是
	 * 账本投影的那只数组，ADR-0081）；并发的输入进的是队列，不是账本。
	 *
	 * 挂起（本次运行据以恢复的 grant 没有真正过闸门）在任何请求与起点消息的写入之前结束这次运行：挂起位
	 * 留在会话状态上、`agent_end` 照发、队列留给恢复运行——出口与循环里的挂起是同一个。
	 *
	 * 起点消息（`message` 实参）也在这里写（ADR-0080）：恢复遍之后、循环之前，`appendMessageEntry` 落盘、
	 * 再 `message_start` / `message_end` 回显。写失败发布失败帧并抛既有的输入写入错误——它现在发生在任何
	 * `turn_start` 之前，所以失败的出生不再留下一个没有 `turn_end` 的孤立 `turn_start`。被提示的运行才有
	 * 这条消息；带答案的恢复与「继续」一个字都不写。
	 *
	 * 返回这次运行产出的消息：恢复遍关闭的调用在前，循环的响应与工具结果在后。
	 */
	private async runFromStart(
		start: RunStart,
		message: Message | undefined,
		input: RunInput,
		sessionState: SessionState,
		signal: AbortSignal,
		emit: AgentEventSink,
	): Promise<Message[]> {
		// 账本挂在会话状态上（ADR-0081）：这里只取写目标，不要实参。
		const session = this.ledgerOf(sessionState);
		const { answers, resume } = start;
		const runAnswers = answers ?? {};
		// 「继续」没有答案：恢复遍对账本尾部的悬空调用走正常闸门，而不是合成拒绝（ADR-0070）。
		const isResume = resume === true;
		const recoveredMessages: Message[] = [];

		const dangling = danglingToolCallsOf(input.context.messages);
		if (dangling.length > 0) {
			const recovered = await this.recoverPendingToolCalls(
				dangling,
				{ answers: runAnswers, resume: isResume },
				input.context.tools,
				input.sessionId,
				input.cwd,
				signal,
				emit,
			);
			// 恢复出的工具结果在 `dispatchEvent` 的 `message_end` 里写进账本，`adoptAppend` 那一下也
			// 推进了窗口（两者是同一只数组，ADR-0081），所以这里只收集返回值。
			for (const recoveredMessage of recovered.messages) recoveredMessages.push(recoveredMessage);
			if (recovered.suspended === true) {
				// 恢复遍仍在闸前停下（被 grant 的调用由旁路放行，剩下的可能只有自定义 hook），所以这次
				// 运行以与上一次相同的方式结束——并为相同的理由留住队列。
				sessionState.suspended = true;
				await emit({ type: "agent_end", messages: recoveredMessages });
				return recoveredMessages;
			}
		}

		if (message !== undefined) {
			try {
				this.appendMessageEntry(session, message);
			} catch (error) {
				// 第一条消息都没能落盘：这次运行没有任何账本可报告，合成一条 assistant 错误消息反而会把
				// 失败的出生写成一条以 assistant 开头的会话（ADR-0066）。发布失败帧（若有人看着）后原样
				// 穿出去，让调用方知道请求没被受理。
				this.publishFailure(input.sessionId, messageOf(error));
				throw new InputWriteError(error);
			}
			await emit({ type: "message_start", message: message });
			await emit({ type: "message_end", message: message });
		}

		const produced = await this.runLoop(input);
		return [...recoveredMessages, ...produced];
	}

	/**
	 * 引擎：一个入口、一个出口，只跑「一轮一轮」——双循环、每请求的填充、流与工具。
	 *
	 * 这段身体曾是 `packages/loop` 跑的东西，后来是 `Agent` 以自己方法跑的东西（ADR-0007），又抽成
	 * 对象再删掉（0012→0014→0022→0023），最终由 ADR-0016 并回本类——它是 `Agent` 的私有方法，读的
	 * 是 `this`。生命周期与收尾住入口（{@link Agent.startRun}），起点由 {@link Agent.runFromStart}
	 * 兑现（ADR-0079）；每运行一次的冻结值在循环开头就地派生（模型走 live 槽位、工具链与固定开销从
	 * `this` 与入参现取一次，ADR-0071），语义仍是 ADR-0069 的「整轮冻结」：{@link RunInput} 只递
	 * 两个作用域值与整只请求窗口（ADR-0081），会话状态按 id 从表里现取（ADR-0078）。每个事件
	 * 经 `emit`——它落盘并扇出——每轮的填充是 {@link Agent.prepareRequest}，两个取走点排空的都是本
	 * 会话自己的队列。跨过栈的是 live 半自己的槽位，供中途读 delta 的快照用。
	 *
	 * 循环不认识任何起点消息：起点消息由入口（{@link Agent.runFromStart}）在循环之前写进账本、也由
	 * 入口回显（ADR-0080），所以循环只认识队列与请求——它在取走点回显的，是 `drainTranscribed` 在
	 * 取走那一刻已经写好的消息。返回运行产出的消息；恢复遍的产物由 `runFromStart` 拼在前面。
	 */
	private async runLoop(input: RunInput): Promise<Message[]> {
		const { sessionId, cwd, context } = input;
		// —— 循环开头的就地派生：从 this、会话状态与两个作用域值上现取一次、整轮固定（ADR-0069 的
		// 冻结语义不变，住址从入口移到这里）。账本不是派生物、也不入参：它挂在会话状态上，是这次运行
		// 的写目标（ADR-0081）。会话状态同样按 id 现取（ADR-0078）——它只回答「这个会话在做什么」，
		// 不回答「这次运行用什么值」；入参里放整只袋则会让签名替循环宣称它并不做的读。
		const sessionState = this.sessionStateMap.get(sessionId);
		const model = sessionState?.model;
		const activeRun = sessionState?.activeRun;
		if (sessionState === undefined || model === undefined || activeRun === undefined) {
			// 只可能是引擎自己的 bug：入口 startRun 把这三样备好之后才递进来。
			throw new Error("runLoop started without its per-run derivation from startRun");
		}
		const signal = activeRun.abortController.signal;
		// 账本挂在会话状态上（ADR-0081）：循环只把它当写目标，消息一律从窗口 `context` 读写。
		const session = this.ledgerOf(sessionState);
		const emit: AgentEventSink = (event) => this.dispatchEvent(sessionState, event);
		// 请求里消息之外的固定开销在这里量一次：system prompt 与工具声明整轮不变，压缩的触发线
		// 按整个请求计（ADR-0051）。
		const overheadTokens = requestOverheadTokens(
			context.system === undefined ? "" : getSystemMessageText(context.system),
			context.tools,
		);
		// 窗口就是入参那只（ADR-0081）：消息数组与账本投影是同一只，落账即入窗；`prepareRequest` 只在
		// 压缩之后把 `context.messages` 重新指向新视图。`newMessageList` 是这次运行产出的消息，与窗口
		// 无关（`agent_end` 与返回值读它）。
		const newMessageList: Message[] = [];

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
				await emit({ type: "turn_start" });

				// 下一个 assistant 响应之前处理排队的消息。它们在 `drainTranscribed` 取走的那一刻已经写进
				// 账本（ADR-0002），`adoptAppend` 那一下也把它们推进了窗口（ADR-0081），所以取走点只剩
				// 回显。steer 在更晚轮次排空的位置与这里相同。
				for (const message of pendingMessageList) {
					await emit({ type: "message_start", message });
					await emit({ type: "message_end", message });
					newMessageList.push(message);
				}
				pendingMessageList = [];

				// 按请求的填充链（ADR-0005 §2）：超窗则压缩、跑 `context` hook、组装本次请求——窗口
				// 就地被压缩结果替换，模型、工具面与 prompt 来自入口的冻结，不再每请求从磁盘现算
				// （ADR-0069）。
				const requestContext = await this.prepareRequest(input, sessionState, model, overheadTokens, signal);

				// 请求构建期间运行可能被砍短——来自 `close()` 的 abort、来自窗口的 stop——而
				// `prepareRequest` 有自己的 await（一次压缩摘要）。在那之后发出的
				// 请求会走上一条已死的 signal：它返回的任何东西都用不上，而传输层对已中止的调用如何
				// 应答全凭它高兴。在这里结束，与流中途被 abort 的结束相同，只是早到一步。
				if (signal?.aborted === true) throw signal.reason ?? new Error("The run was aborted");

				// 流式读取 assistant 响应。请求经构造收进的模型端口发出：编排半在这里——每次请求开一条
				// outer 流、重试泵骑在它上面——而「发什么、发到哪」是端口的契约。
				const message = await streamAssistantResponse(requestContext, model, signal, emit, (requestModel, contextOfRequest, requestOptions) =>
					this.requestAssistantStream(sessionState, session, requestModel, contextOfRequest, requestOptions),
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
							: await this.executeToolCalls(
									message,
									context.tools,
									sessionId,
									cwd,
									signal,
									emit,
								);
					toolResultMessageList.push(...executedToolBatch.messages);
					hasMoreToolCalls = !executedToolBatch.terminate;
					suspended = executedToolBatch.suspended === true;
					if (suspended) sessionState.suspended = true;

					// 工具结果由 `dispatchEvent` 的 `message_end` 落账，`adoptAppend` 那一下也把它们推进了
					// 窗口（ADR-0081）；这里只收集本次运行的产出。
					for (const result of toolResultMessageList) newMessageList.push(result);
				}

				await emit({ type: "turn_end", message, toolResults: toolResultMessageList });

				// 被挂起的批在此结束运行：取走点被跳过，所以没有任何新东西被取进闸门已经停下的运行
				// ——被接受的等在队列上、由调用方的运行末尾清扫写出，而对挂起调用的答案从任何运行
				// 之外抵达、启动下一次运行。
				if (suspended) break;

				pendingMessageList = await this.drainTranscribed(sessionState.steeringQueue, session);
			}

			// 挂起连同运行的 follow-up 侧一起结束：排队的消息从未被取走，会回答它们的运行已经结束。
			if (suspended) break;

			// 运行本要在这里停下。取走 follow-up 队列里的一切。
			const followUpMessages = await this.drainTranscribed(sessionState.followUpQueue, session);
			if (followUpMessages.length > 0) {
				// 置为 pending，让内层循环处理它们。
				pendingMessageList = followUpMessages;
				this.emitQueueUpdate(sessionId, sessionState);
				continue;
			}

			break;
		}

		await emit({ type: "agent_end", messages: newMessageList });
		return newMessageList;
	}

	/**
	 * 把一次运行死于其上的失败写成消息，并用它关闭运行的事件流。
	 *
	 * 消息是合成的而不是被报告的：抛出的运行没有 assistant 消息可指，而只见过 `agent_end` 的订阅者
	 * 将无从得知为什么什么都没回来。点名的模型是最后一个请求所用的那个。
	 */
	private async handleRunFailure(
		agentEventSink: AgentEventSink,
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
		await agentEventSink({ type: "message_start", message: failureMessage });
		await agentEventSink({ type: "message_end", message: failureMessage });
		await agentEventSink({ type: "turn_end", message: failureMessage, toolResults: [] });
		await agentEventSink({ type: "agent_end", messages: [failureMessage] });
	}

	/** 安顿运行：唤醒空闲等待者睡在其上的 promise，然后交出槽位与账本（ADR-0081）。 */
	private finishRun(sessionState: SessionState): void {
		sessionState.activeRun?.resolve();
		sessionState.activeRun = undefined;
		// 写目标随运行一起下来，下一次运行由 `startRun` 放一只新的。停驻的运行也一样——恢复运行重新
		// 打开账本，而不是接着写上一只。
		sessionState.session = undefined;
	}

	/**
	 * 这次运行的账本（写目标）：挂在会话状态上，入口放进、`finishRun` 拿掉（ADR-0081）。
	 *
	 * 没有它就是引擎自己的 bug——入口在登记运行的同一条同步链上放了它，循环与 `prepareRequest`
	 * 只在这里取。
	 */
	private ledgerOf(sessionState: SessionState): Session {
		const session = sessionState.session;
		if (session === undefined) throw new Error("the run has no ledger on its session state");
		return session;
	}

	// —— 运行的读写面 ——

	/** 本次请求活跃的工具名单与同一份组合查表所得的声明数组，一次派生（ADR-0011）。 */
	private activeToolsOf(settings: Settings): ActiveTools {
		const names = settings.tools;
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
	 * 把本次运行所用的选择写进会话：对比盘上基线，需要时在表上开新袋补写（ADR-0069：入口一次）。
	 *
	 * 请求所用的模型已经是生效中的选择——输入框挪动时已把它写上快照（ADR-0013）——所以这里只补
	 * 手势无从得知的部分：该行此刻应答的 wire id，与规范化后的档位。因此它通常是一次空操作，而非
	 * 空时，写入经过**全新的**袋而不是运行的那只：快照被整体重写，而在运行开始时打开的副本可能带着
	 * 某个其后被人挪过的选择。两个字段都显式设置，所以快照里的其他东西无论哪种情况都不被触碰。
	 *
	 * 它对比的基线是文件的、不是袋的——`recordedOnDisk` 读的是快照，所以同一选择上的多轮运行只花
	 * 一次读、零次写。没有行应答的选择不记录行（占位行的 wire id 不是可写的选择）：它所属的请求即将
	 * 被传输层拒绝而非发送。开袋走 `SessionManager.open(session.sessionId)`——运行那只袋可能带着某个
	 * 其后被人挪过的选择。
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
		const reopenedSession = this.sessionManager.open(session.sessionId);
		if (hasRow) this.sessionManager.setModel(reopenedSession, modelConfig.name, modelConfig.id);
		this.sessionManager.setThinkingLevel(reopenedSession, level);
		this.sessionManager.flushState(reopenedSession);
	}

	// —— 执行与两个闸门 ——

	/** 改写给供应商的内容。无处理器时 apply 以 undefined 作答，归一成空决定——这条归一是语义。 */
	private async rewriteContext(hookEvent: HookEvent<"context">): Promise<HookResult<"context">> {
		return (await this.hooks.apply("context", hookEvent)) ?? {};
	}

	/** 在工具调用之前裁决：阻止、精修参数、终止或挂起（审批闸门）。 */
	private async decideBeforeTool(hookEvent: HookEvent<"before_tool">): Promise<HookResult<"before_tool">> {
		return (await this.hooks.apply("before_tool", hookEvent)) ?? {};
	}

	/** 在工具结果上裁决：改写即定稿。 */
	private async decideAfterTool(hookEvent: HookEvent<"after_tool">): Promise<HookResult<"after_tool">> {
		return (await this.hooks.apply("after_tool", hookEvent)) ?? {};
	}

	// —— 一次运行的工具批与恢复遍（ADR-0016 随引擎一并搬入；ADR-0072 收编为方法，直接调表与闸门）——

	/**
	 * 在第一个请求之前，关闭运行带着进来的悬空调用。
	 *
	 * 结束重启架构的恢复机件（ADR-0005 §5）：答案用它自己关闭调用——grant 让调用走与活跃批相同的步骤
	 * 重跑（闸门、校验、执行、`after_tool`），所以恢复的调用与模型刚发出的无从区分；deny 合成它的
	 * reason 点名的结果。没有答案点名的调用，以合成的错误结果关闭。每个被关闭的调用发出活跃批中的
	 * 对应者会发出的事件，所以窗口与 store 获知它的方式与其他工具结果一样。
	 *
	 * 恢复中途再次挂起的闸门——本次运行据以恢复的 grant 并未真正过闸——让恢复原地停下：其余调用保持
	 * 悬空、调用方不发请求结束运行，恰如活跃批的 suspend。纯「继续」没有答案：悬空调用走正常闸门
	 * 重新执行，需要审批时再次挂起（ADR-0070）。
	 *
	 * 冒烟经 `agent-internals.ts` 的探针直接驱动本方法——不经过编排层、也不开一次运行（ADR-0072）。
	 */
	private async recoverPendingToolCalls(
		dangling: DanglingToolCall[],
		recovery: RunRecoveryOptions | undefined,
		declared: readonly Tool<any>[],
		sessionId: string,
		cwd: string,
		signal: AbortSignal | undefined,
		agentEventSink: AgentEventSink,
	): Promise<ExecutedToolCallBatch> {
		const answers = recovery?.answers ?? {};
		const resume = recovery?.resume === true;
		const toolResultMessageList: ToolResultMessage[] = [];

		for (const { toolCall } of dangling) {
			const answer = answers[toolCall.id];
			// grant 走与活跃批相同的路径重跑；「继续」没有答案，也让调用走同一条路——于是它重新
			// 过闸门，需要审批时再次挂起（ADR-0070）。
			if ((answer !== undefined && answer.approved) || (answer === undefined && resume)) {
				const preparation = await this.prepareToolCall(declared, sessionId, answers, toolCall, signal);
				if (preparation.kind === "suspended") {
					return { messages: toolResultMessageList, terminate: true, suspended: true };
				}
				await agentEventSink({
					type: "tool_execution_start",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					args: toolCall.arguments,
				});
				let toolCallOutcome: ToolCallOutcome;
				if (preparation.kind === "immediate") {
					toolCallOutcome = { toolCall, result: preparation.result, isError: preparation.isError };
				} else {
					const executed = await this.executePreparedToolCall(
						preparation,
						cwd,
						signal,
						emitToolExecutionUpdate(toolCall, agentEventSink),
					);
					toolCallOutcome = await this.finalizeExecutedToolCall(preparation, executed, sessionId);
				}
				await emitToolExecutionEnd(toolCallOutcome, agentEventSink);
				const toolResultMessage = createToolResultMessage(toolCallOutcome);
				await emitToolResultMessage(toolResultMessage, agentEventSink);
				toolResultMessageList.push(toolResultMessage);
				continue;
			}
			const text =
				answer !== undefined
					? answer.reason ?? `The user denied permission to run ${toolCall.name}.`
					: `Tool call "${toolCall.name}" was left unanswered: the run that issued it ended before a result landed. Issue the call again if it is still needed.`;
			toolResultMessageList.push(await synthesizeToolResult(toolCall, text, agentEventSink));
		}
		return { messages: toolResultMessageList, terminate: true };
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
	private async executeToolCalls(
		assistantMessage: AssistantMessage,
		declared: readonly Tool<any>[],
		sessionId: string,
		cwd: string,
		signal: AbortSignal | undefined,
		agentEventSink: AgentEventSink,
	): Promise<ExecutedToolCallBatch> {
		const toolCalls = assistantMessage.content.filter((block): block is ToolCall => block.type === "toolCall");
		const hasSequentialToolCall = toolCalls.some(
			(tc) => declaredToolOf(declared, tc.name)?.executionMode === "sequential",
		);
		if (hasSequentialToolCall) {
			return this.executeToolCallsSequential(
				assistantMessage,
				toolCalls,
				declared,
				sessionId,
				cwd,
				signal,
				agentEventSink,
			);
		}
		return this.executeToolCallsParallel(
			assistantMessage,
			toolCalls,
			declared,
			sessionId,
			cwd,
			signal,
			agentEventSink,
		);
	}

	private async executeToolCallsSequential(
		assistantMessage: AssistantMessage,
		toolCalls: ToolCall[],
		declared: readonly Tool<any>[],
		sessionId: string,
		cwd: string,
		signal: AbortSignal | undefined,
		agentEventSink: AgentEventSink,
	): Promise<ExecutedToolCallBatch> {
		const toolCallOutcomeList: ToolCallOutcome[] = [];
		const toolResultMessageList: ToolResultMessage[] = [];

		for (const toolCall of toolCalls) {
			// 在被通告之前准备：被挂起的调用从不被通告——闸门在它那里结束了运行，不写结果，事件保持
			// 沉默，窗口不会为一个从未运行的调用显示卡片。该调用与批中它之后的一切保持未答。活跃批
			// 没有答案表：这些调用是模型刚发出的，只在恢复遍里才有 grant 可言（ADR-0079）。
			const preparation = await this.prepareToolCall(declared, sessionId, {}, toolCall, signal);
			if (preparation.kind === "suspended") {
				return { messages: toolResultMessageList, terminate: true, suspended: true };
			}
			await agentEventSink({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			});

			let toolCallOutcome: ToolCallOutcome;
			if (preparation.kind === "immediate") {
				toolCallOutcome = {
					toolCall,
					result: preparation.result,
					isError: preparation.isError,
				};
			} else {
				const executed = await this.executePreparedToolCall(
					preparation,
					cwd,
					signal,
					emitToolExecutionUpdate(toolCall, agentEventSink),
				);
				toolCallOutcome = await this.finalizeExecutedToolCall(preparation, executed, sessionId);
			}

			await emitToolExecutionEnd(toolCallOutcome, agentEventSink);
			const toolResultMessage = createToolResultMessage(toolCallOutcome);
			await emitToolResultMessage(toolResultMessage, agentEventSink);
			toolCallOutcomeList.push(toolCallOutcome);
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

	private async executeToolCallsParallel(
		assistantMessage: AssistantMessage,
		toolCalls: ToolCall[],
		declared: readonly Tool<any>[],
		sessionId: string,
		cwd: string,
		signal: AbortSignal | undefined,
		agentEventSink: AgentEventSink,
	): Promise<ExecutedToolCallBatch> {
		const finalizedToolCallEntryList: FinalizedToolCallEntry[] = [];
		let suspended = false;

		for (const toolCall of toolCalls) {
			// 与串行路径一样在被通告之前准备：被挂起的调用得不到事件也得不到结果，其后的调用也不再准备。
			// 上面已排队的调用跑完自己——闸门作答时它们已在途中。答案表与串行路径同理为空。
			const preparation = await this.prepareToolCall(declared, sessionId, {}, toolCall, signal);
			if (preparation.kind === "suspended") {
				suspended = true;
				break;
			}
			await agentEventSink({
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
				await emitToolExecutionEnd(finalized, agentEventSink);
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
					await emitToolExecutionEnd(finalized, agentEventSink);
					return finalized;
				}
				const executed = await this.executePreparedToolCall(
					preparation,
					cwd,
					signal,
					emitToolExecutionUpdate(toolCall, agentEventSink),
				);
				const finalized = await this.finalizeExecutedToolCall(preparation, executed, sessionId);
				await emitToolExecutionEnd(finalized, agentEventSink);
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
			await emitToolResultMessage(toolResultMessage, agentEventSink);
			toolResultMessageList.push(toolResultMessage);
		}

		return {
			messages: toolResultMessageList,
			terminate: suspended || shouldTerminateToolBatch(orderedFinalizedCalls),
			suspended: suspended || undefined,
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
	 * `before_tool` 闸门直接施加在本类身上（hooks 注册表的 `decideBeforeTool`，ADR-0072）：suspend 在
	 * 这个调用处结束运行——这里不为它写结果，调用方在批上看到 `suspended`、结束运行，恢复运行以稍后
	 * 抵达的答案关闭调用；与它并存的 `block` 会写结果，所以 suspend 胜出。裁决归一化（闸门答案 → 引擎
	 * 的机械）就住在这里。本次运行据以恢复的 grant 点名的调用跳过闸门：用户已经对这次调用做出了裁决，
	 * 再问一遍只会让恢复遍原地打转（闸门仍闸着该工具，而 grant 只对这一次）。
	 */
	private async prepareToolCall(
		declared: readonly Tool<any>[],
		sessionId: string,
		answers: Record<string, ToolCallAnswer>,
		toolCall: ToolCall,
		signal: AbortSignal | undefined,
	): Promise<PreparedToolCall | ImmediateToolCallOutcome | SuspendedToolCall> {
		const tool = declaredToolOf(declared, toolCall.name);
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
			// grant 即授权：答案点名的调用不再过 before_tool——用户已经对这次调用做出了裁决，再问
			// 一遍只会让恢复遍原地打转（闸门仍闸着该工具，而 grant 只对这一次）。
			const answer = answers[toolCall.id];
			const decided =
				answer !== undefined && answer.approved
					? {}
					: await this.decideBeforeTool({
							sessionId,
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
	 * 运行一个过了闸门的调用，经 `ToolManager.execute` 执行。
	 *
	 * 名字在这里解析、不随 `prepared` 携带，所以生产代码里唯一的 `Tool.execute` 调用就是表自己的
	 * （`ToolManager.execute`，ADR-0011）：引擎拥有的是围绕一次调用的编排——update sink、abort signal、
	 * 以及把一次抛出变成模型可读的错误结果。此时仍未知的名字是上游的 bug（闸门先解析），落在同一个
	 * catch 里、同样以错误结果收场。
	 */
	private async executePreparedToolCall(
		preparedToolCall: PreparedToolCall,
		cwd: string,
		signal: AbortSignal | undefined,
		toolUpdateSink: ToolUpdateSink,
	): Promise<ExecutedToolCallOutcome> {
		const updateEvents: Promise<void>[] = [];
		let acceptingUpdates = true;

		try {
			const result = await this.toolManager.execute(
				preparedToolCall.toolCall.name,
				preparedToolCall.toolCall.id,
				preparedToolCall.args,
				cwd,
				signal,
				(partialResult) => {
					if (!acceptingUpdates) return;
					updateEvents.push(Promise.resolve(toolUpdateSink(partialResult)));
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
	 * 闸门的施加半就是本类的 `decideAfterTool`（ADR-0072），所以这里只剩它真正能改的那一件事：
	 * content。想约束结果的 hook 自己归档全文（`archiveToolResult`、`context/spill.ts`）并把路径放进
	 * 它返回的东西；写边界的兜底（fanout 的 `finalizeToolResult`）仍会接住没人约束过的结果。
	 */
	private async finalizeExecutedToolCall(
		preparedToolCall: PreparedToolCall,
		executedToolCallOutcome: ExecutedToolCallOutcome,
		sessionId: string,
	): Promise<ToolCallOutcome> {
		let result = executedToolCallOutcome.result;
		let isError = executedToolCallOutcome.isError;

		try {
			const decided = await this.decideAfterTool({
				sessionId,
				toolCallId: preparedToolCall.toolCall.id,
				toolName: preparedToolCall.toolCall.name,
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
			toolCall: preparedToolCall.toolCall,
			result,
			isError,
		};
	}

	/**
	 * 从运行窗口到请求对象的按请求填充链，只做随消息变化的部分（ADR-0069）。
	 *
	 * 顺序：窗口的消息（就是账本投影的那只数组，ADR-0081）与循环开头量好的非消息开销一起决定压不
	 * 压缩（量的是整个请求，ADR-0051），压缩的结果写回窗口并已由阶梯落盘，再交给 `context` hook
	 * 改写、组装成本轮发送的唯一请求对象。hook 的改写只服务这一次请求——它不回写窗口。模型与窗口的
	 * 另两样（system prompt、声明数组）都是循环开头冻结的值——运行期间不再读磁盘——所以这里没有
	 * 任何东西活得比请求久。
	 */
	private async prepareRequest(
		input: RunInput,
		sessionState: SessionState,
		model: Model,
		overheadTokens: number,
		signal: AbortSignal | undefined,
	): Promise<Context> {
		const session = this.ledgerOf(sessionState);
		// 窗口与账本投影必须是同一只数组：落账那一步（`adoptAppend`）同时推进两者，压缩的同一步
		// 再把两者一起指向新视图（ADR-0081）。分开就不再同源——这是引擎自己的 bug，不是可以带着
		// 继续跑的偏差。
		if (input.context.messages !== session.messages) {
			throw new Error("the run window is not the ledger projection");
		}
		// 一趟决定请求携带什么、以及是否必须摘要：触发器、过期工具结果的清理、摘要读的都是同一袋
		// 消息（ADR-0035），所以决策与请求不可能对 prompt 有多大各执一词。它量的是整个请求——消息
		// 加上循环开头量好的那两处非消息文本（ADR-0051）。
		const messages = await this.compactFor(sessionState, session, Date.now(), signal, model, overheadTokens);
		// 压缩可能换掉投影的那只数组（记录动词经端口重投影、`adoptView` 收下新视图），窗口跟着指向
		// 它——下一轮与下一次请求都读同一只（ADR-0081）。
		input.context.messages = messages;
		if (input.context.messages !== session.messages) {
			throw new Error("compaction left the run window off the ledger projection");
		}
		// 请求携带的工具结果按重放侧读取（袋的视图已应用账本自己的记录），所以没有按请求对它们的
		// 另一次遍历：账本里的工具结果已经是喂给模型的那个版本。
		const systemMessage = input.context.system;
		// 入口折叠的 basePrompt 永远非空，system 消息必然在；空串回落只是类型上的兜底。
		const injected = {
			sessionId: session.sessionId,
			messages,
			systemPrompt: systemMessage === undefined ? "" : getSystemMessageText(systemMessage),
		};
		const rewritten = await this.rewriteContext(injected);
		// 开头的 system 消息被替换而不是追加，其余 system 消息被丢弃：prompt 在本次请求上整体重建，
		// 第二条会描述一个已经不存在状态。想改 prompt 的 hook 返回 `systemPrompt`；往 `messages` 里
		// push system 消息的 hook 会在这里失去它。
		const system = createSystemMessage(rewritten?.systemPrompt ?? injected.systemPrompt);
		// 压缩检查点已经是它所代表的那个 user 轮次——投影把摘要包进标签（施加半住 infra，ADR-0035）
		// ——所以 会话记录 原样交给供应商。
		const conversation = pairLateToolResults((rewritten?.messages ?? injected.messages).filter((message) => message.role !== "system"));
		return {
			messages: system === undefined ? conversation : [system, ...conversation],
			// 本次运行声明过的工具数组，元素是表自己的实例（ADR-0011）。引擎把声明放在请求上
			// （`toToolDeclaration`）而不是从 会话记录 里读；整轮冻结，执行链对着同一个数组按名
			// 解析，两者不可能漂移（ADR-0069）。
			tools: [...input.context.tools],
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
				this.emitEvent(session.sessionId, {
					type: "retry_scheduled",
					attempt,
					maxAttempts: scheduledMax,
					delayMs,
					errorMessage,
				});
				this.publishState(sessionState, session);
			},
			onRetryAttemptStart: () => {
				this.emitEvent(session.sessionId, {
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
		this.emitEvent(session.sessionId, { type: "retry_end", success, attempt, finalError });
		this.publishState(sessionState, session);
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
		sessionState: SessionState,
		session: Session,
		now: number,
		signal: AbortSignal | undefined,
		model: Model,
		overheadTokens: number,
	): Promise<Message[]> {
		const outcome = await this.contextManager.prepare({
			// 袋与端口交出的会话视图同形（ADR-0035）；prepare 只读它、用新对象作答。
			view: session,
			// 还没诞生的会话没有 entry 可写，由 context 自己施加（与 SessionManager.onDisk 同一判据）。
			absJsonl: this.sessionManager.ledgerPathOf(session),
			// 触发线看整个请求，所以非消息那两处由调用方量好递进来——本方法只搬得动消息。
			overheadTokens,
			now,
			// 摘要与那一轮相同的模型：一次请求的配置就是模型本身（ADR-0071 起 ContextRequest 直接收
			// `Model`），递入的是运行冻结的那只，不是另起一份配置。
			model,
			...(signal === undefined ? {} : { signal }),
		});

		if (outcome.view !== undefined) this.sessionManager.adoptView(session, outcome.view);
		if (outcome.trimmed !== undefined) this.emitEvent(session.sessionId, { type: "tool_call_args_trimmed", ...outcome.trimmed });
		if (outcome.cleared !== undefined) this.emitEvent(session.sessionId, { type: "tool_results_cleared", ...outcome.cleared });
		// abort 不是压缩失败：运行正在结束。判断住在编排层，因为 signal 在这里、而 context 只报告
		// 结果。
		if (outcome.failure !== undefined && signal?.aborted !== true) {
			this.emitEvent(session.sessionId, { type: "compaction_failed", message: outcome.failure });
		}
		if (outcome.compaction !== undefined) this.emitEvent(session.sessionId, { type: "compaction", ...outcome.compaction });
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
		sessionState: SessionState,
		session: Session,
		now: number,
		signal?: AbortSignal,
	): Promise<Message[]> {
		const resolved = resolveSettings(
			session,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
		return this.compactFor(
			sessionState,
			session,
			now,
			signal,
			createModel(resolved.model.config, resolved.model.thinkingLevel),
			0,
		);
	}

	// ---------------------------------------------------------------------------- 运行的事件半

	/**
	 * 排空一条队列，把每条消息在取走的那一刻写进 会话记录。
	 *
	 * 写搭在 drain 上、而不是搭在引擎的回显上：把消息从队列上拿下来，正是运行对它担起责任的时刻，
	 * 所以账本在那里获得它，「既不在队列里也不在存储里」的缝隙永远不会打开。运行自己的那条 user 消息
	 * 不在这里写：入口在循环之前写它（`runFromStart`，ADR-0080）；排队消息仍在各自的取走点写
	 * （ADR-0002）。回显从不落盘 user 消息，所以没有什么需要被标记为已写。
	 */
	private drainTranscribed(pendingMessageQueue: PendingMessageQueue, session: Session): Message[] {
		const messages = pendingMessageQueue.drain();
		for (const message of messages) {
			this.appendMessageEntry(session, message);
		}
		return messages;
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
			if (this.sessionManager.getSessionFilePathById(id) === undefined) throw new UnknownSessionError(id);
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
		if (dropped) this.emitQueueUpdate(id, sessionState);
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
		// descend 的解析（走到 tip）住端口的 moveLeaf（ADR-0035）：移动与 tip 是同一次读改写，
		// 返回的叶子位置就是这次手势落下的地方。指名了已有行的移动必落到一个行 id 上。
		const leafId = this.sessionManager.branch(session, entryId, descend) ?? entryId;
		// 挪动不搭任何配置报告：模型、档位与工具选择如今是会话自己的值（`.json` 快照），挪 leaf 不改
		// 它们中的任何一个——不像它们还从分支的 entry 上重放的那些日子。
		this.emitEvent(session.sessionId, { type: "branch_changed", leafId });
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
		this.emitConfigChanged(id, changes);
	}

	/**
	 * 把一条模型选择落到一只会话袋上：对比现行值，需要时改写袋并整体重写快照。
	 *
	 * {@link Agent.applyModelSelection} 的写半——「名字 → 目录行」的折算与出生路径共用
	 * {@link Agent.rowOfChoice}，规则不复制；出生时的选择不经这里，它在铸造之前就地备齐、随
	 * `createSession` 一次写入（见 {@link Agent.createAndPrompt}）。这里的写入只有袋与文件：快照从
	 * 袋上整体重写（`flushState`），事件帧与状态发布留给调用方。
	 *
	 * 现行的选择不只是记录的那个：没人选过模型的会话也有一条——设置的默认，组合方式与每次读取完全
	 * 一样（ADR-0013）——而只点名档位的手势必须连带指名那一行才记录得下来。所选模型没有容身的档位
	 * 被拒绝而不是被钳制，因为调用方是输入框、它提供的就是它要挪去的那行的档位；"off" 是例外，总是
	 * 接受，因为它表示「这个模型最安静的样子」。
	 *
	 * 返回只带变动字段的变更集：换名的行、挪动的档位，一个都没动时是空表——调用方据此保持沉默。
	 */
	private writeModelSelection(session: Session, modelSelection: ModelSelection): { model?: string; thinkingLevel?: string } {
		const setting = session.settings;
		const inForce = resolveSettings(
			session,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		);
		const previousName = setting.model?.name ?? inForce.model.config.name;
		const previousLevel = normalizeThinkingLevel(setting.model?.thinkingLevel ?? inForce.model.thinkingLevel);

		const userModel = this.rowOfChoice(modelSelection.model, previousName, modelSelection.modelId);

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
			thinkingLevel: modelSelection.thinkingLevel ?? normalizeThinkingLevel(setting.model?.thinkingLevel),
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
	applyConfig(id: string, configPatch: ConfigPatch): void {
		const session = this.sessionManager.open(id);
		const held = this.sessionStateMap.get(id);
		const seatBefore = resolveSettings(
			session,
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
			after,
			this.toolManager.toolDefaults(),
			{ rows: this.modelManager.getModelConfigList() },
			this.sessionManager.sessionDefaults(),
			this.toolManager.getToolNameList(),
		).mode;
		this.emitConfigChanged(id, {
			...(configPatch.mode === undefined || seatAfter === seatBefore ? {} : { mode: seatAfter ?? null }),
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
	 * 批是端点的单位，不是会话的单位：一次模型响应停在门口可以留下多个悬空调用，而恢复遍只认这次
	 * 答案点名的那些，其余一律当孤儿关闭。所以端点把一批放在同一次调用里送进来，运行从同一个恢复遍
	 * 里为每个调用找到自己的答案。
	 *
	 * 没有任何东西在等的 id 被忽略：调用方先检查过、又回答了它。答案没有点名的悬空调用由恢复遍作为
	 * 孤儿关闭——这正是崩溃留下多个调用时，恢复后的请求仍对供应商合法的原因。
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
	 * （{@link resumableOf}），没有在飞运行、也没有停在闸门的运行，然后以 `resume: true` 起步。
	 * 尾部若有悬空调用，引擎的恢复遍让它们走**正常闸门**重新执行——需要审批时再次挂起，所以
	 * 「继续」不是一次授权；没有悬空调用时，第一个请求直接拿现有上下文再问一次模型。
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
		if (sessionState.suspended) {
			throw new Error("The session is waiting for an approval answer: answer it instead of resuming");
		}
		if (!resumableOf(session.messages)) {
			throw new Error("The session has nothing to resume: its last run finished");
		}
		if (held === undefined) this.sessionStateMap.set(id, sessionState);
		void this.startRun(sessionState, session, { resume: true }).catch((error: unknown) => {
			this.publishFailure(id, messageOf(error));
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
		// 表不持有的 id 无运行可等——跑完即散的 live 半正是这样离开的——立即返回，与 {@link Agent.close}
		// 对空无的读法相同。
		const sessionState = this.sessionStateMap.get(id);
		if (sessionState === undefined) return;
		// 经闭包读取：运行槽位在下面的 await 之间被重新赋值，在它们之前取的窄化会让检查器断定
		// 这个槽位在此处永远为空。
		const stillBusy = (): boolean =>
			(sessionState.followUpQueue.size > 0 && this.danglingApprovals(this.sessionManager.open(id)).length === 0) ||
			sessionState.retrying === true;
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
	private emitConfigChanged(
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
		this.emitEvent(sessionId, { type: "config_changed", ...changes });
	}

	// ---------------------------------------------------------------------------- 事件契约
	//
	// 运行报告的每件事在这里落盘并扇出——引擎经自己的 `emit` sink 调用它，与命令面的发布（abort /
	// branchTo）是同一份窗口契约的两半。引擎与其机件是本类的方法与本文件的
	// 文件级函数（ADR-0016）。

	/**
	 * 运行的事件 sink：落盘运行报告的东西，并把它传下去。
	 *
	 * 落盘、清队列、投影的组合政策与命令面的发布（abort / branchTo）同住本文件
	 * ——它们是同一份窗口契约的两半，两个实现者分居两文件就会漂移。这是
	 * 运行唯一的监听者——loop await 它，这正是运行只在写入落地之后才算安顿的原因——运行的瞬态
	 * 是这个处理器的闭包，而不是会话上的任何东西。它也是引擎不需要自己的监听者注册表的原因。
	 */
	private async dispatchEvent(sessionState: SessionState, agentEvent: AgentEvent): Promise<void> {
		const session = this.ledgerOf(sessionState);
		if (agentEvent.type === "message_update") {
			// 热路径：每个供应商 delta 一个事件。留住运行中的消息，供必须把错过的文本交给中途挂上来的
			// 用户的 baseline 使用；只发布自上一帧以来动了的部分。这里什么都不写——消息结束时才落盘。
			sessionState.partial = agentEvent.message;
			const delta = messageDeltaOf(agentEvent);
			if (delta !== undefined) this.emitEvent(session.sessionId, { type: "message_update", delta });
			return;
		}
		if (agentEvent.type === "message_end" || agentEvent.type === "agent_end") sessionState.partial = undefined;
		if (agentEvent.type === "message_end") {
			// 回显从不落盘 user 消息：每一条到达引擎时都已经写好——运行自己的那条 user 消息由入口在
			// 循环之前写（`runFromStart`，ADR-0080），排队消息仍在各自的取走点写（ADR-0002）。引擎通告
			// 的其余东西没有别的写者，在这里按现状写下——落到这里时内容已是定稿（写边界是最后一次改写）。
			if (agentEvent.message.role !== "user") {
				this.appendMessageEntry(session, agentEvent.message);
			}
		}
		if (agentEvent.type === "agent_end" && !sessionState.suspended) {
			// 仍在队列里的消息是运行从未抵达的——一次 abort、一场失败、一条恰在引擎停止寻找的时刻到达
			// 的 prompt。没有人会取走它，而发送契约是 fire-and-forget：它随运行而去，队列清空、深度
			// 归零，这正是 `settle()` 所等的。见 `dropQueued`。
			//
			// 被闸门结束的运行是唯一的例外，在这里检查而不只在 `runLoop` 的 `finally` 里，因为这里先触发：
			// 恢复运行会取走这一次留下的东西，所以深度保持不降、窗口继续显示它。
			if (this.dropQueued(sessionState)) this.emitQueueUpdate(session.sessionId, sessionState);
		}
		this.emitEvent(session.sessionId, agentEvent);
		if (agentEvent.type === "message_start" || agentEvent.type === "message_end" || agentEvent.type === "turn_end") {
			this.publishState(sessionState, session);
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
 * `snapshot.partial`（`dispatchEvent` 用它填 `sessionState.partial`，窗口靠它画出后续 delta 要续写的那句话）。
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
// 一次运行的机件（ADR-0016 随引擎一并搬入；ADR-0072 把工具批与恢复遍收回 `Agent` 的私有方法——
// 它们直接调 `ToolManager` 与 hooks 闸门，不再有打包回调的接缝）。这里留下的是无属主的纯辅助：
// 一轮的流、事件投影、解析与合成，以及方法与它们之间传递的形状。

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
 * 它点名工具并携带参数；不携带工具对象。执行时名字到表上再解析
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

type ToolUpdateSink = (toolResult: ToolResult<unknown>) => Promise<void> | void;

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
	agentEventSink: AgentEventSink,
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
				requestContext.messages.push(partialMessage);
				addedPartial = true;
				await agentEventSink({ type: "message_start", message: { ...partialMessage } });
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
					requestContext.messages[requestContext.messages.length - 1] = partialMessage;
					await agentEventSink({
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
					requestContext.messages[requestContext.messages.length - 1] = finalMessage;
				} else {
					requestContext.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await agentEventSink({ type: "message_start", message: { ...finalMessage } });
				}
				await agentEventSink({ type: "message_end", message: finalMessage });
				return finalMessage;
			}
		}
	}

	const finalMessage = await settled();
	if (addedPartial) {
		requestContext.messages[requestContext.messages.length - 1] = finalMessage;
	} else {
		requestContext.messages.push(finalMessage);
		await agentEventSink({ type: "message_start", message: { ...finalMessage } });
	}
	await agentEventSink({ type: "message_end", message: finalMessage });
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
	agentEventSink: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolResultMessageList: ToolResultMessage[] = [];
	for (const toolCall of toolCalls) {
		await agentEventSink({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const toolCallOutcome: ToolCallOutcome = {
			toolCall,
			result: createErrorToolResult(
				`Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
			),
			isError: true,
		};
		await emitToolExecutionEnd(toolCallOutcome, agentEventSink);
		const toolResultMessage = createToolResultMessage(toolCallOutcome);
		await emitToolResultMessage(toolResultMessage, agentEventSink);
		toolResultMessageList.push(toolResultMessage);
	}
	return { messages: toolResultMessageList, terminate: false };
}

/**
 * 一个运行可凭这个名字调用的实例，前提是本请求声明过它。
 *
 * 解析只对着本请求声明过的数组按名查——「模型被告知什么与它可以运行什么」的不变量更硬：
 * 调用只能解析到本请求声明过的工具。声明的元素是表自己的实例（ADR-0011），所以这里拿到的与
 * `ToolManager.execute` 内部解析到的是同一个对象。`undefined` 是两个调用方都当作「不是本次运行会
 * 做的调用」的答案：一个以未知名字一贯得到的那条错误关闭它，另一个让它的模式不参与批的调度决策。
 */
function declaredToolOf(declared: readonly Tool<any>[], name: string): Tool<any> | undefined {
	return declared.find((tool) => tool.name === name);
}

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
 */
export function danglingToolCallsOf(messages: readonly Message[]): DanglingToolCall[] {
	const tail = tailAssistantOf(messages);
	if (tail === undefined) return [];
	const danglingToolCallList: DanglingToolCall[] = [];
	for (const block of tail.assistantMessage.content) {
		if (block.type !== "toolCall" || tail.answered.has(block.id)) continue;
		danglingToolCallList.push({ toolCall: block, assistantMessage: tail.assistantMessage });
	}
	return danglingToolCallList;
}

/**
 * 同一个派生，以审批流看到的形状（`PendingApproval`）：横幅、端点的 409 检查、deny 清扫读它。
 *
 * 与 {@link danglingToolCallsOf} 同一份不变量、同一次扫描（{@link tailAssistantOf}）。
 *
 * 派生态，从不持有（ADR-0005 §5）：一条等待中的审批*就是*悬空的调用——run 已结束、result 还没
 * 落盘、回答经 REST 到达来收尾——所以不养一份要和文件保持同步的内存清单。被清空的 result 不算
 * 悬空：清空只掏空模型看到的内容，消息本身还在视图里回答它的 call。运行在飞时不读——那是一个
 * 正在落地的结果，不是等人的问题，由调用点自己判断。
 */
function danglingApprovalsOf(messages: readonly Message[]): PendingApproval[] {
	const tail = tailAssistantOf(messages);
	if (tail === undefined) return [];
	const pendingApprovalList: PendingApproval[] = [];
	for (const block of tail.assistantMessage.content) {
		if (block.type !== "toolCall" || tail.answered.has(block.id)) continue;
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

/** 用合成的错误结果关闭一个未答调用，带上活跃批会带的事件。 */
async function synthesizeToolResult(
	toolCall: ToolCall,
	text: string,
	agentEventSink: AgentEventSink,
): Promise<ToolResultMessage> {
	await agentEventSink({
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: toolCall.arguments,
	});
	const toolCallOutcome: ToolCallOutcome = {
		toolCall,
		result: createErrorToolResult(text),
		isError: true,
	};
	await emitToolExecutionEnd(toolCallOutcome, agentEventSink);
	const toolResultMessage = createToolResultMessage(toolCallOutcome);
	await emitToolResultMessage(toolResultMessage, agentEventSink);
	return toolResultMessage;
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
function emitToolExecutionUpdate(toolCall: ToolCall, agentEventSink: AgentEventSink): ToolUpdateSink {
	let shown: string | undefined;
	return (partialResult) => {
		const text = appendableTextOf(partialResult.content);
		if (text !== undefined) {
			if (text === shown) return;
			if (shown !== undefined && text.startsWith(shown)) {
				const textDelta = text.slice(shown.length);
				shown = text;
				return agentEventSink({
					type: "tool_execution_update",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					args: toolCall.arguments,
					textDelta,
				});
			}
		}
		shown = text;
		return agentEventSink({
			type: "tool_execution_update",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
			partialResult,
		});
	};
}

function createErrorToolResult(message: string): ToolResult<unknown> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(toolCallOutcome: ToolCallOutcome, agentEventSink: AgentEventSink): Promise<void> {
	await agentEventSink({
		type: "tool_execution_end",
		toolCallId: toolCallOutcome.toolCall.id,
		toolName: toolCallOutcome.toolCall.name,
		result: toolCallOutcome.result,
		isError: toolCallOutcome.isError,
	});
}

function createToolResultMessage(toolCallOutcome: ToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: toolCallOutcome.toolCall.id,
		toolName: toolCallOutcome.toolCall.name,
		// 无类型工具可以返回没有 content 的结果；规范化，让 null 从不进入会话历史或供应商载荷。
		content: toolCallOutcome.result.content ?? [],
		// 工具的 details 是账本逐字存储的任意 JSON，所以本文件做的唯一收窄在这里：会话记录 的消息
		// 形状说 `JsonValue`，而工具自己的 `details` 有意无类型。
		details: toolCallOutcome.result.details as JsonValue | undefined,
		usage: toolCallOutcome.result.usage,
		isError: toolCallOutcome.isError,
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, agentEventSink: AgentEventSink): Promise<void> {
	await agentEventSink({ type: "message_start", message: toolResultMessage });
	await agentEventSink({ type: "message_end", message: toolResultMessage });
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

/** 一次失败的文案：错误对象有 message 就用它，别的一律字符串化。 */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 运行自己的 prompt 没能写进账本（ADR-0066）。
 *
 * 第一条消息的写入就是会话的出生：它失败时没有可报告的运行，引擎的失败处理不能合成一条 assistant
 * 错误消息——那反而会把这次失败的出生写成一条以 assistant 开头的会话，并把 id 交出去。所以这个错误
 * 原样穿出引擎，由 `createAndPrompt` 的调用方看见（它删掉表里的 live 半并 rethrow）；对已经出生的会话，
 * 它保持 `startPromptedRunOn` 时代的行为：发布失败帧后把错误交回调用方，而不是合成一条 assistant
 * 消息。排队消息的写入不包这个类型：那些只会发生在已经出生的会话上，失败仍走引擎自己的失败处理。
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
	sessionDefaultSetting: SessionDefaultSetting,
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
	const pointer = selection.mode ?? sessionDefaultSetting.mode;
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
export function addUsage(usageTotals: UsageTotals, usage: Usage, contextWindow: number): UsageTotals {
	const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
	return {
		input: usageTotals.input + usage.input,
		output: usageTotals.output + usage.output,
		cacheRead: usageTotals.cacheRead + usage.cacheRead,
		cacheWrite: usageTotals.cacheWrite + usage.cacheWrite,
		cost: usageTotals.cost + usage.cost.total,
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
		resumable: snapshotInput.resumable,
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
	let usageTotals: UsageTotals = { ...EMPTY_USAGE, contextWindow };
	for (const usage of session.usageRecords) {
		usageTotals = addUsage(usageTotals, usage, contextWindow);
	}
	return { ...usageTotals, contextTokens: branchContextTokens(session.messages) };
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
 * 会话需要的一切，与运行无关的东西一样没有：不激活编排层，不安装 hook，不往 会话记录 追加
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
	const cwd = resolvePath(assembleOptions.session.settings.cwd);
	// 两半组合出的有效视图（ADR-0019）：两个持有者的现读在这里各来一次，会话侧的选择来自
	// 袋自己。它是派生的而不是被存下的（ADR-0013），因为会话之后每次读取都得从刚重放的那只袋回答
	// 同一个问题。没有行的会话照样打开，`Agent` 用一句「该加什么」替它作答：占位行在完全无名的状态
	// 下承担事实，拒绝发送的是传输层。
	const resolved = resolveSettings(
		assembleOptions.session,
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
	// 账本尾部可继续与否由同一个派生回答；审批不属于冷读（ADR-0070：审批只属于活进程），冷启动的
	// 悬空调用只点亮 `resumable`，点继续后才重新过闸门。
	const resumable = resumableOf(openAgentOptions.session.messages);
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
		resumable,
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
export function createSessionAgent(createSessionAgentOptions: CreateSessionAgentOptions): Agent {
	const hooks = createHooks();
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
		hooks,
		// 模型端口的唯一正路（票 01）：必填、无缺省推导——domain 造不出实现，缺省推导
		// （`?? anthropicMessages`，ADR-0052 明文挂账的 wart）随端口统一整体消亡；组合根构造实现注入
		// （与存储端口同一性质），smoke 递假端口。谁想发就注入。
		modelPort: createSessionAgentOptions.modelPort,
		// 压缩与填充的算法半是 context 包的服务（ADR-0037，2026-11-21 曾并入 session、ADR-0031）：
		// 编排层持有一个无属性实例，每步的记录经同一个端口写 entry。
		// prompt 装配在 prepareRequest 里就地串起 systemprompt + instructions 两个子包（ADR-0038；
		// 中间文件随 ADR-0039 退场）；审批映射仍由编排层在调用前做（settings 知识归 agent 根）。
		// 编排层自己持有端口（§4.3、ADR-0031），归档经写边界、项目指示在进入循环之前经
		// `InstructionsManager` 现收。
		agentRepository: createSessionAgentOptions.agentRepository,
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
