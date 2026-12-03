// 验证 ADR-0108 的两半：Context 只剩 messages + toolDefinitions；system prompt 落成账本第一行、之后
// 从账本读；infra 按模型兼容性处理对话中段的 system 消息。运行：node .scratch/.../verify.ts
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	compactionSummaryOf,
	ContextManager,
	createAssistantMessageEventStream,
	createModel,
	createSessionAgent,
	createToolManager,
	ModelManager,
	SessionManager,
	type Context,
	type Message,
	type ModelPort,
} from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";
import { anthropicMessages } from "@my-agent/infra/llm";

let failures = 0;
function check(label: string, ok: boolean, detail?: string): void {
	process.stdout.write(`  ${ok ? "ok  " : "FAIL"} ${label}${detail === undefined ? "" : ` — ${detail}`}\n`);
	if (!ok) failures++;
}

const root = await mkdtemp(join(tmpdir(), "my-agent-verify-"));
const storeRoot = await mkdtemp(join(tmpdir(), "my-agent-verify-store-"));
try {
	const store = new AgentFileStore({ home: join(root, "home"), storeDir: storeRoot });
	const modelManager = new ModelManager({ agentRepository: store });
	modelManager.replaceRows([
		{ name: "verify", baseUrl: "http://127.0.0.1:1/v1", apiKey: "unused", id: "verify-model", contextWindow: 200_000, maxTokens: 4_096 },
	]);
	const sessionManager = new SessionManager({ agentRepository: store });
	const toolManager = createToolManager({ agentRepository: store });

	const sentContexts: Context[] = [];
	const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
	const modelPort: ModelPort = {
		request: (_model, context) => {
			sentContexts.push(structuredClone(context));
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => {
				const message = {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: "ok" }],
					api: "verify",
					model: "verify-model",
					usage,
					stopReason: "stop" as const,
					timestamp: Date.now(),
				};
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				stream.end(message);
			});
			return stream;
		},
	};

	const agent = await createSessionAgent({ agentRepository: store, modelPort });
	const firstId = await agent.createAndPrompt(root, "first question", undefined, {
		model: "verify",
		modelId: "verify-model",
	});
	const firstBag = sessionManager.open(firstId);
	const firstRows = (await readFile(firstBag.sessionFileAbsPath!, "utf8"))
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as { type: string; message?: Message });

	check("账本第一行是一条消息行", firstRows[0]?.type === "message", firstRows[0]?.type);
	check("而且它就是 system 消息", firstRows[0]?.message?.role === "system", firstRows[0]?.message?.role);
	const persistedSystem = firstRows[0]?.message?.role === "system" ? firstRows[0].message.content : "";
	check("system 里有工具段", typeof persistedSystem === "string" && persistedSystem.includes("## Tools"), String(persistedSystem).slice(0, 60));
	check("请求里第一条就是它", sentContexts[0]?.messages[0]?.role === "system");
	check(
		"请求里第一条与账本第一行逐字段相同",
		JSON.stringify(sentContexts[0]?.messages[0]) === JSON.stringify({ ...firstRows[0]!.message, id: firstRows[0]!.id }),
	);
	check("Context 只有两个字段", JSON.stringify(Object.keys(sentContexts[0] ?? {}).sort()) === JSON.stringify(["messages", "toolDefinitions"]));
	check(
		"客户端快照不把 system 画成一条 turn",
		agent.snapshot(firstId).messages.every((message) => message.role !== "system"),
		JSON.stringify(agent.snapshot(firstId).messages.map((message) => message.role)),
	);
	const definitions = sentContexts[0]?.toolDefinitions ?? [];
	check(
		"toolDefinitions 只有 name/description/parameters",
		definitions.length > 0 && definitions.every((d) => JSON.stringify(Object.keys(d).sort()) === JSON.stringify(["description", "name", "parameters"])),
		JSON.stringify(Object.keys(definitions[0] ?? {})),
	);

	// 第二次运行：system 从账本读，不再重拼（没有第二个 system 行、文本逐字节不变）。
	await agent.prompt(firstId, "second question");
	const secondRows = (await readFile(firstBag.sessionFileAbsPath!, "utf8"))
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as { type: string; message?: Message });
	const systemRowCount = secondRows.filter((row) => row.type === "message" && row.message?.role === "system").length;
	check("整个账本只有一条 system 行", systemRowCount === 1, String(systemRowCount));
	check(
		"两次请求的 system 文本逐字节相同",
		JSON.stringify(sentContexts[0]?.messages[0]) === JSON.stringify(sentContexts[1]?.messages[0]),
	);

	// —— 压缩之后 system prompt 仍在窗口最前（它不在对话里，检查点不能折叠它）。 ——
	const contextManager = new ContextManager({
		agentRepository: store,
		modelPort: modelPort,
	});
	const bag = sessionManager.open(firstId);
	const windowMessages = sessionManager.viewOf(bag).messages;
	const systemBeforeCompaction = windowMessages[0];
	const smallModel = createModel({
		name: "verify",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "unused",
		id: "verify-model",
		contextWindow: 100,
		maxTokens: 4_096,
	});
	const prepareOnce = () =>
		contextManager.prepare(
			{
				messages: windowMessages,
				leafId: bag.leafId,
				prefix: { messages: systemBeforeCompaction === undefined ? [] : [systemBeforeCompaction], toolDefinitions: [] },
				overheadTokens: 0,
				now: Date.now(),
				model: smallModel,
			},
			(entry) => {
				sessionManager.adoptEntry(bag, entry, windowMessages);
				if (entry.type === "compaction") {
					windowMessages.splice(0, windowMessages.length, ...sessionManager.viewOf(bag).messages);
				}
			},
		);
	const firstCompaction = await prepareOnce();
	check("压缩发生", firstCompaction.compaction !== undefined, JSON.stringify(firstCompaction));
	check(
		"压缩之后 system 仍是窗口第一条",
		windowMessages[0]?.role === "system" && windowMessages[0]?.id === systemBeforeCompaction?.id,
		JSON.stringify(windowMessages.map((message) => message.role)),
	);
	check(
		"重放投影同样把它排在最前",
		sessionManager.viewOf(bag).messages[0]?.id === systemBeforeCompaction?.id,
		JSON.stringify(sessionManager.viewOf(bag).messages.map((message) => message.role)),
	);
	check(
		"检查点紧随其后",
		compactionSummaryOf(windowMessages[1]!) !== undefined && windowMessages[1]?.id === undefined,
		JSON.stringify(windowMessages.slice(0, 2)),
	);
	const sentBeforeRefine = sentContexts.length;
	// 再长出一轮已结束的对话与一条进行中的问题，第二次压缩才有东西可折、并走精修变体。
	sessionManager.appendMessage(bag, {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "verify",
		model: "verify-model",
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
	});
	sessionManager.appendMessage(bag, { role: "user", content: "third question", timestamp: Date.now() });
	windowMessages.splice(0, windowMessages.length, ...sessionManager.viewOf(bag).messages);
	const secondCompaction = await prepareOnce();
	check("第二次压缩走精修", secondCompaction.compaction !== undefined, JSON.stringify(secondCompaction));
	const refineRequest = sentContexts[sentBeforeRefine];
	check(
		"精修请求的第一条是 system、第二条是上一份检查点",
		refineRequest?.messages[0]?.role === "system" &&
			compactionSummaryOf(refineRequest.messages[1]!) !== undefined,
		JSON.stringify((refineRequest?.messages ?? []).slice(0, 2).map((message) => message.role)),
	);

	// —— infra 的两条分支：不支持的模型把中段 system 并进开头；支持的模型原样发出。 ——
	const midContext = (): Context => ({
		messages: [
			{ role: "system", content: "ROOT PROMPT", timestamp: 0 },
			{ role: "user", content: "hello", timestamp: 1 },
			{ role: "system", content: "MID RULE", timestamp: 2 },
			{ role: "user", content: "again", timestamp: 3 },
		],
		toolDefinitions: [],
	});
	const captureBody = async (model: Parameters<typeof anthropicMessages.stream>[0]): Promise<Record<string, unknown>> => {
		let body: Record<string, unknown> = {};
		const capture = (async (_input: unknown, init?: RequestInit) => {
			body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			throw new Error("captured");
		}) as typeof fetch;
		await anthropicMessages
			.stream(model, midContext(), { apiKey: "secret", fetch: capture })
			.result()
			.catch(() => undefined);
		return body;
	};
	const unsupported = await captureBody({ name: "verify", baseUrl: "http://127.0.0.1:1/v1", apiKey: "unused", id: "verify-model", contextWindow: 200_000, maxTokens: 4_096, api: "anthropic-messages", input: ["text"] });
	const unsupportedMessages = unsupported.messages as { role: string }[];
	process.stdout.write(`  (unsupported body keys: ${Object.keys(unsupported).join(",")})\n`);
	check(
		"不支持的模型：中段 system 并进顶层 system",
		JSON.stringify(unsupported.system ?? []).includes("ROOT PROMPT") && JSON.stringify(unsupported.system ?? []).includes("MID RULE"),
		JSON.stringify(unsupported.system),
	);
	check(
		"不支持的模型：对话里没有 system",
		unsupportedMessages.every((message) => message.role !== "system"),
		JSON.stringify(unsupportedMessages.map((message) => message.role)),
	);
	const supported = await captureBody({ name: "verify", baseUrl: "http://127.0.0.1:1/v1", apiKey: "unused", id: "verify-model", contextWindow: 200_000, maxTokens: 4_096, api: "anthropic-messages", input: ["text"], compat: { supportsSystemMessages: true } });
	const supportedMessages = supported.messages as { role: string; content: unknown }[];
	check(
		"支持的模型：中段 system 原样在 messages 里",
		supportedMessages.some((message) => message.role === "system" && JSON.stringify(message.content).includes("MID RULE")),
		JSON.stringify(supportedMessages.map((message) => message.role)),
	);
	check(
		"支持的模型：顶层 system 仍只有开头那条",
		!JSON.stringify(supported.system ?? []).includes("MID RULE") && JSON.stringify(supported.system ?? []).includes("ROOT PROMPT"),
		JSON.stringify(supported.system),
	);

	await agent.closeAll();
} finally {
	await rm(root, { recursive: true, force: true });
	await rm(storeRoot, { recursive: true, force: true });
}
process.stdout.write(failures === 0 ? "\nverify ok\n" : `\n${failures} verification(s) failed\n`);
if (failures > 0) process.exitCode = 1;
