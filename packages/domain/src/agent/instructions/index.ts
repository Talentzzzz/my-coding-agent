// instructions 子包的公开面（ADR-0038 的整合形态，2026-11-23 起与 skill 子包同形）：一只
// `InstructionsManager` 收「收取 → 折成请求前置的那一块」，唯一的对外动词是实例方法——要用它就得先有
// 一只 Manager，本包没有静态动词。认哪些文件名的清单随它一并出包（infra 的收集实现按它走）。
//
// 两条通路同住这一个 Manager（ADR-0100）：启动集（`instructionsForRun`，每次运行收一次、不进账本）
// 与懒加载（`instructionsBelow`，工具碰过 cwd 之下的目录之后按需收、落成账本行）——外框、标签与
// 文件清单是同一份，只有生命周期不同。
//
// 与 skill 的分工同形：认哪些文件名、怎么折成 prompt 文本住 domain，真正触盘的收集是 infra 的
// `AgentFileStore.collect`（端口的 `collect` 唯一动词）。与 systemprompt 同级、互不 import（R2）：
// 这一块装进哪条消息的那一次调用住编排层（`agent.ts` 的 `prepareContext` 与 `prepareRequest`），
// 本包不认识 system prompt 的形状。
export { InstructionsManager, PROJECT_INSTRUCTION_FILES } from "./manager.ts";
export type { NestedInstruction, ProjectInstructionFile } from "../types.ts";
