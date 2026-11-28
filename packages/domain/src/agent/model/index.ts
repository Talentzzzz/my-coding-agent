// model 子包（ADR-0054：回归——模型簇的持有者与行/目录管理词汇住这里；ADR-0053 起不再管理发请求，
// 请求的机械与端口实现住 packages/infra/src/llm/ 与 createModelPort()）。wire 半的共享词汇
// （`Model` 纯记录、`createModel`、事件流、`RetrySettings`、`ModelChoice`）住根 model-wire.ts，
// 本子包按 R2 的合法住址向上取用。
export {
	coerceModelConfig,
	DEFAULT_MODEL_NAME,
	isPlaceholderRow,
	isUnconfigured,
	modelFor,
	NEW_MODEL_DEFAULTS,
	placeholderModel,
	rowFor,
	rowOrPlaceholder,
} from "./rows.ts";
export { ModelManager, type ModelManagerOptions } from "./model-manager.ts";
