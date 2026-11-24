// tool-results 归档的只写实现（分层重构 spec §4.4）：AgentRepository（ADR-0036）的 writeIfAbsent 半。
// 收绝对路径、无 home 概念——归档挨着 result 所谈论的文件（工作目录之下的
// `.my-agent/tool-results/<session id>/`），路径推导（spillPathFor）留在 domain 的 context 包（2026-11-22
// 随 ADR-0037 自 session 搬入），这里只管「不存在才写 + mkdir，失败 false 回落硬截断」的机械。
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 归档只写实现：无状态，一个实例服务所有会话。 */
export class ToolResultsArchive {
	writeIfAbsent(absPath: string, text: string): boolean {
		try {
			if (!existsSync(absPath)) {
				mkdirSync(dirname(absPath), { recursive: true });
				writeFileSync(absPath, text, "utf8");
			}
		} catch {
			return false;
		}
		return true;
	}
}
