// 账本的树导航：（2026-12-01 自 infra 的 agent-repository.ts 请回 domain，ADR-0106）分支图、
// 子树 tip 与原始历史分页。树是账本的形状，导航是它的机械——两者与行一起回到 domain。
import {
	BRANCH_LABEL_MAX,
	type BranchGraph,
	type BranchList,
	type BranchNode,
	type Message,
	type SessionEntry,
	type SessionHistory,
} from "../types.ts";
import { chainOf, indexSessionEntries, isMessageEntry, type SessionEntryIndex } from "./ledger.ts";
import { textOf } from "./title.ts";

/** 一个孩子的总和：`entryId` 之下的子树在哪里结束、是否可达消息。按行记忆化。 */
interface SubtreeDescription {
	/** 行下方最新的 tip，没有后续时就是行本身。 */
	tip: string;
	/** 可达一条消息行时为 true，这是孩子算作真实延续的条件。 */
	message: boolean;
}

/** 每行的孩子，按文件顺序，一遍扫完日志建好。 */
export function childrenIndexOf(entries: readonly SessionEntry[]): Map<string, SessionEntry[]> {
	const index = new Map<string, SessionEntry[]>();
	for (const entry of entries) {
		if (entry.parentId === null) continue;
		const siblings = index.get(entry.parentId);
		if (siblings === undefined) index.set(entry.parentId, [entry]);
		else siblings.push(entry);
	}
	return index;
}

function subtreeDescription(
	byId: Map<string, SessionEntry>,
	entryId: string,
	children: Map<string, SessionEntry[]>,
	memo: Map<string, SubtreeDescription>,
): SubtreeDescription {
	const cached = memo.get(entryId);
	if (cached !== undefined) return cached;
	// 下降前先放入种子：这是被手改成环的文件绕回来时找到的东西，于是遍历在此结束而不是空转。
	memo.set(entryId, { tip: entryId, message: false });

	const entry = byId.get(entryId);
	const descents = (children.get(entryId) ?? []).map((child) =>
		subtreeDescription(byId, child.id, children, memo),
	);
	const described: SubtreeDescription = {
		// 最新的孩子是最后写入的，而文件按写入顺序排列。
		tip: descents.length === 0 ? entryId : descents[descents.length - 1]!.tip,
		message: (entry !== undefined && isMessageEntry(entry)) || descents.some((descent) => descent.message),
	};
	memo.set(entryId, described);
	return described;
}

/** `entryId` 所根的子树的最深 tip：那条工作线会从哪里恢复。 */
export function subtreeTipOf(entries: readonly SessionEntry[], entryId: string): string {
	const index = indexSessionEntries(entries);
	return subtreeTipIn(index, entryId);
}

/**
 * 同一问法，索引已建好时用这一个（`SessionManager` 的移动叶子与 `descend` 共用一次读）。
 *
 * tip 是「这行之下文件里最后写下的那一行」，**状态行也算**——移叶写下的 leaf 行是所离开那个叶子
 * 的孩子，所以一次 `descend` 可能落在一条 leaf 记录上（多一跳，投影不变），这自洽且被 smoke 钉着。
 * 于是「tip = 工作线的尽头」这句话要按行读，不是按消息读：`branchGraphOf` 的节点另用
 * `SubtreeDescription.message` 过滤非消息孩子，那是分支图的需要，不是 tip 的定义。
 */
export function subtreeTipIn(sessionEntryIndex: SessionEntryIndex, entryId: string): string {
	return subtreeDescription(sessionEntryIndex.byId, entryId, childrenIndexOf(sessionEntryIndex.entries), new Map()).tip;
}

/** 一行简短文字，说明一条消息说了什么，供分支切换器的标签。 */
export function previewOfMessage(message: Message): string {
	const text = textOf(message.content).replace(/\s+/g, " ").trim();
	if (text.length === 0) return "";
	return text.length > BRANCH_LABEL_MAX ? `${text.slice(0, BRANCH_LABEL_MAX - 3)}...` : text;
}

/**
 * 日志的分支图：主 list 是活跃链上的 user 消息，`branches` 是离开它的每条路。
 *
 * 图只由 user 消息组成——assistant 回合与状态行被折叠进边里，所以挂载点总是「这条备选从哪个问题
 * 岔出来」。一个孩子只有当消息经它可达时才算延续：状态行——tool result 清空、压缩、leaf 记录——
 * 被穿越下去，回退、收缩视图、再问一次是一个延续，不是两个。
 *
 * 遍历覆盖**每一条**行而不只是当前链的，这让树成为对话的属性而不是叶子当前位置的属性：回退到
 * 第一个问题，更下面的 fork 仍然可以画出来。主 list 由 leafId 决定——挪动 leaf 不改变图的形状，
 * 只改变哪条路平铺成横线。
 *
 * 每条分支按前缀路切分：从挂载点分出去的链外孩子开始，沿唯一的延续走下去，到第一个再分叉的行
 * 为止——它的孩子们各自另起一条路，挂回本路的最后一个节点。于是每个节点在全图恰好出现一次，
 * `branches` 里祖先的路先到，任何一条分支的挂载点在它之前就已发出。子树里一条 user 消息都没有
 * 的路（实践中几乎不会发生）没有节点可挂，被丢弃而不是挂错地方。
 *
 * 每个节点还带 `tail` 落点：它的路上到下一条 user 消息之前的最后一行（中间的状态行也算）。
 * 选中节点时叶子落到这里，下一条消息便接在本回合之后；节点是岔口或下面再没有行时缺席，
 * 叶子落在节点自己身上。
 */
export function branchGraphOf(entries: readonly SessionEntry[], leafId: string | null): BranchGraph {
	const index = indexSessionEntries(entries);
	const byId = index.byId;
	const chain = chainOf(index, leafId);
	const onChain = new Set(chain.map((entry) => entry.id));
	const children = childrenIndexOf(entries);
	const memo = new Map<string, SubtreeDescription>();

	/** 这行之下的孩子里可达消息的那些：唯一的延续直接走下去，多于一个即分叉。 */
	const reachingChildren = (entry: SessionEntry): SessionEntry[] =>
		(children.get(entry.id) ?? []).filter(
			(child) => subtreeDescription(byId, child.id, children, memo).message,
		);

	const branchNodeList: BranchNode[] = [];
	const branchListList: BranchList[] = [];

	// 主 list：活跃链上的 user 消息，按链序平铺。沿途记住最后一个节点——链上分叉的备选挂它，
	// 而它必然已发出：主 list 先于任何引用它的分支完成。每个节点的 tail 是链上它到下一条
	// user 消息之间的最后一行（叶子在它后面时就是叶子自己）——选中它，叶子落到那一行。
	let lastUser: string | undefined;
	let lastUserAt = -1;
	let lastUserNode: BranchNode | undefined;
	for (let i = 0; i < chain.length; i += 1) {
		const entry = chain[i]!;
		if (isMessageEntry(entry) && entry.message.role === "user") {
			const branchNode: BranchNode = { entryId: entry.id, preview: previewOfMessage(entry.message) };
			// 结算上一个节点的落点：紧邻（中间没有行）时缺席，叶子落在问题自己身上。
			if (lastUserNode !== undefined && i - 1 > lastUserAt) lastUserNode.tail = chain[i - 1]!.id;
			branchNodeList.push(branchNode);
			lastUser = entry.id;
			lastUserAt = i;
			lastUserNode = branchNode;
		}
		// 链上的分叉：被走的孩子就是主 list 自己的延续，其余的各起一条路。挂载点在第一个问题
		// 之前（对话以 assistant 开场的分叉）没有节点可挂，同样被丢弃。
		const kids = reachingChildren(entry);
		if (kids.length > 1 && lastUser !== undefined) {
			for (const kid of kids) {
				if (!onChain.has(kid.id)) emitPath(kid, lastUser);
			}
		}
	}
	// 主链最后一节点的落点：链在它后面还有行（叶子坐在回答上）就是那行。
	if (lastUserNode !== undefined && chain.length - 1 > lastUserAt) {
		lastUserNode.tail = chain[chain.length - 1]!.id;
	}
	return { main: branchNodeList, branches: branchListList };

	/** 沿一条链外的路收集 user 节点：唯一的延续走下去，分叉处把孩子们另起成路。 */
	function emitPath(entry: SessionEntry, attachTo: string): void {
		const branchNodeList: BranchNode[] = [];
		let attach = attachTo;
		const seen = new Set<string>();
		let current: SessionEntry | undefined = entry;
		let lastVisited: SessionEntry | undefined;
		while (current !== undefined && !seen.has(current.id)) {
			seen.add(current.id);
			if (isMessageEntry(current) && current.message.role === "user") {
				const branchNode: BranchNode = { entryId: current.id, preview: previewOfMessage(current.message) };
				// 上一个节点的落点：走到本节点之前的那一行——紧邻则缺席。
				const previous = branchNodeList.at(-1);
				if (previous !== undefined && lastVisited !== undefined && lastVisited.id !== previous.entryId) {
					previous.tail = lastVisited.id;
				}
				branchNodeList.push(branchNode);
				attach = current.id;
			}
			lastVisited = current;
			const kids = reachingChildren(current);
			if (kids.length > 1) {
				// 分叉：本路到 current 为止，先交自己，再让孩子们各起一条路挂在本路的最后一个
				// 节点上——祖先的路先到，子分支的挂载点于是总已存在。最后一个节点的 tail 缺席：
				// 往下不止一条路，没有唯一的落点，选中它就是从这个节点另起一条路。
				if (branchNodeList.length > 0) branchListList.push({ attachTo, nodes: branchNodeList });
				for (const kid of kids) emitPath(kid, attach);
				return;
			}
			current = kids.length === 1 ? byId.get(kids[0]!.id) : undefined;
		}
		// 路到头了（没有分叉）：最后一个节点的落点是这条路停下的地方——子树 tip，含终端的
		// 状态行；tip 就是它自己（下面什么都没有）时缺席。
		const last = branchNodeList.at(-1);
		if (last !== undefined) {
			const tip = subtreeTipIn(index, last.entryId);
			if (tip !== last.entryId) last.tail = tip;
		}
		if (branchNodeList.length > 0) branchListList.push({ attachTo, nodes: branchNodeList });
	}
}

/**
 * 历史分页的一页：`before` 行的祖先链上、**严格在它之前**的行，按链序旧→新取最靠近 `before` 的
 * `limit` 行（{@link SessionHistory}）。
 *
 * 这是**原始链**读法，与 `sessionViewOf` 的投影不同：压缩切口、清空的 tool result、截短的参数都
 * 不施加——每行按文件里写下的原样交付，切口之前的历史也照常到达。翻页的游标就是 `before`
 * （上一页首行的 id），它自己落在哪条链上，页就沿哪条链走——分支由游标携带，不需要单独指名。
 * 分页单位是**行**（ADR-0113）：页里的状态行不贡献消息、只占名额，客户端把它们折成原始历史时
 * 自然跳过。system prompt 是账本第一行、不是一条对话（ADR-0108），所以不进历史页——往前翻停在
 * 第一条真正的行。
 *
 * `hasMore` 说明朝链根方向还有没有更多行。`before` 未指名任何行以 `Entry <id> not found` 拒绝。
 */
export function sessionHistoryPageOf(
	entries: readonly SessionEntry[],
	options: { before: string; limit: number },
): SessionHistory {
	const index = indexSessionEntries(entries);
	if (!index.byId.has(options.before)) {
		throw new Error(`Entry ${options.before} not found`);
	}
	const chain = chainOf(index, options.before);
	// 链的最后一行是 before 自己；页取它之前的行里最靠近 before 的 limit 行。
	const entryList = chain.slice(0, -1).filter((entry) => !(isMessageEntry(entry) && entry.message.role === "system"));
	const start = Math.max(0, entryList.length - options.limit);
	return {
		entries: entryList.slice(start),
		hasMore: start > 0,
	};
}
