// Prompt content smoke：用户输入的内容口径（`UserContent`）在两条路上的一整条链——运行入口
// （`createAndPrompt` / `prompt`）与 REST 的请求解析。检查的是「文本与图片都到得了账本、到得了
// 模型请求」，以及空内容的两种既有语义（出生抛错、prompt 静默）。
//
// 不需要服务器与供应商密钥：模型端口是剧本化的替身，agent home 与工作目录都是临时目录。
// 运行：node scripts/smoke-prompt-content.ts
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createToolManager,
	ModelManager,
	openAgent,
	SessionManager,
	type Context,
	type ImageContent,
	type Message,
	type ModelConfig,
	type TextContent,
	type UserContent,
} from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";
import { birthRequest, promptRequest } from "../packages/trigger/src/controllers/requests.ts";
import { createFakeTransport, fakeAssistantMessage } from "./fake-transport.ts";
import { messagesOf } from "./agent-internals.ts";

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/** 一段合法的 1×1 PNG（解析器只校验 base64 的形状，图片内容真正发给谁由模型端口决定）。 */
const PNG_BASE64 = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
	0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49,
	0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xfc, 0xcf, 0xc0, 0x50, 0x0f, 0x00, 0x04, 0x85, 0x01, 0x80, 0x84, 0xa9,
	0x8c, 0x21, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]).toString("base64");

const imageOf = (mimeType = "image/png"): ImageContent => ({ type: "image", data: PNG_BASE64, mimeType });

const ROW: ModelConfig = {
	name: "faux",
	baseUrl: "http://127.0.0.1:1/v1",
	apiKey: "unused-by-the-scripted-transport",
	id: "faux-1",
	contextWindow: 128_000,
	maxTokens: 16_384,
};

/** 出生必带的选择：名字与 wire id 两半都由调用方给全（出生不替它挑默认行）。 */
const SELECTION = { model: ROW.name, modelId: ROW.id };

/** 一次请求收到的 context，按发出顺序；最后的 user 消息就是要断言的那条。 */
const sentContextList: Context[] = [];

const fake = createFakeTransport();
fake.setResponses([]);

/** 让下一次运行把它的请求交出来，并答完。 */
function answerNext(): void {
	fake.setResponses([
		(context) => {
			sentContextList.push(context);
			return fakeAssistantMessage("noted");
		},
	]);
}

const lastUserOf = (context: Context | undefined): Message | undefined =>
	context?.messages.filter((message) => message.role === "user").at(-1);

/** system 之后的第一条：项目指示那一条若在，就是它（ADR-0096）。 */
const firstNonSystem = (context: Context | undefined): Message | undefined =>
	context?.messages.find((message) => message.role !== "system");

const blocksOf = (message: Message | undefined): (TextContent | ImageContent)[] => {
	if (message === undefined || typeof message.content === "string") return [];
	return message.content;
};

const textOfMessage = (message: Message): string =>
	typeof message.content === "string"
		? message.content
		: message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

/** 模型收到的 system 文本：窗口第一条消息就是它（`Context` 自 ADR-0108 起只有 messages 与 toolDefinitions）。 */
const systemTextOf = (context: Context | undefined): string =>
	(context?.messages ?? []).filter((message) => message.role === "system").map(textOfMessage).join("\n\n");

const root = await mkdtemp(join(tmpdir(), "my-agent-prompt-content-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-prompt-content--store-"));
const home = join(root, "home");
await mkdir(home, { recursive: true });

try {
	const store = new AgentFileStore({ home, storeDir: storeRoot });
	const toolManager = createToolManager({ agentRepository: store });
	const modelManager = new ModelManager({ agentRepository: store });
	modelManager.replaceRows([ROW]);
	const sessionsManager = new SessionManager({ agentRepository: store });
	sessionsManager.applySessionDefaults({ model: ROW.name });
	const session = sessionsManager.createSession(root);
	const agent = await openAgent({ session, modelPort: fake.modelPort, agentRepository: store, toolManager });

	process.stdout.write("\n出生：文本与图片一起落账，并原样进请求\n");

	const userContent: UserContent = [{ type: "text", text: "look at this" }, imageOf()];
	answerNext();
	const id = await agent.createAndPrompt(root, userContent, undefined, SELECTION);

	const sentBirth = blocksOf(lastUserOf(sentContextList[0]));
	check(
		"模型收到的是文本块 + 图片块",
		sentBirth[0]?.type === "text" && sentBirth[0].text === "look at this" && sentBirth[1]?.type === "image",
		JSON.stringify(sentBirth.map((block) => block.type)),
	);
	const snapshot = agent.snapshot(id);
	const stored = blocksOf(messagesOf(snapshot).find((message) => message.role === "user"));
	check(
		"账本里也是同一对块（图片的 base64 原样在）",
		stored[0]?.type === "text" && stored[1]?.type === "image" && stored[1].data === PNG_BASE64,
		JSON.stringify(stored.map((block) => block.type)),
	);
	check("标题从第一个文本块派生", snapshot.title === "look at this", snapshot.title);

	process.stdout.write("\nprompt：只带图不带字也是合法的一条，空内容两条路各自的老语义\n");

	const beforeCount = messagesOf(agent.snapshot(id)).length;
	answerNext();
	await agent.prompt(id, [imageOf()]);
	const sentImageOnly = blocksOf(lastUserOf(sentContextList[1]));
	check("图片单独成条也进得了请求", sentImageOnly.length === 1 && sentImageOnly[0]?.type === "image");
	const afterImageOnly = agent.snapshot(id);
	const storedImageOnly = blocksOf(messagesOf(afterImageOnly).filter((message) => message.role === "user").at(-1));
	check(
		"账本里多了一条只有图片的消息",
		messagesOf(afterImageOnly).length > beforeCount && storedImageOnly.length === 1 && storedImageOnly[0]?.type === "image",
		JSON.stringify(storedImageOnly.map((block) => block.type)),
	);
	check("之后的消息不改名", afterImageOnly.title === "look at this", afterImageOnly.title);

	await agent.prompt(id, "   ");
	check("空白文本不写任何东西", messagesOf(agent.snapshot(id)).length === messagesOf(afterImageOnly).length);
	await agent.prompt(id, []);
	check("空数组也不写任何东西", messagesOf(agent.snapshot(id)).length === messagesOf(afterImageOnly).length);

	let birthRefused = false;
	try {
		await agent.createAndPrompt(root, [], undefined, SELECTION);
	} catch {
		birthRefused = true;
	}
	check("空的出生请求被拒绝", birthRefused);

	process.stdout.write("\n技能点名：user 消息逐字保留，system prompt 在出生时冻结（ADR-0108）\n");

	const skillDir = join(home, "skills", "deploy");
	await mkdir(skillDir, { recursive: true });
	await writeFile(
		join(skillDir, "SKILL.md"),
		"---\nname: deploy\ndescription: Deploy the service\n---\n\nRun the deploy script.\n",
		"utf8",
	);
	answerNext();
	await agent.prompt(id, [{ type: "text", text: "/deploy 帮我部署" }, imageOf()]);
	const sentSkill = blocksOf(lastUserOf(sentContextList[2]));
	check(
		"点名的 user 消息逐字保留",
		sentSkill[0]?.type === "text" && sentSkill[0].text === "/deploy 帮我部署",
		sentSkill[0]?.type === "text" ? sentSkill[0].text : "",
	);
	check("图片块留在原位", sentSkill[1]?.type === "image");
	const skillSystem = systemTextOf(sentContextList[2]);
	check(
		"system prompt 在出生时冻结：之后安装的技能与点名都不改写它",
		skillSystem === systemTextOf(sentContextList[0]) && !skillSystem.includes("Before acting"),
		skillSystem.slice(-400),
	);
	check(
		"技能正文不在请求的任何文本里",
		!JSON.stringify(sentContextList[2]).includes("Run the deploy script."),
		skillSystem.slice(-400),
	);

	process.stdout.write("\n项目指示：作为 <system-reminder> 的 user 消息前置，不进 system prompt、不进账本\n");

	// 上面几次请求时工作目录里还没有指示文件：system 之后的第一条就是真正的那条 prompt（ADR-0096 的
	// 无指示路径）。
	check("没有项目指示时请求不多一条消息", firstNonSystem(sentContextList[0])?.role === "user");

	await writeFile(join(root, "AGENTS.md"), "# repo rules\n\nAlways run the tests before you report.\n", "utf8");
	answerNext();
	await agent.prompt(id, "check the footer");
	const instructed = sentContextList.at(-1) as Context;
	const reminder = firstNonSystem(instructed);
	const reminderText = reminder !== undefined && typeof reminder.content === "string" ? reminder.content : "";
	check("请求的第一条是 user 消息", reminder?.role === "user", reminder?.role);
	check("它包在 <system-reminder> 里", reminderText.startsWith("<system-reminder>") && reminderText.endsWith("</system-reminder>"), reminderText.slice(0, 60));
	check(
		"指示文件的标签与正文都在里面",
		reminderText.includes("### AGENTS.md") && reminderText.includes("Always run the tests before you report."),
	);
	const systemText = instructed.system !== undefined && typeof instructed.system.content === "string" ? instructed.system.content : "";
	check("system prompt 里没有项目指示", !systemText.includes("Always run the tests before you report.") && !systemText.includes("### AGENTS.md"));
	check(
		"真正的那条 prompt 仍是最后一条 user 消息",
		blocksOf(lastUserOf(instructed))[0]?.type === "text" && blocksOf(lastUserOf(instructed))[0]?.text === "check the footer",
	);
	check(
		"账本里没有那一条（它只活在请求里）",
		!messagesOf(agent.snapshot(id)).some((message) => typeof message.content === "string" && message.content.includes("Always run the tests before you report.")),
	);

	process.stdout.write("\n项目指示：只认当前工作目录这一层，不向祖先爬\n");

	// 换一个工作目录：它是 root 的子目录，自己还没有指示文件。旧的收集会沿祖先爬到 root 那份
	// AGENTS.md 并把它带进请求；收窄之后请求里不该多出那一条。
	const nested = join(root, "nested-project");
	await mkdir(nested, { recursive: true });
	answerNext();
	const nestedId = await agent.createAndPrompt(nested, "inside the nested project", undefined, SELECTION);
	const nestedBirth = sentContextList.at(-1) as Context;
	const nestedBirthFirst = firstNonSystem(nestedBirth);
	const nestedBirthText = blocksOf(nestedBirthFirst).find((block) => block.type === "text")?.text ?? "";
	check(
		"祖先目录的 AGENTS.md 不再进请求",
		nestedBirthFirst?.role === "user" && nestedBirthText === "inside the nested project",
		JSON.stringify(nestedBirthFirst?.content).slice(0, 80),
	);
	check(
		"整条请求里都没有祖先那份指示的正文",
		!nestedBirth.messages.some((message) => JSON.stringify(message.content).includes("Always run the tests before you report.")),
	);

	// 同一层放一份：它仍是请求的第一条 user 消息，标签是相对当前工作目录的文件名（不是 `../AGENTS.md`）。
	await writeFile(join(nested, "AGENTS.md"), "# nested rules\n\nNested projects own their rules.\n", "utf8");
	answerNext();
	await agent.prompt(nestedId, "check the nested footer");
	const nestedInstructed = sentContextList.at(-1) as Context;
	const nestedReminder = firstNonSystem(nestedInstructed);
	const nestedReminderText = nestedReminder !== undefined && typeof nestedReminder.content === "string" ? nestedReminder.content : "";
	check(
		"当前工作目录里的那份仍是第一条 user 消息，标签是相对 cwd 的文件名",
		nestedReminder?.role === "user"
			&& nestedReminderText.startsWith("<system-reminder>")
			&& nestedReminderText.includes("### AGENTS.md")
			&& nestedReminderText.includes("Nested projects own their rules.")
			&& !nestedReminderText.includes("../AGENTS.md")
			&& !nestedReminderText.includes("Always run the tests before you report."),
		nestedReminderText.slice(0, 120),
	);

	process.stdout.write("\nREST 解析：text / images 合成内容，坏形状是 400\n");

	const parsed = promptRequest({ text: "with a picture", images: [{ data: PNG_BASE64, mimeType: "image/png" }] });
	check(
		"text + images 折成 blocks",
		Array.isArray(parsed.content)
			&& parsed.content.length === 2
			&& parsed.content[0]?.type === "text"
			&& parsed.content[1]?.type === "image",
		JSON.stringify(parsed.content),
	);
	const imageOnly = birthRequest({ images: [{ data: PNG_BASE64, mimeType: "image/png" }] });
	check("只有 images 的出生请求也合法", Array.isArray(imageOnly.content) && imageOnly.content.length === 1);
	const textOnly = promptRequest({ text: "plain" });
	check("只有 text 时内容就是那段字符串", textOnly.content === "plain");

	const refuses = (body: Record<string, unknown>): boolean => {
		try {
			promptRequest(body);
			return false;
		} catch {
			return true;
		}
	};
	check("既没有 text 也没有 images 被拒绝", refuses({}));
	check("空的 text 与空 images 被拒绝", refuses({ text: "  ", images: [] }));
	check("未知 MIME 被拒绝", refuses({ images: [{ data: PNG_BASE64, mimeType: "image/svg+xml" }] }));
	check("不是 base64 的 data 被拒绝", refuses({ images: [{ data: "not base64!", mimeType: "image/png" }] }));
	check("带 data: 前缀的 data 被拒绝", refuses({ images: [{ data: `data:image/png;base64,${PNG_BASE64}`, mimeType: "image/png" }] }));
	check("images 不是数组被拒绝", refuses({ text: "x", images: "one" }));
} finally {
	await rm(root, { recursive: true, force: true });
	await rm(storeRoot, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nprompt content ok\n" : `\n${failures} prompt content checks failed\n`);
process.exit(failures === 0 ? 0 : 1);
