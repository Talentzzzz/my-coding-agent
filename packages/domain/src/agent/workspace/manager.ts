// 工作区的持有者：`workspace.json`（活动）与 `archive.json`（归档）的读写、迁移与成员变更。
//
// 存储面只经注入的 `AgentRepository`（ADR-0036 的唯一端口）：两个文件都是 home JSON 文件族的
// 普通成员，infra 只负责 join home + temp+rename，工作区的形状与语义整个住这里。与会话文件的
// 关系是**引用**而不是复制：工作区只记 session id，会话仍然是那两个文件（ADR-0008），所以
// 归档一个会话不碰它的任何字节，删除一个会话才由编排层把 id 从两份登记里摘掉。
import { basename } from "node:path";
import { InvalidDirectoryError, type AgentRepository } from "../agent-repository.ts";
import { resolvePath, uuidv7, type Workspace, type WorkspaceManagerOptions, type WorkspaceRegistry } from "../types.ts";

/** 活动工作区登记所在的 home 文件名。 */
export const WORKSPACE_FILE = "workspace.json";

/** 归档工作区登记所在的 home 文件名：与活动文件同形，`sessionIds` 里放的是归档会话。 */
export const ARCHIVE_FILE = "archive.json";

/**
 * 「这个 id 不指名任何工作区」——与 `UnknownSessionError` 同一性质：类型归 domain，传输层把它
 * 映射成 404。只有改名认工作区 id；归档与取消归档认的是会话 id，找不到时安静跳过，不抛它。
 */
export class UnknownWorkspaceError extends Error {
	constructor(workspaceId: string) {
		super(`Unknown workspace: ${workspaceId}`);
		this.name = "UnknownWorkspaceError";
	}
}

/**
 * 工作区登记的持有者。
 *
 * 无属性服务（ADR-0006）：构造只收端口，方法每次现读文件。唯一的常驻字段是 `reconciliation`——
 * 一次性首次对账的在飞那一趟（见 {@link reconcile}），不是登记内容的缓存。
 *
 * 为什么不把工作区塞进会话快照：一个会话只属于一个目录，而工作区是**列表**的事实——顺序、标题、
 * 归档状态都不该让每个会话文件各存一份。`workspace.json` 是这份列表的唯一家，HTTP 面读它，
 * 客户端据里面的 id 向服务端要行。
 */
export class WorkspaceManager {
	private readonly agentRepository: AgentRepository;

	/**
	 * 首次对账的那一趟，在飞时所有读者一起等它。
	 *
	 * 是一个 promise 而不是布尔旗标：两份登记是并发读的（客户端 `Promise.all`），第二个读者必须
	 * 等第一个把**两份**文件都对完账，而不是看见「有人在做」就去读一份还没写完的文件。失败时清掉，
	 * 下一次读取重试——一次扫盘失败不该让本进程永远失去收养。
	 */
	private reconciliation: Promise<void> | undefined;

	constructor(workspaceManagerOptions: WorkspaceManagerOptions) {
		this.agentRepository = workspaceManagerOptions.agentRepository;
	}

	/**
	 * 活动工作区登记，成员已与盘上会话对账。
	 *
	 * 对账只在本进程第一次读取时发生：它解决的是从旧版本升级（只有会话文件、没有 workspace.json）
	 * 与手工删除文件后的悬空 id 两类事实，之后登记表就是权威——不再每次列表都扫全部会话。
	 */
	async getRegistry(): Promise<WorkspaceRegistry> {
		await this.reconcile();
		return this.readRegistry(WORKSPACE_FILE).registry;
	}

	/** 归档工作区登记；形状与活动那份相同，`sessionIds` 全是归档会话。 */
	async getArchiveRegistry(): Promise<WorkspaceRegistry> {
		await this.reconcile();
		return this.readRegistry(ARCHIVE_FILE).registry;
	}

	/**
	 * 把一个刚出生的会话登记到它目录的工作区：该工作区不在时先建一条（标题取文件夹名）。
	 *
	 * 返回登记后的工作区。若这个 id 之前在归档里（对归档会话 fork 的情形），从归档摘走——一个
	 * 会话只能在一个登记里出现，归新会话所有。
	 */
	rememberSession(cwd: string, sessionId: string): Workspace {
		const absPath = resolvePath(cwd);
		const now = new Date().toISOString();
		const active = this.readRegistry(WORKSPACE_FILE);
		const workspace = ensureWorkspaceForPath(active.registry, absPath, now);
		addSession(workspace, sessionId, now);
		this.writeRegistry(WORKSPACE_FILE, active);

		const archived = this.readRegistry(ARCHIVE_FILE);
		if (removeSessionEverywhere(archived.registry, sessionId, now)) this.writeRegistry(ARCHIVE_FILE, archived);
		return workspace;
	}

	/** 一个会话被彻底删除：从两份登记里都摘掉它。没有登记提到它时什么都不写。 */
	forgetSession(sessionId: string): void {
		const now = new Date().toISOString();
		const active = this.readRegistry(WORKSPACE_FILE);
		if (removeSessionEverywhere(active.registry, sessionId, now)) this.writeRegistry(WORKSPACE_FILE, active);
		const archived = this.readRegistry(ARCHIVE_FILE);
		if (!removeSessionEverywhere(archived.registry, sessionId, now)) return;
		// 归档不积累空目录：删掉归档里最后一个会话，这条工作区跟着退场。活动区的空工作区是用户
		// 显式登记的目录，归用户，不在这里动。
		for (const workspace of registryWorkspaces(archived.registry)) {
			if (workspace.sessionIds.length === 0) dropWorkspace(archived.registry, workspace.id);
		}
		this.writeRegistry(ARCHIVE_FILE, archived);
	}

	/**
	 * 会话有了一次活动（一条消息落账）：把所在工作区的 `updatedAt` 推到此刻。
	 *
	 * 活动属于会话，但工作区的「最近」是它名下任何一条会话的最近——不写这一格，空工作区与刚
	 * 活动过的工作区在只看文件时无从区分。找不到登记时什么都不做（出生写入尚未完成的一拍）。
	 */
	touchSession(sessionId: string): void {
		const now = new Date().toISOString();
		const active = this.readRegistry(WORKSPACE_FILE);
		const activeWorkspace = findWorkspaceBySession(active.registry, sessionId);
		if (activeWorkspace !== undefined) {
			activeWorkspace.updatedAt = now;
			this.writeRegistry(WORKSPACE_FILE, active);
			return;
		}
		const archived = this.readRegistry(ARCHIVE_FILE);
		const archivedWorkspace = findWorkspaceBySession(archived.registry, sessionId);
		if (archivedWorkspace === undefined) return;
		archivedWorkspace.updatedAt = now;
		this.writeRegistry(ARCHIVE_FILE, archived);
	}

	/**
	 * 把一个目录登记成工作区；已经是工作区的目录原样返回（不重复、不改标题）。
	 *
	 * 目录校验与出生同一条判定（ADR-0068）：程序从不替用户创建目录，缺席或非目录以
	 * {@link InvalidDirectoryError} 拒绝。添加目录因此不会在磁盘上留下任何东西——它只增加一条
	 * 列表记录。
	 */
	async registerWorkspace(pathInput: string): Promise<Workspace> {
		const absPath = resolvePath(pathInput);
		const status = await this.agentRepository.directoryStatus(absPath);
		if (status !== "directory") throw new InvalidDirectoryError(absPath, status);

		const now = new Date().toISOString();
		const active = this.readRegistry(WORKSPACE_FILE);
		const existing = findWorkspaceByPath(active.registry, absPath);
		if (existing !== undefined) return existing;

		const workspace = createWorkspace(absPath, now);
		active.registry.workspaceIds.push(workspace.id);
		active.registry.workspaces[workspace.id] = workspace;
		this.writeRegistry(WORKSPACE_FILE, active);
		return workspace;
	}

	/**
	 * 给一个工作区换显示名。活动与归档两份登记里的同 id 条目一起换——归档区的标题不该与活动区
	 * 对同一个目录各说各的。
	 */
	renameWorkspace(workspaceId: string, title: string): Workspace {
		const now = new Date().toISOString();
		const active = this.readRegistry(WORKSPACE_FILE);
		const activeWorkspace = active.registry.workspaces[workspaceId];
		const archived = this.readRegistry(ARCHIVE_FILE);
		const archivedWorkspace = archived.registry.workspaces[workspaceId];
		if (activeWorkspace === undefined && archivedWorkspace === undefined) throw new UnknownWorkspaceError(workspaceId);

		if (activeWorkspace !== undefined) {
			activeWorkspace.title = title;
			activeWorkspace.updatedAt = now;
			this.writeRegistry(WORKSPACE_FILE, active);
		}
		if (archivedWorkspace !== undefined) {
			archivedWorkspace.title = title;
			archivedWorkspace.updatedAt = now;
			this.writeRegistry(ARCHIVE_FILE, archived);
		}
		return activeWorkspace ?? archivedWorkspace!;
	}

	/**
	 * 把一个会话移进归档：从活动工作区摘走，写进归档里同 id 的工作区（没有就按会话的目录建
	 * 一条）。会话文件原样不动，所以归档只改变它出现在哪张列表里。
	 *
	 * 不在活动登记里的会话（例如手工放进 store 文件、登记尚未建立）按自己的 `cwd` 新建归档
	 * 工作区，而不是拒绝：归档是列表操作，不该要求这个 id 先被谁登记过。
	 */
	archiveSession(sessionId: string): void {
		const now = new Date().toISOString();
		const active = this.readRegistry(WORKSPACE_FILE);
		const source = findWorkspaceBySession(active.registry, sessionId);
		if (source !== undefined) {
			removeSessionFromWorkspace(source, sessionId, now);
			this.writeRegistry(WORKSPACE_FILE, active);
		}

		const archived = this.readRegistry(ARCHIVE_FILE);
		// 有活动来源就按它的身份在归档里落一条（同 id、同标题）；没有来源的会话按自己的目录新建。
		// `ensureWorkspaceWithId` 自己就回答「已有就返回那条」，所以这里不必先查一次。
		const workspace =
			source === undefined
				? archivedWorkspaceForSession(this.agentRepository, archived.registry, sessionId, now)
				: ensureWorkspaceWithId(archived.registry, source, now);
		addSession(workspace, sessionId, now);
		this.writeRegistry(ARCHIVE_FILE, archived);
	}

	/**
	 * 把一个归档会话移回活动列表：从归档摘走，放回同 id 的工作区（没有就按归档里那条的
	 * 路径 / 标题重建）。归档工作区因此空了就整条退场，归档区不会积累空目录。
	 */
	unarchiveSession(sessionId: string): void {
		const now = new Date().toISOString();
		const archived = this.readRegistry(ARCHIVE_FILE);
		const source = findWorkspaceBySession(archived.registry, sessionId);
		if (source === undefined) return;
		removeSessionFromWorkspace(source, sessionId, now);
		if (source.sessionIds.length === 0) dropWorkspace(archived.registry, source.id);
		this.writeRegistry(ARCHIVE_FILE, archived);

		const active = this.readRegistry(WORKSPACE_FILE);
		const workspace =
			active.registry.workspaces[source.id] ??
			findWorkspaceByPath(active.registry, source.path) ??
			ensureWorkspaceWithId(active.registry, source, now);
		addSession(workspace, sessionId, now);
		this.writeRegistry(WORKSPACE_FILE, active);
	}

	// ------------------------------------------------------------------ 对账与读写

	/**
	 * 首次对账：把盘上已有、但两份登记都没提到的会话收养进活动列表；把登记里已经不在盘上的 id
	 * 摘掉；同一个 id 同时出现在两份登记里时以活动那份为准。
	 *
	 * 这既是升级迁移（`workspace.json` 不存在时），也是文件被人手工动过之后的修复。一次进程只
	 * 做一趟：之后写入路径自己维护成员，读路径不必为每张列表扫全 store。
	 *
	 * 并发调用共享同一趟（{@link reconciliation}）：读两份登记是并发发出的，第二个读者必须等
	 * 第一个把两份文件都写完；一趟失败就清掉那一趟，下一次读取重试。
	 */
	private reconcile(): Promise<void> {
		this.reconciliation ??= this.runReconcile().catch((error: unknown) => {
			this.reconciliation = undefined;
			throw error;
		});
		return this.reconciliation;
	}

	/** 对账的实际一遍；扫盘失败不算数（下一次读取重试），写回失败照常上抛。 */
	private async runReconcile(): Promise<void> {
		let pairs: { id: string; record: { cwd: string } }[];
		try {
			pairs = await this.agentRepository.getSessionPairList();
		} catch {
			this.reconciliation = undefined;
			return;
		}
		const diskIds = new Set(pairs.map((pair) => pair.id));
		const now = new Date().toISOString();

		const active = this.readRegistry(WORKSPACE_FILE);
		const archived = this.readRegistry(ARCHIVE_FILE);
		let activeDirty = active.dirty || !active.existed;
		let archivedDirty = archived.dirty;

		for (const workspace of registryWorkspaces(active.registry)) {
			if (pruneSessions(workspace, diskIds, now)) activeDirty = true;
		}
		for (const workspace of registryWorkspaces(archived.registry)) {
			if (pruneSessions(workspace, diskIds, now)) archivedDirty = true;
		}

		// 一个 id 只能属于一份登记：活动优先。摘掉这一步也可能把一条归档工作区掏空，所以「空就退场」
		// 必须排在它*之后*——排在前面的话，被这一步掏空的那条要活到下次启动才走。
		const activeIds = new Set(sessionIdsOf(active.registry));
		for (const workspace of registryWorkspaces(archived.registry)) {
			const kept = workspace.sessionIds.filter((sessionId) => !activeIds.has(sessionId));
			if (kept.length === workspace.sessionIds.length) continue;
			workspace.sessionIds = kept;
			workspace.updatedAt = now;
			archivedDirty = true;
		}
		for (const workspace of registryWorkspaces(archived.registry)) {
			if (workspace.sessionIds.length === 0 && dropWorkspace(archived.registry, workspace.id)) archivedDirty = true;
		}

		const known = new Set([...activeIds, ...sessionIdsOf(archived.registry)]);
		for (const pair of pairs) {
			if (known.has(pair.id)) continue;
			// 空 `cwd` 的会话没有诚实的落点：把它塞进服务器目录只会在用户的列表里多一条假工作区，
			// 所以它留在两份登记之外（ADR-0114 的已知边界）。
			const cwd = typeof pair.record.cwd === "string" ? pair.record.cwd.trim() : "";
			if (cwd.length === 0) continue;
			const workspace = ensureWorkspaceForPath(active.registry, resolvePath(cwd), now);
			addSession(workspace, pair.id, now);
			known.add(pair.id);
			activeDirty = true;
		}

		if (activeDirty) this.writeRegistry(WORKSPACE_FILE, active);
		if (archivedDirty) this.writeRegistry(ARCHIVE_FILE, archived);
	}

	/**
	 * 读一份登记并把盘上的形状规范化：缺数组、缺字段、重复 id、索引与内容不一致都在这里修补，
	 * 并记下「要不要写回」。未知的顶层键与每条工作区里的未知键原样保留——与设置文件同一条纪律。
	 */
	private readRegistry(file: string): ReadRegistry {
		const raw = this.agentRepository.read(file);
		if (raw === undefined) {
			return { registry: emptyRegistry(), raw: {}, existed: false, dirty: false };
		}

		const now = new Date().toISOString();
		const rawWorkspaces = isRecord(raw.workspaces) ? raw.workspaces : {};
		const workspaces: Record<string, Workspace> = {};
		let dirty = !isRecord(raw.workspaces);

		for (const [id, entry] of Object.entries(rawWorkspaces)) {
			if (!isRecord(entry) || typeof entry.path !== "string" || entry.path.trim().length === 0) {
				dirty = true;
				continue;
			}
			const path = resolvePath(entry.path);
			const rawSessionIds = entry.sessionIds;
			const sessionIds = Array.isArray(rawSessionIds)
				? [...new Set(rawSessionIds.filter((value): value is string => typeof value === "string" && value.length > 0))]
				: [];
			if (!Array.isArray(rawSessionIds) || sessionIds.length !== rawSessionIds.length) dirty = true;

			const title =
				typeof entry.title === "string" && entry.title.trim().length > 0 ? entry.title : basename(path) || path;
			const createdAt = typeof entry.createdAt === "string" ? entry.createdAt : now;
			const updatedAt = typeof entry.updatedAt === "string" ? entry.updatedAt : now;
			if (title !== entry.title || createdAt !== entry.createdAt || updatedAt !== entry.updatedAt) dirty = true;

			workspaces[id] = {
				...entry,
				id,
				path,
				title,
				sessionIds,
				createdAt,
				updatedAt,
			};
		}

		const requested = Array.isArray(raw.workspaceIds)
			? raw.workspaceIds.filter((value): value is string => typeof value === "string" && value.length > 0)
			: [];
		const workspaceIds: string[] = [];
		for (const id of requested) {
			if (workspaces[id] !== undefined && !workspaceIds.includes(id)) workspaceIds.push(id);
		}
		for (const id of Object.keys(workspaces)) {
			if (!workspaceIds.includes(id)) {
				workspaceIds.push(id);
				dirty = true;
			}
		}
		if (workspaceIds.length !== requested.length) dirty = true;

		return {
			registry: { workspaceIds, workspaces },
			raw,
			existed: true,
			dirty,
		};
	}

	/** 写回一份登记：顶层未知键保留，索引与内容以参数里的规范化结果为准。 */
	private writeRegistry(file: string, read: ReadRegistry): void {
		this.agentRepository.write(file, {
			...read.raw,
			workspaceIds: read.registry.workspaceIds,
			workspaces: read.registry.workspaces,
		});
	}
}

interface ReadRegistry {
	registry: WorkspaceRegistry;
	/** 文件原本的顶层对象，写回时用它保住未知键。 */
	raw: Record<string, unknown>;
	existed: boolean;
	/** 规范化过程中修补过形状——即使成员没变也值得写回。 */
	dirty: boolean;
}

function emptyRegistry(): WorkspaceRegistry {
	return { workspaceIds: [], workspaces: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 两个路径是不是同一个目录；Windows 的盘符与文件名大小写不敏感。 */
function samePath(left: string, right: string): boolean {
	return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function registryWorkspaces(registry: WorkspaceRegistry): Workspace[] {
	return registry.workspaceIds.map((id) => registry.workspaces[id]).filter((workspace): workspace is Workspace => workspace !== undefined);
}

function sessionIdsOf(registry: WorkspaceRegistry): string[] {
	return registryWorkspaces(registry).flatMap((workspace) => workspace.sessionIds);
}

function findWorkspaceByPath(registry: WorkspaceRegistry, path: string): Workspace | undefined {
	return registryWorkspaces(registry).find((workspace) => samePath(workspace.path, path));
}

function findWorkspaceBySession(registry: WorkspaceRegistry, sessionId: string): Workspace | undefined {
	return registryWorkspaces(registry).find((workspace) => workspace.sessionIds.includes(sessionId));
}

function createWorkspace(path: string, now: string): Workspace {
	return {
		id: uuidv7(),
		path,
		title: basename(path) || path,
		sessionIds: [],
		createdAt: now,
		updatedAt: now,
	};
}

function ensureWorkspaceForPath(registry: WorkspaceRegistry, path: string, now: string): Workspace {
	const existing = findWorkspaceByPath(registry, path);
	if (existing !== undefined) return existing;
	const workspace = createWorkspace(path, now);
	registry.workspaceIds.push(workspace.id);
	registry.workspaces[workspace.id] = workspace;
	return workspace;
}

/** 以给定工作区的 id / 路径 / 标题在另一份登记里落一条，保住归档前后的身份。 */
function ensureWorkspaceWithId(registry: WorkspaceRegistry, source: Workspace, now: string): Workspace {
	const existing = registry.workspaces[source.id];
	if (existing !== undefined) return existing;
	const workspace: Workspace = {
		id: source.id,
		path: source.path,
		title: source.title,
		sessionIds: [],
		createdAt: source.createdAt,
		updatedAt: now,
	};
	registry.workspaceIds.push(workspace.id);
	registry.workspaces[workspace.id] = workspace;
	return workspace;
}

/** 归档时没有活动登记可依的会话：按它自己的快照目录建一条归档工作区。 */
function archivedWorkspaceForSession(
	agentRepository: AgentRepository,
	registry: WorkspaceRegistry,
	sessionId: string,
	now: string,
): Workspace {
	const record = agentRepository.readSnapshot(sessionId);
	const cwd = typeof record.cwd === "string" && record.cwd.trim().length > 0 ? resolvePath(record.cwd) : "";
	const path = cwd.length > 0 ? cwd : resolvePath(".");
	return ensureWorkspaceForPath(registry, path, now);
}

function addSession(workspace: Workspace, sessionId: string, now: string): void {
	if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.push(sessionId);
	workspace.updatedAt = now;
}

/** 从这一条工作区摘掉 id；摘掉过就推进 `updatedAt`，返回是否有变化。 */
function removeSessionFromWorkspace(workspace: Workspace, sessionId: string, now: string): boolean {
	const kept = workspace.sessionIds.filter((id) => id !== sessionId);
	if (kept.length === workspace.sessionIds.length) return false;
	workspace.sessionIds = kept;
	workspace.updatedAt = now;
	return true;
}

function removeSessionEverywhere(registry: WorkspaceRegistry, sessionId: string, now: string): boolean {
	let changed = false;
	for (const workspace of registryWorkspaces(registry)) {
		if (removeSessionFromWorkspace(workspace, sessionId, now)) changed = true;
	}
	return changed;
}

function pruneSessions(workspace: Workspace, diskIds: ReadonlySet<string>, now: string): boolean {
	const kept = workspace.sessionIds.filter((sessionId) => diskIds.has(sessionId));
	if (kept.length === workspace.sessionIds.length) return false;
	workspace.sessionIds = kept;
	workspace.updatedAt = now;
	return true;
}

/** 从索引与内容里同时删掉一条工作区；返回是否删掉过。 */
function dropWorkspace(registry: WorkspaceRegistry, workspaceId: string): boolean {
	if (registry.workspaces[workspaceId] === undefined && !registry.workspaceIds.includes(workspaceId)) return false;
	delete registry.workspaces[workspaceId];
	registry.workspaceIds = registry.workspaceIds.filter((id) => id !== workspaceId);
	return true;
}
