// 分层依赖方向的机械守卫（分层重构 spec §6，步 3 随 server 三分诞生；2026-11-22 起五模块——
// ADR-0032 撤掉 prompt 叶子包、恢复 ADR-0030 的五模块形状）：
//
//   R1  依赖方向——四个模块（app / trigger / domain / infra）的 import 边不许越过允许的方向：
//       app → 全部；trigger → { domain, infra }；infra → { domain }；
//       domain → 零本仓依赖（system prompt 拼装与项目指示各自是 domain 自己的 systemprompt /
//       instructions 子包，ADR-0038；ADR-0032 起就在 domain 里，两条特例边随之消失）。违规即失败。
//   R1b 成员禁令——trigger 不得拼写的成员访问：原 `check-server-facade` 的
//       bannedMembers 面随 server 包退役迁到这里继续扫（spec §6；ADR-0012/0023 族——会话操作
//       走 Agent 公开面，hold 簿记对传输层与应用层零感知）。
//   R2  子包隔离——domain/src/agent/ 的八个子包（context / hooks / instructions / model /
//       session / skill / systemprompt / tool；model 子包随 ADR-0054 回归：模型簇的持有者与行/目录
//       管理词汇住这里，ADR-0053 起不再管理发请求）只准 import 根
//       types.ts、根 agent-repository.ts、根 model-port.ts、根 model-wire.ts（票 01 的词汇半）、
//       自己包内的文件、node 内建与外部依赖；互不
//       import，哪怕单向（spec §6 R2、§2.2；context 子包 2026-11-22 自
//       session 拆出，ADR-0037；曾并入 session，ADR-0031；prompt 包并入，ADR-0032；同日再拆成
//       systemprompt / instructions，ADR-0038——两者的组合点住编排层 `agent.ts` 的
//       `prepareRequest`（ADR-0039 取消了根上的中间文件），所以没有新增跨包边；hooks 子包同日自
//       agent 根的 hooks.ts 立起，ADR-0041——写边界的字节上限折回 `agent.ts` 而非进子包，正是这条规则的
//       后果：它要复用 tool 包的 `truncate`，两个包都装不下它；skill 子包 2026-11-22 立起，ADR-0042
//       ——清单进 prompt 的那一次调用同样住 `prepareRequest`，清单带文件路径、模型用 `read` 读
//       正文，所以 tool/ 里没有 skill 工具）。被别的子包
//       消费的定义独占在根——
//       types.ts（共享内核）与 agent-repository.ts（六份端口声明的归一文件，ADR-0034）与
//       model-port.ts（模型端口的归一文件，spec：模型端口）——所以
//       子包向上的相对 import 只许指到这四处（票 01 起词汇半归根 model-wire.ts）。子包自己的
//       types.ts 已全部并入根 types.ts：agent 包的限界上下文只有那一份，子包只认它。
//
// R3  domain 禁 fs（随步 5 激活）——domain/src/agent/ 不 import node:fs / node:fs/promises，
//      node:child_process 同题；例外 tool/ 包（用户工作目录事实，spec §4.5）。存储走注入的端口：
//      唯一的 AgentRepository（会话文件对 / 三份 home-json / tool-results / 项目指示 / 技能，
//      ADR-0036、ADR-0042），
//      infra 实现、组合根注入——domain 从此不知道「真实的 home」，触盘的只有 infra。（项目指示
//      收集曾住 context 包的 agents-md.ts，§4.5 当时明文不端口化；ADR-0031 随端口化迁 infra，
//      ADR-0032 端口随 prompt 子包并入 domain，ADR-0038 归 instructions 子包——fs 是 infra 的，
//      豁免随之删除。）
//
// 与 check-tokens / check-server-facade 同一套先例：一个用正则的小脚本，接进 `npm run check`，
// 让不变量被机器检查而不是靠一条会腐烂的注释；import 说明符 → 包名映射判方向（facade 守卫的
// `importStatements` 正则先例）。**不加 dependency-cruiser**——不加新的运行时依赖。
// scripts/ 豁免（facade 守卫先例原文）：smoke 有意直接 import 各包的名字（测试接缝）。
import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";

const packagesRoot = process.argv[2] ?? "packages";

const MODULES = ["app", "trigger", "domain", "infra"] as const;
type Module = (typeof MODULES)[number];

/** R1：每个模块允许 import 的本仓包。domain 的清单是空的——对本仓零依赖（ADR-0030；prompt
 * 叶子包已随 ADR-0032 并回 domain 自己身上，两条特例边随之消失）。 */
const allowedImports: Record<Module, readonly Module[]> = {
	app: ["domain", "infra", "trigger"],
	trigger: ["domain", "infra"],
	infra: ["domain"],
	domain: [],
};

/** 模块 → 包名：import 说明符按它映射到方向。子路径导出（`@my-agent/domain/tool`）按包名前缀归。 */
const packageNames: Record<Module, string> = {
	app: "@my-agent/app",
	trigger: "@my-agent/trigger",
	infra: "@my-agent/infra",
	domain: "@my-agent/domain",
};

function moduleOfSpecifier(name: string): Module | undefined {
	return MODULES.find((m) => name === packageNames[m] || name.startsWith(`${packageNames[m]}/`));
}

// R1b：成员访问禁令，形状与 facade 守卫逐字相同（迁移不改语义）。`.settings` 整体被禁——曾经的
// 方法调用豁免（controller 方法自己的名字）随改名 `getGlobalSettings` 消亡，如今该成员零合法出现；
// hold / release / holds 通道全数被禁。
const bannedMembers: [RegExp, string][] = [
	[/\.agentState\s*\(/, ".agentState("],
	[/\.sessionManager\b/, ".sessionManager"],
	[/\.settings\b/, ".settings"],
	[/\.hold\s*\(/, ".hold("],
	[/\.release\s*\(/, ".release("],
	[/\.holdsOf\s*\(/, ".holdsOf("],
	[/\.heldSessionIds\s*\(/, ".heldSessionIds("],
	// `.holds` 无豁免（ADR-0023：这些包里该名字零出现，出现即违例）——不排除调用形式，
	// 让任何拼写的成员访问都失败。
	[/\.holds\b/, ".holds"],
];

/** R1b 扫描的模块：成员禁令只住触发面（spec §6；domain 的边界由 R2/R3 另管）。 */
const memberScannedModuleList: readonly Module[] = ["trigger"];

async function sources(dir: string): Promise<string[]> {
	const out: string[] = [];
	for (const name of await readdir(dir, { withFileTypes: true })) {
		const path = resolve(dir, name.name);
		if (name.isDirectory()) out.push(...(await sources(path)));
		else if (name.name.endsWith(".ts")) out.push(path);
	}
	return out;
}

/** 去掉注释，免得一段解释守卫自身的文档注释触发它；字符串内的 `://` 不受影响。 */
function withoutComments(text: string): string {
	return text
		.replace(/\/\*[\s\S]*?\*\//g, " ")
		.split("\n")
		.map((line) => {
			const comment = line.search(/(?<!:)\/\//);
			return comment === -1 ? line : line.slice(0, comment);
		})
		.join("\n");
}

/** 全部 import / re-export 语句，含多行大括号，直到模块说明符为止。 */
function importStatements(text: string): { statement: string; offset: number }[] {
	return [...text.matchAll(/(?:^|\n)[ \t]*(?:import|export)\b[^;]*?from\s*["'][^"'\n]*["']/g)].map((match) => ({
		statement: match[0],
		offset: match.index ?? 0,
	}));
}

function specifierOf(statement: string): string | undefined {
	const match = statement.match(/from\s*["']([^"']+)["']/);
	return match?.[1];
}

function lineOf(text: string, offset: number): number {
	return text.slice(0, offset).split("\n").length;
}

/** Windows 反斜杠路径折成正斜杠，让前缀比较在两种分隔符下同一个答案。 */
function normalize(path: string): string {
	return path.replaceAll("\\", "/");
}

// R2 的扫描面：domain/src/agent/ 下的八个子包目录，与子包向上的四处合法住址（根 types.ts、根
// agent-repository.ts——端口归一文件，ADR-0034；根 model-port.ts——模型端口的归一文件，spec：
// 模型端口；根 model-wire.ts——模型词汇的内核文件，票 01）。agent 根不是子包：`agent.ts` 从不被任何子包
// import，所以它能同时 import 三个 prompt 子包（systemprompt / instructions / skill）、把它们串起来
// （ADR-0039、ADR-0042），也能 import tool 包的
// `truncate` 做写边界的兜底（折进 `agent.ts` 的写边界一节，ADR-0041）。
const domainAgentDir = resolve(packagesRoot, "domain", "src", "agent");
const subpackageDirs = ["context", "hooks", "instructions", "model", "session", "skill", "systemprompt", "tool"].map((name) => normalize(resolve(domainAgentDir, name)));
const rootTypesFile = normalize(resolve(domainAgentDir, "types.ts"));
const rootRepositoryFile = normalize(resolve(domainAgentDir, "agent-repository.ts"));
const rootModelPortFile = normalize(resolve(domainAgentDir, "model-port.ts"));
// 票 01（端口统一）的词汇半归根共享内核：参照 wire.ts 先例另立的根文件（`Model` 纯记录、事件协议
// 与流、`Context`、`RetrySettings`、`ModelChoice`、档位表、端口选项族），R2 合法住址清单同步收它。
// 行与目录的管理词汇不在其列——它们随 ADR-0054 住 model 子包（rows.ts），经合法住址取 wire 半。
const rootModelWireFile = normalize(resolve(domainAgentDir, "model-wire.ts"));

// R3 的扫描面（随步 5 激活）：domain 禁 node:fs 一族 import（fs / fs/promises），node:child_process
// 同题——存储走注入的端口（SessionRepository / 三份 home-json / ToolResultsRepository /
// AgentRepository），infra 实现、组合根注入。**例外：tool/ 包**（spec §4.5 的不端口化清单——
// 用户工作目录的固有本地事实：六工具的文件读写与 shell；child_process 属同一个例外）。
const fsBannedSpecifiers = new Set(["node:fs", "node:fs/promises", "node:child_process"]);
const toolDir = normalize(resolve(domainAgentDir, "tool"));

/** R3：一个 domain 文件是否被豁免某条 fs 类 import。 */
function fsExempt(path: string, specifier: string): boolean {
	const normalizedPath = normalize(path);
	if (normalizedPath.startsWith(`${toolDir}/`)) return true; // 用户工作目录事实（spec §4.5）
	if (specifier === "node:child_process") return false; // shell 只有工具用
	return false;
}

/** 文件住在哪个子包里；不在任何子包（agent 根自身）时为 undefined——R2 只管子包。 */
function subpackageOf(path: string): string | undefined {
	const normalizedPath = normalize(path);
	for (const dir of subpackageDirs) {
		if (normalizedPath.startsWith(`${dir}/`)) return dir;
	}
	return undefined;
}

const findings: string[] = [];

for (const module of MODULES) {
	const srcDir = resolve(packagesRoot, module, "src");
	for (const path of await sources(srcDir)) {
		const text = withoutComments(await readFile(path, "utf8"));
		const where = relative(process.cwd(), path).replaceAll("\\", "/");
		for (const { statement, offset } of importStatements(text)) {
			const specifier = specifierOf(statement);
			if (specifier === undefined) continue;
			if (specifier.startsWith(".")) {
				// 相对 import 只许留在本模块自己的 src 里：跨包相对路径是绕过包名映射的暗道，
				// 方向上与一条被禁的边等价。
				const target = normalize(resolve(resolve(path, ".."), specifier));
				const into = MODULES.find((m) => m !== module && target.startsWith(`${normalize(resolve(packagesRoot, m))}/`));
				if (into !== undefined) {
					findings.push(`${where}:${lineOf(text, offset)} 相对 import 跨进 ${into} ——跨包一律走包名`);
				}
				// R2：子包的相对 import 只许落在自己包内、根 types.ts、根 agent-repository.ts、根
				// model-port.ts 或根 model-wire.ts——其余一切（别的子包、agent 根的其他文件）都是被禁的边。
				const owningSubpackage = subpackageOf(path);
				if (
					owningSubpackage !== undefined
					&& target !== rootTypesFile
					&& target !== rootRepositoryFile
					&& target !== rootModelPortFile
					&& target !== rootModelWireFile
					&& !target.startsWith(`${owningSubpackage}/`)
				) {
					findings.push(
						`${where}:${lineOf(text, offset)} ${specifier} ——子包只准 import 根 types.ts、根 agent-repository.ts、根 model-port.ts、根 model-wire.ts、自己包内、node 内建与外部依赖（R2）`,
					);
				}
				continue;
			}
			const target = moduleOfSpecifier(specifier);
			if (target === undefined || target === module) continue;
			if (!allowedImports[module].includes(target)) {
				findings.push(`${where}:${lineOf(text, offset)} ${specifier} ——${module} 不许 import ${target}`);
			}
		}
		if (memberScannedModuleList.includes(module)) {
			for (const [pattern, label] of bannedMembers) {
				for (const match of text.matchAll(new RegExp(pattern, "g"))) {
					findings.push(`${where}:${lineOf(text, match.index ?? 0)} \`${label}\` ——会话操作走 Agent 公开面`);
				}
			}
		}
		if (module === "domain") {
			for (const { statement, offset } of importStatements(text)) {
				const specifier = specifierOf(statement);
				if (specifier === undefined || !fsBannedSpecifiers.has(specifier)) continue;
				if (fsExempt(path, specifier)) continue;
				findings.push(
					`${where}:${lineOf(text, offset)} ${specifier} ——domain 禁触盘：存储走注入的端口，fs 是 infra 的（R3，例外 tool/ 包）`,
				);
			}
		}
	}
}

if (findings.length === 0) {
	console.log("layering ok：依赖方向与成员禁令无违例");
} else {
	console.log(`layering 违例 ${findings.length} 处：`);
	for (const finding of findings) console.log(`  ${finding}`);
	process.exitCode = 1;
}
