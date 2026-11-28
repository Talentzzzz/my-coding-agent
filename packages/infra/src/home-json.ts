// home JSON 文件族的原语实现（分层重构 spec §4.4；ADR-0036 起是 AgentRepository 的 read/write 半）：
// 三簇设置文件（sessions.json / models.json / tools.json）的读写是同一份字节级机械——join home、
// 缺文件语义、坏 JSON 拒绝、同目录 temp+rename 落盘。
//
// 这不是「共享存储抽象」的复活（ADR-0028）：规范化与合并函数（viewOf / approvalOr / bashOr /
// modesOr / queueModeOr / retryOr / mergeLayers）与迁移编排仍各簇内联、一行不共享——这里只有字节
// 原语，是它下面一层的机械。`file` 是文件名，join home 在实现里（spec §4.2）；「哪份是 legacy」
// 的知识归各持有者，实现不懂。
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// 构造 options 的声明半住 ./types.ts：接口集中一份，公开面从那里转发。
import type { HomeJsonStoreOptions } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * home JSON 文件族的读写原语：一次构造、一对 read/write，供 {@link AgentFileStore} 组合进
 * AgentRepository（ADR-0036）——文件名是读取方的簇知识，实现只管机械。
 */
export class HomeJsonStore {
	private readonly home: string;

	constructor(homeJsonStoreOptions: HomeJsonStoreOptions) {
		this.home = homeJsonStoreOptions.home;
	}

	read(file: string): Record<string, unknown> | undefined {
		const absPath = join(this.home, file);
		let text: string;
		try {
			text = readFileSync(absPath, "utf8");
		} catch (error) {
			// 文件缺失是正常的首次运行。其余任何情况——权限、挡在路上的目录——都是真实的失败，不得以
			// 「未配置设置」的形态抵达调用方。
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
			throw error;
		}

		// trim 顺带去掉 UTF-8 BOM——Windows 编辑器会写它，而 `JSON.parse` 拒绝它。空文件是一个空层。
		const trimmed = text.trim();
		if (trimmed === "") return {};

		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch (error) {
			throw new Error(`${absPath} is not valid JSON: ${(error as Error).message}`);
		}
		if (!isRecord(parsed)) throw new Error(`${absPath} must hold a JSON object`);
		return parsed;
	}

	write(file: string, layer: Record<string, unknown>): void {
		const absPath = join(this.home, file);
		// 原子落盘：写同目录的 temp 文件再 rename 盖上去（temp 名带 pid，防多进程撞名）——读者要么
		// 看到旧文件要么看到新文件，绝不会看到写到一半的。目录不存在时创建它。
		mkdirSync(dirname(absPath), { recursive: true });
		const absTemp = `${absPath}.${process.pid}.tmp`;
		const fd = openSync(absTemp, "wx");
		try {
			writeFileSync(fd, `${JSON.stringify(layer, null, "\t")}\n`);
		} finally {
			closeSync(fd);
		}
		renameSync(absTemp, absPath);
	}
}
