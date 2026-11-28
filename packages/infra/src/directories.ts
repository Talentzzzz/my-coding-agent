// 出生落点的目录原语（ADR-0065、ADR-0068）：端口上的触盘动词的实现。
//
// 「什么算坏路径」的判定不在这里——它住编排层的 `Agent.createAndPrompt`；这里只有 stat 的机械，
// domain 看不见 fs。程序从不替用户创建目录（ADR-0068 撤掉了 mkdir 半），所以只剩一个动词。
import { stat } from "node:fs/promises";

/**
 * 一个绝对路径的现状：存在且是目录 / 缺席 / 是一个非目录的东西。
 *
 * `stat` 的任何失败都折进 `missing`（权限、悬空链接之类读不出的路径与真的不存在同一个答案）——
 * 判定方只需要知道「目录不在」这一个事实。
 */
export async function directoryStatus(absPath: string): Promise<"directory" | "missing" | "not-a-directory"> {
	try {
		const stats = await stat(absPath);
		return stats.isDirectory() ? "directory" : "not-a-directory";
	} catch {
		return "missing";
	}
}
