// instructions 子包的公开面（ADR-0038 的整合形态，2026-11-23 起与 skill 子包同形）：一只无状态、零
// 静态动词的 `InstructionsManager`，把「收取 → 折成 prompt 段落」收在对象上——要用这一段就得先有一只
// Manager。原 `conventions.ts`（文件约定清单）与 `format.ts`（32k 预算的折段）并进这个文件，与
// `skill/manager.ts` 的整合同形（ADR-0042）。
//
// 与 skill 的分工一字不差：认哪些文件名、怎么折成 prompt 文本住 domain（本文件），逐目录 stat 与向上
// 遍历、单文件大小上限是存储事实，住 infra 的 `ProjectInstructionsStore`（AgentRepository 的
// `collect` 半，ADR-0036）。与 systemprompt 同级、互不 import（R2）：段落拼进 prompt 的那一次调用住
// 编排层（`agent.ts` 的 `prepareRequest`），本包不认识 system prompt 的形状。
//
// 本包零触盘（R3）：收集经构造注入的端口，domain 不知道「真实的工作目录之外」还有什么。
import { isAbsolute, relative } from "node:path";
import type { AgentRepository } from "../agent-repository.ts";
import type { ProjectInstructionFile } from "../types.ts";

/**
 * 项目指示（project instructions）的文件约定清单：各家的 agent 各认各的固定文件名，我们全认、一家
 * 一条，加一家就是加一行。清单是**文本政策**（认哪些路径、同一目录里的先后），触盘的逐目录查找仍是
 * infra 的事（`ProjectInstructionsStore` 从文件系统根向工作目录遍历，每个目录按这份清单取相对路径）。
 *
 * 只收「整份文件就是给 agent 的指示」这一类。`.cursor/rules/*.mdc`、
 * `.github/instructions/*.instructions.md`、`.agents/rules/*.md` 带 frontmatter 与 glob /
 * trigger 作用域，是产品自己的规则系统——要收它们得先解释作用域，不在这一层的词汇里。
 * 用户级的位置（`~/.claude/CLAUDE.md` 之类）同理不收：本包回答的是「这个工作目录装了什么指示」。
 */
export const PROJECT_INSTRUCTION_FILES = [
	// agents.md 生态的跨工具格式，最先读。
	"AGENTS.md",
	// Claude Code 的原生文件；Codex / Copilot 的若干面也读它。
	"CLAUDE.md",
	// Gemini CLI 的原生文件；Copilot CLI 与 Antigravity 也读。
	"GEMINI.md",
	// Cursor 的旧约定（新约定是 `.cursor/rules/*.mdc`，见上），仍在仓库里大量存在。
	".cursorrules",
	// GitHub Copilot 的仓库级指示，位置固定在 `.github/` 下。
	".github/copilot-instructions.md",
] as const;

/** 收集预算：项目指示再多，这第四段也不许把窗口吃掉（超了截断，由近及远留下）。 */
const MAX_TOTAL_CHARS = 32_000;

/**
 * 项目指示的持有者（ADR-0038 的整合形态）：对外只有一个方法，服务一件事——
 *
 * **`instructionsForRun(abs)`**——这一次运行要用的项目指示段落：收集与折段一次拿全。编排层在**进入
 * 运行循环之前**调一次，与 `SkillManager.skillsForRun` 同一个时刻；折好的段落随循环里每次请求重建
 * 的 prompt 带上，一次运行之内固定。
 *
 * 无属性服务（ADR-0006）：构造只收端口（ADR-0036），每次调用收视图。本类**没有静态动词**——包括只碰
 * 参数的折段（私有的 `section`）：要用它就得先有一只 `InstructionsManager`。
 */
export class InstructionsManager {
	/** domain 对存储的唯一端口（ADR-0036）：收集转发它的 `collect`（infra 的 `ProjectInstructionsStore` 实现）。 */
	private readonly repository: AgentRepository;

	constructor(repository: AgentRepository) {
		this.repository = repository;
	}

	/**
	 * 这一次运行要用的项目指示，折成一段 prompt 文本；一份都没有时 `undefined`——那一段连同标题都
	 * 不出现。
	 *
	 * 时机与 `skillsForRun` 相同：进入循环之前一次收完，段落由循环里的每个请求原样带上。项目指示是
	 * 工作目录的事实、一次运行里不会变，所以不按请求重读——磁盘上的一次编辑在下一次运行生效。
	 *
	 * 标签用相对工作目录的路径（`AGENTS.md`、`packages/web/AGENTS.md`、
	 * `.github/copilot-instructions.md`），工作目录之外的文件退回绝对路径——模型看到的是「哪一层在
	 * 说话」，而不是一串盘符。最近的文件放在最后：越近的指示越具体，也最先保住预算。
	 */
	async instructionsForRun(workDirAbsPath: string): Promise<string | undefined> {
		const files = await this.repository.collect(workDirAbsPath);
		return this.section(files, workDirAbsPath);
	}

	/** 折段：从最近的文件往回走，超预算的截断、预算见底即停，最后翻回由远及近的顺序。 */
	private section(files: readonly ProjectInstructionFile[], workDirAbsPath: string): string | undefined {
		if (files.length === 0) return undefined;
		let budget = MAX_TOTAL_CHARS;
		const sections: string[] = [];
		for (const file of files.toReversed()) {
			const label = labelOf(file.absPath, workDirAbsPath);
			const content = file.content.length > budget ? `${file.content.slice(0, budget)}\n[... truncated ...]` : file.content;
			budget -= content.length;
			sections.push(`### ${label}\n${content}`);
			if (budget <= 0) break;
		}
		return sections.reverse().join("\n\n");
	}
}

/** 标签用相对工作目录的路径（`AGENTS.md`、`.github/copilot-instructions.md`、上层的
 * `../../AGENTS.md`）；跨盘之类算不出相对路径的，退回绝对路径。Windows 的分隔符折成正斜杠：
 * 标签是给模型看的路径，不是本机的盘符写法。 */
function labelOf(absPath: string, workDirAbsPath: string): string {
	const rel = relative(workDirAbsPath, absPath);
	return rel.length > 0 && !isAbsolute(rel) ? rel.replaceAll("\\", "/") : absPath;
}
