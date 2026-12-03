// 测试探针：`Agent` 的公开面只为生产（trigger 的 REST 面与组合根）留门，而 smoke 还需要观测
// 「这个会话还驻留着吗」「这条运行真的安顿了吗」，以及偶尔对一只袋做手术。
//
// 这些成员在 `Agent` 上全部是 `private`——公开面收窄后（2026-11-24），观察它们的唯一入口是这里。
// cast 只写一次，而不是在每个冒烟脚本里各写一份 `as unknown as`；成员改名时这里先坏，这正是要的
// 耦合点：测试缝只有一个地方需要跟着改。
import type {
	Agent,
	AgentEvent,
	RequestPrefix,
	SessionState,
	Message,
	ModelSelection,
	Session,
	SessionManager,
	SessionRow,
	SessionSnapshot,
	ToolManager,
} from "@my-agent/domain";
import { nestedInstructionOf, sessionViewOf } from "@my-agent/domain";

/** `Agent` 里生产不用、只有冒烟要看的那一面。字段名与类里的 private 成员逐字对应。 */
interface AgentInternals {
	readonly sessionManager: SessionManager;
	/** 运行同步：等到没有在飞运行、没有排队后续、也不在退避重试。 */
	settle(id: string): Promise<void>;
	/** 停掉一个会话的运行并等它安静（`closeAll` 的单数形式）。 */
	close(id: string): Promise<void>;
	/** 编排层此刻为这个 id 持有活半吗（运行中、排队中、或停在审批闸门上）。 */
	hasSessionState(id: string): boolean;
	isRunning(id: string): boolean;
	applyModelSelection(id: string, modelSelection: ModelSelection): void;
	approvalsOf(session: Session): Record<string, boolean>;
	withLiveFields(sessionRow: SessionRow): SessionRow;
	sessionStateMap: Map<string, SessionState>;
	sessionStateOf(session: Session): SessionState;
	compact(
		sessionState: SessionState,
		session: Session,
		now: number,
		signal?: AbortSignal,
		prefix?: RequestPrefix,
	): Promise<Message[]>;
	/** 本进程的工具表（ADR-0011）：恢复遍随 ADR-0089 迁到它身上，冒烟直接驱动那里。 */
	toolManager: ToolManager;
	/**
	 * 事件出口（ADR-0083、ADR-0102）：把一只引擎事件按生产路径落账并扇出。
	 *
	 * 冒烟造一只不进表的 live 半与这次练习的账本，用它与 `approvalsOf`、会话的 cwd 拼出工具服务要的
	 * 那几样实参——事件仍经 `handleEvent` 落账，只是没有一次运行在驱动。
	 */
	handleEvent(sessionState: SessionState, session: Session, agentEvent: AgentEvent): Promise<void>;
}

export function internalsOf(agent: Agent): AgentInternals {
	return agent as unknown as AgentInternals;
}

/**
 * 按 id 取一行（原 `Agent.getSessionRow`，随公开面收窄迁到测试侧）。
 *
 * 与旧门面逐字相同：定向定位那一个文件对、读快照、再叠活半——不是从列表里挑。列表读的是扫描
 * 缓存里的同一份快照，但「一行现在怎么说」只有单行读法才和冷探测逐字段一致。
 */
export async function rowOf(agent: Agent, id: string): Promise<SessionRow | undefined> {
	const internals = internalsOf(agent);
	const scanned = await internals.sessionManager.getSessionRowById(id);
	return scanned === undefined ? undefined : internals.withLiveFields(scanned);
}

/**
 * 现行的审批映射：目录设置叠上会话自己的选择。
 *
 * 生产面只经快照与闸门看它（`approvalsOf` 是那两处的唯一读取点），所以断言「会话实际按哪张表
 * 放行」的 smoke 从这里拿。
 */
export function approvalsOf(agent: Agent, id: string): Record<string, boolean> {
	const internals = internalsOf(agent);
	return internals.approvalsOf(internals.sessionManager.open(id));
}

/**
 * 一份快照的那一页行折成的对话消息（ADR-0113：快照以行交付，投影归读者）。
 *
 * 与窗口客户端同一条投影：`sessionViewOf(entries, usage)` 再滤掉 system prompt 与懒加载的项目
 * 指示——两者都是账本里的行、不是对话里的一句（ADR-0108、ADR-0101）。smoke 断言的 `messages`
 * 从前是快照的字段，现在是这个派生；断言因此与窗口看到的是同一份东西。
 */
export function messagesOf(sessionSnapshot: SessionSnapshot): Message[] {
	return sessionViewOf(sessionSnapshot.entries, sessionSnapshot.usage).messages.filter(
		(message) => message.role !== "system" && !nestedInstructionOf(message),
	);
}

/**
 * 对一个会话手动跑一次压缩阶梯（原 `Agent.maybeCompact`，随公开面收窄迁到测试侧）。
 *
 * 生产的填充链在循环内部跑同样三步；演练阶梯的 smoke 需要按自己指定的时刻驱动它。
 *
 * `prefix` 是这一请求的骨架（`RequestPrefix`：system / 项目指示与工具实例）：摘要请求原样复用它
 * （ADR-0100）。不传时两条都为空——那条路不装配请求，与 `overheadTokens: 0` 同一纪律；canned 冒烟
 * 递一只合成骨架，从而真的断言「system / 工具 / 消息原样复用」。
 */
export function maybeCompact(
	agent: Agent,
	id: string,
	now: number,
	signal?: AbortSignal,
	prefix?: RequestPrefix,
): Promise<Message[]> {
	const internals = internalsOf(agent);
	const session = internals.sessionManager.open(id);
	return internals.compact(
		internals.sessionStateMap.get(id) ?? internals.sessionStateOf(session),
		session,
		now,
		signal,
		prefix,
	);
}
