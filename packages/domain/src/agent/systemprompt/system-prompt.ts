// system prompt 拼装（2026-11-21 自 domain 的 context 包迁入 prompt 包，ADR-0031；2026-11-22
// 随包并入 domain 成子包，ADR-0032；同日拆出独立的 systemprompt 子包，ADR-0038）：身份、环境、
// 工具、技能与项目说明五段（技能一段自 ADR-0042 起）。纯函数——项目指示与技能清单那两段文本由
// 调用方递进来（编排层 `agent.ts` 的 `prepareRequest` 经端口收集 + instructions / skill 包格式化），
// 本文件零触盘、也不认识「项目指示文件」与 `SKILL.md` 这两个概念。输入的形状
// （`SystemPromptInput`）住 agent 根的 types.ts（2026-11-24 自本包的 types.ts 并入）。
import { platform } from "node:os";
import type { SystemPromptInput } from "../types.ts";

const IDENTITY = `You are a coding agent working directly on the user's machine.
You read and change files through tools, run commands, and report what you actually did.

How to work:
- Inspect before you change. Find the relevant files with glob and grep, read them, then edit.
- Relative paths resolve against your working directory; absolute paths are taken as given, and the
  rest of the machine is reachable too. Leave the directory when the task needs it.
- Prefer the smallest change that solves the problem. Keep the existing style of the file.
- Use edit for targeted changes and write only for new files or a deliberate full rewrite.
- Run the project's own checks (tests, type check, lint) when they exist, and report the result.
- If you are unsure, say so and state what you would need to check.

How to answer:
- Lead with the result. Keep prose short and technical.
- Reference files as path:line so the user can jump to them.
- Never claim a command succeeded unless you ran it and saw the output.
- Do not print secrets, tokens, or full environment dumps.`;

/** 由身份、环境、工具和项目说明拼装 system prompt。 */
export function buildSystemPrompt(systemPromptInput: SystemPromptInput): string {
	const sections: string[] = [IDENTITY];

	sections.push(
		[
			"## Environment",
			`- Working directory: ${systemPromptInput.cwd}`,
			`- Platform: ${platform()}`,
			`- Today: ${new Date().toISOString().slice(0, 10)}`,
		].join("\n"),
	);

	const approval =
		systemPromptInput.approvalTools.length > 0
			? `\nThese tools ask the user for approval before running: ${systemPromptInput.approvalTools.join(", ")}. A denial comes back as a tool error; do not retry the same call, adjust your approach.`
			: "";
	// session 可以不带任何激活工具打开，那是一段对话，不是一个坏掉的 prompt。
	const available = systemPromptInput.getToolNameList.length === 0 ? "none" : systemPromptInput.getToolNameList.join(", ");
	sections.push(`## Tools\nAvailable: ${available}.${approval}`);

	// 技能清单先于项目指示：它是「能做什么」的一部分（可复用的流程），项目指示是「这个仓库怎么
	// 做事」的约束。正文不在这一层——每行末尾是文件路径，加载它的手段是工具段里的 `read`。
	const skills = systemPromptInput.skills;
	if (skills !== undefined && skills.length > 0) {
		sections.push(
			`## Skills\nReusable procedures installed on this machine or in this project. Each entry names its file; when a task matches one, read that file and follow the instructions inside.`,
			skills,
		);
	}

	const project = systemPromptInput.projectInstructions;
	if (project !== undefined && project.length > 0) {
		sections.push(`## Project instructions\nThe user's project ships these instructions. Follow them.\n\n${project}`);
	}

	return sections.join("\n\n");
}
