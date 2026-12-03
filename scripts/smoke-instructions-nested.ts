// Nested instructions smoke：cwd 之下的项目指示按需进对话（ADR-0101）。
//
// 主接缝是一次真实运行 + 它的账本与请求：真 `AgentFileStore`、临时目录当 cwd、`createFakeTransport`
// 脚本化模型。断言全部落在外部行为上——下一条请求的 messages 里有什么、账本文件里有什么、快照里
// 有什么、哪些事件发出去了——不对私有方法说话。装置与 `smoke-prompt-content.ts`（请求形状 + 快照）
// 和 `smoke-tools.ts`（工具批执行 + 压缩）同形。
//
// 不需要供应商密钥：模型端口从队列作答，agent home 与工作目录都是临时目录。
// 运行：node scripts/smoke-instructions-nested.ts
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
	compactionSummaryOf,
	createToolManager,
	ModelManager,
	nestedInstructionOf,
	openAgent,
	SessionManager,
	type AgentSessionEvent,
	type Context,
	type Message,
	type ModelConfig,
	type ToolCall,
} from "@my-agent/domain";
import { AgentFileStore, sessionTranscriptPath } from "@my-agent/infra";
import { maybeCompact, messagesOf } from "./agent-internals.ts";
import { createFakeTransport, fakeAssistantMessage, fakeToolCall, type FakeResponseStep } from "./fake-transport.ts";

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

const ROW: ModelConfig = {
	name: "faux",
	baseUrl: "http://127.0.0.1:1/v1",
	apiKey: "unused-by-the-scripted-transport",
	id: "faux-1",
	contextWindow: 128_000,
	maxTokens: 16_384,
};

/** 压缩场景的模型行：窗口压到 4k，触发线（window / 2）才够低，脚本化的一次压缩真的会发生。 */
const SMALL_ROW: ModelConfig = {
	name: "small",
	baseUrl: "http://127.0.0.1:1/v1",
	apiKey: "unused-by-the-scripted-transport",
	id: "small-1",
	contextWindow: 4_000,
	maxTokens: 2_048,
};

const SELECTION = { model: ROW.name, modelId: ROW.id };

const root = await mkdtemp(join(tmpdir(), "my-agent-nested-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-nested--store-"));
const outsideRoot = await mkdtemp(join(tmpdir(), "my-agent-nested--outside-"));
const home = join(root, "home");
await mkdir(home, { recursive: true });

// —— 夹具：cwd 之下三层指示、超大的两份、一个只该由启动集覆盖的根文件、一个 cwd 之外的 ——
await mkdir(join(root, "packages", "web", "src", "deep"), { recursive: true });
await mkdir(join(root, "packages", "tools"), { recursive: true });
await mkdir(join(root, "bigdir"), { recursive: true });
await mkdir(join(root, "cjksmall"), { recursive: true });
await mkdir(join(root, "cjkbig"), { recursive: true });
await writeFile(join(root, "AGENTS.md"), "# repo rules\n\nROOT-INSTRUCTION-MARKER\n", "utf8");
await writeFile(join(root, "packages", "web", "CLAUDE.md"), "# web package\n\nWEB-PACKAGE-RULE\n", "utf8");
await writeFile(join(root, "packages", "web", "src", "CLAUDE.md"), "# web src\n\nWEB-SRC-RULE\n", "utf8");
await writeFile(join(root, "packages", "web", "src", "deep", "CLAUDE.md"), "# deep\n\nWEB-DEEP-RULE\n", "utf8");
await writeFile(join(root, "packages", "tools", "CLAUDE.md"), "# tools\n\nTOOLS-RULE\n", "utf8");
await writeFile(join(root, "packages", "tools", "other.ts"), "export const other = 1;\n", "utf8");
await writeFile(join(root, "packages", "web", "src", "a.ts"), "export const a = 1;\n", "utf8");
await writeFile(join(root, "packages", "web", "src", "b.ts"), "export const b = 1;\n", "utf8");
await writeFile(join(root, "packages", "web", "src", "deep", "file.ts"), "export const deep = 1;\n", "utf8");
await writeFile(join(root, "bigdir", "file.ts"), "export const big = 1;\n", "utf8");
const BIG_BODY = "A".repeat(40_000);
await writeFile(join(root, "bigdir", "CLAUDE.md"), `${BIG_BODY}TAIL-BEYOND-LIMIT`, "utf8");
// 25,000 个字符（其中 24,986 个是 CJK，UTF-8 约 75 KB 字节）：超过旧实现在 `collectBelow` 上沿用的
// 64 KiB 字节上限，却远在 40,000 字符政策之内——按 ADR-0101 它该整份进来。
const CJK_SMALL_BODY = `${"规".repeat(24_986)}CJK-SMALL-TAIL`;
// 45,000 个宽字符：超过单份 40,000 字符的上限，截断后尾部标记不该出现。
const CJK_BIG_BODY = `${"宽".repeat(44_988)}CJK-BIG-TAIL`;
await writeFile(join(root, "cjksmall", "file.ts"), "export const cjkSmall = 1;\n", "utf8");
await writeFile(join(root, "cjksmall", "CLAUDE.md"), `${CJK_SMALL_BODY}\n`, "utf8");
await writeFile(join(root, "cjkbig", "file.ts"), "export const cjkBig = 1;\n", "utf8");
await writeFile(join(root, "cjkbig", "CLAUDE.md"), `${CJK_BIG_BODY}\n`, "utf8");
await writeFile(join(outsideRoot, "CLAUDE.md"), "# outside\n\nOUTSIDE-RULE\n", "utf8");
await writeFile(join(outsideRoot, "foo.ts"), "export const outside = 1;\n", "utf8");

const store = new AgentFileStore({ home, storeDir: storeRoot });
const sessionManager = new SessionManager({ agentRepository: store });
const toolManager = createToolManager({ agentRepository: store });
// 每一次工具批都不进审批闸：本 smoke 只说懒加载，审批停驻会截断批后的那一步。
toolManager.applyToolDefaults({ approval: { read: false, write: false, edit: false, glob: false, grep: false, bash: false } });
const modelManager = new ModelManager({ agentRepository: store });
modelManager.replaceRows([ROW, SMALL_ROW]);

const fake = createFakeTransport();
fake.setResponses([]);

/** 每个请求的 context，按发出顺序；`capture` 把「这一次回答之前模型看到的形状」留下来。 */
const sentContexts: Context[] = [];

/**
 * 正在跑的那一次请求属于哪个会话——窗口断言的比对对象（`prompt` / `birth` 在发起运行之前设好）。
 *
 * 它只是这台脚本的记账，不进生产路径：窗口不在 live 半上，外部拿不到它，所以断言只能从端口收到的
 * 那一份里抓（ADR-0107 的不变量）。
 */
let assertSessionId: string | undefined;
let assertLabel = "";

/**
 * 步骤 05 的不变量（ADR-0107）：端口收到的那一份的**窗口段** == 同一会话文件此刻的重放投影，逐字段。
 *
 * 骨架是开头两条——system prompt 与启动集那条项目指示（这台夹具的 cwd 有 `AGENTS.md`，所以它一定
 * 在）——窗口从第三条起。system prompt 同时也是账本的第一行（ADR-0108），所以重放投影的开头要
 * 先摘掉它再与请求里的窗口段比。比对逐字段：`id`、`timestamp`、`arguments` 都在 JSON 里。
 */
function checkWindowMatchesReplay(context: Context): void {
	if (assertSessionId === undefined) return;
	const replayed = sessionManager.viewOf(sessionManager.open(assertSessionId)).messages;
	const replayedMessages = replayed[0]?.role === "system" ? replayed.slice(1) : replayed;
	const received = context.messages;
	const startup = received[1];
	const hasStartup =
		startup !== undefined &&
		startup.role === "user" &&
		firstTextOf(startup).includes("ROOT-INSTRUCTION-MARKER");
	check(
		`窗口 == 重放投影（${assertLabel}）`,
		received[0]?.role === "system" && hasStartup && JSON.stringify(received.slice(2)) === JSON.stringify(replayedMessages),
		JSON.stringify({ received: received.length - 2, replayed: replayedMessages.length }),
	);
}

const capture = (message: ReturnType<typeof fakeAssistantMessage>): FakeResponseStep => {
	return (context) => {
		checkWindowMatchesReplay(context);
		sentContexts.push(context);
		return message;
	};
};

const answer = (text = "已经看过这些文件了"): FakeResponseStep => capture(fakeAssistantMessage(text));

/** 一条带工具调用的 assistant 回答：下一轮请求就是它执行完之后的那一次。 */
const toolTurn = (...calls: ToolCall[]): ReturnType<typeof fakeAssistantMessage> =>
	fakeAssistantMessage(calls, { stopReason: "toolUse" });

const firstTextOf = (message: Message): string => {
	if (typeof message.content === "string") return message.content;
	const first = message.content[0];
	return first?.type === "text" ? first.text : "";
};

/** 懒加载行投影出的消息：判据用 domain 导出的共享谓词，测试不重写一份比实现更松的。 */
const nestedOf = (context: Context | undefined): Message[] => (context?.messages ?? []).filter(nestedInstructionOf);
const nestedTexts = (context: Context | undefined): string[] => nestedOf(context).map(firstTextOf);
const nestedIndexes = (context: Context | undefined): number[] =>
	(context?.messages ?? []).flatMap((message, index) => (nestedInstructionOf(message) ? [index] : []));

const indexOfResult = (context: Context | undefined, toolCallId: string): number =>
	(context?.messages ?? []).findIndex((message) => message.role === "toolResult" && message.toolCallId === toolCallId);

interface LedgerLine {
	type: string;
	absPath?: string;
	text?: string;
}

/** 账本文件的原样行，只取懒加载行——行数断言对盘上的 JSONL 作答，不经过投影。 */
function instructionLines(absJsonl: string): LedgerLine[] {
	return readFileSync(absJsonl, "utf8")
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as LedgerLine)
		.filter((line) => line.type === "instruction");
}

const absJsonlOf = (id: string): string => sessionTranscriptPath(id, storeRoot);

const loadedOf = (id: string): string[] => sessionManager.viewOf(sessionManager.open(id)).loadedInstructions;

/** 出生一个会话（只有一次普通回答），随后的事件订阅与 prompt 都针对它。 */
async function birth(): Promise<string> {
	fake.setResponses([fakeAssistantMessage("ready")]);
	// 出生的那条回答是普通消息（不是 `capture` 步），所以这一趟没有可断言的请求；先清掉上一场的记账，
	// 免得将来把出生也改成 `capture` 时拿着上一条会话的文件去比。
	assertSessionId = undefined;
	const id = await agent.createAndPrompt(root, "会话出生", undefined, SELECTION);
	assertSessionId = id;
	assertLabel = "会话出生";
	return id;
}

async function prompt(
	id: string,
	responses: FakeResponseStep[],
	text: string,
	options: { model?: string; modelId?: string } = {},
): Promise<void> {
	fake.setResponses(responses);
	assertSessionId = id;
	assertLabel = text;
	await agent.prompt(id, text, options);
}

let agent: Awaited<ReturnType<typeof openAgent>>;
const eventList: AgentSessionEvent[] = [];

try {
	const session = sessionManager.createSession(root);
	sessionManager.appendMessage(session, { role: "user", content: [{ type: "text", text: "会话出生" }], timestamp: 1 });
	agent = await openAgent({ session, modelPort: fake.modelPort, agentRepository: store, toolManager });

	// ------------------------------------------------------------------ 1. 子目录 + 位置 + 快照 + 事件
	process.stdout.write("读子目录文件：reminder 就在 tool result 之后，快照里看不到，事件带相对路径\n");
	{
		const id = await birth();
		eventList.length = 0;
		agent.subscribe({}, id, { event: (event) => eventList.push(event) });
		const before = sentContexts.length;
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/src/a.ts" }, { id: "call-a" }))),
			answer(),
		], "读一下这个文件");
		const [first, second] = sentContexts.slice(before);
		check("第一次请求里还没有懒加载块", nestedOf(first).length === 0, JSON.stringify(nestedTexts(first)));
		check(
			"下一条请求里出现该目录链的两份 reminder",
			nestedTexts(second).length === 2 &&
				nestedTexts(second)[0]?.includes("WEB-PACKAGE-RULE") === true &&
				nestedTexts(second)[1]?.includes("WEB-SRC-RULE") === true,
			JSON.stringify(nestedTexts(second).map((text) => text.slice(0, 60))),
		);
		const resultIndex = indexOfResult(second, "call-a");
		const reminderIndexes = nestedIndexes(second);
		check(
			"位置紧跟触发它的 tool result（第一份在 result + 1）",
			resultIndex >= 0 && reminderIndexes[0] === resultIndex + 1,
			`result ${resultIndex}, reminders ${JSON.stringify(reminderIndexes)}`,
		);
		check("快照 messages 里看不到这条懒加载消息", !messagesOf(agent.snapshot(id)).some(nestedInstructionOf));
		const loadedPaths = eventList.flatMap((event) => (event.type === "instruction_loaded" ? [event.path] : []));
		check(
			"instruction_loaded 事件发出且带相对路径（与启动集同一口径）",
			loadedPaths.join() === "packages/web/CLAUDE.md,packages/web/src/CLAUDE.md",
			JSON.stringify(loadedPaths),
		);
	}

	// ------------------------------------------------------------------ 2. 同一目录第二次读：不重复
	process.stdout.write("同一目录第二次读：账本行数不变、下一条请求里不重复\n");
	{
		const id = await birth();
		const before = sentContexts.length;
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/src/a.ts" }, { id: "call-b1" }))),
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/src/b.ts" }, { id: "call-b2" }))),
			answer(),
		], "读两个文件");
		const [first, second, third] = sentContexts.slice(before);
		check("第一次读之后的一轮请求已经带上两份", nestedOf(second).length === 2, JSON.stringify(nestedTexts(second).map((text) => text.slice(0, 40))));
		check("第二次读之后的一轮请求里仍然只有两份（没有重复）", nestedOf(third).length === 2, JSON.stringify(nestedTexts(third).map((text) => text.slice(0, 40))));
		check("账本里仍然只有两行懒加载记录", instructionLines(absJsonlOf(id)).length === 2, JSON.stringify(instructionLines(absJsonlOf(id)).map((line) => line.absPath)));
		check("第一次请求里还没有懒加载块", nestedOf(first).length === 0);
	}

	// ------------------------------------------------------------------ 3. 三层嵌套：一次带出、由远及近
	process.stdout.write("三层嵌套：一次带出多层，顺序由远及近\n");
	{
		const id = await birth();
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/src/deep/file.ts" }, { id: "call-c" }))),
			answer(),
		], "读最深那一层");
		const texts = nestedTexts(sentContexts.at(-1));
		check(
			"一次工具调用把三层都带进来，浅的在前、最后一份最具体",
			texts.length === 3 &&
				texts[0]?.includes("WEB-PACKAGE-RULE") === true &&
				texts[1]?.includes("WEB-SRC-RULE") === true &&
				texts[2]?.includes("WEB-DEEP-RULE") === true,
			JSON.stringify(texts.map((text) => text.slice(0, 40))),
		);
	}

	// ------------------------------------------------------------------ 4. cwd 自己那一层：不新增
	process.stdout.write("读 cwd 自己那一层的文件：不新增懒加载行\n");
	{
		const id = await birth();
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "AGENTS.md" }, { id: "call-d" }))),
			answer(),
		], "读根目录那份规矩");
		check(
			"读 cwd 自己的文件不触发懒加载（它属于启动集）",
			nestedOf(sentContexts.at(-1)).length === 0 && instructionLines(absJsonlOf(id)).length === 0,
			JSON.stringify(nestedTexts(sentContexts.at(-1)).map((text) => text.slice(0, 40))),
		);
	}

	// ------------------------------------------------------------------ 5. cwd 之外：不新增
	process.stdout.write("读 cwd 之外的文件：绝对路径与 .. 都不加载\n");
	{
		const id = await birth();
		const absOutside = join(outsideRoot, "foo.ts");
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: absOutside }, { id: "call-e1" }))),
			answer(),
		], "读别的目录里的文件");
		check(
			"绝对路径指向 cwd 之外时不加载",
			nestedOf(sentContexts.at(-1)).length === 0 && instructionLines(absJsonlOf(id)).length === 0,
			JSON.stringify(nestedTexts(sentContexts.at(-1)).map((text) => text.slice(0, 40))),
		);
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: relative(root, absOutside) }, { id: "call-e2" }))),
			answer(),
		], "用 .. 走出去读");
		check(
			"用 .. 走出 cwd 后也不加载",
			nestedOf(sentContexts.at(-1)).length === 0 && instructionLines(absJsonlOf(id)).length === 0,
			JSON.stringify(nestedTexts(sentContexts.at(-1)).map((text) => text.slice(0, 40))),
		);
	}

	// ------------------------------------------------------------------ 6. 同一批同目录 + write/edit 触发
	process.stdout.write("同一批里两个调用指向同一目录：只加载一次；write / edit 也算碰过\n");
	{
		const id = await birth();
		await prompt(id, [
			capture(toolTurn(
				fakeToolCall("write", { path: "packages/tools/new.ts", content: "alpha\n" }, { id: "call-f1" }),
				fakeToolCall("edit", { path: "packages/tools/new.ts", old_string: "alpha", new_string: "beta" }, { id: "call-f2" }),
			)),
			answer(),
		], "在这个目录里写一个文件再改它");
		const texts = nestedTexts(sentContexts.at(-1));
		check(
			"同一批两个调用指向同一目录，只落一行、请求里只有一份",
			texts.length === 1 && texts[0]?.includes("TOOLS-RULE") === true && instructionLines(absJsonlOf(id)).length === 1,
			JSON.stringify(texts.map((text) => text.slice(0, 40))),
		);
		check("write / edit 也触发加载", texts[0]?.includes(`### ${join(root, "packages", "tools", "CLAUDE.md")}`) === true, JSON.stringify(texts.map((text) => text.slice(0, 40))));
	}

	// ------------------------------------------------------------------ 7. grep / glob / bash：不触发
	process.stdout.write("grep / glob / bash：一个都不加载\n");
	{
		const id = await birth();
		await prompt(id, [
			capture(toolTurn(
				fakeToolCall("grep", { pattern: "export", path: "packages/web/src" }, { id: "call-g1" }),
				fakeToolCall("glob", { pattern: "**/*.ts", path: "packages/web" }, { id: "call-g2" }),
				fakeToolCall("bash", { command: `echo nested-smoke` }, { id: "call-g3" }),
			)),
			answer(),
		], "只用搜索和 shell 碰这个目录");
		check(
			"grep / glob / bash 都不触发懒加载",
			nestedOf(sentContexts.at(-1)).length === 0 && instructionLines(absJsonlOf(id)).length === 0,
			JSON.stringify(nestedTexts(sentContexts.at(-1)).map((text) => text.slice(0, 40))),
		);
	}

	// ------------------------------------------------------------------ 8. 失败的工具调用：照样触发
	process.stdout.write("失败的工具调用：照样加载（模型已经指到那个目录）\n");
	{
		const id = await birth();
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/does-not-exist.ts" }, { id: "call-h" }))),
			answer(),
		], "读一个不存在的文件");
		const result = (sentContexts.at(-1)?.messages ?? []).find(
			(message) => message.role === "toolResult" && message.toolCallId === "call-h",
		);
		check(
			"工具失败（isError）也触发懒加载：模型已经进入到那个目录",
			result?.role === "toolResult" &&
				result.isError === true &&
				nestedTexts(sentContexts.at(-1)).some((text) => text.includes("WEB-PACKAGE-RULE")) &&
				instructionLines(absJsonlOf(id)).length === 1,
			JSON.stringify({
				isError: result?.role === "toolResult" ? result.isError : undefined,
				nested: nestedTexts(sentContexts.at(-1)).map((text) => text.slice(0, 40)),
				lines: instructionLines(absJsonlOf(id)).length,
			}),
		);
	}

	// ------------------------------------------------------------------ 9. 超大文件：截断 + 指路；字节上限不先于字符政策
	process.stdout.write("超大文件：只送开头 40k，接一句指路；字节上限不先于 40k 字符政策\n");
	{
		const id = await birth();
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "bigdir/file.ts" }, { id: "call-i" }))),
			answer(),
		], "读一个很大的指示文件");
		const texts = nestedTexts(sentContexts.at(-1));
		const absBig = join(root, "bigdir", "CLAUDE.md");
		const expectedNotice = `[... truncated: use the read tool to read the rest of ${absBig}]`;
		check(
			"正文只送开头 40,000 字符，并附「剩下的用 read 取」那句",
			texts.length === 1 &&
				texts[0]?.includes(BIG_BODY) === true &&
				texts[0]?.includes(expectedNotice) === true &&
				texts[0]?.includes("TAIL-BEYOND-LIMIT") === false,
			JSON.stringify({ length: texts[0]?.length, notice: texts[0]?.includes(expectedNotice), tail: texts[0]?.includes("TAIL-BEYOND-LIMIT") }),
		);
		check("落账的就是截断后的那一份", instructionLines(absJsonlOf(id))[0]?.text?.includes(expectedNotice) === true);

		// 字节上限不能先于 40,000 字符政策咬住一份合法的指示（ADR-0101）：25,000 个 CJK 字符约 75 KB，
		// 超过旧实现在 `collectBelow` 上沿用的 64 KiB 字节上限，却远在 40k 字符之内——它该整份进来。
		const cjkSmallId = await birth();
		await prompt(cjkSmallId, [
			capture(toolTurn(fakeToolCall("read", { path: "cjksmall/file.ts" }, { id: "call-i2" }))),
			answer(),
		], "读一份约 75 KB 的 CJK 指示");
		const cjkSmallTexts = nestedTexts(sentContexts.at(-1));
		check(
			"25,000 个 CJK 字符（约 75 KB 字节）整份进来、没有指路句",
			cjkSmallTexts.length === 1 &&
				cjkSmallTexts[0]?.includes(CJK_SMALL_BODY) === true &&
				cjkSmallTexts[0]?.includes("CJK-SMALL-TAIL") === true &&
				cjkSmallTexts[0]?.includes("[... truncated") === false,
			JSON.stringify({ length: cjkSmallTexts[0]?.length, tail: cjkSmallTexts[0]?.includes("CJK-SMALL-TAIL"), truncated: cjkSmallTexts[0]?.includes("[... truncated") }),
		);

		// 45,000 个宽字符超过 40,000 字符：截断到 40,000 字符 + 指路句，尾部标记不出现。
		const cjkBigId = await birth();
		await prompt(cjkBigId, [
			capture(toolTurn(fakeToolCall("read", { path: "cjkbig/file.ts" }, { id: "call-i3" }))),
			answer(),
		], "读一份 45,000 字符的宽字符指示");
		const cjkBigTexts = nestedTexts(sentContexts.at(-1));
		const absCjkBig = join(root, "cjkbig", "CLAUDE.md");
		check(
			"45,000 个宽字符截断到 40,000 字符 + 指路句，尾部标记不出现",
			cjkBigTexts.length === 1 &&
				cjkBigTexts[0]?.includes("宽".repeat(40_000)) === true &&
				cjkBigTexts[0]?.includes(`[... truncated: use the read tool to read the rest of ${absCjkBig}]`) === true &&
				cjkBigTexts[0]?.includes("CJK-BIG-TAIL") === false,
			JSON.stringify({ length: cjkBigTexts[0]?.length, tail: cjkBigTexts[0]?.includes("CJK-BIG-TAIL") }),
		);
	}

	// ------------------------------------------------------------------ 10. 压缩之后：行离开视图，再碰重新读盘
	process.stdout.write("脚本化一次压缩：懒加载行离开视图，再碰同目录读到新版本\n");
	{
		const id = await birth();
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/src/a.ts" }, { id: "call-j1" }))),
			answer(),
		], "先碰一次这个目录", { model: SMALL_ROW.name, modelId: SMALL_ROW.id });
		const linesBefore = instructionLines(absJsonlOf(id)).length;
		// 手动推过触发线。体量必须落在**可摘要**的内容上：ADR-0100 的检查点把「用户原话」逐字保留，
		// 所以放一条很长的 user 消息反而过不了「没变小就不写」的闸门（它要么被逐字留下，要么就是被
		// 保留的那个 turn）。这里放一条很长的 assistant 回复（它进摘要），再补一条短 user 消息当切点。
		sessionManager.appendMessage(sessionManager.open(id), fakeAssistantMessage("Y".repeat(40_000)));
		sessionManager.appendMessage(sessionManager.open(id), {
			role: "user",
			content: [{ type: "text", text: "继续" }],
			timestamp: Date.now(),
		});
		fake.setResponses([fakeAssistantMessage("前情摘要")]);
		await maybeCompact(agent, id, Date.now());
		const compacted = sessionManager.open(id);
		const compactedView = sessionManager.viewOf(compacted);
		const head = compactedView.messages[0];
		// system prompt 是账本第一行、压缩不折叠它（ADR-0108）：摘要排在它之后。
		check(
			"脚本化的压缩确实发生（视图以 system、然后摘要开头）",
			head?.role === "system" && compactionSummaryOf(compactedView.messages[1]!) !== undefined,
			JSON.stringify(compactedView.messages.slice(0, 3).map(firstTextOf)),
		);
		check(
			"压缩之后懒加载行离开视图、「已加载」为空",
			compactedView.loadedInstructions.length === 0 && compactedView.messages.every((message) => !nestedInstructionOf(message)),
			JSON.stringify(compactedView.loadedInstructions),
		);
		await writeFile(join(root, "packages", "web", "CLAUDE.md"), "# web package v2\n\nNEW-WEB-RULE\n", "utf8");
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/src/a.ts" }, { id: "call-j2" }))),
			answer(),
		], "再碰一次这个目录", { model: ROW.name, modelId: ROW.id });
		const texts = nestedTexts(sentContexts.at(-1));
		check(
			"再碰同目录：重读盘，新内容进来且只有一份",
			texts.some((text) => text.includes("NEW-WEB-RULE")) &&
				texts.join("\n").includes("WEB-PACKAGE-RULE") === false &&
				texts.filter((text) => text.includes(`### ${join(root, "packages", "web", "CLAUDE.md")}`)).length === 1,
			JSON.stringify(texts.map((text) => text.slice(0, 40))),
		);
		check(
			"旧行还留在文件里，活跃链上的是新的那两份",
			instructionLines(absJsonlOf(id)).length === linesBefore + 2 && loadedOf(id).length === 2,
			`${instructionLines(absJsonlOf(id)).length} vs ${linesBefore + 2}; loaded ${loadedOf(id).length}`,
		);
	}

	// ------------------------------------------------------------------ 11. 分支回去：目录重新算未加载
	process.stdout.write("分支回到不含该行的位置：那个目录重新算未加载\n");
	{
		const id = await birth();
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/src/a.ts" }, { id: "call-k1" }))),
			answer(),
		], "先碰一次这个目录");
		const birthEntry = messagesOf(agent.snapshot(id)).find((message) => message.role === "user" && message.id !== undefined)?.id;
		if (birthEntry === undefined) throw new Error("the birth message did not carry an entry id");
		agent.branchTo(id, birthEntry, false);
		const branched = sessionManager.open(id);
		const branchedView = sessionManager.viewOf(branched);
		check(
			"分支之后活跃链上没有那条懒加载行，「已加载」为空",
			branchedView.loadedInstructions.length === 0 && branchedView.messages.every((message) => !nestedInstructionOf(message)),
			JSON.stringify(branchedView.loadedInstructions),
		);
		await prompt(id, [
			capture(toolTurn(fakeToolCall("read", { path: "packages/web/src/a.ts" }, { id: "call-k2" }))),
			answer(),
		], "在新分支上再碰一次");
		check(
			"再碰同目录时重新加载（旧分支上的行仍在文件里）",
			nestedOf(sentContexts.at(-1)).length === 2 && instructionLines(absJsonlOf(id)).length === 4 && loadedOf(id).length === 2,
			`${nestedOf(sentContexts.at(-1)).length} nested, ${instructionLines(absJsonlOf(id)).length} lines`,
		);
	}

} finally {
	await rm(root, { recursive: true, force: true });
	await rm(storeRoot, { recursive: true, force: true });
	await rm(outsideRoot, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nnested instructions ok\n" : `\n${failures} nested-instructions check(s) failed\n`);
process.exit(failures === 0 ? 0 : 1);
