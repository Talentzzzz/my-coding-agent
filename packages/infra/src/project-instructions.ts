// 项目指示收集的实现（ADR-0031 端口化；ADR-0032 端口随 prompt 子包并入 domain；ADR-0038 归
// instructions 子包、并扩到多家约定）：AgentRepository（ADR-0036）的 collect 半的 fs 实现——自
// domain 的 context 包迁入（原 agents-md.ts 的 loadAgentsMd 触盘半）。向上遍历、读文件、单文件大小
// 上限是存储事实，住 infra；认哪些文件名是 domain 的政策（`PROJECT_INSTRUCTION_FILES`），格式化与
// 总量预算住 instructions 子包的 `InstructionsManager`。文件名从这个实现里消失：加一家约定只改
// domain 的那一行清单。
import { readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { PROJECT_INSTRUCTION_FILES, type ProjectInstructionFile } from "@my-agent/domain";

const MAX_FILE_BYTES = 64 * 1024;

/** 项目指示收集实现：无状态，一个实例服务所有会话。 */
export class ProjectInstructionsStore {
	async collect(workDirAbsPath: string): Promise<ProjectInstructionFile[]> {
		const projectInstructionFileList: ProjectInstructionFile[] = [];
		for (const absDirectory of ancestors(workDirAbsPath)) {
			for (const relativePath of PROJECT_INSTRUCTION_FILES) {
				const absPath = join(absDirectory, relativePath);
				const info = await stat(absPath).catch(() => undefined);
				if (!info?.isFile() || info.size > MAX_FILE_BYTES) continue;
				const content = await readFile(absPath, "utf8").catch(() => undefined);
				if (content === undefined || content.trim().length === 0) continue;
				projectInstructionFileList.push({ absPath, content: content.trim() });
			}
		}
		return projectInstructionFileList;
	}
}

/** 从文件系统根到 `start` 的各目录，含两端。 */
function ancestors(startInput: string): string[] {
	const directories: string[] = [];
	let absCurrent = resolve(startInput);
	for (;;) {
		directories.push(absCurrent);
		const absParent = dirname(absCurrent);
		if (absParent === absCurrent) break;
		absCurrent = absParent;
	}
	return directories.reverse();
}
