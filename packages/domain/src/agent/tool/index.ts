export {
	type BashSettings,
	type ModeSettings,
	type ToolDefaults,
	type ToolDefaultsPatch,
	createToolManager,
	DEFAULT_MODE_NAME,
	fillTools,
	narrowToKnown,
	ToolManager,
} from "./manager.ts";
// 工具自用的形状（ToolState / ToolFillContext / ToolManagerOptions）与批执行的形状
// （BeforeToolCallResult：判定段的结论；ExecutedToolCallBatch：执行段的产物）住 agent 根的 types.ts
// （ADR-0055 的唯一类型之家；2026-11-24 自 tool 子包的 types.ts 并入）；包对外的名字不变。
export type {
	ExecutedToolCallBatch,
	BeforeToolCallResult,
	ToolFillContext,
	ToolManagerOptions,
	ToolState,
} from "../types.ts";

// `describeToolCall` 自分层重构步 4 起住 agent 根 types.ts 共享内核（§2.3）：agent.ts 的悬空
// 派生消费它，R2 下 session 不得 import 本包。经根模块取：import { describeToolCall } from "../types.ts"。
export { describeToolCall } from "../types.ts";
