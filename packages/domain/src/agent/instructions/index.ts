// instructions 子包的公开面（ADR-0038 的整合形态，2026-11-23 起与 skill 子包同形）：一只
// `InstructionsManager` 收「收取 → 折成 prompt 段落」，唯一的对外动词是实例方法——要用它就得先有一只
// Manager，本包没有静态动词。认哪些文件名的清单随它一并出包（infra 的收集实现按它走）。
//
// 与 skill 的分工同形：认哪些文件名、怎么折成 prompt 文本住 domain，真正触盘的收集是 infra 的
// `ProjectInstructionsStore`（端口的 `collect` 唯一动词）。与 systemprompt 同级、互不 import（R2）：
// 段落拼进 prompt 的那一次调用住编排层（`agent.ts` 的 `prepareRequest`），本包不认识 system prompt
// 的形状。
export { InstructionsManager, PROJECT_INSTRUCTION_FILES } from "./manager.ts";
export type { ProjectInstructionFile } from "../types.ts";
