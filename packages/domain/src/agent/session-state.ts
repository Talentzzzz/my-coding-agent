// 会话状态的构造器。两个形状（`ActiveRun` / `SessionState`）住根 types.ts 的编排节，本文件只留这一只工厂。
import type { SessionState, QueueMode } from "./types.ts";
import { PendingMessageQueue } from "./queues.ts";

/**
 * 构建一个空的会话状态。
 *
 * 队列模式由参数传入——是创建时设置的答案，由调用方经会话簇持有者（`SessionManager.sessionDefaults`，
 * ADR-0028）现读；之后改动任一模式的配置补丁会就地写到队列上，所以这里没有东西被永久捕获。
 *
 * 没有第二样东西要和它拼在一起（ADR-0075）：状态就是活的那一半，会话记录是调用方按需打开的文件
 * （ADR-0013），id 是持有它的那张表的键。运行的那只账本由入口在运行时放进来、收尾时拿掉（ADR-0081），
 * 所以这里不构造它。
 *
 * 它有两个出生地，差别只在于要不要进表（ADR-0077）：写入路径（出生、开始一次运行、恢复、交审批答案）
 * 造一只并放进 `Agent.sessionStateMap`；观察路径（`sessionStateOf`）造一只用完即弃的——空的会话状态
 * 正是「这个会话此刻没在做什么」的准确答案，不需要登记也能回答。
 */
export function createSessionState(steeringMode: QueueMode, followUpMode: QueueMode): SessionState {
	return {
		steeringQueue: new PendingMessageQueue(steeringMode),
		followUpQueue: new PendingMessageQueue(followUpMode),
		partial: undefined,
		retrying: false,
		retryAttempt: 0,
		suspended: false,
	};
}
