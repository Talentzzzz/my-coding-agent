// Skills smoke：在一个临时 agent home 与临时工作目录上驱动技能的两半——`AgentFileStore` 的收集
// （全局 / 项目级、同名近者赢、向上遍历）与 `SKILL.md` 的解析（infra 的 `agent-repository.ts`），加上
// system prompt 清单的格式化（清单带文件路径，模型用 `read` 按它取正文）。不需要服务器与供应商
// 密钥，机器自己的 home 永不触碰。
// 运行：node scripts/smoke-skills.ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { type AgentRepository, type Message, SkillManager, type Skill } from "@my-agent/domain";
import { AgentFileStore, isValidSkillName, parseSkillFile } from "@my-agent/infra";

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/** 在 `<root>/<name>/SKILL.md` 写一份技能文件。 */
function writeSkill(root: string, name: string, text: string): void {
	const directory = join(root, name);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "SKILL.md"), text, "utf8");
}

const root = mkdtempSync(join(tmpdir(), "my-agent-skills-"));
const home = join(root, "home");
const project = join(root, "project");
const workDir = join(project, "packages", "web");
mkdirSync(workDir, { recursive: true });

try {
	// --------------------------------- 1. 解析：frontmatter 的三种写法与兜底

	process.stdout.write("\nSKILL.md：frontmatter、单行值、无 frontmatter 与空正文\n");

	const parsed = parseSkillFile(
		'---\nname: deploy\ndescription: "Deploy the service, carefully"\n---\n\n# Deploy\n\nRun the script.\n',
		join(root, "deploy", "SKILL.md"),
	);
	check("frontmatter 的 name 与 description 生效", parsed?.name === "deploy" && parsed?.description === "Deploy the service, carefully", JSON.stringify(parsed));
	check(
		"解析结果是目录事实（路径进返回值，正文不进记录）",
		JSON.stringify(Object.keys(parsed ?? {}).sort()) === "[\"absPath\",\"description\",\"name\"]"
			&& parsed?.absPath === join(root, "deploy", "SKILL.md"),
		JSON.stringify(parsed),
	);

	const blocky = parseSkillFile("---\nname: blocky\ndescription: >\n  one long\n  sentence\n---\nbody\n", "unused");
	check("块标量行整个忽略、描述退回正文兜底", blocky?.description === "body", JSON.stringify(blocky?.description));

	check("没有 frontmatter 就没有 name，不是技能", parseSkillFile("# Notes\n\nJust a body.\n", "unused") === undefined);
	const named = parseSkillFile("---\nname: notes\n---\n# Notes\n\nJust a body.\n", "unused");
	check("没写 description 时退回正文第一行（去掉标题井号）", named?.description === "Notes", JSON.stringify(named?.description));
	check("空正文不是技能", parseSkillFile("---\nname: empty\n---\n\n  \n", "unused") === undefined);
	check("未闭合的 frontmatter 整份当正文，没有 name 就不是技能", parseSkillFile("---\nname: x\n# body\n", "unused") === undefined);
	check("名字不许带路径分隔符", !isValidSkillName("../escape") && !isValidSkillName("a/b") && isValidSkillName("pdf-tools_v2"));

	// --------------------------------- 2. 收集：全局与项目级、同名近者赢、向上遍历

	process.stdout.write("\nAgentFileStore.collectSkills：全局、项目级与同名优先级\n");

	writeSkill(join(home, "skills"), "global-only", "---\nname: global-only\ndescription: From the machine\n---\nGlobal body.\n");
	writeSkill(join(home, "skills"), "shared", "---\nname: shared\ndescription: Global copy\n---\nGlobal shared body.\n");
	writeSkill(join(project, ".my-agent", "skills"), "shared", "---\nname: shared\ndescription: Root copy\n---\nRoot shared body.\n");
	writeSkill(join(workDir, ".my-agent", "skills"), "local", "---\nname: local\ndescription: This package only\n---\nLocal body.\n");
	writeSkill(join(workDir, ".my-agent", "skills"), "shared", "---\nname: shared\ndescription: Nearest copy\n---\nNearest shared body.\n");
	// 坏技能：名字非法、正文为空——两个都该被静默跳过。
	writeSkill(join(workDir, ".my-agent", "skills"), "bad", "---\nname: ../escape\n---\nBody.\n");
	writeSkill(join(workDir, ".my-agent", "skills"), "empty", "---\nname: empty\n---\n");

	const store = new AgentFileStore({ home, storeDir: join(home, "sessions") });
	const skills = await store.collectSkills(workDir);
	const names = skills.map((skill) => skill.name);
	check(
		"清单按由近及远、全局最后收集",
		JSON.stringify(names) === JSON.stringify(["local", "shared", "global-only"]),
		JSON.stringify(names),
	);
	const shared = skills.find((skill) => skill.name === "shared");
	check("同名只留最近的那一份", shared?.description === "Nearest copy", JSON.stringify(shared));
	check("坏名字与空正文都没进清单", !skills.some((skill) => skill.name === "bad" || skill.name === "empty"), JSON.stringify(skills));
	const loaded = skills.find((skill) => skill.name === "local");
	check("收集结果只有目录事实", JSON.stringify(Object.keys(loaded ?? {}).sort()) === "[\"absPath\",\"description\",\"name\"]", JSON.stringify(loaded));

	// 点名不再影响收集：端口没有点名参数，记录里也没有正文通路——正文由模型的 `read` 按清单路径取。
	const again = await store.collectSkills(workDir);
	check(
		"点名不影响收集结果：同一份记录、没有正文通路",
		JSON.stringify(again) === JSON.stringify(skills) && again.every((skill) => Object.keys(skill).sort().join() === "absPath,description,name"),
		JSON.stringify(again),
	);

	// 工作目录之外的兄弟目录不生效：项目级技能沿祖先生效，不横向扫。
	const sibling = join(project, "packages", "server");
	mkdirSync(sibling, { recursive: true });
	const siblingNames = (await store.collectSkills(sibling)).map((skill) => skill.name);
	check("同级的兄弟目录看不到 web 的技能", !siblingNames.includes("local"), JSON.stringify(siblingNames));
	check("但祖先目录的技能仍然生效", siblingNames.includes("shared"), JSON.stringify(siblingNames));

	// --------------------------------- 3. skillsForRun：清单段与点名（点名 = 让模型去 read，不是装载）

	process.stdout.write("\nSkillManager.skillsForRun：清单段与点名\n");

	// 用真 AgentFileStore 当端口的桩：skillsForRun 的收集转发它，清单在 Manager 里。
	const repository = {
		collectSkills: (abs: string) => store.collectSkills(abs),
	} as unknown as AgentRepository;
	const manager = new SkillManager(repository);

	const skillList: Skill[] = [
		{ name: "zebra", description: "Last alphabetically", absPath: join(home, "skills", "zebra", "SKILL.md") },
		{ name: "alpha", description: "", absPath: join(project, ".my-agent", "skills", "alpha", "SKILL.md") },
	];
	const stubOf = (skills: Skill[]) => ({ collectSkills: async () => skills }) as unknown as AgentRepository;

	// 清单段：块状点名各字段（合成夹具：有描述的 zebra 与没描述的 alpha）；没有 prompt 就没有点名。
	const prepared = await new SkillManager(stubOf(skillList)).skillsForRun(workDir, undefined);
	const section = prepared.section ?? "";
	check(
		"清单段按名字排序，块首点名 name",
		section.startsWith("- name: alpha") && section.includes("- name: zebra"),
		JSON.stringify(section),
	);
	check("description 缺席时整行省略", section.includes("  path: ../../.my-agent/skills/alpha/SKILL.md"), JSON.stringify(section));
	const zebraPath = relative(workDir, join(home, "skills", "zebra", "SKILL.md")).replaceAll("\\", "/");
	check(
		"有描述时点名字段逐行跟在 name 之后",
		section.includes("  description: Last alphabetically") && section.includes(`  path: ${zebraPath}`),
		JSON.stringify(section),
	);
	check("没有 prompt 时没有点名", prepared.designatedNames.length === 0, JSON.stringify(prepared.designatedNames));
	check("空技能清单不产生段落", (await new SkillManager(stubOf([])).skillsForRun(workDir, undefined)).section === undefined);

	// 跨盘算不出相对路径时退回绝对路径（read 也收绝对路径）。
	const otherDrive =
		(await new SkillManager(stubOf([{ ...skillList[0]!, absPath: "D:\\elsewhere\\SKILL.md" }])).skillsForRun(workDir, undefined))
			.section ?? "";
	check("跨盘退回绝对路径", otherDrive.includes("D:/elsewhere/SKILL.md"), JSON.stringify(otherDrive));

	// 点名只交出名字：prompt 一个字节都不改写（正文由模型按清单里的路径用 `read` 取）。
	const deploySkill: Skill = {
		name: "deploy",
		description: "Deploy the service",
		absPath: join(home, "skills", "deploy", "SKILL.md"),
	};
	const deployManager = new SkillManager(stubOf([deploySkill]));
	const prompt: Message = { role: "user", content: "/deploy 帮我部署", timestamp: 0 };
	const promptBefore = JSON.stringify(prompt);
	const designatedRun = await deployManager.skillsForRun(workDir, prompt);
	check(
		"点名时 designatedNames 含名字",
		JSON.stringify(designatedRun.designatedNames) === JSON.stringify(["deploy"]),
		JSON.stringify(designatedRun.designatedNames),
	);
	check("点名后运行 prompt 逐字节不改", JSON.stringify(prompt) === promptBefore, JSON.stringify(prompt));
	check(
		"点名不改变清单段",
		designatedRun.section === (await deployManager.skillsForRun(workDir, undefined)).section,
		JSON.stringify(designatedRun.section),
	);
	const twoNames = await new SkillManager(
		stubOf([deploySkill, { name: "audit", description: "", absPath: join(home, "skills", "audit", "SKILL.md") }]),
	).skillsForRun(workDir, { role: "user", content: "/deploy /audit 一起做", timestamp: 0 });
	check("点名按出现顺序作答", JSON.stringify(twoNames.designatedNames) === JSON.stringify(["deploy", "audit"]), JSON.stringify(twoNames.designatedNames));
	// 未安装的名字不进 designatedNames：强指令要能落到清单里的某一行，否则模型会去读一个不存在的路径。
	const unknownPrompt: Message = { role: "user", content: "/deploy /nope 一起做", timestamp: 0 };
	const unknownPromptBefore = JSON.stringify(unknownPrompt);
	const unknown = await deployManager.skillsForRun(workDir, unknownPrompt);
	check(
		"只收已安装的技能名，未安装的 token 留原话、不进 designatedNames",
		JSON.stringify(unknown.designatedNames) === JSON.stringify(["deploy"]) && JSON.stringify(unknownPrompt) === unknownPromptBefore,
		JSON.stringify(unknown.designatedNames),
	);
	check(
		"重复点名只留第一次",
		JSON.stringify((await deployManager.skillsForRun(workDir, { role: "user", content: "/deploy /deploy 再来", timestamp: 0 })).designatedNames)
			=== JSON.stringify(["deploy"]),
	);
	const plainPrompt: Message = { role: "user", content: "没有点名，原样返回", timestamp: 0 };
	const untouched = await deployManager.skillsForRun(workDir, plainPrompt);
	check(
		"没有点名时 designatedNames 为空、prompt 照旧",
		untouched.designatedNames.length === 0 && untouched.section === designatedRun.section && JSON.stringify(plainPrompt) === JSON.stringify({ role: "user", content: "没有点名，原样返回", timestamp: 0 }),
		JSON.stringify(untouched.designatedNames),
	);

	// getSkillNameList：前端「输入 / 弹出技能列表」要的名字清单，不带正文（真 store 的全部技能）。
	const listedNames = await manager.getSkillNameList(workDir);
	check(
		"技能名按字母序作答",
		JSON.stringify(listedNames) === JSON.stringify(["global-only", "local", "shared"]),
		JSON.stringify(listedNames),
	);

	// --------------------------------- 4. 空环境：没有技能时清单不出现

	process.stdout.write("\n空环境：没有技能时不产生噪音\n");

	const bareHome = join(root, "bare-home");
	const bareWorkDir = join(root, "bare-work");
	mkdirSync(bareHome, { recursive: true });
	mkdirSync(bareWorkDir, { recursive: true });
	const bareStore = new AgentFileStore({ home: bareHome, storeDir: join(bareHome, "sessions") });
	check("缺失的技能根回答空表", (await bareStore.collectSkills(bareWorkDir)).length === 0);
	check(
		"没有技能时不产生清单段落",
		(await new SkillManager({ collectSkills: (abs: string) => bareStore.collectSkills(abs) } as unknown as AgentRepository).skillsForRun(bareWorkDir, undefined))
			.section === undefined,
	);
} finally {
	rmSync(root, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nskills ok\n" : `\n${failures} 项失败\n`);
process.exitCode = failures === 0 ? 0 : 1;
