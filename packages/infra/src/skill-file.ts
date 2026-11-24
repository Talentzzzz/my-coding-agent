// `SKILL.md` 的文本半（ADR-0042）：frontmatter 的折取与名字的合法性校验。
//
// 住 infra 而不是 domain 的 skill 子包，因为**唯一的消费者是存储实现**：`SkillStore` 读出文件后
// 折成形状、按名字决定收不收。domain 拿到的 `Skill` 已经是折好的记录，它从不解析磁盘文本——
// 把这两件事挂在 `SkillManager` 上只会让 domain 的公开面多出两个没人用的静态动词。
//
// **解析只认 SKILL.md 里真正要紧的两个键（`name` / `description`）与正文**，其余键原样忽略：
// frontmatter 是各家常写的 YAML 子集，但我们不引 YAML 解析器（本仓不加运行时依赖），也不假装
// 支持任意 YAML——只认 `key: 单行值`（两侧可带引号）。这两个键现实中就是单行；块标量等多行
// 写法遇到了再加。
//
// 名字的合法字符集在 domain 的 `SkillManager`（`SKILL_INVOCATION`，`/名字` 的 token）里有一份
// 同形的影子：domain 不能反向 import infra，所以两处各一份——改一侧必须同时改另一侧。
import type { Skill } from "@my-agent/domain";

/** 兜底描述的字符上限：没有 `description` 时取正文第一行，长句不留一整段。 */
const MAX_FALLBACK_DESCRIPTION_CHARS = 400;

/**
 * 名字是不是一个可以当目录用的 skill 名。
 *
 * 名字来自 frontmatter，是手写文件里的一行：不带路径分隔符、不带 `..`，否则一个 `name` 就能把
 * 加载指向另一个目录。前缀的字母数字约束让名字同时是一个安全的目录名（不能以 `.` 开头）。
 */
export function isValidSkillName(name: string): boolean {
	return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes("..");
}

/**
 * 解析一份 `SKILL.md`。
 *
 * `absPath` 是这份 `SKILL.md` 的绝对路径，由收集方传入——解析只折文本，不触盘、不认目录，
 * 路径是读文件那一刻就知道的事实，进参数、原样放进返回值。
 *
 * `name` 必须由 frontmatter 声明——没写 `name` 的文件不是技能，返回 `undefined`（收集方静默跳过）。
 * 正文为空的文件同样返回 `undefined`：空技能不是技能，进了清单也只是一个点了没反应的名字。
 *
 * 正文随返回值以 `content` 带回——这次读取本来就有它。带不带进最终记录是收集方按点名决定的事
 * （只有被 `/名字` 点名的技能保留 `content`，其余当场剥掉）。
 */
export function parseSkillFile(text: string, absPath: string): Skill | undefined {
	const { fields, body } = splitFrontmatter(text);
	const content = body.trim();
	if (content.length === 0) return undefined;
	const name = firstLine(fields.get("name"));
	if (name === undefined) return undefined;
	const description = firstLine(fields.get("description")) ?? summaryOf(content);
	return { name, description, absPath, content };
}

/** frontmatter 里的键 → 值（已去掉引号），正文是它之后的一切。 */
function splitFrontmatter(text: string): { fields: Map<string, string>; body: string } {
	const normalized = text.replace(/^\uFEFF/, "");
	const lines = normalized.split(/\r?\n/);
	// 第一行不是分隔线就不是 frontmatter：整份文件都是正文（也是合法的技能写法）。
	if (lines[0]?.trim() !== "---") return { fields: new Map(), body: normalized };
	const end = lines.findIndex((line, index) => index > 0 && (line.trim() === "---" || line.trim() === "..."));
	// 未闭合的 frontmatter 按正文对待：不猜作者的意思，也不把一个坏文件折成空技能。
	if (end === -1) return { fields: new Map(), body: normalized };
	return { fields: parseFields(lines.slice(1, end)), body: lines.slice(end + 1).join("\n") };
}

/** `key: value` 的行。不认识的行忽略。 */
function parseFields(lines: readonly string[]): Map<string, string> {
	const fields = new Map<string, string>();
	for (const line of lines) {
		if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
		const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
		if (match === null) continue;
		const rest = match[2]!.trim();
		// YAML 的块标量开头（`|` / `>`）：不支持多行，整个键忽略——宁让描述退回正文兜底，不留一个 `>`。
		if (rest.startsWith("|") || rest.startsWith(">")) continue;
		fields.set(match[1]!.toLowerCase(), unquote(rest));
	}
	return fields;
}

/** 单行值两侧成对的引号去掉（YAML 里为了保住冒号、井号才写引号）。 */
function unquote(value: string): string {
	const first = value[0];
	if ((first === '"' || first === "'") && value.length >= 2 && value.endsWith(first)) return value.slice(1, -1);
	return value;
}

/** 一个值的第一行（这里只是 trim 与去空）。 */
function firstLine(value: string | undefined): string | undefined {
	const line = value?.trim();
	return line === undefined || line.length === 0 ? undefined : line;
}

/**
 * 没有 `description` 时的兜底：正文第一行有内容的文字，去掉标题的井号，超过上限截断。
 *
 * 清单是模型挑技能的唯一线索，所以宁可给一行正文，也不给一个只有名字、看不出做什么的条目。
 */
function summaryOf(body: string): string {
	const line = body
		.split("\n")
		.map((candidate) => candidate.trim().replace(/^#+\s*/, ""))
		.find((candidate) => candidate.length > 0);
	if (line === undefined) return "";
	return line.length > MAX_FALLBACK_DESCRIPTION_CHARS
		? `${line.slice(0, MAX_FALLBACK_DESCRIPTION_CHARS - 1).trimEnd()}…`
		: line;
}
