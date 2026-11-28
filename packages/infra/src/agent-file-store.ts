// AgentRepository（ADR-0036）的组合实现：逐存储域的五个类（session-store / home-json / tool-results /
// project-instructions / skill-store——ADR-0034 的分域纪律不动）各管自己的存储域，这里把它们装进一个对象
// 满足 domain 的唯一端口——组合根构造一份、注入一处，消费方各取自己用到的那几行。转发是逐方法的一行：
// 本类不持有任何状态，也不给任何方法加语义。
import type {
	AgentRepository,
	ProjectInstructionFile,
	BranchGraph,
	Message,
	SessionAppendResult,
	SessionHistory,
	SessionLedgerView,
	SessionRecord,
	Skill,
	Usage,
} from "@my-agent/domain";
import { directoryStatus } from "./directories.ts";
import { ProjectInstructionsStore } from "./project-instructions.ts";
import { HomeJsonStore } from "./home-json.ts";
import { SessionFileStore } from "./session-store.ts";
import { SkillStore } from "./skill-store.ts";
import { ToolResultsArchive } from "./tool-results.ts";
// 构造 options 的声明半住 ./types.ts：接口集中一份，公开面从那里转发。
import type { AgentFileStoreOptions } from "./types.ts";

/** {@link AgentRepository} 的组合实现：会话文件对、home JSON 文件族、归档、项目指示与技能的五个存储域同住一只对象。 */
export class AgentFileStore implements AgentRepository {
	private readonly sessions: SessionFileStore;
	private readonly homeJson: HomeJsonStore;
	private readonly toolResults: ToolResultsArchive;
	private readonly projectInstructions: ProjectInstructionsStore;
	private readonly skills: SkillStore;

	constructor(agentFileStoreOptions: AgentFileStoreOptions) {
		this.sessions = new SessionFileStore({ storeDir: agentFileStoreOptions.storeDir });
		this.homeJson = new HomeJsonStore({ home: agentFileStoreOptions.home });
		this.toolResults = new ToolResultsArchive();
		this.projectInstructions = new ProjectInstructionsStore();
		// 技能的全局根是 `<home>/skills`：home 只到这里，domain 与工具都经端口问技能。
		this.skills = new SkillStore({ home: agentFileStoreOptions.home });
	}

	// ── 会话文件对（session-store）──
	get storeDir(): string {
		return this.sessions.storeDir;
	}

	locate(id: string): string | undefined {
		return this.sessions.locate(id);
	}

	isDeleting(id: string): boolean {
		return this.sessions.isDeleting(id);
	}

	load(absPath: string, at?: { id: string | null; descend?: boolean }): { record: SessionRecord; view: SessionLedgerView } {
		return this.sessions.load(absPath, at);
	}

	readSnapshot(absPath: string): SessionRecord {
		return this.sessions.readSnapshot(absPath);
	}

	writeSnapshot(absJsonl: string, sessionRecord: SessionRecord): void {
		this.sessions.writeSnapshot(absJsonl, sessionRecord);
	}

	remove(id: string): Promise<void> {
		return this.sessions.remove(id);
	}

	getSessionPairList(): Promise<{ absJsonl: string; record: SessionRecord }[]> {
		return this.sessions.getSessionPairList();
	}

	appendMessage(
		absJsonl: string,
		message: Message,
		request: { id: string; record: SessionRecord; birth: boolean },
	): SessionAppendResult {
		return this.sessions.appendMessage(absJsonl, message, request);
	}

	recordCompaction(
		absJsonl: string,
		record: { summary: string; firstKeptId: string | null; tokensBefore: number; usage?: Usage },
	): SessionLedgerView {
		return this.sessions.recordCompaction(absJsonl, record);
	}

	recordTrimmedArgs(absJsonl: string, record: { ids: readonly string[]; tokensBefore: number }): SessionLedgerView {
		return this.sessions.recordTrimmedArgs(absJsonl, record);
	}

	recordClearedResults(absJsonl: string, record: { ids: readonly string[]; tokensBefore: number }): SessionLedgerView {
		return this.sessions.recordClearedResults(absJsonl, record);
	}

	recordUsage(absJsonl: string, record: { operation: string; model: string; usage: Usage }): SessionLedgerView {
		return this.sessions.recordUsage(absJsonl, record);
	}

	moveLeaf(absJsonl: string, id: string | null, descend?: boolean): SessionLedgerView {
		return this.sessions.moveLeaf(absJsonl, id, descend);
	}

	branchGraph(absJsonl: string): BranchGraph {
		return this.sessions.branchGraph(absJsonl);
	}

	loadHistoryPage(absJsonl: string, options: { before: string; limit: number }): SessionHistory {
		return this.sessions.loadHistoryPage(absJsonl, options);
	}

	forkLedger(source: string, target: string, atId: string | null, sessionRecord: SessionRecord): void {
		this.sessions.forkLedger(source, target, atId, sessionRecord);
	}

	mtimeOf(absJsonl: string): number {
		return this.sessions.mtimeOf(absJsonl);
	}

	// ── home JSON 文件族（home-json）──
	read(file: string): Record<string, unknown> | undefined {
		return this.homeJson.read(file);
	}

	write(file: string, layer: Record<string, unknown>): void {
		this.homeJson.write(file, layer);
	}

	// ── tool-results 归档（tool-results，只写）──
	writeIfAbsent(absPath: string, text: string): boolean {
		return this.toolResults.writeIfAbsent(absPath, text);
	}

	// ── 项目指示收集（project-instructions）──
	collect(cwd: string): Promise<ProjectInstructionFile[]> {
		return this.projectInstructions.collect(cwd);
	}

	// ── 技能收集（skill-store，ADR-0042）──
	collectSkills(cwd: string, designatedNames?: ReadonlySet<string>): Promise<Skill[]> {
		return this.skills.collectSkills(cwd, designatedNames);
	}

	// ── 出生落点的目录校验（directories，ADR-0065、ADR-0068）──
	directoryStatus(absPath: string): Promise<"directory" | "missing" | "not-a-directory"> {
		return directoryStatus(absPath);
	}
}
