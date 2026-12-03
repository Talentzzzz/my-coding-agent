// @my-agent/infra 的公开面（2026-11-29 恢复包入口文件）：存储实现是 ./agent-repository.ts 的
// 唯一一个类（直连 `AgentRepository`），导出类型住 ./types.ts；模型那一侧不在这里转发——网络机械
// 与 `createModelPort()` 从 `@my-agent/infra/llm` 子路径取，组合根与 smoke 各取所需。
export {
	AgentFileStore,
	isValidSkillName,
	parseSkillFile,
	sessionMetaPath,
	sessionTranscriptPath,
	setRemoveGate,
} from "./agent-repository.ts";
// 两个文件那一对的词汇（transcript / meta）与构造 options 的声明半住 ./types.ts：接口集中一份，
// 公开面从这里转发。
export type { AgentFileStoreOptions, SessionMeta, SessionTranscript } from "./types.ts";
