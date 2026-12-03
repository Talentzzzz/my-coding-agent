import {
	addUsage,
	EMPTY_USAGE,
	isBusyPhase,
	nestedInstructionOf,
	rawMessagesOf,
	sessionViewOf,
	type AgentSessionEvent,
	type BranchGraph,
	type BranchNode,
	compactionSummaryOf,
	type FileDiff,
	type Message,
	type MessageDelta,
	type PendingApproval,
	type ServerMessage,
	type SessionHistory,
	type SessionSnapshot,
} from "@my-agent/domain";
import type {
	AppearanceSettings,
	Item,
	MessageThinking,
	MessageUsage,
	PendingEntry,
	ToolCard,
	ViewState,
} from "./types.ts";

/**
 * 分支图随 transcript 生长。
 *
 * 图不再随基线到达（ADR-0113）：只有打开过分支页的窗口才持有一份（`loadBranchGraph` 按需拉取），
 * 而它仍然会生长——追加到主链末端的 user 消息把 `main` 延长一节，而那次追加不携带图。每条消息
 * 结束时把 transcript 里还没有落图的 user 消息接在 `main` 后面，让页面与头部条目保持最新 ——
 * 分叉的追加不会走到这里：它先发 `branch_changed`，窗口以一份新基线作答，图随之清空、等下一次
 * 打开分支页再取。
 *
 * 图不在场（还没打开过分支页）时返回 undefined，调用方原样等待。
 */
export function growBranchGraph(graph: BranchGraph | undefined, items: Item[]): BranchGraph | undefined {
	if (graph === undefined) return undefined;
	const known = new Set<string>();
	for (const node of graph.main) known.add(node.entryId);
	for (const list of graph.branches) {
		for (const node of list.nodes) known.add(node.entryId);
	}
	const branchNodeList: BranchNode[] = [];
	for (const item of items) {
		if (item.kind !== "message" || item.role !== "user") continue;
		const entryId = item.forkEntryId;
		if (entryId === undefined || entryId === null || known.has(entryId)) continue;
		known.add(entryId);
		branchNodeList.push({ entryId, preview: firstLine(item.text) });
	}
	if (branchNodeList.length === 0) return graph;
	return { main: [...graph.main, ...branchNodeList], branches: graph.branches };
}

/**
 * 把工具卡片对齐到新的待审批名单。
 *
 * 名单每次整份到达，所以这里只做两件对账：新出现的建卡并标等待；从名单里消失的只摘等待标志——
 * 定案了，但定成了什么由随后那次关闭自己的执行事件说（grant 是恢复运行重发的执行，deny 是
 * 合成结果）。没有变化时返回原数组，让渲染层的同一性判断照常省掉一次重绘。
 */
function syncApprovals(items: Item[], previous: readonly PendingApproval[], next: readonly PendingApproval[]): Item[] {
	const before = new Set(previous.map((approval) => approval.toolCallId));
	const current = new Set(next.map((approval) => approval.toolCallId));
	let itemList = items;
	for (const approval of next) {
		if (before.has(approval.toolCallId)) continue;
		itemList = upsertTool(itemList, approval.toolCallId, {
			toolCallId: approval.toolCallId,
			toolName: approval.toolName,
			args: approval.args,
			output: "",
			isError: false,
			running: false,
			waiting: true,
		});
	}
	let touched = false;
	const patched = itemList.map((item) => {
		if (item.kind !== "tools") return item;
		let itemChanged = false;
		const cards = item.cards.map((card) => {
			if (!card.waiting || current.has(card.toolCallId)) return card;
			itemChanged = true;
			return { ...card, waiting: false };
		});
		if (!itemChanged) return item;
		touched = true;
		return { ...item, cards };
	});
	return touched ? patched : itemList;
}

/** 消息的第一行，一张卡片只有这么多空间。 */
function firstLine(text: string): string {
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.length > 0) return trimmed.replace(/^#{1,6}\s+/, "");
	}
	return "";
}

export function initialState(): ViewState {
	return {
		reachable: false,
		items: [],
		pendingEntries: [],
		messages: [],
		streaming: false,
		usage: { ...EMPTY_USAGE },
		approvals: [],
		queued: [],
		models: [],
	};
}

/**
 * 应用本窗口的外观设置。
 *
 * 每次外观变更都调用，而不只在启动时，因为面板在实时编辑这些值：字号是字阶的基 —— 滑块的值直接
 * 落在 `--dsw-fs-base` 上，每个层级从它推导（tokens.css），所以整个窗口随之缩放，无需逐层布线。
 * 主题是一个属性，两者都不需要重载才生效，任何一个需要重载，面板就会让人觉得坏了。
 *
 * 侧栏的宽度走同一条路，只有一处不对称：存储的是*偏好*，读取时已经按拖动范围截断，所以落到
 * 这里的总是可绘制的。设置从未携带过宽度时是移除变量，而不是制造一个默认值 —— 样式表自己的值
 * 就是默认，"从未拖过"必须与"拖到了默认值"保持可区分。
 */
export function applyAppearance(appearanceSettings: AppearanceSettings): void {
	const root = document.documentElement;
	const theme = appearanceSettings.theme;
	root.dataset.theme =
		theme === "system" ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : theme;
	root.style.setProperty("--dsw-fs-base", `${appearanceSettings.fontSize}px`);
	const sidebarWidth = appearanceSettings.sidebarWidth;
	if (sidebarWidth === undefined) root.style.removeProperty("--dsw-sidebar-width");
	else root.style.setProperty("--dsw-sidebar-width", `${sidebarWidth}px`);
}

/**
 * 把一条协议消息折叠进视图状态。
 *
 * item 以消息时间戳为键，agent 为每条消息赋一次并在每个 `message_update` 里重复，所以流式更新
 * 落在它们所属的 item 上。
 */
export function reduce(viewState: ViewState, serverMessage: ServerMessage): ViewState {
	switch (serverMessage.type) {
		case "baseline": {
			// 快照以**行**交付（ADR-0113）：窗口把这一页折成消息一次，此后只按 `message_end`
			// 追加。system prompt 与懒加载的项目指示是账本里的行、不是对话里的一句（ADR-0108、
			// ADR-0101），所以两只手都在这份投影里滤掉。
			const messages = projectedMessagesOf(serverMessage.session);
			return {
				...viewState,
				snapshot: serverMessage.session,
				items: itemsFromSnapshot(serverMessage.session, messages),
				messages,
				// 分支图不随快照到来：它要整份日志，只在分支页打开时单独拉（`loadBranchGraph`）。
				branchGraph: undefined,
				// 打开的 baseline 按链尾截页：历史分页的游标随同一帧走。全量交付（REST 读取、
				// fork/branch 应答不经这里）没有这个字段——历史就在 items 里，无可再翻。
				history: serverMessage.session.history,
				historyLoading: undefined,
				// 快照携带它所显示的一切的 id，所以没有东西留在外面。
				pendingEntries: [],
				streaming: isBusyPhase(serverMessage.session.phase),
				usage: serverMessage.session.usage,
				approvals: serverMessage.session.pendingApprovals,
				queued: serverMessage.session.queued,
				// 清除而不是保留，也不从快照重建：倒计时只可能来自调度退避的那个帧，快照知道有一次
				// 重试在进行，却不知道还剩多久。把旧值带过重连，会显示一个这条流从未看过开始的退避
				// 的倒计时。头部行仍然显示"重试中"，依据快照自己的标志。
				retry: undefined,
				// `error` 跨基线存活。它是一次失败操作的记录，唯一应该抹掉它的是下一次操作成功 ——
				// 一次成功的重连不是用户的操作之一。在这里清除它，意味着一个在通道断开期间失败的
				// 会话，在通道恢复的那一刻悄悄原谅了自己，这恰恰是这个通知要让它可见的失败。
				error: viewState.error,
			};
		}
		case "entry": {
			const drained = drainEntries(viewState.items, [{ entryId: serverMessage.entryId, messageTimestamp: serverMessage.messageTimestamp }]);
			return {
				...viewState,
				items: drained.items,
				pendingEntries: [...viewState.pendingEntries, ...drained.pending].slice(-PENDING_ENTRIES),
			};
		}
		case "status": {
			// 审批名单是状态，不是事件：这一帧整份到达，窗口整份替换。空数组就是"没人在等"。
			const approvals = serverMessage.pendingApprovals;
			return {
				...viewState,
				usage: serverMessage.usage,
				streaming: isBusyPhase(serverMessage.phase),
				queued: serverMessage.queued,
				approvals,
				items: syncApprovals(viewState.items, viewState.approvals, approvals),
				snapshot: viewState.snapshot
					? {
							...viewState.snapshot,
							phase: serverMessage.phase,
							queued: serverMessage.queued,
							retryAttempt: serverMessage.retryAttempt,
							pendingApprovals: approvals,
						}
					: undefined,
			};
		}
		case "error":
			return { ...viewState, error: serverMessage.message };
		case "event":
			return applySessionEvent(viewState, serverMessage.event);
		default:
			return viewState;
	}
}

/**
 * 折叠一条逻辑流的结束。
 *
 * 不是 {@link reduce} 的分支，因为它不是 `ServerMessage`：`end` 是关闭流的帧，所以它位于消息之旁
 * 而非其中，给它自己的 `type` 会把一个流控制事实塞进载荷词汇表。
 *
 * 两样东西变化，一样刻意不变。
 *
 * `approvals` 被清空。基线播种它，`status` 帧整份替换它，而 `end` 之后这条流不会再有基线来重新播种
 * —— 留下的横幅是一张它的答案永远无法经这条流上报回去的卡片。在 end-restart 语义下
 * （ADR-0005 §5）等待中的答案住在台账而不是这个状态里，所以清空没有丢掉任何真实的东西：每条
 * 终结被观看流的路径都已经送达了它最后的状态帧（被收割的会话在关闭前拒绝；被删除的会话不可能还
 * 持有审批），而回来的页面会重新订阅并从它的基线读出仍未回答的问题。这是唯一清空列表的地方，
 * 它在这里而不是基线分支，因为基线分支对仍然打开的流已经是正确的答案。
 *
 * `streaming` 停止，因为一次运行不可能活得比上报它的流更久。旧代码在自己的流结束 handler 里
 * 设置它，重写时会丢掉；把它折叠在这里，状态就有一个知道 end 意味着什么的地方。
 *
 * `items` 保留。会话记录属于会话，不属于承载它的流 —— 清空它会因为连接消失而丢掉窗口画过的
 * 一切。
 *
 * 「继续」的可见性不在这里：它由窗口每次绘制时从 `messages` 现算（`resumableOf`，ADR-0113）。
 */
export function reduceEnd(viewState: ViewState): ViewState {
	return { ...viewState, approvals: [], streaming: false };
}

/**
 * 折叠一条会话事件。
 *
 * union 是扁平的，所以循环的事件保持它们一直以来的处理，会话自己的成员是并列的分支。
 * `entry_appended` 被刻意吞掉：transcript 从消息构建，浏览器还无法渲染的存储条目绝不能作为一条
 * 消息出现。
 */
function applySessionEvent(viewState: ViewState, agentSessionEvent: AgentSessionEvent): ViewState {
	switch (agentSessionEvent.type) {
		case "agent_start":
			return { ...viewState, streaming: true, error: undefined };
		case "agent_end":
			return { ...viewState, streaming: false };
		case "message_start":
		case "message_end": {
			const items = upsertMessage(viewState.items, agentSessionEvent.message, agentSessionEvent.type === "message_end");
			// 用户条目在循环回显它之前先被指名，所以它的 id 在这里等待 item。
			const drained = drainEntries(items, viewState.pendingEntries);
			const next: ViewState = { ...viewState, items: drained.items, pendingEntries: drained.pending };
			if (agentSessionEvent.type === "message_end") {
				// 窗口不重建链（ADR-0113）：投影只在 baseline 做一次，此后每条落定的消息追加在
				// `messages` 尾部——「继续」横幅就从这一份尾巴现算。system 行不进对话，与 baseline
				// 的过滤同一个口径。
				const message = agentSessionEvent.message;
				if (message.role !== "system") next.messages = [...next.messages, message];
				// 分支图随 transcript 生长：一条结束的 user 消息延长主链，而普通追加不携带基线。
				// 图只在分支页打开过之后才在场（ADR-0113）；分叉的追加在它的 `branch_changed` 基线里
				// 整体更换，画面回来时由按需拉取重新对齐。
				if (next.snapshot !== undefined) next.branchGraph = growBranchGraph(next.branchGraph, drained.items);
			}
			return next;
		}
		case "message_update":
			// 是 delta，不是消息：它指名的 item 按到达的字符增长，这里任何东西都不会重读答案去找
			// 移动了什么。
			return { ...viewState, items: appendDelta(viewState.items, agentSessionEvent.delta) };
		case "tool_execution_start":
			// `waiting: false` 是恢复的运行自己的提示（ADR-0006 §5）：允许重新发出当初被回答的那个
			// 调用，一直在等待的卡片回到执行中。
			return { ...viewState, items: upsertTool(viewState.items, agentSessionEvent.toolCallId, {
				toolCallId: agentSessionEvent.toolCallId,
				toolName: agentSessionEvent.toolName,
				args: agentSessionEvent.args,
				output: "",
				isError: false,
				running: true,
				waiting: false,
			}) };
		case "tool_execution_end":
			// 循环的结束事件指名调用及其结果，但没有发起调用时的参数，所以参数留在开始事件放置它们
			// 的地方：卡片继续指名它运行了什么。
			return { ...viewState, items: upsertTool(viewState.items, agentSessionEvent.toolCallId, {
				toolCallId: agentSessionEvent.toolCallId,
				toolName: agentSessionEvent.toolName,
				output: contentToText(agentSessionEvent.result),
				isError: agentSessionEvent.isError,
				running: false,
				waiting: false,
				diff: fileDiffOf(agentSessionEvent.result),
			}) };
		case "turn_end": {
			const usage = assistantUsage(agentSessionEvent.message);
			return usage ? { ...viewState, usage: addUsage(viewState.usage, usage, viewState.usage.contextWindow) } : viewState;
		}
		case "queue_update":
			return {
				...viewState,
				queued: agentSessionEvent.queued,
				snapshot: viewState.snapshot ? { ...viewState.snapshot, queued: agentSessionEvent.queued } : undefined,
			};
		case "compaction":
			// 摘要是 transcript 对被折叠内容的记录，所以这条注释携带摘要而不是计数：读者能看到
			// agent 还知道什么。
			return {
				...viewState,
				items: appendNote(
					viewState.items,
					`[上下文已压缩：${agentSessionEvent.summarized} 条消息被总结，压缩前约 ${agentSessionEvent.tokensBefore} tokens，当前上下文约 ${agentSessionEvent.contextTokens} tokens。]\n\n${agentSessionEvent.summary}`,
				),
			};
		case "compaction_failed":
			return { ...viewState, items: appendNote(viewState.items, `[压缩失败：${agentSessionEvent.message}]`) };
		case "tool_results_cleared":
			// 被清理的结果在 transcript 里自带通知，所以这一行只需要说清去了多少、价值几何 ——
			// 消息本身已经显示了变化。
			return {
				...viewState,
				items: appendNote(
					viewState.items,
					`[已清理 ${agentSessionEvent.cleared} 条过期工具结果：清理前约 ${agentSessionEvent.tokensBefore} tokens，当前上下文约 ${agentSessionEvent.contextTokens} tokens。]`,
				),
			};
		case "tool_call_args_trimmed":
			// 被缩短的调用在 transcript 里自带 "... [truncated] ..." 标记，所以这一行只需要说清去了
			// 多少、价值几何。
			return {
				...viewState,
				items: appendNote(
					viewState.items,
					`[已缩短 ${agentSessionEvent.trimmed} 次工具调用的记录参数：缩短前约 ${agentSessionEvent.tokensBefore} tokens，当前上下文约 ${agentSessionEvent.contextTokens} tokens。]`,
				),
			};
		case "retry_scheduled":
			return {
				...viewState,
				// 被放弃尝试的部分 item 随它而去：重试会在服务端原位替换那条消息，一个答案两条 item
				// 是折叠绝不能做的事。
				items: appendNote(
					dropStreamingAssistant(viewState.items),
					retryingLine(agentSessionEvent.attempt, agentSessionEvent.maxAttempts, agentSessionEvent.delayMs, agentSessionEvent.errorMessage),
				),
				retry: { attempt: agentSessionEvent.attempt, maxAttempts: agentSessionEvent.maxAttempts, delayMs: agentSessionEvent.delayMs },
				snapshot: viewState.snapshot
					? { ...viewState.snapshot, phase: "retrying", retryAttempt: agentSessionEvent.attempt }
					: undefined,
			};
		case "retry_start":
			// 退避已结束，重试的调用正在进行，所以这一行失去倒计时但保留到循环结束。
			return {
				...viewState,
				retry: { attempt: agentSessionEvent.attempt, maxAttempts: agentSessionEvent.maxAttempts, delayMs: 0 },
			};
		case "retry_end":
			return {
				...viewState,
				retry: undefined,
				snapshot: viewState.snapshot ? { ...viewState.snapshot, phase: "running", retryAttempt: 0 } : undefined,
			};
		case "config_changed": {
			// 配置变更不会随发新的快照，所以头部的副本就地修补。
			if (!viewState.snapshot) return viewState;
			const snapshot = { ...viewState.snapshot };
			if (agentSessionEvent.model !== undefined) snapshot.model = agentSessionEvent.model;
			if (agentSessionEvent.thinkingLevel !== undefined) snapshot.thinkingLevel = agentSessionEvent.thinkingLevel;
			// 模式座位的变更显式携带：`null` 是「回到默认」，键缺席才是「没动」。
			if ("mode" in agentSessionEvent) snapshot.mode = agentSessionEvent.mode ?? undefined;
			return { ...viewState, snapshot };
		}
		case "instruction_loaded":
			// 懒加载的项目指示刚进了上下文（ADR-0101）：它不是消息（快照里没有它），所以这是一行
			// 轻量提示——复用现有 note token，不进消息列表，也不影响快照。
			return { ...viewState, items: appendNote(viewState.items, `已加载 \`${agentSessionEvent.path}\``) };
		case "entry_appended":
			return viewState;
		default:
			return viewState;
	}
}

/**
 * 把往前翻到的一页历史插到 transcript 头部。
 *
 * 页里是**行**（ADR-0113），按原始历史折成消息（`rawMessagesOf`，不施加切口/截短/清空）——与
 * baseline 尾页的投影刻意不同：比尾页更早的那些状态行不在尾页里，所以尾页只画它自己的投影，更早
 * 的历史照文件里写下的原样到达。页内调用与结果的配对因此与整段重放一致——页界恰好切在一条调用与
 * 它的结果之间的情形，结果已在上一页画成孤儿卡片，这一页补上调用，两者各画一半，诚实但不完美。
 * 页是落定的历史，重放创建的运行中卡片按 baseline 的扫尾同一条规则定论。
 *
 * system prompt 与懒加载的项目指示不进对话（ADR-0108、ADR-0101），与 baseline 的过滤同一个口径。
 * 游标随页更新：新页最早一**行**的 id 是下一次往前翻的 `before`；服务端的 `hasMore` 是链根方向
 * 还有没有更多的唯一答案。
 */
export function prependHistoryPage(viewState: ViewState, sessionHistory: SessionHistory): ViewState {
	let pageItemList: Item[] = [];
	const pageMessages = rawMessagesOf(sessionHistory.entries).filter(
		(message) => message.role !== "system" && !nestedInstructionOf(message),
	);
	for (const message of pageMessages) {
		pageItemList = replayMessage(pageItemList, message);
	}
	if (!viewState.streaming) pageItemList = settleCards(pageItemList);
	return {
		...viewState,
		items: [...pageItemList, ...viewState.items],
		history: {
			hasMore: sessionHistory.hasMore,
			oldestEntryId: sessionHistory.entries[0]?.id ?? null,
		},
		historyLoading: undefined,
	};
}

/** 追加一条 transcript 注释 —— 会话做的一件事，渲染在消息所在的位置。 */
function appendNote(items: Item[], text: string): Item[] {
	const ordinal = items.filter((item) => item.kind === "message" && item.role === "system").length;
	return [...items, { kind: "message", id: `note:${ordinal}`, role: "system", text, notice: true, streaming: false }];
}

/** 重试行：transcript 的注释携带错误，头部的文案不携带。 */
export function retryingLine(attempt: number, maxAttempts: number, delayMs: number, errorMessage?: string): string {
	const line = `${delayMs > 0 ? `将在 ${retrySeconds(delayMs)} 秒后重试` : "正在重试"}（第 ${attempt}/${maxAttempts} 次）`;
	return errorMessage === undefined ? line : `${line}：${errorMessage}`;
}

function retrySeconds(delayMs: number): number {
	return delayMs >= 1000 ? Math.round(delayMs / 1000) : Number((delayMs / 1000).toFixed(1));
}

/** 丢弃流式中的 assistant item，一次重试已经放弃了它。 */
function dropStreamingAssistant(items: Item[]): Item[] {
	const last = items.at(-1);
	return last?.kind === "message" && last.role === "assistant" && last.streaming ? items.slice(0, -1) : items;
}

/**
 * 快照那一页行折成的对话消息：一次 `sessionViewOf(entries, usage)`，滤掉 system prompt 与懒加载
 * 的项目指示（两者都是账本里的行、不是对话里的一句，ADR-0108、ADR-0101）。
 *
 * 这是窗口唯一一次维护链的投影（ADR-0113）：算出 `messages` 与 `items` 之后，之后的帧只按
 * `message_end` 追加。
 */
function projectedMessagesOf(sessionSnapshot: SessionSnapshot): Message[] {
	return sessionViewOf(sessionSnapshot.entries, sessionSnapshot.usage).messages.filter(
		(message) => message.role !== "system" && !nestedInstructionOf(message),
	);
}

function itemsFromSnapshot(sessionSnapshot: SessionSnapshot, messages: readonly Message[]): Item[] {
	let itemList: Item[] = [];
	for (const message of messages) {
		itemList = replayMessage(itemList, message);
	}
	// 进行中的会话会以它此刻正在写的消息作答，存储还没有它；冷读取从不携带。画出它是让一个在运行
	// 中途接入的窗口，能显示后续 delta 将要续写的那句话的开头。
	if (sessionSnapshot.partial !== undefined) {
		const reasoning = thinkingOf((sessionSnapshot.partial as { content?: unknown }).content);
		// 有推理还没有答案时，这一行按定义仍在运行；第一个文本 delta 清除它。
		const phase = reasoning !== undefined ? "thinking_delta" : undefined;
		itemList = upsertMessage(itemList, sessionSnapshot.partial, false, undefined, phase);
	}
	// 不在提交中的快照不可能有调用正在执行，所以它留下的未答卡片是一份被截断的记录 —— 结果写入
	// 之前就分出的分支 —— 而不是一条活的。定论它们让重新打开的会话记录不在历史上空转；提交中
	// 的快照跳过这一步，因为它 live 的 `tool_execution_end` 还会到来并自行修补卡片。
	//
	// 快照指名为等待审批的调用（ADR-0005 §5）是例外：end-restart 语义下悬空的调用不是被截断的
	// 记录，而是一个仍然站着的问题 —— 运行在门处结束，答案尚未到达。这些卡片在扫尾之后被标记为
	// 等待，所以重新打开的会话记录显示的是暂停，而不是一张没有输出的已完成卡片。
	if (!isBusyPhase(sessionSnapshot.phase)) itemList = settleCards(itemList);
	for (const approval of sessionSnapshot.pendingApprovals) {
		itemList = patchCard(itemList, approval.toolCallId, { running: false, waiting: true });
	}
	return itemList;
}

/**
 * 按其 live 到达时的方式折叠一条持久化的消息。
 *
 * 消息本身照旧经过 {@link upsertMessage}。它内部的工具块经过 {@link upsertTool} —— 与循环的
 * `tool_execution_*` 事件喂的同一个卡片构造器 —— 所以重新打开的 transcript 由被观看运行画过的
 * 同一批卡片重建：调用的名字与参数来自 assistant 消息的 `toolCall` 块，结果来自按 id 应答它的
 * `toolResult` 消息。那个配对就是全部的修复：只重建消息的重放会在重开时丢掉整个工具过程，而不
 * 只是结果。
 */
function replayMessage(items: Item[], message: unknown): Item[] {
	// 消息自己带着账本行的地址（`Message.id`）；摘要消息没有，于是它没有 fork 席位。
	const entryId = (message as { id?: unknown }).id;
	items = upsertMessage(items, message, true, typeof entryId === "string" ? entryId : undefined);
	const record = message as { role?: unknown; content?: unknown };
	if (record.role === "toolResult") return replayResult(items, message);
	if (!Array.isArray(record.content)) return items;
	for (const block of record.content) {
		if (typeof block !== "object" || block === null) continue;
		const typed = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
		if (typed.type !== "toolCall" || typeof typed.id !== "string") continue;
		// 按开始事件创建它的方式创建：运行中，无输出。结果消息会定论它。
		items = upsertTool(items, typed.id, {
			toolCallId: typed.id,
			toolName: typeof typed.name === "string" ? typed.name : "tool",
			args: typed.arguments,
			output: "",
			isError: false,
			running: true,
		});
	}
	return items;
}

/** 与 `tool_execution_end` 携带的同一份补丁，从文件保存的结果消息里读出。 */
function replayResult(items: Item[], message: unknown): Item[] {
	const record = message as { toolCallId?: unknown; toolName?: unknown; isError?: unknown };
	if (typeof record.toolCallId !== "string") return items;
	return upsertTool(items, record.toolCallId, {
		toolCallId: record.toolCallId,
		toolName: typeof record.toolName === "string" ? record.toolName : "tool",
		// 两者都按结束事件的方式读整个结果：文本来自它的 content，diff 来自它的 `details`。
		output: contentToText(message),
		isError: record.isError === true,
		running: false,
		waiting: false,
		diff: fileDiffOf(message),
	});
}

/** 定论快照留下的每张无结果卡片，让一份已结束的 transcript 不显示任何运行中的卡片。 */
function settleCards(items: Item[]): Item[] {
	return items.map((item) => {
		if (item.kind !== "tools" || !item.cards.some((card) => card.running)) return item;
		return { ...item, cards: item.cards.map((card) => (card.running ? { ...card, running: false } : card)) };
	});
}

function upsertMessage(
	items: Item[],
	message: unknown,
	final: boolean,
	forkEntryId: string | null | undefined = undefined,
	phase?: string,
): Item[] {
	const record = message as {
		role?: string;
		content?: unknown;
		timestamp?: number;
		usage?: unknown;
		errorMessage?: string;
	};
	const role = record.role ?? "unknown";
	if (role === "toolResult") return items;

	// 推理在这里拆出，而不是在 `contentToText` 里 —— 工具输出也共用那个函数：工具路径必须把
	// thinking 块继续折叠进文本，而消息要把两者分开。工具调用被丢弃的理由与工具输出路径保留它们的
	// 理由相同：调用不是模型的文字，它有自己的 item —— 重放和循环都会构建的 tools 组 —— 所以把
	// 它折叠进正文成为 `[调用 name]` 是剩下的唯一把正文弄丑的东西（07）。内容只有调用的消息因此
	// 没有正文，在下面被丢弃。
	const thinking = thinkingOf(record.content);

	// 压缩检查点以包在压缩标签里的用户消息跨快照传递：剥掉标签后的文本是摘要，是 transcript 里
	// 唯一代表模型不再逐字拥有的历史的东西。
	const summary =
		role === "user"
			? compactionSummaryOf({ role: "user", content: record.content, timestamp: 0 } as Message)
			: undefined;
	// 检查点保留它一直以来的显示角色：它不是用户说的话，所以用户气泡的复制席位和右键菜单绝不能
	// 够到它。
	const displayRole = summary !== undefined ? "compactionSummary" : role;
	let text = summary ?? contentToText(withoutToolCalls(withoutThinking(record.content)));
	if (text.length === 0 && role === "assistant" && final && typeof record.errorMessage === "string") {
		text = `错误：${record.errorMessage}`;
	}

	const id = `${displayRole}:${String(record.timestamp ?? "unknown")}`;
	let list = items;
	let index = indexOfMessage(list, id);
	// 一个尚未被循环展示过的消息的开始或推进帧，没有资格指向一个*已完成*的 item：循环对每条消息
	// 宣告一次，并在结束前流式它的更新，所以匹配到一个已完成 id 的，指的是另一条消息 —— 同一毫秒
	// 打上两次时间戳（07）。原地替换会把新来者的正文画在旧答案的位置上，把 transcript 在一个用户
	// 气泡周围劈开（16），所以完成的 item 被改名让开，新来者占据自己的更新将要到达的普通 id。
	//
	// 这在下面的"无物可画"返回之前运行：`message_start` 携带空消息，但它仍然是认领身份的帧。
	// 不在这里把它挪开，随后的第一个 delta 就会落在这条消息取代的那个答案上。
	if (index !== -1 && !final && !(list[index] as Extract<Item, { kind: "message" }>).streaming) {
		// 同一条消息出现两次，不是这次改名要对付的碰撞。一条落在 prompt 的写入（入口在循环之前落盘，
		// ADR-0080）与循环自己的回显之间的基线 —— 切过去的分支在提示被追加的那一刻发出的
		// `branch_changed` 帧 —— 会把存储的副本重放成已完成 item，随后到来的回显就是那条消息，不是
		// 新来者。把它改名让开会把提示画两次，而且回显的 item 也因此不带条目 id，分支线就丢了它的
		// 派生席位。同一毫秒打上时间戳的两种不同消息绝不共享文本，所以文本就是区分它们的东西。
		const finished = list[index] as Extract<Item, { kind: "message" }>;
		const sameMessage = finished.role === displayRole && finished.text === text && text.length > 0;
		if (!sameMessage) {
			list = renameMessage(list, index, freeMessageId(list, id));
			index = -1;
		}
	}

	// 有文本的消息被保留；只有推理的也保留，因为那正是折叠行的全部意义 —— 它在答案还是空的时就
	// 出现。其余的是不携带任何可画东西的帧。
	if (text.length === 0 && (thinking === undefined || thinking.text.length === 0)) return list;

	const notice = summary !== undefined || text.startsWith("[上下文已压缩：") || text.startsWith("错误：");
	const existing = index === -1 ? undefined : (list[index] as Extract<Item, { kind: "message" }>);
	const carried = forkEntryId ?? existing?.forkEntryId;
	const item: Extract<Item, { kind: "message" }> = { kind: "message", id, role: displayRole, text, notice, streaming: !final };
	// 时间戳和用量骑在消息本身上，所以重新打开的 transcript 画出与被观看运行相同的 meta 行。
	// 两者都以普通 JSON 跨进程边界，因此有守卫。
	if (typeof record.timestamp === "number") item.timestamp = record.timestamp;
	if (role === "assistant") item.usage = messageUsageOf(record.usage);
	if (thinking !== undefined) {
		const running = !final && (phase === "thinking_start" || phase === "thinking_delta");
		item.thinking = thinking.redacted ? { text: thinking.text, redacted: true, running } : { text: thinking.text, running };
	}
	// 流式更新不携带条目 id，所以已经挂在这个 item 上的 id 被保留。
	if (carried !== undefined && carried !== null) item.forkEntryId = carried;

	if (index === -1) {
		// 新消息结束当前的工具组，所以随后的卡片属于它。
		return [...list, item];
	}
	const next = [...list];
	next[index] = item;
	return next;
}

/**
 * 把一个 delta 折叠进它指名的消息。
 *
 * item 由第一个 delta 创建，而不是由 `message_start`：start 宣告的是一条内容仍为空的消息，一个
 * 空回合会为一帧而存在然后再填上。transcript 画的是第一个字符，而不是包裹它的信封。
 *
 * 没有 item 可落的 delta 被丢弃。那是一条在本窗口到达之前就结束了的消息，`message_end` 帧会完整
 * 携带它 —— 代价只是字符没有早一刻被画出；而凭空发明一个 item，会在答案从未有过的地方画出一段
 * 碎片。
 */
function appendDelta(items: Item[], messageDelta: MessageDelta): Item[] {
	const id = `assistant:${messageDelta.timestamp}`;
	const index = indexOfMessage(items, id);
	if (index === -1) {
		const item: Extract<Item, { kind: "message" }> = {
			kind: "message",
			id,
			role: "assistant",
			text: "",
			timestamp: messageDelta.timestamp,
			notice: false,
			streaming: true,
		};
		return [...items, withDelta(item, messageDelta)];
	}
	const next = [...items];
	next[index] = withDelta(items[index] as Extract<Item, { kind: "message" }>, messageDelta);
	return next;
}

/**
 * 折叠了一个 delta 的消息 item —— 同一个 item，字符追加。
 *
 * 拼接规则与完整消息一致：推理块之间以空行分隔，文本块之间不分隔，所以打开*新*块的 delta 带着那个
 * 分隔符来，其他 delta 都是普通追加。文本从不重读，这正是要点：一个帧的成本就是它携带的字符。
 */
function withDelta(item: Extract<Item, { kind: "message" }>, messageDelta: MessageDelta): Item {
	const open = item.streamBlock;
	const joining = open !== undefined && open.kind === messageDelta.kind && open.index === messageDelta.contentIndex;
	if (messageDelta.kind === "thinking") {
		const previous = item.thinking?.text ?? "";
		const separator = previous.length > 0 && !joining ? "\n\n" : "";
		const messageThinking: MessageThinking = { text: previous + separator + messageDelta.text, running: true };
		if (item.thinking?.redacted === true) messageThinking.redacted = true;
		return { ...item, thinking: messageThinking, streamBlock: { kind: "thinking", index: messageDelta.contentIndex } };
	}
	const text = item.text + messageDelta.text;
	const next: Extract<Item, { kind: "message" }> = {
		...item,
		text,
		notice: item.notice || text.startsWith("错误："),
		streamBlock: { kind: "text", index: messageDelta.contentIndex },
	};
	if (item.thinking !== undefined) next.thinking = { ...item.thinking, running: false };
	return next;
}

/** `id` 的第一个未用变体，给两条被打上相同时间戳的消息。 */
function freeMessageId(items: Item[], id: string): string {
	for (let n = 1; ; n += 1) {
		const candidate = `${id}#${n}`;
		if (!items.some((existing) => existing.kind === "message" && existing.id === candidate)) return candidate;
	}
}

/** 原位替换一个消息 item 的 id，位置与内容都不动。 */
function renameMessage(items: Item[], index: number, id: string): Item[] {
	const next = [...items];
	next[index] = { ...(next[index] as Extract<Item, { kind: "message" }>), id };
	return next;
}

/**
 * 按 id 查消息 item 的下标，找不到为 -1。
 *
 * 流式消息 —— 每个 `message_update` 指名的那个 —— 是最后一个 item，所以先查尾部，线性扫描只是
 * 兜底。这让常见帧不用走完整份 transcript 才找到它要替换的东西。（下面的数组拷贝才是 O(items)
 * 的部分：状态不可变，item 变了就意味着新数组，而索引会是对 {@link ViewState} 形状的变更，为的
 * 是一个本来就很小的成本。）
 */
function indexOfMessage(items: Item[], id: string): number {
	const tail = items.at(-1);
	if (tail !== undefined && tail.kind === "message" && tail.id === id) return items.length - 1;
	return items.findIndex((item) => item.kind === "message" && item.id === id);
}

/**
 * 消息内容里的推理块，从它们所在的数组里取出。
 *
 * 只有数组能装块；纯字符串或嵌套的 `{ content }` 兜底都是文本，没有可找的推理。块保持顺序并以
 * 空行连接，段落断行因此存活到推理行渲染的 Markdown 里。redacted 块是同一形状加上
 * `redacted: true`，其文本已经写着 "[Reasoning redacted]"，所以不需要第二个字段。
 */
function thinkingOf(content: unknown): { text: string; redacted: boolean } | undefined {
	if (!Array.isArray(content)) return undefined;
	const parts: string[] = [];
	let redacted = false;
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const typed = block as { type?: unknown; thinking?: unknown; redacted?: unknown };
		if (typed.type !== "thinking") continue;
		parts.push(String(typed.thinking ?? ""));
		if (typed.redacted === true) redacted = true;
	}
	if (parts.length === 0) return undefined;
	return { text: parts.join("\n\n"), redacted };
}

/** 同一份内容丢掉某一种块，给按不同方式读取它的路径。 */
function withoutBlocks(content: unknown, type: string): unknown {
	if (!Array.isArray(content)) return content;
	return content.filter(
		(block) => !(typeof block === "object" && block !== null && (block as { type?: unknown }).type === type),
	);
}

/** 同一份内容丢掉推理块，给文本路径。 */
function withoutThinking(content: unknown): unknown {
	return withoutBlocks(content, "thinking");
}

/**
 * 同一份内容丢掉工具调用块，给消息文本路径。
 *
 * 只有消息正文会经过这个过滤器，也只有正文不能把调用读成文字：调用的 item 是 tools 组，循环的
 * 事件和重放都会构建它。工具输出路径保持 {@link contentToText} 完整 —— 结果不携带调用，那里
 * 没有东西可供过滤器发现。
 */
function withoutToolCalls(content: unknown): unknown {
	return withoutBlocks(content, "toolCall");
}

/**
 * 把条目 id 挂到它们所属消息的 item 上。
 *
 * item 以 `role:timestamp` 为键，而存储条目持有的正是循环回显的那条消息，所以时间戳就是配对它们
 * 的东西。item 还没出现的条目保持挂起。
 */
function drainEntries(items: Item[], pending: PendingEntry[]): { items: Item[]; pending: PendingEntry[] } {
	if (pending.length === 0) return { items, pending };

	const pendingEntryList: PendingEntry[] = [];
	let next = items;
	for (const entry of pending) {
		const index = next.findIndex(
			(item) => item.kind === "message" && !item.forkEntryId && item.id.endsWith(`:${String(entry.messageTimestamp)}`),
		);
		if (index === -1) {
			pendingEntryList.push(entry);
			continue;
		}
		const copy = [...next];
		copy[index] = { ...(next[index] as Extract<Item, { kind: "message" }>), forkEntryId: entry.entryId };
		next = copy;
	}
	return { items: next, pending: pendingEntryList };
}

/** 最多持有多少个已指名但未匹配的条目；一个回合的量远少于这个。 */
const PENDING_ENTRIES = 20;

/**
 * 只修补调用已有的卡片，绝不新建。
 *
 * {@link upsertTool} 是构造器的路 —— 关于窗口还没画过的调用的帧会画出它。这个 helper 服务的帧
 * 相反：是对一张卡片可能已经消失的调用的判决（transcript 已经前进后到达的拒绝），此时为窗口从未
 * 展示过的调用凭空发明一张卡片，会在 transcript 里放一个幽灵。
 */
function patchCard(items: Item[], toolCallId: string, patch: Partial<ToolCard>): Item[] {
	let changed = false;
	const next = items.map((item) => {
		if (item.kind !== "tools" || !item.cards.some((candidate) => candidate.toolCallId === toolCallId)) return item;
		changed = true;
		return {
			...item,
			cards: item.cards.map((candidate) => (candidate.toolCallId === toolCallId ? { ...candidate, ...patch } : candidate)),
		};
	});
	return changed ? next : items;
}

/**
 * 把一个工具事件折叠进它所属的卡片。
 *
 * 事件携带它知道的东西，不是整张卡片：开始事件有参数没结果，结束事件有结果没参数。所以卡片逐字段
 * 修补，事件沉默的一切保持原样，这让一张已完成的卡片能说出被调用的是什么。
 */
function upsertTool(items: Item[], toolCallId: string, patch: Partial<ToolCard> & { toolName: string }): Item[] {
	// 先走修补的路：这个调用的卡片在原地被修补，无论它坐在哪里。只有当遍历没找到可修补的东西时
	// —— `patchCard` 以收到的原数组作答 —— 才在下面变成一次构造。
	const patched = patchCard(items, toolCallId, patch);
	if (patched !== items) return patched;

	const toolCard: ToolCard = {
		toolCallId,
		args: undefined,
		output: "",
		isError: false,
		running: true,
		...patch,
	};

	// 同一回合的卡片共享紧跟那个回合 assistant 消息之后的组。
	const last = items.at(-1);
	if (last?.kind === "tools" && last.cards.every((candidate) => candidate.running)) {
		const updated = [...items];
		updated[updated.length - 1] = { ...last, cards: [...last.cards, toolCard] };
		return updated;
	}
	return [...items, { kind: "tools", id: `tools:${toolCallId}`, cards: [toolCard] }];
}

/** 一份报告可能携带的行种类；其他任何东西都不是这个客户端理解的报告。 */
const DIFF_KINDS: ReadonlySet<string> = new Set(["add", "remove", "context", "skip"]);

/**
 * 工具结果里的 diff，当它带有一个时。
 *
 * 结果跨进程边界、以普通 JSON 到达，所以它的形状不能从发出时描述它的类型推定：只有载荷真的
 * 是 diff 时卡片才显示 diff，否则回退到工具的文本。
 */
function fileDiffOf(result: unknown): FileDiff | undefined {
	const details = (result as { details?: unknown } | null | undefined)?.details;
	const candidate = (details as { diff?: unknown } | null | undefined)?.diff;
	if (typeof candidate !== "object" || candidate === null) return undefined;

	// 更早的 transcript 以 `path` 记录这个形状；字段是会话文件里的只读数据，所以旧的拼法被读取
	// 并归一化，而不是被拒绝。
	const record = candidate as Partial<FileDiff> & { path?: unknown };
	const relPath = typeof record.relPath === "string" ? record.relPath : typeof record.path === "string" ? record.path : undefined;
	if (relPath === undefined) return undefined;
	if (typeof record.added !== "number" || typeof record.removed !== "number") return undefined;
	if (typeof record.created !== "boolean" || typeof record.omitted !== "number") return undefined;
	if (!Array.isArray(record.lines) || !record.lines.every(isDiffLine)) return undefined;
	return { ...record, relPath } as FileDiff;
}

function isDiffLine(line: unknown): boolean {
	if (typeof line !== "object" || line === null) return false;
	const record = line as { kind?: unknown; text?: unknown };
	return typeof record.text === "string" && typeof record.kind === "string" && DIFF_KINDS.has(record.kind);
}

export function contentToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (content === undefined || content === null) return "";
	if (!Array.isArray(content)) {
		const nested = (content as { content?: unknown }).content;
		return nested === undefined ? "" : contentToText(nested);
	}

	const blocks: unknown[] = content;
	return blocks
		.map((block) => {
			if (typeof block !== "object" || block === null) return "";
			const typed = block as { type?: unknown; text?: unknown; thinking?: unknown; content?: unknown; name?: unknown };
			if (typed.type === "text") return String(typed.text ?? "");
			if (typed.type === "thinking") return `[思考] ${String(typed.thinking ?? "")}`;
			if (typed.type === "toolCall") return `[调用 ${String(typed.name ?? "tool")}]`;
			if (typed.type === "image") return "[图片]";
			return typed.content === undefined ? "" : contentToText(typed.content);
		})
		.join("");
}

function assistantUsage(message: unknown): Parameters<typeof addUsage>[1] | undefined {
	const record = message as { role?: string; usage?: unknown };
	if (record.role !== "assistant" || record.usage === undefined) return undefined;
	return record.usage as Parameters<typeof addUsage>[1];
}

/**
 * 一条消息上报的开销，四个 token 字段求和。
 *
 * 底部信息条显示的唯一数字；用量求和为零的消息 —— 失败路径在它的消息上盖 `EMPTY_USAGE` ——
 * 不是一笔要上报的开销，所以读作缺席，而不是一个零的 chip。
 */
export function usageTotal(usage: MessageUsage | undefined): number | undefined {
	if (usage === undefined) return undefined;
	const total = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
	return total > 0 ? total : undefined;
}

/**
 * 底部信息条那份一条消息的用量，无东西可显示时为空。
 */
function messageUsageOf(usage: unknown): MessageUsage | undefined {
	if (typeof usage !== "object" || usage === null) return undefined;
	const record = usage as Record<string, unknown>;
	const field = (key: string): number => (typeof record[key] === "number" ? record[key] : 0);
	const messageUsage: MessageUsage = {
		input: field("input"),
		output: field("output"),
		cacheRead: field("cacheRead"),
		cacheWrite: field("cacheWrite"),
	};
	return usageTotal(messageUsage) === undefined ? undefined : messageUsage;
}
