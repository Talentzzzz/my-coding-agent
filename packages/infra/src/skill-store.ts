// 技能收集的实现（ADR-0042）：`AgentRepository` 的 `collectSkills` 一半的 fs 实现。认哪些位置与
// 文件名仍是 domain 的政策（skill 子包的约定常量），而 `SKILL.md` 的折取与名字的校验就是本侧
// 的事（./skill-file.ts——domain 拿到的已是折好的记录，它从不解析磁盘文本）。这里做存储事实——
// 沿目录遍历、读 `SKILL.md`、单文件大小上限、同名去重。
//
// 全局技能的根是 `<agent home>/skills`：home 是构造事实，domain 不认识它（R3）；项目级技能的根是
// 工作目录与每一层祖先的 `.my-agent/skills`。读文件是为了解析 frontmatter（名字、描述、空正文的
// 判定）与点名时要带的正文；没点名的技能读完就把正文丢掉——正文由模型用它自己的 `read` 按清单
// 里的路径取。
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { GLOBAL_SKILLS_DIR, PROJECT_SKILLS_DIR, type Skill, SKILL_FILE_NAME } from "@my-agent/domain";
import { isValidSkillName, parseSkillFile } from "./skill-file.ts";
import type { SkillStoreOptions } from "./types.ts";

/** 单份 `SKILL.md` 的大小上限：技能是指示，不是数据集。超了静默跳过。 */
const MAX_SKILL_FILE_BYTES = 64 * 1024;

/** 技能存储：无状态，一个实例服务所有会话（技能根由构造时的 home 决定）。 */
export class SkillStore {
	private readonly globalDir: string;

	constructor(options: SkillStoreOptions) {
		this.globalDir = join(options.home, GLOBAL_SKILLS_DIR);
	}

	async collectSkills(workDirAbsPath: string, designatedNames?: ReadonlySet<string>): Promise<Skill[]> {
		return this.scan(workDirAbsPath, designatedNames);
	}

	/**
	 * 一次完整收集：所有作用于这个工作目录的技能，已按名字去重。
	 *
	 * 顺序是**由近及远、全局最后**，同名只留第一条——近的定义盖过远的（项目盖过全局，近的项目
	 * 盖过远的）。清单就是这份答案：模型要正文，按清单里的路径用它自己的 `read` 取。
	 */
	private async scan(workDirAbsPath: string, designatedNames?: ReadonlySet<string>): Promise<Skill[]> {
		// 根按优先级排：每一层祖先的项目级在前（近的在前），全局最后。作用域只是这个顺序，不进记录。
		const roots: string[] = [];
		for (const directory of ancestorsNearestFirst(workDirAbsPath)) {
			roots.push(join(directory, PROJECT_SKILLS_DIR));
		}
		roots.push(this.globalDir);

		const seen = new Set<string>();
		const skillList: Skill[] = [];
		for (const root of roots) {
			for (const name of await skillDirectories(root)) {
				const absPath = join(root, name, SKILL_FILE_NAME);
				const skill = await this.readSkill(absPath, designatedNames);
				if (skill === undefined || !isValidSkillName(skill.name) || seen.has(skill.name)) continue;
				seen.add(skill.name);
				skillList.push(skill);
			}
		}
		return skillList;
	}

	/** 读一份 `SKILL.md` 并解析；文件不存在、超上限、读不出、正文为空或没写 `name` 都回答 undefined（静默跳过）。 */
	private async readSkill(absPath: string, designatedNames?: ReadonlySet<string>): Promise<Skill | undefined> {
		const info = await stat(absPath).catch(() => undefined);
		if (!info?.isFile() || info.size > MAX_SKILL_FILE_BYTES) return undefined;
		const text = await readFile(absPath, "utf8").catch(() => undefined);
		if (text === undefined) return undefined;
		const skill = parseSkillFile(text, absPath);
		if (skill === undefined) return undefined;
		// 点名的技能带正文（解析同一次读取带回），没点名的当场剥掉：记录里只留被点名技能的正文。
		if (designatedNames === undefined || !designatedNames.has(skill.name)) delete skill.content;
		return skill;
	}
}

/** 一个技能根下的目录名，按字母序：同一个工作目录两次收集得到同一份顺序。缺失/读不了的根回答空表。 */
async function skillDirectories(root: string): Promise<string[]> {
	const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
	return entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** 从 `start` 向上的各目录，含两端，最近的在前——同名技能「近的赢」就是按这个顺序第一次赢下的。 */
function ancestorsNearestFirst(startInput: string): string[] {
	const directories: string[] = [];
	let current = resolve(startInput);
	for (;;) {
		directories.push(current);
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return directories;
}
