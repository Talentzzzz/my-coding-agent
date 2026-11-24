// instructions 子包自用的形状（2026-11-22 自 prompt 包的 agents-md.ts 拆出，ADR-0038；2026-11-23 起
// 折段并入 `manager.ts`）：`ProjectInstructionFile` 是端口 `collect` 的返回形状，也是
// `InstructionsManager.instructionsForRun` 折段的输入——「文件名 = 主角类型」的惯例。
// 名字不再叫 AgentsMdFile：清单里有 CLAUDE.md / GEMINI.md / copilot-instructions.md，
// 类型名说的是「一份项目指示文件」，不是某一家。
export interface ProjectInstructionFile {
	/** 文件在哪里找到的，绝对路径。 */
	absPath: string;
	/** 已 trim 的正文；空文件不进清单。 */
	content: string;
}
