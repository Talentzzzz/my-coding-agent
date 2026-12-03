// context 子包的公开面（2026-11-22 立，ADR-0037；spec：模型端口与 context 包收敛起收敛为两个作用
// 对应的符号）：请求前的三步阶梯（折叠、截短、清空）与写边界上「这一条结果要不要归档」的判定，
// 两者同住 `ContextManager`（2026-11-23，ADR-0049）；阶梯只决定记哪一行、经 `prepare` 的回调交回
// 编排层——落盘与袋的推进归会话服务（ADR-0106），没有人能绕过阶梯直接改账本。归档经 AgentRepository
// 的 `writeIfAbsent`，摘要经构造收进的 ModelPort。编排层直调服务，事件契约留在编排层；算法层函数
// （compaction / trim / clear / spill 的决策半）不再是子包公开面，经 domain 根门面以「smoke 测试缝」
// 的身份继续可达。
export type {
	ContextManagerOptions,
	ContextOutcome,
	ContextRequest,
	SpillRequest,
} from "../types.ts";
export { ContextManager } from "./manager.ts";
// 编排层量 overhead 用（ADR-0051 维持）；纯测量住 `tokens.ts`，checkpoint / compaction 都读它。
export { estimateTextTokens } from "./tokens.ts";
