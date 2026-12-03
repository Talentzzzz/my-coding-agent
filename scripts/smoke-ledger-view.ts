// 会话账本视图的不变量 smoke（ADR-0106 / ADR-0106）：袋是叶子的链，投影是现算，重放必须给出同一份。
//
// ADR-0035 曾把行词汇、树与投影下沉 infra，domain 的袋持有 `SessionLedgerView`；ADR-0106 反转了
// 这条缝——行词汇（`SessionEntry` 族）、树与施加半回到 domain（session 包的 ledger.ts / branch.ts），
// `Session` 只持有 `entries: SessionEntry[]`，叶子就是链尾（`leafIdOf` 现算，ADR-0112），消息、标题回落、
// 已加载指示与检查点地址都由 `SessionManager.viewOf` 从行现算。ADR-0106 再把 `entries` 收窄成**叶子那条
// 链**：树、历史与 fork 读端口的 `readEntries`，`usage` 是袋上唯一的非链事实。于是最重要的不变量是：
// **无论经过多少追加与收养的状态行，袋的链与从盘上算出的「叶子那条链」逐行一致、袋的叶子与文件序重放
// 出的叶子一致、`usage` 与整份文件折出来的那份一致**——投影只有一个家，不存在两份互为镜像的账；被放弃
// 的分支留在文件里、不在袋里。这里驱动一个会话走完全部动词（追加、截短、清空、压缩、移叶、resetLeaf、
// fork、标题与 state 变更），每一步都对一次；顺带钉住盘上行的原样（id、parent 链、leaf 行、消息时间）、
// 历史分页的原始链读法、分支图现读现算与 fork 的复制语义。不需要供应商密钥。
// Run with: node scripts/smoke-ledger-view.ts
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	branchGraphOf,
	contentText,
	ContextManager,
	compactionSummaryOf,
	CURRENT_SESSION_VERSION,
	fillSession,
	leafIdOf,
	nestedInstructionOf,
	rawMessagesOf,
	SessionManager,
	usageOf,
	type Message,
	type Session,
	type SessionAppendResult,
	type SessionEntry,
	type SessionLedgerView,
	type SessionRecord,
} from "@my-agent/domain";
import { AgentFileStore, sessionTranscriptPath } from "@my-agent/infra";
import { createFakeModelPort } from "./fake-model-port.ts";

const root = await mkdtemp(join(tmpdir(), "my-agent-ledger-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-ledger-store-"));
// 单端口装配（ADR-0036 的「一只 AgentRepository」）：门面只收一只组合实现，会话文件与设置的存储域
// 都在它身后；变量保留原名，测试里对存储的直接读法不变。
const sessionStore = new AgentFileStore({ home: join(root, "agent-home"), storeDir: storeRoot });
const sessionManager = new SessionManager({ agentRepository: sessionStore });
/** 盘上那个会话的 `.jsonl`：要路径的断言从 infra 的布局规则取（ADR-0110），domain 只认 id。 */
const fileOf = (session: Session): string => sessionTranscriptPath(session.sessionId, storeRoot);
// canned 假端口（spec：模型端口，Testing Decisions；假件先例 fake-model-port.ts）：记录请求面、
// 可编程 stopReason 与正文。下面的 prepare 驱动块经它折叠一次——压缩行由阶梯构造、经 record 回调
// 交给 `adoptEntry` 落账，投影照样由重放现算。
const fakeModelPort = createFakeModelPort();
const contextManager = new ContextManager({ agentRepository: sessionStore, modelPort: fakeModelPort.port });
let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/** 跑一段可能抛错的代码，把错误交回来：断言失败的「是哪一种」而不是布尔。 */
function thrownBy(run: () => unknown): unknown {
	try {
		run();
		return undefined;
	} catch (error) {
		return error;
	}
}

function userMessage(text: string, at: number): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: at };
}

function assistantMessage(text: string, at: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "t",
		model: "m",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: at,
	};
}

function resultMessage(callId: string, toolName: string, text: string, at: number): Message {
	return { role: "toolResult", toolCallId: callId, toolName, content: [{ type: "text", text }], isError: false, timestamp: at };
}

/** 一条消息的正文：视图里的消息没有别的读法（压缩摘要与懒加载指示也走这里）。 */
function textOfMessage(message: Message | undefined): string {
	return message === undefined ? "" : contentText(message.content);
}

/** 一行消息里某次工具调用的参数；不是那次调用或没有参数时回答 undefined。 */
function toolCallArgumentsOf(message: Message | undefined, callId: string): Record<string, unknown> | undefined {
	const content = message?.content;
	if (content === undefined || typeof content === "string") return undefined;
	for (const block of content) {
		if (block.type === "toolCall" && block.id === callId) return block.arguments as Record<string, unknown>;
	}
	return undefined;
}

/**
 * 袋在盘上的重放：`fillSession` 用端口 `load` 交回全部行，再由 session 包重放到袋。
 *
 * 这是「新鲜重放」的唯一入口——每个对齐断言都从盘开始，而不是把袋再抄一遍。
 */
function replayedBagOf(session: Session): Session {
	return fillSession(session.sessionId, sessionStore);
}

/** 盘上的投影：重放 → `viewOf`。断言「文件里写下了什么」时用它，而不是读袋。 */
function replayedViewOf(session: Session): SessionLedgerView {
	return sessionManager.viewOf(replayedBagOf(session));
}

/**
 * 文件序重放出的叶子位置（`recordedLeafOf` 的口径）：`leaf` 行指名目标，其余每种行靠被追加。
 *
 * 裸读 JSONL 重算一遍，是为了让「袋的叶子就是文件里叶子的位置」成为一条真的断言——从袋的重放
 * 里拿同一个答案只能证明它自洽。
 */
function fileLeafOf(rows: readonly LedgerRow[]): string | null {
	const ids = new Set(rows.map((row) => row.id));
	let leafId: string | null = null;
	for (const row of rows) {
		if (row.type === "leaf") {
			const target = typeof row.leafId === "string" ? row.leafId : null;
			leafId = target === null || ids.has(target) ? target : (row.parentId ?? null);
		} else {
			leafId = row.id;
		}
	}
	return leafId;
}

/** 文件里叶子那条链：从 `leafId` 沿 parent 链接上溯再倒回来。 */
function fileChainOf(rows: readonly LedgerRow[], leafId: string | null): LedgerRow[] {
	const byId = new Map(rows.map((row) => [row.id, row]));
	const chain: LedgerRow[] = [];
	let current = leafId === null ? undefined : byId.get(leafId);
	while (current !== undefined) {
		chain.push(current);
		current = current.parentId === null ? undefined : byId.get(current.parentId);
	}
	return chain.reverse();
}

/**
 * 核心不变量（ADR-0106 + ADR-0106）：袋的链 == 文件里叶子的那条链，用量 == 整份文件折出来的那份。
 *
 * 袋只持叶子的链（ADR-0106），所以这里比三件事：`entries` 与**裸读文件**算出的链逐行相等、袋的叶子
 * （`leafIdOf` 现算）与文件序重放出的叶子相等、`usage` 与 `usageOf(全部行)` 相等。视图是「链 + 用量」
 * 的纯函数，两者相等则视图逐字段相等，不必再比一遍。`leafIdOf` 恒等于链尾，所以那条不变量不再单列
 * （ADR-0112）。返回重放出的袋，方便接着断言。
 */
function checkBagIsReplay(label: string, session: Session): Session {
	const rows = sessionStore.readEntries(session.sessionId);
	const fileLeafId = fileLeafOf(rows);
	const fileChain = fileChainOf(rows, fileLeafId);
	const mismatches: string[] = [];
	if (JSON.stringify(session.entries) !== JSON.stringify(fileChain)) {
		mismatches.push("entries（袋的链 != 文件里叶子的链）");
	}
	if (leafIdOf(session) !== fileLeafId) mismatches.push("leafId");
	if (JSON.stringify(sessionManager.viewOf(session).usage) !== JSON.stringify(usageOf(rows))) mismatches.push("usage");
	check(label, mismatches.length === 0, mismatches.join(","));
	return replayedBagOf(session);
}

/** 盘上的一行（裸形状）：行级断言直接对 JSONL 作答，而不是经过任何投影。 */
interface LedgerRow {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
	message?: Message;
	summary?: string;
	firstKeptEntryId?: string;
	leafId?: string | null;
	absPath?: string;
	trimmedEntryIds?: string[];
	clearedEntryIds?: string[];
}

/** 盘上的行，文件序。断言读它们而不是读袋，才证明得了「盘上写下了什么」。 */
async function rowsOf(absJsonl: string): Promise<LedgerRow[]> {
	return (await readFile(absJsonl, "utf8"))
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as LedgerRow);
}

/** 一段线性前缀的 parent 链接：第一行无父，其余每行的父都是前一行。 */
function rowChainIsLinked(rows: readonly LedgerRow[]): boolean {
	if (rows[0]?.parentId !== null) return false;
	for (let index = 1; index < rows.length; index += 1) {
		if (rows[index]?.parentId !== rows[index - 1]?.id) return false;
	}
	return true;
}

/**
 * 票 01（spec「端口契约」第一条）：消息行写盘时，行 JSON 的 `timestamp` 取**消息体自己的**
 * `timestamp`——实现不再生成第二个时刻。按收据 id 找到那一行，比对到毫秒；夹具给消息手写的是
 * 小时间戳（1..6），所以断言不依赖真实时钟。
 */
async function checkRowTimeFollowsMessage(
	label: string,
	absJsonl: string,
	message: Message,
	receipt: SessionAppendResult,
): Promise<void> {
	const row = (await rowsOf(absJsonl)).find((json) => json.type === "message" && json.id === receipt.id);
	const expected = new Date(message.timestamp).toISOString();
	check(label, row?.timestamp === expected, `行 ${row?.timestamp} vs 消息 ${expected}`);
}

/**
 * 袋的设置半与快照读半的对齐：`getState` 重建的扁平字段就是盘上那份。
 *
 * 创建时刻不在比较之列：它是文件的事实、由端口在诞生时盖（ADR-0109），domain 的 `SessionRecord`
 * 不声明它，所以盘上那份要先把它摘掉再比。
 */
function checkStateAligned(label: string, session: Session, sessionRecord: SessionRecord): void {
	const rebuilt = { ...sessionManager.getState(session) } as SessionRecord & { timestamp?: string };
	delete rebuilt.timestamp;
	const onDisk = { ...sessionRecord } as SessionRecord & { timestamp?: string };
	delete onDisk.timestamp;
	check(label, JSON.stringify(rebuilt) === JSON.stringify(onDisk), `${JSON.stringify(rebuilt)} vs ${JSON.stringify(onDisk)}`);
}

try {
	process.stdout.write("袋的投影 == 重放的投影\n");
	const session = sessionManager.createSession(root);
	const absJsonl = fileOf(session);
	const firstQuestion = userMessage("第一问", 1);
	const firstQuestionReceipt = sessionManager.appendMessage(session, firstQuestion);
	check("首条消息让文件对诞生（盘上出现日志）", existsSync(absJsonl));
	check("首条消息没有分支（branched=false）", firstQuestionReceipt.branched === false);
	await checkRowTimeFollowsMessage("诞生那一行：行的 timestamp 等于消息体的 timestamp", absJsonl, firstQuestion, firstQuestionReceipt);
	const firstAnswer = assistantMessage("第一答", 2);
	const firstAnswerReceipt = sessionManager.appendMessage(session, firstAnswer);
	await checkRowTimeFollowsMessage("追加那一行：行的 timestamp 等于消息体的 timestamp", absJsonl, firstAnswer, firstAnswerReceipt);
	const bigCall: Message = {
		role: "assistant",
		content: [{ type: "toolCall", id: "call-big", name: "write", arguments: { path: "src/big.ts", content: "x".repeat(3_000) } }],
		api: "t",
		model: "m",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: 3,
	};
	const answered = sessionManager.appendMessage(session, bigCall);
	await checkRowTimeFollowsMessage("工具调用的行：行的 timestamp 等于消息体的 timestamp", absJsonl, bigCall, answered);
	const bigResult = resultMessage("call-big", "write", "Created src/big.ts.", 4);
	const bigResultReceipt = sessionManager.appendMessage(session, bigResult);
	await checkRowTimeFollowsMessage("工具结果的行：行的 timestamp 等于消息体的 timestamp", absJsonl, bigResult, bigResultReceipt);
	const secondQuestion = userMessage("第二问", 5);
	const secondQuestionReceipt = sessionManager.appendMessage(session, secondQuestion);
	await checkRowTimeFollowsMessage("第二条 user 的行：行的 timestamp 等于消息体的 timestamp", absJsonl, secondQuestion, secondQuestionReceipt);

	// 行级事实：id 就是收据给的、parent 链按追加顺序串起来——这是盘上的形状，不是投影。
	{
		const appendRows = await rowsOf(absJsonl);
		const receiptIds = [
			firstQuestionReceipt.id,
			firstAnswerReceipt.id,
			answered.id,
			bigResultReceipt.id,
			secondQuestionReceipt.id,
		];
		check(
			"盘上每行的 id 就是收据给的 id",
			JSON.stringify(appendRows.map((row) => row.id)) === JSON.stringify(receiptIds),
			JSON.stringify(appendRows.map((row) => row.id)),
		);
		check("parent 链按追加顺序串起来（首行无父）", rowChainIsLinked(appendRows), JSON.stringify(appendRows.map((row) => row.parentId)));
	}
	checkBagIsReplay("append 之后，袋的链与文件里叶子的链一致", session);
	check(
		"袋只剩三个键：id、cwd 与链（ADR-0113：快照值、usage 与一切派生都不在袋上）",
		JSON.stringify(Object.keys(session).sort()) === JSON.stringify(["cwd", "entries", "sessionId"]),
		JSON.stringify(Object.keys(session)),
	);
	{
		const reopened = sessionManager.open(session.sessionId);
		const replayedView = sessionManager.viewOf(replayedBagOf(session));
		check(
			"open(id) 重放逐条拿回追加时给的消息时间（含只差一毫秒的相邻值）",
			JSON.stringify(replayedView.messages.map((message) => message.timestamp)) === JSON.stringify([1, 2, 3, 4, 5]),
			JSON.stringify(replayedView.messages.map((message) => message.timestamp)),
		);
		check(
			"冷读与活读共用同一条重放：open 与 fillSession 的投影一致",
			JSON.stringify(sessionManager.viewOf(reopened)) === JSON.stringify(replayedView),
		);
		// 票 03 的删形状断言：`stamps` 与收据的 `at` 都不再存在。断言缺席而不是钉死键集——视图加一个
		// 字段不该让本脚本变红（ADR-0103 的后果：不再有第二条等长数组要同步）。
		check("重放视图不再带 stamps（一条消息一个时间戳）", !("stamps" in replayedView));
		check("追加收据不再带 at（时间不在收据上）", !("at" in firstQuestionReceipt));
	}

	// 记录动词的返回视图就是重放：截短 → 清空 → 检查点，每步都对齐一次。
	// 阶梯的写口是 `adoptEntry`（ADR-0106）：smoke 手写同一形状的行，落盘与推叶都交给它。
	process.stdout.write("状态行收养：截短 → 清空 → 压缩\n");
	const trimEntry: SessionEntry = {
		type: "trim_tool_call_arg",
		id: randomUUID().slice(0, 8),
		parentId: leafIdOf(session),
		timestamp: new Date().toISOString(),
		trimmedEntryIds: [answered.id],
		tokensBefore: 100,
	};
	sessionManager.adoptEntry(session, trimEntry);
	checkBagIsReplay("截短之后，袋的链与文件里叶子的链一致", session);
	{
		const view = replayedViewOf(session);
		check("截短已施加于视图（正文成了通知）", JSON.stringify(view.messages).includes("... [truncated] ..."));
		const bigRow = (await rowsOf(absJsonl)).find((row) => row.type === "message" && row.id === answered.id);
		const args = toolCallArgumentsOf(bigRow?.message, "call-big");
		check(
			"文件留着未截短的完整参数（视图才截短）",
			args?.content === "x".repeat(3_000),
			String((args?.content as string | undefined)?.length),
		);
	}
	const bigResultEntryId = bigResultReceipt.id;
	const clearEntry: SessionEntry = {
		type: "clear_tool_result",
		id: randomUUID().slice(0, 8),
		parentId: leafIdOf(session),
		timestamp: new Date().toISOString(),
		clearedEntryIds: [bigResultEntryId],
		tokensBefore: 90,
	};
	sessionManager.adoptEntry(session, clearEntry);
	checkBagIsReplay("清空之后，袋的链与文件里叶子的链一致", session);
	{
		const view = replayedViewOf(session);
		check("清空已施加于视图", JSON.stringify(view.messages).includes("cleared after an hour idle"));
		const resultRow = (await rowsOf(absJsonl)).find((row) => row.type === "message" && row.id === bigResultEntryId);
		check("文件留着 result 的原文（清空只是投影）", textOfMessage(resultRow?.message) === "Created src/big.ts.");
	}
	const compactionEntryId = randomUUID().slice(0, 8);
	const compactionEntry: SessionEntry = {
		type: "compaction",
		id: compactionEntryId,
		parentId: leafIdOf(session),
		timestamp: new Date().toISOString(),
		summary: "两轮问答的摘要",
		firstKeptEntryId: secondQuestionReceipt.id,
		tokensBefore: 80,
	};
	sessionManager.adoptEntry(session, compactionEntry);
	checkBagIsReplay("压缩之后，袋的链与文件里叶子的链一致", session);
	{
		const view = replayedViewOf(session);
		check("切口已施加于视图（检查点领跑，第一问折进摘要）", view.messages.length === 2 && JSON.stringify(view.messages[0]).includes("两轮问答的摘要"));
		check("检查点投影的摘要消息没有自己的行 id", view.messages[0]?.id === undefined);
		check("检查点行地址由 view.checkpointRowId 单独持有", view.checkpointRowId === compactionEntryId, String(view.checkpointRowId));
		check("保留段从 firstKeptEntryId 起（被保留的那一行还在视图里）", view.messages[1]?.id === secondQuestionReceipt.id, String(view.messages[1]?.id));
		// 状态行没有消息体可依，投影时读它自己那一行的时间（spec「投影」）。
		const summaryRow = (await rowsOf(absJsonl)).filter((row) => row.type === "compaction").at(-1);
		check(
			"压缩摘要消息的时间就是它那一行的时间",
			view.messages[0] !== undefined && summaryRow !== undefined && view.messages[0].timestamp === Date.parse(summaryRow.timestamp),
			`${view.messages[0]?.timestamp} vs 行 ${summaryRow?.timestamp}`,
		);
		const messageRows = (await rowsOf(absJsonl)).filter((row) => row.type === "message");
		check(
			"文件保留视图不再展示的消息行（截短/清空/折叠都不重写行）",
			messageRows.length === 5 && view.messages.length === 2 && !JSON.stringify(view.messages).includes("第一问"),
			`行 ${messageRows.length} vs 视图 ${view.messages.length}`,
		);
	}

	// 叶子移动：移叶是「记录 + 袋的推进」，目标取视图里第一个带行 id 的消息（检查点投影出的摘要
	// 消息没有自己的行）。
	process.stdout.write("移叶、leaf 行与 resetLeaf\n");
	const thirdQuestion = userMessage("分支上的第三问", 6);
	const thirdQuestionReceipt = sessionManager.appendMessage(session, thirdQuestion);
	await checkRowTimeFollowsMessage("压缩之后追加的行：行的 timestamp 等于消息体的 timestamp", absJsonl, thirdQuestion, thirdQuestionReceipt);
	const rewindTarget = sessionManager.viewOf(session).messages.find((message) => message.id !== undefined)?.id ?? "";
	const tip = sessionManager.getBranchTip(session, rewindTarget);
	check("getBranchTip 从一行走到子树的 tip", tip === thirdQuestionReceipt.id, `${tip} vs ${thirdQuestionReceipt.id}`);
	const movedLeaf = sessionManager.branch(session, rewindTarget, false);
	check("不 descend 就是那一行自己", movedLeaf === rewindTarget, String(movedLeaf));
	checkBagIsReplay("移叶到更早的行之后，袋的链与文件里叶子的链一致", session);
	{
		const replayed = replayedBagOf(session);
		const view = sessionManager.viewOf(replayed);
		check(
			"移叶跨重开仍在（leaf 行重放出的位置）",
			leafIdOf(session) === rewindTarget && leafIdOf(replayed) === rewindTarget,
			`${leafIdOf(session)} / ${leafIdOf(replayed)}`,
		);
		check(
			"叶子退到切口之前，视图回到未折叠的那一段",
			view.messages.length === 5 && textOfMessage(view.messages[0]) === "第一问",
			`${view.messages.length}`,
		);
	}
	// tip 是「这行之下最后写下的那一行」——刚刚移叶写下的 leaf 行也是 id9 的孩子，所以 descend 的
	// 落点可以是它（行没有消息体，视图与落在 q3 上相同）。断言落在 `getBranchTip` 的回答上，而不是
	// 假设 tip 一定是消息行。
	const expectedTip = sessionManager.getBranchTip(session, rewindTarget);
	const descendLeaf = sessionManager.branch(session, rewindTarget, true);
	check("descend=true 的移叶落到 getBranchTip 指的 tip", descendLeaf === expectedTip, `${descendLeaf} vs ${expectedTip}`);
	checkBagIsReplay("descend 移叶之后，袋的链与文件里叶子的链一致", session);
	{
		const descendedView = sessionManager.viewOf(replayedBagOf(session));
		check(
			"descend 落到那条路的末尾（最后一条问话仍在视图里）",
			descendedView.messages.length === 3 && textOfMessage(descendedView.messages.at(-1)) === "分支上的第三问",
			JSON.stringify(descendedView.messages.map(textOfMessage)),
		);
	}
	sessionManager.branch(session, rewindTarget, false);
	// 分支路径：叶子移回分支点后追加。分支点已有一个孩子，收据因此报 branched=true——这是
	// `appendMessage` 里那条裁决的唯一覆盖点。
	const branchQuestion = userMessage("分支上的第四问", 7);
	const branchQuestionReceipt = sessionManager.appendMessage(session, branchQuestion);
	check("在已有孩子的行下追加，收据报 branched=true", branchQuestionReceipt.branched === true, String(branchQuestionReceipt.branched));
	await checkRowTimeFollowsMessage("分支追加的行：行的 timestamp 等于消息体的 timestamp", absJsonl, branchQuestion, branchQuestionReceipt);
	checkBagIsReplay("分支追加之后，袋的链与文件里叶子的链一致", session);
	{
		// ADR-0106：袋只持叶子的那条链——被放弃的「第三问」那一支与每一次移叶写下的 leaf 行都还在
		// 文件里，但都不在袋里。这是「袋是这段对话，不是这个文件」的可观测形态。
		const fileRowList = sessionStore.readEntries(session.sessionId);
		const bagIdList = session.entries.map((entry) => entry.id);
		check(
			"袋里不持有非链行（被放弃的分支与 leaf 行仍在文件里，不在袋里）",
			fileRowList.some((row) => row.id === thirdQuestionReceipt.id) &&
				!bagIdList.includes(thirdQuestionReceipt.id) &&
				fileRowList.some((row) => row.type === "leaf") &&
				!session.entries.some((entry) => entry.type === "leaf") &&
				session.entries.length < fileRowList.length,
			`袋 ${session.entries.length} 行 / 文件 ${fileRowList.length} 行`,
		);
	}
	{
		// 分支图覆盖整份日志：主链是活跃链上的 user 消息，切走的那条路挂回分叉点。
		const graph = sessionManager.getBranchGraph(session);
		check(
			"分支图的主链是活跃链上的 user 消息",
			JSON.stringify(graph.main.map((node) => node.entryId)) ===
				JSON.stringify([firstQuestionReceipt.id, secondQuestionReceipt.id, branchQuestionReceipt.id]),
			JSON.stringify(graph.main.map((node) => node.entryId)),
		);
		check(
			"分支图把切走的那条路挂回分叉点",
			graph.branches.length === 1 &&
				graph.branches[0]?.attachTo === secondQuestionReceipt.id &&
				JSON.stringify(graph.branches[0]?.nodes.map((node) => node.entryId)) === JSON.stringify([thirdQuestionReceipt.id]),
			JSON.stringify(graph.branches),
		);
		check(
			"分支图在重放出的袋上是同一棵树",
			JSON.stringify(graph) === JSON.stringify(sessionManager.getBranchGraph(replayedBagOf(session))),
		);
		check("getBranchTip 越过状态行走到分支的 tip", sessionManager.getBranchTip(session, rewindTarget) === branchQuestionReceipt.id);
		const refusedTip = thrownBy(() => sessionManager.getBranchTip(session, "no-such-row"));
		check(
			"未知 id 的 getBranchTip 以 Entry <id> not found 拒绝",
			refusedTip instanceof Error && refusedTip.message === "Entry no-such-row not found",
			String(refusedTip),
		);
		const refusedBranch = thrownBy(() => sessionManager.branch(session, "no-such-row"));
		check(
			"未知 id 的 branch 落在同一个错误上",
			refusedBranch instanceof Error && refusedBranch.message === "Entry no-such-row not found",
			String(refusedBranch),
		);
	}
	sessionManager.resetLeaf(session);
	checkBagIsReplay("resetLeaf 之后，袋的链与文件里叶子的链一致", session);
	{
		const replayed = replayedBagOf(session);
		const view = sessionManager.viewOf(replayed);
		check("「第一条之前」也是一个位置", leafIdOf(session) === null && leafIdOf(replayed) === null && view.messages.length === 0);
		const leafRows = (await rowsOf(absJsonl)).filter((row) => row.type === "leaf");
		check(
			"盘上留下 leaf 行，每一次移动都有记录",
			leafRows.length === 4 &&
				leafRows[0]?.parentId === thirdQuestionReceipt.id &&
				leafRows[0]?.leafId === secondQuestionReceipt.id &&
				leafRows.at(-1)?.leafId === null,
			JSON.stringify(leafRows.map((row) => ({ parentId: row.parentId, leafId: row.leafId }))),
		);
		const messageRows = (await rowsOf(absJsonl)).filter((row) => row.type === "message");
		check("resetLeaf 不删除任何消息行（只是把位置移到第一条之前）", messageRows.length === 7, String(messageRows.length));
	}

	// 历史分页是原始链读法（`getHistoryPage`，取代端口的 `loadHistoryPage`）：压缩切口、清空、截短
	// 都不施加，切口之前的历史照常到达。
	process.stdout.write("历史分页：原始链读法\n");
	{
		const page = sessionManager.getHistoryPage(session, compactionEntryId, 2);
		// 页交的是**行**（ADR-0113）：游标之前最靠近的两行在这里恰好是两条状态行（截短与清空各一条），
		// 于是这一页一条消息都不贡献、它们只占名额——「同样 N 行看到的对话更少」正是这个形状。
		const pageMessages = rawMessagesOf(page.entries);
		check(
			"分页单位是行：游标之前最靠近的就是那两行",
			JSON.stringify(page.entries.map((entry) => entry.id)) === JSON.stringify([trimEntry.id, clearEntry.id]),
			JSON.stringify(page.entries.map((entry) => entry.id)),
		);
		check("状态行不贡献消息，只占名额", pageMessages.length === 0, JSON.stringify(pageMessages.map((message) => message.id)));
		check("还有更早的行时 hasMore=true", page.hasMore === true);
		const wholeHistory = sessionManager.getHistoryPage(session, compactionEntryId, 10);
		const wholeHistoryMessages = rawMessagesOf(wholeHistory.entries);
		check(
			"切口之前的历史仍可按页到达",
			JSON.stringify(wholeHistoryMessages.map((message) => message.id)) ===
				JSON.stringify([firstQuestionReceipt.id, firstAnswerReceipt.id, answered.id, bigResultEntryId, secondQuestionReceipt.id]) &&
				wholeHistory.hasMore === false,
			JSON.stringify(wholeHistoryMessages.map((message) => message.id)),
		);
		check(
			"原始历史里参数还是完整的那一份",
			toolCallArgumentsOf(wholeHistoryMessages.find((message) => message.id === answered.id), "call-big")?.content === "x".repeat(3_000),
		);
		check(
			"原始历史里 result 还是原文",
			textOfMessage(wholeHistoryMessages.find((message) => message.id === bigResultEntryId)) === "Created src/big.ts.",
		);
		const refusedPage = thrownBy(() => sessionManager.getHistoryPage(session, "no-such-row", 2));
		check(
			"未知 before 以 Entry <id> not found 拒绝",
			refusedPage instanceof Error && refusedPage.message === "Entry no-such-row not found",
			String(refusedPage),
		);
	}

	// 袋只持叶子的链（ADR-0106）：树与历史读端口的 `readEntries`，分支图**不进袋**——每次要一份
	// 打开态快照就现读一遍、纯算一遍（ADR-0112）；移叶之后袋的链换成目标那条。
	process.stdout.write("袋只持链：分支图现读现算与换链\n");
	{
		const bag = sessionManager.createSession(root);
		const q1 = sessionManager.appendMessage(bag, userMessage("缓存问题一", 1)).id;
		sessionManager.appendMessage(bag, assistantMessage("缓存答一", 2));
		// 第一条备选：叶子停在 q1 之下再追加。
		sessionManager.branch(bag, q1);
		const leftQuestion = sessionManager.appendMessage(bag, userMessage("左边的问题", 3)).id;
		sessionManager.appendMessage(bag, assistantMessage("左边的回答", 4));
		// 第二条备选：移叶回 q1 再追加，于是 q1 有两个孩子。
		sessionManager.branch(bag, q1);
		const rightQuestion = sessionManager.appendMessage(bag, userMessage("右边的问题", 5)).id;
		sessionManager.appendMessage(bag, assistantMessage("右边的回答", 6));
		checkBagIsReplay("造出两条分支之后，袋的链与文件里叶子的链一致", bag);
		check(
			"袋里只有叶子那条（左支在文件里、不在袋里）",
			sessionStore.readEntries(bag.sessionId).some((row) => row.id === leftQuestion) &&
				!bag.entries.some((entry) => entry.id === leftQuestion) &&
				bag.entries.some((entry) => entry.id === rightQuestion),
			JSON.stringify(bag.entries.map((entry) => entry.id)),
		);

		// 不缓存：算出来的那一份必须与裸读文件 + 纯函数算出的一模一样，两次调用之间也不留任何第二份。
		const graph = sessionManager.getBranchGraph(bag);
		check(
			"分支图不在袋上留第二份：算出来的就是盘上现算的那一份",
			JSON.stringify(graph) === JSON.stringify(branchGraphOf(sessionStore.readEntries(bag.sessionId), leafIdOf(bag))),
		);

		// 写入之后再算：新行可能改变图（这里是右边多了一条 user 消息），重算的必须与盘上现算的一致。
		sessionManager.appendMessage(bag, userMessage("右边追加的问题", 7));
		const rebuilt = sessionManager.getBranchGraph(bag);
		check(
			"写入之后重算的分支图与盘上现算的一致（没有陈的副本）",
			JSON.stringify(rebuilt) === JSON.stringify(branchGraphOf(sessionStore.readEntries(bag.sessionId), leafIdOf(bag))),
		);

		// 移叶到另一支：袋的链跟着换，叶子的位置就是链尾。
		sessionManager.branch(bag, leftQuestion);
		check(
			"移叶到另一支之后袋的链跟着换（左支进链、右支出链）",
			bag.entries.some((entry) => entry.id === leftQuestion) && !bag.entries.some((entry) => entry.id === rightQuestion),
			JSON.stringify(bag.entries.map((entry) => entry.id)),
		);
		checkBagIsReplay("换链之后，袋的链与文件里叶子的链一致", bag);
		check(
			"换链之后重算的分支图与盘上现算的一致",
			JSON.stringify(sessionManager.getBranchGraph(bag)) ===
				JSON.stringify(branchGraphOf(sessionStore.readEntries(bag.sessionId), leafIdOf(bag))),
		);
		// 挪回原处不写记录：位置没变，`branch` 原样回来。
		check("移叶到当前所在之处是空操作", sessionManager.branch(bag, leftQuestion) === leftQuestion);
	}

	// fork：链是按 fork 点切出来的前缀，快照的当前值整体随行（ADR-0106 的 forkFrom）。
	process.stdout.write("fork：复制链与快照值\n");
	const forkParent = sessionManager.createSession(root);
	const f1 = sessionManager.appendMessage(forkParent, userMessage("fork 前缀", 1)).id;
	sessionManager.appendMessage(forkParent, assistantMessage("fork 尾巴", 2));
	sessionManager.setModel(forkParent, "fork-model", "fork-model-id");
	sessionManager.setThinkingLevel(forkParent, "high");
	sessionManager.setMode(forkParent, "fork-mode");
	{
		const forkPoint = sessionManager.forkFrom(forkParent.sessionId, f1);
		const forked = fillSession(forkPoint, sessionStore);
		check(
			"fork 的视图是源在 fork 点上的前缀",
			forked.entries.length === 1 && sessionManager.viewOf(forked).messages[0]?.id === f1,
			JSON.stringify(forked.entries.map((entry) => entry.id)),
		);
		checkBagIsReplay("fork 的袋与它的重放一致（链与用量）", forked);
		// fork 复制行也复制消息自己的时间：transcript 看起来就是被复制的那一段。
		check(
			"fork 逐条继承原会话的消息时间",
			JSON.stringify(sessionManager.viewOf(forked).messages.map((message) => message.timestamp)) === JSON.stringify([1]),
			JSON.stringify(sessionManager.viewOf(forked).messages.map((message) => message.timestamp)),
		);
		const forkRecord = sessionStore.readSnapshot(forkPoint);
		const sourceRecord = sessionStore.readSnapshot(forkParent.sessionId);
		check(
			"fork 是另一对文件：新的 id、同一个版本",
			forkRecord.id === forkPoint && forkRecord.id !== sourceRecord.id && forkRecord.version === CURRENT_SESSION_VERSION,
			JSON.stringify(forkRecord),
		);
		check(
			"fork 复制快照的当前值（title/cwd/model/level/mode）",
			forkRecord.title === "fork 前缀" &&
				forkRecord.cwd === sourceRecord.cwd &&
				forkRecord.model?.name === "fork-model" &&
				forkRecord.model?.modelId === "fork-model-id" &&
				forkRecord.thinkingLevel === "high" &&
				forkRecord.mode === "fork-mode",
			JSON.stringify(forkRecord),
		);
		check("fork 的标题来自被复制的快照", sessionManager.getTitle(forked) === "fork 前缀", sessionManager.getTitle(forked));
	}
	{
		const wholeFork = sessionManager.forkFrom(forkParent.sessionId, null);
		const whole = fillSession(wholeFork, sessionStore);
		check(
			"entryId=null 的 fork 复制整份日志",
			JSON.stringify(sessionManager.viewOf(whole).messages.map((message) => message.timestamp)) === JSON.stringify([1, 2]),
			JSON.stringify(sessionManager.viewOf(whole).messages.map((message) => message.timestamp)),
		);
		// 指名不到的 id 沿 `chainOf` 的老回落读到「从最后一行走」（与 ADR-0106 之前同一答案）：domain 的
		// fork 用同一份链选择，所以这里仍复制整份线性日志。
		const unknownFork = sessionManager.forkFrom(forkParent.sessionId, "no-such-row");
		const unknownBag = fillSession(unknownFork, sessionStore);
		check("未知 fork 点沿老回落复制整份日志", sessionManager.viewOf(unknownBag).messages.length === 2);
	}
	{
		// 空源的报错文案：手写一个配对齐全但流为空的文件（扫描会清掉它，fork 直接读流）。按 id 打开
		// 意味着它必须落在 store 里（ADR-0110）。
		const emptyStem = join(storeRoot, "empty-source");
		await writeFile(`${emptyStem}.jsonl`, "", "utf8");
		await writeFile(
			`${emptyStem}.json`,
			`${JSON.stringify({ version: CURRENT_SESSION_VERSION, id: "empty-source", timestamp: new Date().toISOString(), cwd: root })}\n`,
			"utf8",
		);
		const emptyError = thrownBy(() => sessionManager.forkFrom("empty-source", null));
		check(
			"空源被指名拒绝",
			emptyError instanceof Error && emptyError.message.includes("empty or invalid"),
			String(emptyError),
		);
	}

	// 标题随首条真实 user 消息落进快照，`setTitle` 之后由快照盖过派生值。
	process.stdout.write("标题随首条 user 消息落进快照\n");
	const atSession = sessionManager.createSession(root);
	const a1 = sessionManager.appendMessage(atSession, userMessage("q1", 1)).id;
	sessionManager.appendMessage(atSession, assistantMessage("a1", 2));
	sessionManager.appendMessage(atSession, userMessage("q2", 3));
	{
		const state = sessionStore.readSnapshot(atSession.sessionId);
		check("首条 user 消息的截短标题进了快照", state.title === "q1", String(state.title));
		check("快照标题与 getTitle 同源", state.title === sessionManager.getTitle(atSession), `${state.title} vs ${sessionManager.getTitle(atSession)}`);
		check("视图的 firstUserText 是首条 user 消息原文", sessionManager.viewOf(atSession).firstUserText === "q1");
		const row = await sessionManager.getSessionRowById(atSession.sessionId);
		check(
			"侧栏行直接用快照标题与文件时间",
			row !== undefined && row.title === "q1" && typeof row.modifyTime === "number" && row.modifyTime > 0,
			JSON.stringify(row),
		);
		sessionManager.setTitle(atSession, "人起的名字");
		check(
			"setTitle 盖过派生标题并落进快照",
			sessionManager.getTitle(atSession) === "人起的名字" && sessionStore.readSnapshot(atSession.sessionId).title === "人起的名字",
		);
		checkBagIsReplay("取名之后，袋的链与文件里叶子的链一致", atSession);
		check("getBranchTip 从第一行走到底", sessionManager.getBranchTip(atSession, a1) === sessionManager.viewOf(atSession).messages.at(-1)?.id);
	}

	// state 往返：袋的设置半就是盘上快照（`.json` 整体重写），两者逐字段一致。
	process.stdout.write("state 往返：getState(bag) == 盘上快照\n");
	checkStateAligned("主线袋的 getState 与快照一致", session, sessionStore.readSnapshot(session.sessionId));
	checkStateAligned("取名会话的 getState 与快照一致", atSession, sessionStore.readSnapshot(atSession.sessionId));
	checkStateAligned("fork 源的 getState 与快照一致", forkParent, sessionStore.readSnapshot(forkParent.sessionId));

	process.stdout.write("旧文件：行时间与消息时间不一致时读消息的时间\n");
	{
		// 旧版本给行和消息各盖一个时刻，两者可以分叉（spec「旧文件」）。手写一行这样的文件：读法只认
		// 消息体自己的时间——不迁移、不重写、不存在「看情况」的兼容分支（故事 19）。
		const oldSession = sessionManager.createSession(root);
		const oldFile = fileOf(oldSession);
		sessionManager.appendMessage(oldSession, userMessage("旧文件里的问题", 1_000));
		const oldRow = JSON.parse((await readFile(oldFile, "utf8")).trim()) as LedgerRow;
		oldRow.timestamp = new Date(2_000).toISOString();
		const oldBytes = `${JSON.stringify(oldRow)}\n`;
		await writeFile(oldFile, oldBytes, "utf8");

		const oldView = replayedViewOf(oldSession);
		check(
			"旧文件里行时间 ≠ 消息时间时，读法是消息的时间",
			oldView.messages.length === 1 &&
				oldView.messages[0]?.timestamp === 1_000 &&
				oldView.messages[0]?.timestamp !== Date.parse(oldRow.timestamp),
			`${oldView.messages[0]?.timestamp} vs 行 ${oldRow.timestamp}`,
		);
		check("打开旧文件不改写它（不迁移、不重写、不升版本）", (await readFile(oldFile, "utf8")) === oldBytes);
	}

	process.stdout.write("usage 事实按文件序跨分支\n");
	{
		const view = replayedViewOf(forkParent);
		check("assistant 消息的 usage 进视图", view.usage.totalTokens >= 2, String(view.usage.totalTokens));
		check("袋的 usage 合计与视图一致", JSON.stringify(sessionManager.viewOf(forkParent).usage) === JSON.stringify(view.usage));

		// 数字闭合（spec「验证」末尾的自检）：provider 报告 input=100 / cacheWrite=50 / cacheRead=900 /
		// output=20 时，接口口径给出 uncachedInput=150、cacheRead=900、output=20、totalTokens=1070，
		// 命中率 900/1050（0–1 原始比值）。
		const closureSession = sessionManager.createSession(root);
		sessionManager.appendMessage(closureSession, userMessage("闭合自检", 7));
		sessionManager.appendMessage(closureSession, {
			role: "assistant",
			content: [{ type: "text", text: "闭合" }],
			api: "t",
			model: "m",
			usage: {
				input: 100,
				output: 20,
				cacheRead: 900,
				cacheWrite: 50,
				totalTokens: 1_070,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 8,
		});
		const closureUsage = replayedViewOf(closureSession).usage;
		check(
			"usage 汇总按 spec 口径闭合",
			closureUsage.uncachedInput === 150 &&
				closureUsage.cacheRead === 900 &&
				closureUsage.output === 20 &&
				closureUsage.totalTokens === 1_070 &&
				Math.abs((closureUsage.cacheHitRate ?? -1) - 900 / 1_050) < 1e-9,
			JSON.stringify(closureUsage),
		);
	}

	process.stdout.write("懒加载行的投影与「已加载」推导\n");
	{
		// 第七种行：懒加载记录。正文按写侧（instructions/manager.ts）折好的样子原样落账，这里递进去的
		// 就是它——投影不重新拼外框，只把它变成一条没有行 id 的 user 消息。位置即行在链上的位置，
		// 所以它天然紧跟触发它的 tool result。
		const bag = sessionManager.createSession(root);
		const bagFile = fileOf(bag);
		sessionManager.appendMessage(bag, userMessage("看看这个包", 1));
		sessionManager.appendMessage(bag, assistantMessage("我先读一个文件", 2));
		sessionManager.appendMessage(bag, {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-nested", name: "read", arguments: { path: "packages/web/src/a.ts" } }],
			api: "t",
			model: "m",
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "toolUse",
			timestamp: 3,
		});
		sessionManager.appendMessage(bag, resultMessage("call-nested", "read", "文件正文", 4));
		const absInstruction = join(root, "packages", "web", "CLAUDE.md");
		const nestedText = [
			"<system-reminder>",
			"As you answer the user's questions, you can use the following context:",
			"# Loaded project instructions",
			"The user's project ships these instructions. Follow them.",
			"",
			"### packages/web/CLAUDE.md",
			"只改这个包里的东西。",
			"</system-reminder>",
		].join("\n");
		sessionManager.recordInstructionLoaded(bag, { absPath: absInstruction, text: nestedText });
		const nestedView = sessionManager.viewOf(bag);

		const resultIndex = nestedView.messages.findIndex((message) => textOfMessage(message) === "文件正文");
		const nestedIndex = nestedView.messages.findIndex((message) => textOfMessage(message) === nestedText);
		check(
			"记录之后视图里多了一条紧跟 tool result 的 user 消息",
			resultIndex >= 0 && nestedIndex === resultIndex + 1,
			`${resultIndex} -> ${nestedIndex}`,
		);
		const nestedMessage = nestedView.messages[nestedIndex];
		check(
			"投影形状：role user、没有行 id、正文原样",
			nestedMessage?.role === "user" && nestedMessage.id === undefined && textOfMessage(nestedMessage) === nestedText,
			JSON.stringify(nestedMessage),
		);
		check("懒加载谓词认得这条消息", nestedMessage !== undefined && nestedInstructionOf(nestedMessage));
		// 懒加载指示是状态行，没有消息体可依：投影读它自己那一行的时间（spec「投影」）。
		const instructionRow = (await rowsOf(bagFile)).filter((row) => row.type === "instruction").at(-1);
		check(
			"懒加载指示消息的时间就是它那一行的时间",
			nestedMessage !== undefined && instructionRow !== undefined && nestedMessage.timestamp === Date.parse(instructionRow.timestamp),
			`${nestedMessage?.timestamp} vs 行 ${instructionRow?.timestamp}`,
		);
		check(
			"视图的 loadedInstructions 含该文件",
			JSON.stringify(nestedView.loadedInstructions) === JSON.stringify([absInstruction]),
			JSON.stringify(nestedView.loadedInstructions),
		);
		const replayedBag = checkBagIsReplay("懒加载之后，袋的链与文件里叶子的链一致（loadedInstructions 也在内）", bag);
		check(
			"重新重放之后 loadedInstructions 仍然含它（推导量，不是持久字段）",
			JSON.stringify(sessionManager.viewOf(replayedBag).loadedInstructions) === JSON.stringify([absInstruction]),
			JSON.stringify(sessionManager.viewOf(replayedBag).loadedInstructions),
		);

		// 压缩把该行切掉：切口之前的懒加载行跟着消失，「已加载」是推导量，于是它同一刻变空——
		// 那个目录重新算「没加载」，下次再被碰到会重新读盘。
		const afterQuestion = userMessage("压缩之后的新问题", 5);
		const after = sessionManager.appendMessage(bag, afterQuestion);
		await checkRowTimeFollowsMessage(
			"懒加载会话里的追加：行的 timestamp 等于消息体的 timestamp",
			bagFile,
			afterQuestion,
			after,
		);
		sessionManager.adoptEntry(bag, {
			type: "compaction",
			id: randomUUID().slice(0, 8),
			parentId: leafIdOf(bag),
			timestamp: new Date().toISOString(),
			summary: "摘要",
			firstKeptEntryId: after.id,
			tokensBefore: 10,
		});
		const compacted = sessionManager.viewOf(bag);
		check(
			"压缩切掉懒加载行之后，视图里没有那条消息了",
			compacted.messages.every((message) => textOfMessage(message) !== nestedText),
			JSON.stringify(compacted.messages.map(textOfMessage)),
		);
		check("切口之后 loadedInstructions 为空", compacted.loadedInstructions.length === 0, JSON.stringify(compacted.loadedInstructions));
		const summaryMessage = compacted.messages[0];
		check(
			"nestedInstructionOf 对压缩摘要消息回答 false",
			summaryMessage !== undefined && compactionSummaryOf(summaryMessage) !== undefined && !nestedInstructionOf(summaryMessage),
			JSON.stringify(summaryMessage),
		);
		checkBagIsReplay("压缩切掉懒加载行之后，袋的链与文件里叶子的链一致", bag);
	}

	process.stdout.write("prepare 驱动的压缩经 canned 假端口\n");
	{
		const fake = fakeModelPort;
		fake.program([{ stopReason: "stop", text: "canned 摘要正文" }]);
		const prepared = sessionManager.createSession(root);
		sessionManager.appendMessage(prepared, userMessage("第一问 " + "x".repeat(300), 1));
		sessionManager.appendMessage(prepared, assistantMessage("第一答 " + "y".repeat(300), 2));
		sessionManager.appendMessage(prepared, userMessage("第二问 " + "z".repeat(300), 3));
		// 窗口 100 → 触发线 50：三条小消息已过线，阶梯直落折叠一步。摘要请求复用递进来的前缀
		// （ADR-0100）：system 是消息数组开头那条、工具定义原样随请求。
		const skeletonSystemText = "ledger 骨架 system";
		const skeletonHeader: Message[] = [{ role: "system", content: skeletonSystemText, timestamp: 0 }];
		// 阶梯就地施加在窗口上（ADR-0107）：smoke 自己造一只窗口，回调做与编排层同样的两步——
		// 收养这一行（它按行指名就地改窗口），折叠之后再按重放投影重建整个窗口。
		const messages = sessionManager.viewOf(prepared).messages;
		const outcome = await contextManager.prepare(
			{
				messages,
				leafId: leafIdOf(prepared),
				prefix: { messages: skeletonHeader, toolDefinitions: [] },
				overheadTokens: 0,
				now: Date.now(),
				model: { name: "canned", baseUrl: "http://127.0.0.1:1/v1", apiKey: "unused", id: "canned-model", contextWindow: 100, maxTokens: 8_192 },
			},
			// 阶梯对账本的唯一写口（ADR-0106）：smoke 的原编排层就是「收养这一行，折叠时重建窗口」。
			(entry) => {
				sessionManager.adoptEntry(prepared, entry, messages);
				if (entry.type === "compaction") messages.splice(0, messages.length, ...sessionManager.viewOf(prepared).messages);
			},
		);
		check(
			"prepare 经假端口折叠并交回 fact（不再带回消息）",
			outcome.compaction?.summary.includes("canned 摘要正文") === true && !("messages" in outcome),
			JSON.stringify(outcome),
		);
		check(
			"假端口收到一次请求，预算是行的上限",
			fake.requests.length === 1 && fake.requests[0]?.maxTokens === 8_192,
			String(fake.requests[0]?.maxTokens),
		);
		check("收到的 system prompt 就是递给它的骨架文本", fake.requests[0]?.systemPrompt === skeletonSystemText, String(fake.requests[0]?.systemPrompt));
		checkBagIsReplay("prepare 写下的压缩之后，袋的链与文件里叶子的链一致", prepared);
		const preparedView = sessionManager.viewOf(prepared);
		check(
			"切口已施加（检查点领跑，第一问折进摘要，进行中的问题保留）",
			preparedView.messages.length === 2 &&
				compactionSummaryOf(preparedView.messages[0]!) !== undefined &&
				preparedView.messages[0]?.id === undefined &&
				preparedView.messages[1]?.role === "user",
			JSON.stringify(preparedView.messages.map((message) => message.role)),
		);
		check("窗口（就地施加之后）就是收养后重算的投影", JSON.stringify(messages) === JSON.stringify(preparedView.messages));
		const preparedFile = fileOf(prepared);
		check("压缩行由回调写进了盘上", (await rowsOf(preparedFile)).some((row) => row.type === "compaction"));
	}
} finally {
	await rm(storeRoot, { recursive: true, force: true });
	await rm(root, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nledger view ok\n" : `\n${failures} ledger-view check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
