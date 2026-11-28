// 测试探针：`Agent` 的公开面只为生产（trigger 的 REST 面与组合根）留门，而 smoke 还需要观测
// 「这个会话还驻留着吗」「这条运行真的安顿了吗」，以及偶尔对一只袋做手术。
//
// 这些成员在 `Agent` 上全部是 `private`——公开面收窄后（2026-11-24），观察它们的唯一入口是这里。
// cast 只写一次，而不是在每个冒烟脚本里各写一份 `as unknown as`；成员改名时这里先坏，这正是要的
// 耦合点：测试缝只有一个地方需要跟着改。
import type {
	Agent,
	AgentEvent,
	Hooks,
	SessionState,
	Message,
	ModelSelection,
	Session,
	SessionManager,
	SessionRow,
	Tool,
	ToolCall,
	ToolResultMessage,
} from "@my-agent/domain";

/** `Agent` 里生产不用、只有冒烟要看的那一面。字段名与类里的 private 成员逐字对应。 */
interface AgentInternals {
	readonly sessionManager: SessionManager;
	readonly hooks: Hooks;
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
	compact(sessionState: SessionState, session: Session, now: number, signal?: AbortSignal): Promise<Message[]>;
	/**
	 * 在第一个请求之前关闭悬空调用的恢复机件（ADR-0072 起是私有方法，不再从 domain 导出）。
	 *
	 * 冒烟用它直接驱动恢复趟——不经过编排层、也不开一次运行。参数形状在此内联：这几个类型不出
	 * domain 的公开面，结构相同即可。
	 */
	recoverPendingToolCalls(
		dangling: readonly { toolCall: ToolCall }[],
		recovery:
			| { answers?: Record<string, { approved: boolean; reason?: string }>; resume?: boolean }
			| undefined,
		declared: readonly Tool<any>[],
		sessionId: string,
		cwd: string,
		signal: AbortSignal | undefined,
		agentEventSink: (agentEvent: AgentEvent) => Promise<void> | void,
	): Promise<{ messages: ToolResultMessage[]; terminate: boolean; suspended?: boolean }>;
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
 * 对一个会话手动跑一次压缩阶梯（原 `Agent.maybeCompact`，随公开面收窄迁到测试侧）。
 *
 * 生产的填充链在循环内部跑同样三步；演练阶梯的 smoke 需要按自己指定的时刻驱动它。
 */
export function maybeCompact(agent: Agent, id: string, now: number, signal?: AbortSignal): Promise<Message[]> {
	const internals = internalsOf(agent);
	const session = internals.sessionManager.open(id);
	return internals.compact(internals.sessionStateMap.get(id) ?? internals.sessionStateOf(session), session, now, signal);
}
