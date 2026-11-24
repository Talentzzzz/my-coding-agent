// live 半的三个形状（`ActiveRun` / `AgentState` / `Live`）自 2026-11-22 类型归拢起住根 types.ts
// 的编排节；本文件只留构造器。
import type { AgentState, Live, QueueMode } from "./types.ts";
import { PendingMessageQueue } from "./queues.ts";

/**
 * 构建一个空的 session 活的那一半。
 *
 * 队列模式由参数传入——是创建时设置的答案，由调用方经会话簇持有者（`SessionManager.sessionDefaults`，
 * ADR-0028）现读；之后改动任一模式的配置补丁会就地写到队列上，所以这里没有东西被永久捕获。
 */
export function createLive(steeringMode: QueueMode, followUpMode: QueueMode): Live {
	return {
		steeringQueue: new PendingMessageQueue(steeringMode),
		followUpQueue: new PendingMessageQueue(followUpMode),
		partial: undefined,
		retrying: false,
		retryAttempt: 0,
		suspended: false,
	};
}

/**
 * 从活的那一半拼装一个 session 的状态。
 *
 * 状态就是活的那一半，仅此而已：会话记录是调用方按需打开的文件（ADR-0013），没有第三样东西要
 * 在这里收集。分发不经过这张袋——编排层把事件交给构造注入的 sink，订阅者挂在宿主的分发表上。
 * 活的那一半是造好才传进来的，因为它的队列模式是设置的答案，这里只接收链条产出的结果。
 */
export function createAgentState(sessionId: string, live: Live): AgentState {
	return {
		sessionId,
		live,
	};
}
