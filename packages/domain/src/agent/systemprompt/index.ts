// systemprompt 子包的公开面（2026-11-21 自 domain 的 context 包拆出为叶子包 @my-agent/prompt，
// ADR-0031；2026-11-22 并回 domain 成第四个子包，ADR-0032；同日再拆成只做拼装的 systemprompt，
// 项目指示那一半独立成 instructions，ADR-0038）：发给模型的指令文本里**只**负责四段拼装。
// 零触盘、不 import 邻包——拼一段没有副作用，也因此可以单独驱动（smoke 与未来别的调用方）。
export { type SystemPromptInput } from "../types.ts";
export { buildSystemPrompt } from "./system-prompt.ts";
