// skill 子包的公开面（ADR-0042）：一只 `SkillManager` 收清单折叠与 `/名字` 点名的提取，两个
// 对外动词都是实例方法——要用它们就得先有一只 Manager，本包没有静态动词。磁盘约定（目录位置与
// 文件名）随它一并出包。点名不是装载：正文不在这里展开，由模型按清单里的路径用 `read` 取。
//
// `SKILL.md` 的解析与名字校验**不在这里**：唯一的消费者是存储实现，住 infra 的 `agent-repository.ts`，
// 本包只消费折好的 `Skill`。
//
// 与 instructions 的子包分工同形——认哪些目录与文件名、怎么折成 prompt 文本住 domain，真正触盘的
// 收集是 infra 的 `AgentFileStore.collectSkills`（端口的 `collectSkills` 唯一动词）。与 systemprompt
// 同级、互不 import（R2）：清单拼进 prompt 的那一次调用住编排层（`agent.ts` 的
// `prepareContext`），本包不认识 system prompt 的形状。
export { GLOBAL_SKILLS_DIR, PROJECT_SKILLS_DIR, SKILL_FILE_NAME, SkillManager } from "./manager.ts";
export type { Skill } from "../types.ts";
