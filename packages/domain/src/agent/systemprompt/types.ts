// systemprompt 子包自用的形状（2026-11-22 类型归拢；同日随包改名 systemprompt，ADR-0038）：
// system prompt 拼装收显式参数时经过的输入。项目指示是一段**已经折好的文本**
// （`InstructionsManager.instructionsForRun` 的产物）——去磁盘上认哪些文件、叫什么名字，是 instructions
// 包与 infra 的事，本包只负责把那段文本放进第四段。消息与工具词汇住根 types.ts 共享内核。
export interface SystemPromptInput {
	/** 相对路径解析的基准目录，命令启动的目录。不是边界。 */
	workDirAbsPath: string;
	toolNames: readonly string[];
	/** 运行前需要用户审批的工具。 */
	approvalTools: readonly string[];
	/** 已格式化的项目指示段落；没有就是 undefined，那一整段连同标题都不出现。 */
	projectInstructions?: string;
	/**
	 * 已格式化的技能清单（ADR-0042）；没有就是 undefined，那一整段连同标题都不出现。
	 *
	 * 与项目指示同形：清单是 `SkillManager.skillsForRun` 折好的一段文本，技能叫什么、住哪里是 skill
	 * 子包与 infra 的事。编排层只在加载它的工具可调用时才递这一段——清单 + 加载手段是同一件事的两半。
	 */
	skills?: string;
}
