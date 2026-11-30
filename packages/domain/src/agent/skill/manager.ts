// skill 子包的公开面（ADR-0042 的整合形态）：一只无状态、零静态动词的 `SkillManager`，把 system
// prompt 清单的折叠与 `/名字` 点名的提取与展开收在对象上——要用这些方法就得先有一只 Manager。
//
// 与 instructions 的子包分工同形——认哪些目录与文件名、怎么折成 prompt 文本住 domain，真正触盘的
// 收集是 infra 的 `AgentFileStore.collectSkills`（端口的 `collectSkills` 唯一动词）。`SKILL.md` 的解析与名字校验
// 不在这里：它们的唯一消费者是存储实现，住 infra 的 `agent-repository.ts`（ADR-0042）——本包只消费
// 折好的 `Skill`，从不解析磁盘文本。与 systemprompt 同级、互不 import（R2）：清单拼进 prompt 与
// 点名展开的那两次调用住编排层（`agent.ts` 的 `prepareContext`），本包不认识 system prompt 的形状。
import { isAbsolute, relative } from "node:path";
import type { AgentRepository } from "../agent-repository.ts";
import type { Message } from "../types.ts";
import type { Skill } from "../types.ts";

/** 全局技能根相对 agent home 的位置（home 是构造事实，domain 不认识真实 home）。 */
export const GLOBAL_SKILLS_DIR = "skills";

/** 项目级技能目录相对每一层工作目录的位置（工作目录与它的祖先同样适用）。 */
export const PROJECT_SKILLS_DIR = ".my-agent/skills";

/** 一个技能目录里唯一的那份文件。 */
export const SKILL_FILE_NAME = "SKILL.md";

/** 清单的字符预算：技能再多，这一段也不许把窗口吃掉。 */
const MAX_LIST_CHARS = 8_000;

/** 一条描述显示的字符上限：清单是索引，不是正文。 */
const MAX_LISTED_DESCRIPTION_CHARS = 240;

/**
 * skill 的持有者（ADR-0042）。对外只有两个方法，各服务一件事：
 *
 * - **`getSkillNameList(abs)`**——这个目录下可用的全部技能名，给前端「输入 `/` 弹出技能列表」用。
 * - **`skillsForRun(abs, prompt)`**——这一次运行要用的技能材料：收集（点名从运行的 prompt 摘出）
 *   → 产出 Skills 清单段（填 systemMessage）→ 把 prompt 里的 `/名字` 展开成技能的全部。循环里的
 *   准备请求不再碰技能——展开后的 prompt 进账本与上下文，清单段随整轮固定的 system prompt 带上。
 *
 * 无属性服务（ADR-0006）：构造只收端口（ADR-0036），每次调用收视图。本类**没有静态动词**——包括
 * 只碰参数的 `skillList` / `expandPrompt` / `designatedNamesOf`：要用它们就得先有一只 `SkillManager`。
 * 存储侧要的解析与名字校验住 infra 的 `agent-repository.ts`（它们的消费者只有存储实现），不在这里开
 * 静态例外。
 */
export class SkillManager {
	/** domain 对存储的唯一端口（ADR-0036）：收集转发它的 `collectSkills`（infra 的 `AgentFileStore` 实现）。 */
	private readonly repository: AgentRepository;

	constructor(agentRepository: AgentRepository) {
		this.repository = agentRepository;
	}

	/**
	 * 一个工作目录下可用的全部技能名：给前端「输入 `/` 弹出技能列表」用。
	 *
	 * 无点名——名字与正文无关，正文永远不进这个答案。转发端口的 `collectSkills`（全局根与项目级
	 * 根的遍历、同名近者赢的去重都在存储实现里），按字母序作答。
	 */
	async getSkillNameList(cwd: string): Promise<string[]> {
		const skills = await this.repository.collectSkills(cwd);
		return skills.map((skill) => skill.name).sort();
	}

	/**
	 * 这一次运行要用的技能材料：收集、清单段与点名展开，一次调用拿全（进运行循环之前调一次）。
	 *
	 * - **点名**从运行的那条 prompt 摘出（恢复运行没有 prompt，递 `undefined`——没有点名），命中
	 *   的技能由端口带上正文（同一次读取，不是第二次读）。
	 * - **`section`** 是 Skills 清单段的正文，调用方填进 systemMessage；没有技能时 `undefined`，
	 *   那一段连同标题都不出现。
	 * - **`prompt`** 是展开后的运行提示词：开头的连续 `/名字`，与带正文的技能同名的，那一段替换
	 *   成技能的全部（名字、描述、路径与正文）——点名即装载。这一条随后进账本与上下文，循环里的
	 *   每个请求看见的都是展开版；没有点名时原样返回（同一引用）。未命中技能的 token 原样保留。
	 */
	async skillsForRun(
		cwd: string,
		prompt: Message | undefined,
	): Promise<{ section: string | undefined; prompt: Message | undefined }> {
		const skills = await this.repository.collectSkills(cwd, this.designatedNamesOf(prompt));
		return {
			section: this.skillList(skills, cwd),
			prompt: prompt === undefined ? undefined : this.expandPrompt(prompt, skills),
		};
	}

	/**
	 * 折成一段紧凑的清单，按名字排序（同一个工作目录两次请求得到同一段文字）。
	 *
	 * 每个技能一个显式点名各字段的小块——name / description / path 一行一个，读者不用猜冒号后面
	 * 的是什么。description 缺席时整行省略。超预算时整块丢掉而不是拦腰截断——半条描述比没有描述
	 * 更误导——并在末尾留一行说明还有多少条没列出。一条都放不下时返回 `undefined`：那一段连同
	 * 标题都不出现。
	 */
	private skillList(skills: readonly Skill[], cwd: string): string | undefined {
		if (skills.length === 0) return undefined;
		const ordered = [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		const lines: string[] = [];
		let budget = MAX_LIST_CHARS;
		let omitted = 0;
		for (const skill of ordered) {
			const block = skillLines(skill, cwd);
			const cost = block.reduce((sum, line) => sum + line.length + 1, 0);
			if (cost > budget) {
				omitted += 1;
				continue;
			}
			budget -= cost;
			lines.push(...block);
		}
		if (lines.length === 0) return undefined;
		if (omitted > 0) lines.push(`- … ${omitted} more skill${omitted === 1 ? "" : "s"} installed but not listed.`);
		return lines.join("\n");
	}

	/**
	 * 点名技能的展开：prompt 开头的连续 `/名字`，若与某个带正文的技能同名，那一段被替换成这个
	 * 技能的**全部**（名字、描述、路径与正文，见 {@link skillBlockOf}）——点名即装载。没有命中
	 * 任何展开时原引用返回。
	 *
	 * 点名只可能出现在开头的文本里（字符串内容，或 blocks 的第一个文本块）；带图片的消息展开那
	 * 一个块，其余块顺序不变。
	 */
	private expandPrompt(message: Message, skills: readonly Skill[]): Message {
		const byName = new Map(skills.filter((skill) => skill.content !== undefined).map((skill) => [skill.name, skill]));
		if (byName.size === 0 || message.role !== "user") return message;
		const leading = leadingUserText(message);
		if (leading === undefined) return message;
		let text: string = leading;
		const parts: string[] = [];
		for (;;) {
			const rest = text.replace(/^\s+/, "");
			const match = SKILL_INVOCATION.exec(rest);
			const skill = match === null ? undefined : byName.get(match[1]!);
			if (match === null || skill === undefined) break;
			parts.push(skillBlockOf(skill));
			text = rest.slice(match[0].length);
		}
		if (parts.length === 0) return message;
		const tail = text.trim();
		const expanded = tail.length === 0 ? parts.join("\n\n") : [...parts, tail].join("\n\n");
		if (typeof message.content === "string") return { ...message, content: expanded };
		return { ...message, content: [{ type: "text", text: expanded }, ...message.content.slice(1)] };
	}

	/**
	 * 一条用户消息里点名技能的名字集：**消息开头**的连续 `/名字` token。
	 *
	 * 只认开头且连续——「/deploy 帮我部署」是点名，"详见 /deploy 文档"不是。集合递给端口的
	 * 点名参数：没命中任何技能的 token 无害（没有同名的技能带正文），消息原样保留。
	 */
	private designatedNamesOf(prompt: Message | undefined): ReadonlySet<string> {
		const names = new Set<string>();
		const leading = leadingUserText(prompt);
		if (leading === undefined) return names;
		let text: string = leading;
		for (;;) {
			const rest = text.replace(/^\s+/, "");
			const match = SKILL_INVOCATION.exec(rest);
			if (match === null) break;
			names.add(match[1]!);
			text = rest.slice(match[0].length);
		}
		return names;
	}
}

/**
 * 消息开头可点名的文本：字符串内容本身，或 blocks 的第一个块——且只有它是文本时。
 *
 * 点名的语法是「消息开头」的 `/名字`，所以图片先到（或根本没有文本）时没有点名；展开也只动被
 * 读到的那一块，图片与其余块顺序不变。
 */
function leadingUserText(prompt: Message | undefined): string | undefined {
	if (prompt === undefined || prompt.role !== "user") return undefined;
	if (typeof prompt.content === "string") return prompt.content;
	const first = prompt.content[0];
	return first !== undefined && first.type === "text" ? first.text : undefined;
}

/** `/名字` 的点名 token：技能名的合法字符集，紧跟在斜杠后、到空白为止。字符集与 infra 的
 * `agent-repository.ts` 的合法名字同形（domain 不能反向 import infra）——改一侧要同时改另一侧。 */
const SKILL_INVOCATION = /^\/([A-Za-z0-9][A-Za-z0-9._-]*)/;

/**
 * 一个技能折成一个显式点名各字段的小块，一行一个字段：
 *
 * ```
 * - name: deploy
 *   description: Deploy the service, carefully
 *   path: skills/deploy/SKILL.md
 * ```
 *
 * description 缺席时整行省略。路径是模型动手的部分：`read` 的相对路径按工作目录解析，所以给
 * 相对路径（更短、prompt 里不带盘符）；跨盘之类算不出相对路径的退回绝对路径。Windows 分隔符折
 * 成正斜杠——这是给模型看的路径，不是本机的盘符写法。
 */
function skillLines(skill: Skill, cwd: string): string[] {
	const lines = [`- name: ${skill.name}`];
	const description = skill.description.trim();
	const shown =
		description.length > MAX_LISTED_DESCRIPTION_CHARS
			? `${description.slice(0, MAX_LISTED_DESCRIPTION_CHARS - 1).trimEnd()}…`
			: description;
	if (shown.length > 0) lines.push(`  description: ${shown}`);
	lines.push(`  path: ${readablePathOf(skill.absPath, cwd)}`);
	return lines;
}

/** 相对工作目录的路径（`read` 直接可用）；跨盘算不出相对路径的退回绝对路径。 */
function readablePathOf(absPath: string, cwd: string): string {
	const rel = relative(cwd, absPath);
	return rel.length > 0 && !isAbsolute(rel) ? rel.replaceAll("\\", "/") : absPath.replaceAll("\\", "/");
}

/**
 * 一个被点名的技能折成一段自足的文本：名字、描述、路径与正文——Skill 对象的全部。模型看到它
 * 就认识这份技能，既不需要清单里的那一行，也不需要按路径 `read`。
 */
function skillBlockOf(skill: Skill): string {
	const head = `<skill name="${skill.name}" path="${skill.absPath}">`;
	const description = skill.description.length === 0 ? [] : [skill.description, ""];
	return [head, ...description, skill.content ?? "", "</skill>"].join("\n");
}
