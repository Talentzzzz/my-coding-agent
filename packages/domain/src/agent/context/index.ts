// context 子包的公开面（2026-11-22 立，ADR-0037）：上下文策略——请求前的三步阶梯（折叠、截短、
// 清空）与写边界上「这一条结果要不要归档」的判定，两者同住 `ContextManager`（2026-11-23，ADR-0049）；
// 记录动词经 AgentRepository 写 entry、不落盘会话的唯一内存镜像也在这里。编排层直调服务，事件契约
// 留在编排层。
export type {
	ClearedFact,
	CompactionFact,
	CompactionPreparation,
	CompactionResult,
	ContextManagerOptions,
	ContextOutcome,
	ContextRequest,
	SpillRequest,
	Summarize,
	SummarizeRequest,
	TrimmedFact,
} from "./types.ts";
export { ContextManager } from "./manager.ts";
export { compact, compactionThresholdFor, estimateTextTokens, estimateTokens, prepareCompaction, shouldCompact } from "./compaction.ts";
export { trimmableMessageIds } from "./trim.ts";
export {
	clearableToolResultIds,
	isCacheProbablyExpired,
	isClearedToolResult,
	REFETCHABLE_TOOLS,
} from "./clear.ts";
// 超大结果归档的纯机械：门槛、路径推导、头尾折视图。判定在 `ContextManager.spillIfOversized`，
// 落盘经 AgentRepository 的 `writeIfAbsent`；`archiveToolResult` 是 hook 侧的显式入口（不问门槛）。
export { archiveToolResult, spillPathFor } from "./spill.ts";
