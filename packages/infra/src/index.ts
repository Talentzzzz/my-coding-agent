// @my-agent/infra 的公开面（分层重构 spec §4.4）：存储实现——组合根从这里构造各实现、按端口注入。
// 按存储域分文件：会话文件对全家（11 方法 + hold 闸 + removeGate 测试缝 + 旧布局迁移 + 文件对路径
// 规则）、home JSON 文件族原语、tool-results 归档只写、项目指示收集（domain 的 instructions 子包的端口，
// ADR-0031 端口化、ADR-0032 随子包并入、ADR-0038 归并到 instructions）、技能收集与 `SKILL.md`
// 的折取（domain 的 skill 子包，ADR-0042）。
// 模型那一侧（票 02：机械半搬 infra，网络归 infra 同 fs）：`./llm/` 是 pi-ai 裁剪副本的传输机械
// （api/ + 网络半 utils，词汇半仍从 @my-agent/domain 取），`./model-port.ts` 的 `createModelPort()`
// 是 ModelPort 的实现（anthropic-messages 一条 wire，与 AgentFileStore 实现 AgentRepository 同构）；
// 机械词汇（`anthropicMessages` / `SimpleStreamOptions`）转出给 smoke 与未来的 infra 内消费者。
export {
	SessionFileStore,
	setRemoveGate,
	sessionJsonlPath,
	sessionRecordPath,
	sessionPath,
} from "./session-store.ts";
export { HomeJsonStore } from "./home-json.ts";
export { ToolResultsArchive } from "./tool-results.ts";
export { ProjectInstructionsStore } from "./project-instructions.ts";
// 技能收集（ADR-0042）：全局根 `<home>/skills` 与项目级 `.my-agent/skills` 的遍历、读文件、同名
// 去重都在这里；认哪些位置与文件名是 domain 的约定常量，`SKILL.md` 的折取与名字校验是本侧的事
// （./skill-file.ts——出包是为了 smoke 能直接驱动解析的边界）。
export { SkillStore } from "./skill-store.ts";
export { isValidSkillName, parseSkillFile } from "./skill-file.ts";
export { AgentFileStore } from "./agent-file-store.ts";
// 模型端口实现与机械词汇（票 02）：组合根的缺省端口与 smoke 的机械 import 都从这里取。
export { createModelPort } from "./model-port.ts";
export { anthropicMessages } from "./llm/api/anthropic-messages.ts";
export type { SimpleStreamOptions } from "./llm/types.ts";
// 存储实现的构造 options 住 ./types.ts，这里转发——导出面不变。
export type {
	AgentFileStoreOptions,
	HomeJsonStoreOptions,
	SessionFileStoreOptions,
	SkillStoreOptions,
} from "./types.ts";
