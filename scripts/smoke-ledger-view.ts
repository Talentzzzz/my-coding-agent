// 会话视图的不变量 smoke（ADR-0035）：袋就是重放，重放就是袋。
//
// ADR-0035 把六种 entry 行、树与投影下沉 infra，domain 的袋持有 `SessionLedgerView`——这条缝变深
// 之后，最重要的不变量是：**无论经过多少记录动词与叶子移动，`open(id)` 重放出的袋与端口 `load`
// 交给它的视图逐字段一致**——不存在两份投影逻辑互为镜像，记录动词返回的视图就是重放会给出的那
// 份。这里驱动一个会话走完全部动词（追加、压缩、截短、清空、移叶、fork、state 变更），每一步都对
// 齐一次；顺带钉住 `load(at)` 的问法（descend 的 tip、未知 id 的两种失败、null 的空视图）与
// 标题随首条 user 消息落进快照。不需要供应商密钥。Run with: node scripts/smoke-ledger-view.ts
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ContextManager,
	compactionSummaryOf,
	fillSession,
	nestedInstructionOf,
	SessionManager,
	type Message,
	type Session,
	type SessionAppendResult,
	type SessionLedgerView,
	type SessionRecord,
} from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";
import { createFakeModelPort } from "./fake-model-port.ts";

const root = await mkdtemp(join(tmpdir(), "my-agent-ledger-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-ledger-store-"));
// 单端口装配（ADR-0036 的「一只 AgentRepository」）：门面只收一只组合实现，会话文件与
// 设置的存储域都在它身后；变量保留原名，测试里对存储的直接读法不变。
const sessionStore = new AgentFileStore({ home: join(root, "agent-home"), storeDir: storeRoot });
const sessionManager = new SessionManager({ agentRepository: sessionStore });
// canned 假端口（spec：模型端口，Testing Decisions；假件先例 fake-model-port.ts）：记录请求面、
// 可编程 stopReason 与正文。下面的 prepare 驱动块经它折叠一次——压缩记录动词在阶梯内的落点与
// 直接调用是同一行，返回视图照样是重放。
const fakeModelPort = createFakeModelPort();
const contextManager = new ContextManager({ agentRepository: sessionStore, modelPort: fakeModelPort.port });
let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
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

/** 袋与端口视图的对齐断言：消息半逐字段，设置半经 stateOf 对盘上快照。 */
function checkViewAligned(label: string, session: Session, sessionLedgerView: SessionLedgerView): void {
	const mismatches: string[] = [];
	if (JSON.stringify(session.messages) !== JSON.stringify(sessionLedgerView.messages)) mismatches.push("messages");
	if (session.leafId !== sessionLedgerView.leafId) mismatches.push("leafId");
	if (JSON.stringify(session.usage) !== JSON.stringify(sessionLedgerView.usage)) mismatches.push("usage");
	if (session.firstUserText !== sessionLedgerView.firstUserText) mismatches.push("firstUserText");
	if (session.lastStamp !== sessionLedgerView.lastStamp) mismatches.push("lastStamp");
	if (JSON.stringify(session.loadedInstructions) !== JSON.stringify(sessionLedgerView.loadedInstructions)) {
		mismatches.push("loadedInstructions");
	}
	check(label, mismatches.length === 0, mismatches.join(","));
}

/** 盘上的行，文件序。断言读它们而不是读袋，才证明得了「盘上写下了什么」。 */
async function rowsOf(absJsonl: string): Promise<Array<{ type: string; id: string; timestamp: string; absPath?: string; message?: Message }>> {
	return (await readFile(absJsonl, "utf8"))
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as { type: string; id: string; timestamp: string; absPath?: string; message?: Message });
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

/** 袋的设置半与快照读半的对齐：`stateOf` 重建的扁平字段就是盘上那份。 */
function checkStateAligned(label: string, session: Session, sessionRecord: SessionRecord): void {
	const rebuilt = sessionManager.getState(session);
	check(label, JSON.stringify(rebuilt) === JSON.stringify(sessionRecord), `${JSON.stringify(rebuilt)} vs ${JSON.stringify(sessionRecord)}`);
}

try {
	process.stdout.write("the bag is the replay\n");
	const session = sessionManager.createSession(root);
	const firstQuestion = userMessage("第一问", 1);
	const firstQuestionReceipt = sessionManager.appendMessage(session, firstQuestion);
	await checkRowTimeFollowsMessage("诞生那一行：行的 timestamp 等于消息体的 timestamp", session.sessionFileAbsPath!, firstQuestion, firstQuestionReceipt);
	const firstAnswer = assistantMessage("第一答", 2);
	const firstAnswerReceipt = sessionManager.appendMessage(session, firstAnswer);
	await checkRowTimeFollowsMessage("追加那一行：行的 timestamp 等于消息体的 timestamp", session.sessionFileAbsPath!, firstAnswer, firstAnswerReceipt);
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
	await checkRowTimeFollowsMessage("工具调用的行：行的 timestamp 等于消息体的 timestamp", session.sessionFileAbsPath!, bigCall, answered);
	const bigResult = resultMessage("call-big", "write", "Created src/big.ts.", 4);
	const bigResultReceipt = sessionManager.appendMessage(session, bigResult);
	await checkRowTimeFollowsMessage("工具结果的行：行的 timestamp 等于消息体的 timestamp", session.sessionFileAbsPath!, bigResult, bigResultReceipt);
	const secondQuestion = userMessage("第二问", 5);
	const secondQuestionReceipt = sessionManager.appendMessage(session, secondQuestion);
	await checkRowTimeFollowsMessage("第二条 user 的行：行的 timestamp 等于消息体的 timestamp", session.sessionFileAbsPath!, secondQuestion, secondQuestionReceipt);

	{
		const reopened = sessionManager.open(session.sessionId);
		const replayedView = sessionStore.load(reopened.sessionFileAbsPath!).view;
		checkViewAligned("append 之后，重放与袋逐字段一致", reopened, replayedView);
		checkStateAligned("append 之后，快照与袋的设置半一致", reopened, sessionStore.readSnapshot(reopened.sessionFileAbsPath!));
		// 接缝 1 的重放断言（spec Testing Decisions）：消息时间逐条等于追加时给的值。夹具的 1..5 是
		// 只差一毫秒的相邻值——0 或毫秒丢失会立刻显形。
		check(
			"open(id) 重放逐条拿回追加时给的消息时间（含只差一毫秒的相邻值）",
			JSON.stringify(reopened.messages.map((message) => message.timestamp)) === JSON.stringify([1, 2, 3, 4, 5]),
			JSON.stringify(reopened.messages.map((message) => message.timestamp)),
		);
		// 票 03 的删形状断言：`stamps` 与收据的 `at` 都不再存在。断言缺席而不是钉死键集——视图加一个
		// 字段不该让本脚本变红（ADR-0103 的后果：不再有第二条等长数组要同步）。
		check("重放视图不再带 stamps（一条消息一个时间戳）", !("stamps" in replayedView));
		check("追加收据不再带 at（时间不在收据上）", !("at" in firstQuestionReceipt));
	}

	// 记录动词的返回视图就是重放：截短 → 清空 → 检查点，每步都对齐一次。
	// 动词转私有（spec：模型端口与 context 包收敛）后，setup 直接走同一只端口的 record 半——
	// ContextManager 私有方法在落盘会话上原样转发的就是这几行。
	sessionManager.adoptView(session, sessionStore.recordTrimmedArgs(session.sessionFileAbsPath!, { ids: [answered.id], tokensBefore: 100 }));
	{
		const view = sessionStore.load(session.sessionFileAbsPath!).view;
		checkViewAligned("截短之后，重放与袋逐字段一致", session, view);
		check("截短已施加于视图（正文成了通知）", JSON.stringify(view.messages).includes("... [truncated] ..."));
	}
	sessionManager.adoptView(session, sessionStore.recordClearedResults(session.sessionFileAbsPath!, { ids: [session.messages[3]?.id ?? ""], tokensBefore: 90 }));
	{
		const view = sessionStore.load(session.sessionFileAbsPath!).view;
		checkViewAligned("清空之后，重放与袋逐字段一致", session, view);
		check("清空已施加于视图", JSON.stringify(view.messages).includes("cleared after an hour idle"));
	}
	sessionManager.adoptView(session, sessionStore.recordCompaction(session.sessionFileAbsPath!, {
		summary: "两轮问答的摘要",
		firstKeptId: session.messages[4]?.id ?? "",
		tokensBefore: 80,
	}));
	{
		const view = sessionStore.load(session.sessionFileAbsPath!).view;
		checkViewAligned("压缩之后，重放与袋逐字段一致", session, view);
		check("切口已施加于视图（检查点领跑，第一问折进摘要）", view.messages.length === 2 && JSON.stringify(view.messages[0]).includes("两轮问答的摘要"));
		check("检查点投影的摘要消息没有自己的行 id", view.messages[0]?.id === undefined);
		// 状态行没有消息体可依，投影时读它自己那一行的时间（spec「投影」）。
		const summaryRow = (await rowsOf(session.sessionFileAbsPath!)).filter((row) => row.type === "compaction").at(-1);
		check(
			"压缩摘要消息的时间就是它那一行的时间",
			view.messages[0] !== undefined && summaryRow !== undefined && view.messages[0].timestamp === Date.parse(summaryRow.timestamp),
			`${view.messages[0]?.timestamp} vs 行 ${summaryRow?.timestamp}`,
		);
	}

	// 叶子移动：移叶是「记录 + 视图」，袋跟着返回的视图走。目标取视图里第一个带行 id 的消息
	//（检查点投影出的摘要消息没有自己的行）。
	// 压缩之后追加：叶子是检查点行，行时间同样取消息体自己的时间（票 05 的五个追加点都在首段）。
	const thirdQuestion = userMessage("分支上的第三问", 6);
	const thirdQuestionReceipt = sessionManager.appendMessage(session, thirdQuestion);
	await checkRowTimeFollowsMessage(
		"压缩之后追加的行：行的 timestamp 等于消息体的 timestamp",
		session.sessionFileAbsPath!,
		thirdQuestion,
		thirdQuestionReceipt,
	);
	const rewindTarget = session.messages.find((message) => message.id !== undefined)?.id ?? "";
	const branchedLeaf = sessionManager.branch(session, rewindTarget, true);
	{
		const view = sessionStore.load(session.sessionFileAbsPath!).view;
		checkViewAligned("移叶之后，重放与袋逐字段一致", session, view);
		check("移叶落到子树的 tip", session.leafId === branchedLeaf && branchedLeaf !== null);
		const openBag = sessionManager.open(session.sessionId);
		check(
			"端口的 branchGraph 与门面转发回答同一棵树",
			JSON.stringify(sessionStore.branchGraph(session.sessionFileAbsPath!)) === JSON.stringify(sessionManager.getBranchGraph(openBag)),
		);
	}
	// 分支路径：先把叶子移回分支点（不带 descend——那会走到 tip），再追加。分支点已有一个孩子，
	// 收据因此报 branched=true——这是 `appendMessage` 里那条裁决的唯一覆盖点。
	sessionManager.branch(session, rewindTarget, false);
	const branchQuestion = userMessage("分支上的第四问", 7);
	const branchQuestionReceipt = sessionManager.appendMessage(session, branchQuestion);
	check("在已有孩子的行下追加，收据报 branched=true", branchQuestionReceipt.branched === true, String(branchQuestionReceipt.branched));
	await checkRowTimeFollowsMessage(
		"分支追加的行：行的 timestamp 等于消息体的 timestamp",
		session.sessionFileAbsPath!,
		branchQuestion,
		branchQuestionReceipt,
	);
	sessionManager.resetLeaf(session);
	{
		const view = sessionStore.load(session.sessionFileAbsPath!).view;
		checkViewAligned("resetLeaf 之后，重放与袋逐字段一致", session, view);
		check("「第一条之前」也是一个位置", session.leafId === null && view.messages.length === 0);
	}

	// 冷读与活读共用同一条 load：fillSession 的袋 == open 的袋。
	const cold = fillSession(sessionStore.locate(session.sessionId)!, sessionStore);
	checkViewAligned("fillSession 与 open 回答同一只袋", cold, sessionStore.load(cold.sessionFileAbsPath!).view);

	process.stdout.write("prepare 驱动的压缩经 canned 假端口\n");
	{
		const fake = fakeModelPort;
		fake.program([{ stopReason: "stop", text: "canned 摘要正文" }]);
		const session = sessionManager.createSession(root);
		sessionManager.appendMessage(session, userMessage("第一问 " + "x".repeat(300), 1));
		sessionManager.appendMessage(session, assistantMessage("第一答 " + "y".repeat(300), 2));
		sessionManager.appendMessage(session, userMessage("第二问 " + "z".repeat(300), 3));
		// 窗口 100 → 触发线 50：三条小消息已过线，阶梯直落折叠一步。摘要请求复用递进来的骨架
		// （ADR-0100）：system 是消息数组开头那条、工具实例原样随请求——它不再自带摘要专用的 system。
		const skeletonSystemText = "ledger 骨架 system";
		const skeletonHeader: Message[] = [{ role: "system", content: skeletonSystemText, timestamp: 0 }];
		const outcome = await contextManager.prepare({
			view: session,
			absJsonl: session.sessionFileAbsPath!,
			overheadTokens: 0,
			now: Date.now(),
			model: { name: "canned", baseUrl: "http://127.0.0.1:1/v1", apiKey: "unused", id: "canned-model", contextWindow: 100, maxTokens: 8_192 },
			prefix: { messages: skeletonHeader, tools: [] },
		});
		check(
			"prepare 经假端口折叠并带回视图",
			outcome.compaction?.summary.includes("canned 摘要正文") === true && outcome.view !== undefined,
			JSON.stringify(outcome),
		);
		check(
			"假端口收到一次请求，预算是行的上限",
			fake.requests.length === 1 && fake.requests[0]?.maxTokens === 8_192,
			String(fake.requests[0]?.maxTokens),
		);
		check("收到的 system prompt 就是递给它的骨架文本", fake.requests[0]?.systemPrompt === skeletonSystemText, String(fake.requests[0]?.systemPrompt));
		sessionManager.adoptView(session, outcome.view!);
		{
			const view = sessionStore.load(session.sessionFileAbsPath!).view;
			checkViewAligned("prepare 写下的压缩之后，重放与袋逐字段一致", session, view);
		}
		check(
			"切口已施加（检查点领跑，第一问折进摘要，进行中的问题保留）",
			session.messages.length === 2 &&
				JSON.stringify(session.messages[0]).includes("canned 摘要正文") &&
				session.messages[0]?.id === undefined &&
				session.messages[1]?.role === "user",
			JSON.stringify(session.messages.map((message) => message.role)),
		);
	}

	process.stdout.write("load(at) 的问法\n");
	const atSession = sessionManager.createSession(root);
	const a1 = sessionManager.appendMessage(atSession, userMessage("q1", 1)).id;
	const a2 = sessionManager.appendMessage(atSession, assistantMessage("a1", 2)).id;
	const a3 = sessionManager.appendMessage(atSession, userMessage("q2", 3)).id;
	{
		const atTip = sessionStore.load(atSession.sessionFileAbsPath!, { id: a1, descend: true });
		check("descend 从 a1 走到 tip", atTip.view.leafId === a3, `${atTip.view.leafId} vs ${a3}`);
		const atSelf = sessionStore.load(atSession.sessionFileAbsPath!, { id: a1 });
		check("不 descend 就是那一行自己", atSelf.view.leafId === a1);
		check("位置是读出来的，文件不动", sessionManager.getBranchTip(atSession, a1) === a3);
		const atNull = sessionStore.load(atSession.sessionFileAbsPath!, { id: null });
		check("null 是「第一条之前」的空视图", atNull.view.messages.length === 0 && atNull.view.leafId === null);
		const refused = ((): unknown => {
			try {
				sessionStore.load(atSession.sessionFileAbsPath!, { id: "no-such-row" });
				return undefined;
			} catch (error) {
				return error;
			}
		})();
		check("目标未知以 Entry not found 拒绝", refused instanceof Error && (refused as Error).message.includes("no-such-row"), String(refused));
		check("getBranchTip 的问法落在同一个错误上", (() => {
			try {
				sessionManager.getBranchTip(atSession, "no-such-row");
				return false;
			} catch (error) {
				return (error as Error).message.includes("no-such-row");
			}
		})());
		// 收据 id 为准：追加推进到的叶子就是收据说的那一行。
		const sessionAppendResult: SessionAppendResult = sessionManager.appendMessage(atSession, userMessage("q3", 4));
		check("收据 id 就是袋推进到的叶子", atSession.leafId === sessionAppendResult.id && sessionManager.getBranchTip(atSession, a1) === sessionAppendResult.id);
	}

	process.stdout.write("标题随首条 user 消息落进快照\n");
	{
		const scan = sessionStore.locate(atSession.sessionId)!;
		const state = sessionStore.readSnapshot(scan);
		check("首条 user 消息的截短标题进了快照", state.title === "q1", String(state.title));
		check("快照标题与 getTitle 同源", state.title === sessionManager.getTitle(atSession), `${state.title} vs ${sessionManager.getTitle(atSession)}`);
		const row = await sessionManager.getSessionRowById(atSession.sessionId);
		check("侧栏行直接用快照标题与文件时间", row !== undefined && row.title === "q1" && typeof row.modifyTime === "number" && row.modifyTime > 0, JSON.stringify(row));
	}

	process.stdout.write("旧文件：行时间与消息时间不一致时读消息的时间\n");
	{
		// 旧版本给行和消息各盖一个时刻，两者可以分叉（spec「旧文件」）。手写一行这样的文件：读法只认
		// 消息体自己的时间——不迁移、不重写、不存在「看情况」的兼容分支（故事 19）。
		const oldSession = sessionManager.createSession(root);
		sessionManager.appendMessage(oldSession, userMessage("旧文件里的问题", 1_000));
		const oldRow = JSON.parse((await readFile(oldSession.sessionFileAbsPath!, "utf8")).trim()) as {
			type: string;
			id: string;
			parentId: string | null;
			timestamp: string;
			message: Message;
		};
		oldRow.timestamp = new Date(2_000).toISOString();
		const oldBytes = `${JSON.stringify(oldRow)}\n`;
		await writeFile(oldSession.sessionFileAbsPath!, oldBytes, "utf8");

		const oldView = sessionStore.load(oldSession.sessionFileAbsPath!).view;
		check(
			"旧文件里行时间 ≠ 消息时间时，读法是消息的时间",
			oldView.messages.length === 1 &&
				oldView.messages[0]?.timestamp === 1_000 &&
				oldView.messages[0]?.timestamp !== Date.parse(oldRow.timestamp),
			`${oldView.messages[0]?.timestamp} vs 行 ${oldRow.timestamp}`,
		);
		check(
			"打开旧文件不改写它（不迁移、不重写、不升版本）",
			(await readFile(oldSession.sessionFileAbsPath!, "utf8")) === oldBytes,
		);
	}

	process.stdout.write("fork 复制的行就是源的前缀\n");
	const forkParent = sessionManager.createSession(root);
	const f1 = sessionManager.appendMessage(forkParent, userMessage("fork 前缀", 1)).id;
	sessionManager.appendMessage(forkParent, assistantMessage("fork 尾巴", 2));
	const forkTarget = join(storeRoot, `${"f".repeat(8)}-fork-target.jsonl`);
	// fork 的快照带一个自己的 id（与 SessionManager.forkFrom 的诞生命名同一规则）；当前值随行。
	const forkState = { ...sessionManager.getState(forkParent), id: "fa11aaaa-fa11-7fa1-afa1-fa11fa11fa11" };
	sessionStore.forkLedger(forkParent.sessionFileAbsPath!, forkTarget, f1, forkState);
	{
		const forked = fillSession(forkTarget, sessionStore);
		check("fork 的视图是源在 fork 点上的前缀", forked.messages.length === 1 && forked.messages[0]?.id === f1);
		checkViewAligned("fork 的袋与它的重放一致", forked, sessionStore.load(forkTarget).view);
		// fork 复制行也复制消息自己的时间：transcript 看起来就是被复制的那一段（spec 故事 10）。
		check(
			"fork 逐条继承原会话的消息时间",
			JSON.stringify(forked.messages.map((message) => message.timestamp)) === JSON.stringify([1]),
			JSON.stringify(forked.messages.map((message) => message.timestamp)),
		);
		// 未知 fork 点沿老回落：指名不到的 id 读作「从最后一行走」，复制整份日志——报错文案只为
		// 空源保留（配对在法律上不可能有空流，这是对损坏文件的防御）。目标必须是正常的 `.jsonl`
		// 地址：文件对按 stem 配对，`<stem>.jsonl` 与 `<stem>.json` 才是一对。
		const againTarget = join(storeRoot, `${"f".repeat(8)}-fork-target-again.jsonl`);
		sessionStore.forkLedger(forkParent.sessionFileAbsPath!, againTarget, "no-such-row", forkState);
		const whole = fillSession(againTarget, sessionStore);
		check("未知 fork 点沿老回落复制整份日志", whole.messages.length === forkParent.messages.length);
		check(
			"整份日志的 fork 也逐条继承消息时间",
			JSON.stringify(whole.messages.map((message) => message.timestamp)) === JSON.stringify([1, 2]),
			JSON.stringify(whole.messages.map((message) => message.timestamp)),
		);
	}
	{
		// 空源的报错文案：手写一个配对齐全但流为空的文件（扫描会清掉它，fork 直接读流）。
		const emptyStem = join(root, "empty-source");
		await writeFile(`${emptyStem}.jsonl`, "", "utf8");
		await writeFile(`${emptyStem}.json`, `${JSON.stringify({ ...forkState, id: "empty-source" })}\n`, "utf8");
		let message = "";
		try {
			sessionStore.forkLedger(`${emptyStem}.jsonl`, `${emptyStem}.fork`, null, forkState);
		} catch (error) {
			message = (error as Error).message;
		}
		check("空源被指名拒绝", message.includes("empty or invalid"), message);
	}

	process.stdout.write("usage 事实按文件序跨分支\n");
	{
		const view = sessionStore.load(forkParent.sessionFileAbsPath!).view;
		check("assistant 消息的 usage 进视图", view.usage.totalTokens >= 2);
		check("袋的 usage 合计与视图一致", JSON.stringify(forkParent.usage) === JSON.stringify(view.usage));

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
		const closureUsage = sessionStore.load(closureSession.sessionFileAbsPath!).view.usage;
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
		const nestedView = sessionStore.recordInstructionLoaded(bag.sessionFileAbsPath!, { absPath: absInstruction, text: nestedText });

		const textOf = (message: Message): string => {
			const content = Array.isArray(message.content) ? message.content : [];
			const first = content[0];
			return first?.type === "text" ? first.text : "";
		};
		const resultIndex = nestedView.messages.findIndex((message) => textOf(message) === "文件正文");
		const nestedIndex = nestedView.messages.findIndex((message) => textOf(message) === nestedText);
		check(
			"记录之后视图里多了一条紧跟 tool result 的 user 消息",
			resultIndex >= 0 && nestedIndex === resultIndex + 1,
			`${resultIndex} -> ${nestedIndex}`,
		);
		const nestedMessage = nestedView.messages[nestedIndex];
		check(
			"投影形状：role user、没有行 id、正文原样",
			nestedMessage?.role === "user" && nestedMessage.id === undefined && textOf(nestedMessage) === nestedText,
			JSON.stringify(nestedMessage),
		);
		check("懒加载谓词认得这条消息", nestedMessage !== undefined && nestedInstructionOf(nestedMessage));
		// 懒加载指示是状态行，没有消息体可依：投影读它自己那一行的时间（spec「投影」）。
		const instructionRow = (await rowsOf(bag.sessionFileAbsPath!)).filter((row) => row.type === "instruction").at(-1);
		check(
			"懒加载指示消息的时间就是它那一行的时间",
			nestedMessage !== undefined && instructionRow !== undefined && nestedMessage.timestamp === Date.parse(instructionRow.timestamp),
			`${nestedMessage?.timestamp} vs 行 ${instructionRow?.timestamp}`,
		);
		check(
			"视图的 loadedInstructions 含该文件",
			nestedView.loadedInstructions.length === 1 && nestedView.loadedInstructions[0] === absInstruction,
			JSON.stringify(nestedView.loadedInstructions),
		);
		const reloaded = sessionStore.load(bag.sessionFileAbsPath!).view;
		check(
			"重新 load 之后 loadedInstructions 仍然含它（推导量，不是持久字段）",
			reloaded.loadedInstructions.length === 1 && reloaded.loadedInstructions[0] === absInstruction,
			JSON.stringify(reloaded.loadedInstructions),
		);
		check(
			"记录动词返回的视图就是重放",
			JSON.stringify(nestedView.messages) === JSON.stringify(reloaded.messages) &&
				nestedView.leafId === reloaded.leafId &&
				JSON.stringify(nestedView.loadedInstructions) === JSON.stringify(reloaded.loadedInstructions),
		);
		sessionManager.adoptView(bag, nestedView);
		checkViewAligned("adoptView 之后，袋的 loadedInstructions 与 messages 和重放一致", bag, reloaded);
		check(
			"adoptView 之后袋的 loadedInstructions 与视图一致",
			JSON.stringify(bag.loadedInstructions) === JSON.stringify(nestedView.loadedInstructions) &&
				JSON.stringify(bag.messages) === JSON.stringify(nestedView.messages),
		);

		// 压缩把该行切掉：切口之前的懒加载行跟着消失，「已加载」是推导量，于是它同一刻变空——
		// 那个目录重新算「没加载」，下次再被碰到会重新读盘。
		const afterQuestion = userMessage("压缩之后的新问题", 5);
		const after = sessionManager.appendMessage(bag, afterQuestion);
		await checkRowTimeFollowsMessage(
			"懒加载会话里的追加：行的 timestamp 等于消息体的 timestamp",
			bag.sessionFileAbsPath!,
			afterQuestion,
			after,
		);
		const compacted = sessionStore.recordCompaction(bag.sessionFileAbsPath!, { summary: "摘要", firstKeptId: after.id, tokensBefore: 10 });
		sessionManager.adoptView(bag, compacted);
		check(
			"压缩切掉懒加载行之后，视图里没有那条消息了",
			compacted.messages.every((message) => textOf(message) !== nestedText),
			JSON.stringify(compacted.messages.map(textOf)),
		);
		check("切口之后 loadedInstructions 为空", compacted.loadedInstructions.length === 0, JSON.stringify(compacted.loadedInstructions));
		const summaryMessage = compacted.messages[0];
		check(
			"nestedInstructionOf 对压缩摘要消息回答 false",
			summaryMessage !== undefined && compactionSummaryOf(summaryMessage) !== undefined && !nestedInstructionOf(summaryMessage),
			JSON.stringify(summaryMessage),
		);
	}

} finally {
	await rm(storeRoot, { recursive: true, force: true });
	await rm(root, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nledger view ok\n" : `\n${failures} ledger-view check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
