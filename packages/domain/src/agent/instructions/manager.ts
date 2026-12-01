// instructions 子包的公开面（ADR-0038 的整合形态，2026-11-23 起与 skill 子包同形）：一只无状态、零
// 静态动词的 `InstructionsManager`，把「收取 → 折成 prompt 段落」收在对象上——要用这一段就得先有一只
// Manager。原 `conventions.ts`（文件约定清单）与 `format.ts`（32k 预算的折段）并进这个文件，与
// `skill/manager.ts` 的整合同形（ADR-0042）。
//
// 与 skill 的分工一字不差：认哪些文件名、怎么折成 prompt 文本住 domain（本文件），逐文件 stat、
// 单文件大小上限、以及「只读工作目录一层」这个范围是存储事实，住 infra 的 `AgentFileStore.collect`
// （AgentRepository 的 `collect` 半，ADR-0036）。与 systemprompt 同级、互不 import（R2）：这一块装进
// 哪条消息的那一次调用住编排层（`agent.ts` 的 `prepareContext` 与 `prepareRequest`），本包不认识
// system prompt 的形状，也不认识 `Context`。
//
// 产物不是 system prompt 的一段（2026-11-30，ADR-0096）：项目指示随项目而变，塞进 system prompt 会
// 让那份本该跨项目共享的前缀跟着每个工作目录各算一份；而它又不是用户说的话。两头都对不上，于是它走
// `<system-reminder>` 外框、作为请求的第一条 user 消息到达模型——Claude Code 的 CLAUDE.md 是同一个
// 形状，这条 wire 上「应用注入的上下文」的既有写法。
//
// 本包零触盘（R3）：收集经构造注入的端口，domain 不知道「真实的工作目录之外」还有什么。
import { dirname, isAbsolute, relative } from "node:path";
import type { AgentRepository } from "../agent-repository.ts";
import { NESTED_INSTRUCTIONS_TITLE, type NestedInstruction, type ProjectInstructionFile } from "../types.ts";

/**
 * 项目指示（project instructions）的文件约定清单：各家的 agent 各认各的固定文件名，我们全认、一家
 * 一条，加一家就是加一行。清单是**文本政策**（认哪些路径、同一目录里的先后），触盘的逐文件查找仍是
 * infra 的事（`AgentFileStore.collect` 只读工作目录这一层，按这份清单取相对路径）。
 *
 * 范围刻意收窄到**当前工作目录这一层**（2026-11-30）：不再沿祖先目录向上收集仓库根的规则。这样规则
 * 来源可预测——这个目录有什么指示，只看这个目录；请求开头那条项目指示消息的位置也因此恒定。子目录 /
 * 路径限定规则（`paths:` 那种按需加载的规则）不在这一层的词汇里。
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

/** 收集预算：项目指示再多，这一块也不许把窗口吃掉（超了截断，清单靠后的先留）。 */
const MAX_TOTAL_CHARS = 32_000;

/**
 * 单份懒加载指示的字符上限（ADR-0101）：按需档位，比启动集的整块预算宽——一份子目录的规矩自己
 * 就是一份文件。超了只送开头，接一句指路，无声截断不行。
 */
const MAX_NESTED_INSTRUCTION_CHARS = 40_000;

/**
 * 上下文块的外框。`<system-reminder>` 说的是「这一段是应用加的上下文，不是用户说的话」——没有这个
 * 身份，模型会把它读成一条请求，然后去执行一份本该只当约束的说明书。system prompt 里有一段解释这
 * 个标签是什么，两处是同一件事的两半。
 */
const REMINDER_OPEN = "<system-reminder>";
const REMINDER_CLOSE = "</system-reminder>";

/**
 * 项目指示的持有者（ADR-0038 的整合形态）：对外两个方法，服务两条通路——
 *
 * **`instructionsForRun(abs)`**——这一次运行要用的项目指示块：收集、折段与外框一次拿全。编排层在**进入
 * 运行循环之前**调一次，与 `SkillManager.skillsForRun` 同一个时刻；折好的这一块随循环里每次请求前置
 * 成第一条 user 消息（ADR-0096），一次运行之内固定。
 *
 * **`instructionsBelow(cwd, absPaths, loaded)`**——懒加载的那一条（ADR-0101）：`read` / `write` /
 * `edit` 碰过 `cwd` 之下的文件之后（不论执行成败），把它目录链上还没加载过的指示折成可落账的条目。
 * 它只做策略，收集经端口的 `collectBelow`，落账与投影归账本的第七种行。
 *
 * 无属性服务（ADR-0006）：构造只收端口（ADR-0036），每次调用收视图。本类**没有静态动词**——包括只碰
 * 参数的折段（私有的 `section` / `nestedSection`）：要用它就得先有一只 `InstructionsManager`。
 */
export class InstructionsManager {
	/** domain 对存储的唯一端口（ADR-0036）：收集转发它的 `collect`（infra 的 `AgentFileStore` 实现）。 */
	private readonly repository: AgentRepository;

	constructor(agentRepository: AgentRepository) {
		this.repository = agentRepository;
	}

	/**
	 * 这一次运行要用的项目指示，折成一条 user 消息的正文（含 `<system-reminder>` 外框）；一份都没有时
	 * `undefined`——那条消息根本不出现在请求里。
	 *
	 * 时机与 `skillsForRun` 相同：进入循环之前一次收完，编排层把它冻结在这一轮，循环里的每个请求都
	 * 前置同一条消息。项目指示是工作目录的事实、一次运行里不会变，所以不按请求重读——磁盘上的一次
	 * 编辑在下一次运行生效。
	 *
	 * 标签用相对工作目录的路径（`AGENTS.md`、`.github/copilot-instructions.md`）：收集只交出这一层
	 * 的文件，算出来就是清单里的那个相对路径。清单靠后的文件放在最后——它们在折段时最先保住预算。
	 */
	async instructionsForRun(cwd: string): Promise<string | undefined> {
		const files = await this.repository.collect(cwd);
		return this.section(files, cwd);
	}

	/**
	 * 这一次工具批碰过的目录链上、**还没加载过**的项目指示（懒加载半，ADR-0101）：只做策略、不碰盘。
	 *
	 * `absPaths` 是这一批碰过的文件的绝对路径（`read` / `write` / `edit` 的实参经
	 * `resolveToolPath` 解析过，与工具本身同一口径；执行成败不影响收不收），`loaded` 是本会话已经
	 * 加载过的绝对路径。对每个文件所在的目录问一次端口的 {@link AgentRepository.collectBelow}，
	 * 合并之后按绝对路径去重（同一批里两个调用指向同一个目录也只加载一次）、滤掉 `loaded` 里的、
	 * 按目录深度升序排（浅的先来，最后一份最具体——与启动集「根先、最近的后」同向），逐份套外框。
	 *
	 * 交回的条目就是落账顺序，空表即什么都不做。`cwd` 自己那一层不在这里：它属于启动集，端口对
	 * 「正好是 `cwd`」回答空表，两条通路因此不可能重叠。
	 */
	async instructionsBelow(
		cwd: string,
		absPaths: readonly string[],
		loaded: readonly string[],
	): Promise<NestedInstruction[]> {
		const seen = new Set<string>(loaded.map(dedupeKeyOf));
		const byPath = new Map<string, ProjectInstructionFile>();
		for (const absPath of absPaths) {
			for (const file of await this.repository.collectBelow(cwd, dirname(absPath))) {
				const key = dedupeKeyOf(file.absPath);
				if (seen.has(key)) continue;
				seen.add(key);
				byPath.set(key, file);
			}
		}
		const ordered = [...byPath.values()].sort((a, b) => depthBelow(a.absPath, cwd) - depthBelow(b.absPath, cwd));
		return ordered.map((file) => {
			const label = labelOf(file.absPath, cwd);
			return { absPath: file.absPath, text: this.nestedSection(file, label), label };
		});
	}

	/**
	 * 一条 `<system-reminder>` 上下文消息的正文：外框、两句英文与标题对两条通路一字不差，只有标题与
	 * 正文由调用方给（ADR-0096、ADR-0101）。抽成一处，改措辞就只有一处要改——懒加载那条通路的读侧
	 * 谓词（`nestedInstructionOf`）认的正是这里拼出来的标题。
	 */
	private reminder(title: string, body: string): string {
		return [
			REMINDER_OPEN,
			"As you answer the user's questions, you can use the following context:",
			title,
			"The user's project ships these instructions. Follow them.",
			"",
			body,
			REMINDER_CLOSE,
		].join("\n");
	}

	/**
	 * 一份懒加载文件的块：与 {@link section} 同一个外框、同两句说明，标题换成
	 * {@link NESTED_INSTRUCTIONS_TITLE}，一次只装一份。超单份上限时只送开头，接一句英文指路（含该
	 * 文件的绝对路径）——模型知道自己被截断了，也拿得到取余下正文的办法。
	 */
	private nestedSection(file: ProjectInstructionFile, label: string): string {
		const content =
			file.content.length > MAX_NESTED_INSTRUCTION_CHARS
				? `${file.content.slice(0, MAX_NESTED_INSTRUCTION_CHARS)}\n[... truncated: use the read tool to read the rest of ${file.absPath}]`
				: file.content;
		return this.reminder(NESTED_INSTRUCTIONS_TITLE, `### ${label}\n${content}`);
	}

	/**
	 * 折段：从清单末尾往回走，超预算的截断、预算见底即停，最后翻回清单顺序，再套上外框。
	 *
	 * 两句话在框内、不在 system prompt 里：一句说这是上下文（免得模型把它读成一条请求），一句说它是
	 * 约束（与 system prompt 曾经写的那句同一句话）。标签是 `#` 一级、每份文件是 `###`——模型看到的
	 * 是「这一层在说话」。
	 */
	private section(files: readonly ProjectInstructionFile[], cwd: string): string | undefined {
		if (files.length === 0) return undefined;
		let budget = MAX_TOTAL_CHARS;
		const sections: string[] = [];
		for (const file of files.toReversed()) {
			const label = labelOf(file.absPath, cwd);
			const content = file.content.length > budget ? `${file.content.slice(0, budget)}\n[... truncated ...]` : file.content;
			budget -= content.length;
			sections.push(`### ${label}\n${content}`);
			if (budget <= 0) break;
		}
		return this.reminder("# Project instructions", sections.reverse().join("\n\n"));
	}
}

/** 标签用相对工作目录的路径（`AGENTS.md`、`.github/copilot-instructions.md`）：收集只交出工作目录
 * 这一层的文件，所以算出来就是清单里那个相对路径；跨盘之类算不出相对路径的（今天走不到）退回绝对
 * 路径。Windows 的分隔符折成正斜杠：标签是给模型看的路径，不是本机的盘符写法。 */
function labelOf(absPath: string, cwd: string): string {
	const rel = relative(cwd, absPath);
	return rel.length > 0 && !isAbsolute(rel) ? rel.replaceAll("\\", "/") : absPath;
}

/** 去重键：绝对路径；文件系统不区分大小写的地方同样折叠（与 infra 的 `absPathKey` 同一口径）。 */
function dedupeKeyOf(absPath: string): string {
	return process.platform === "win32" ? absPath.toLowerCase() : absPath;
}

/** 一份文件落在 `cwd` 之下的第几层目录：数字越小越浅。`cwd` 之外按最浅算（端口本就不给）。 */
function depthBelow(absPath: string, cwd: string): number {
	const rel = relative(cwd, absPath);
	if (rel.length === 0 || isAbsolute(rel)) return 0;
	return rel.split(/[\\/]/).length - 1;
}
