import type { SessionGroup, SessionRow, Workspace } from "@my-agent/domain";

/**
 * 工作区登记 → 侧栏的分组。
 *
 * 这是本窗口唯一一份「组」的构造。组不再由行按 `cwd` 就地归并（ADR-0114 的两步读取：先读
 * `workspace.json`，再按 id 要行，行按 id 填进它所属的组）。差别是可见的：空工作区留在列表里
 * ——它有 id、有标题、正等着第一条会话——组的标题与身份也跟着工作区走，而不是跟着一批行走。
 *
 * 顺序是活动顺序：组按名下最新的行排，一行都没有的工作区按自己的 `updatedAt` 排，于是刚添加的
 * 目录出现在它该在的位置，而不是永远沉在底部。`workspaceIds` 的作者顺序只在活动相同时当兜底
 * ——排序稳定，同一个登记每次画出同一个列表。
 *
 * 行缺席（登记比文件旧一拍、或行还没要回来）只表示这一格空着，不是这个会话不存在：组仍然列出
 * 工作区，下一次刷新把行补上。
 */
export function groupsOfWorkspaces(
	workspaces: readonly Workspace[],
	sessionRowOf: (sessionId: string) => SessionRow | undefined,
): SessionGroup[] {
	return workspaces
		.map((workspace) => ({ workspace, group: groupOf(workspace, sessionRowOf) }))
		.sort((left, right) => activityOf(right) - activityOf(left))
		.map((entry) => entry.group);
}

/** 一条工作区记录的分组形状：标题、身份、时间都随记录走，行按 `sessionIds` 的顺序填。 */
function groupOf(workspace: Workspace, sessionRowOf: (sessionId: string) => SessionRow | undefined): SessionGroup {
	return {
		cwd: workspace.path,
		workspaceId: workspace.id,
		title: workspace.title,
		createdAt: workspace.createdAt,
		updatedAt: workspace.updatedAt,
		sessions: workspace.sessionIds
			.map((sessionId) => sessionRowOf(sessionId))
			.filter((sessionRow): sessionRow is SessionRow => sessionRow !== undefined),
	};
}

/**
 * 一个组用于排序的活动时刻。
 *
 * 有行就问行——`modifyTime` 是会话自己的最后活动，改名与归档都不该把一组旧对话顶到最前。没有行
 * 时退回工作区的 `updatedAt`：一条刚添加、还没有任何会话的工作区仍然是一次用户动作，理应被看见。
 */
function activityOf(entry: { workspace: Workspace; group: SessionGroup }): number {
	let latest = 0;
	for (const sessionRow of entry.group.sessions) {
		if (sessionRow.modifyTime !== undefined && sessionRow.modifyTime > latest) latest = sessionRow.modifyTime;
	}
	if (latest > 0) return latest;
	const updated = Date.parse(entry.workspace.updatedAt);
	return Number.isFinite(updated) ? updated : 0;
}
