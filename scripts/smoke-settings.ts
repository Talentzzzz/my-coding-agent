// Settings smoke：ADR-0019 组合视图（resolveSettings）的行为测试。
//
// ADR-0044 之后组合视图的输入是三个窄来源——ToolManager 的一次现读（toolDefaults）、模型目录的
// 一次现查（rows）、会话簇默认的一次现读（新会话默认：模型 ref、档位、模式指针）——本文件钉住的
// 就是这条解析链：模式指针（会话的 → 簇默认的）→ 工具集与审批基线、记录的选择 → 簇默认 → 内置
// 默认行 → 第一行，以及会话自己的增量叠在基线之上。
// 持有者各自文件（tools.json / sessions.json / models.json）的往返行为由 smoke-tool-settings /
// smoke-session-settings / smoke-model-manager 覆盖；这里驱动的是组合语义。
// 这里不触网，无需服务器和 provider key。
// 运行：node scripts/smoke-settings.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createToolManager,
	ModelManager,
	resolveSettings,
	SessionManager,
	type ModelConfig,
	type Session,
} from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

// --------------------------------- 两半组合：resolveSettings

process.stdout.write("\nsettings：session 的选择与各持有者的现读组合成下游用的那一份（ADR-0019）\n");

{
	const workRoot = mkdtempSync(join(tmpdir(), "my-agent-settings-resolve-"));
	const home = mkdtempSync(join(tmpdir(), "my-agent-settings-home-"));
	try {
		// 端口化后的构造（spec §5.2）：单端口（ADR-0036）一只 AgentFileStore——会话文件对仍在
		// workRoot/sessions，settings 半区落在临时 home，谁都不碰机器自己的文件。
		const repo = new AgentFileStore({ home, storeDir: join(workRoot, "sessions") });
		const sessionManager = new SessionManager({ agentRepository: repo });
		const known = ["read", "write", "edit", "glob", "grep", "bash"];
		const modelConfigList: ModelConfig[] = [
			{ id: "b-1", name: "b", baseUrl: "http://x/v1", contextWindow: 128_000, maxTokens: 8_192 },
			{ id: "a-1", name: "a", baseUrl: "http://x/v1", contextWindow: 128_000, maxTokens: 8_192 },
		];
		const toolManager = createToolManager({ agentRepository: repo });
		const modelManager = new ModelManager({ agentRepository: repo });
		modelManager.replaceRows(modelConfigList);
		// 组合的输入是各持有者的一次现读，与 agent 装配时的取法同形（ADR-0044：默认 ref 来自
		// 会话簇，目录只出行）。
		const modelView = (): { rows: readonly ModelConfig[] } => ({ rows: modelManager.getModelConfigList() });
		const defaults = () => sessionManager.sessionDefaults();
		const bag = (): Session => sessionManager.createSession(workRoot);

		// 会话记录了 b/high：组合出的模型行就是 b 那一行的完整事实——端点、窗口都随行而来，
		// 会话快照上仍然只有选择的名字与档位。
		const chosenSession = bag();
		sessionManager.setModel(chosenSession, "b", "b-1");
		sessionManager.setThinkingLevel(chosenSession, "high");
		const chosen = resolveSettings(sessionManager.recordOf(chosenSession), chosenSession.entries, toolManager.toolDefaults(), modelView(), defaults(), known);
		check("记录的选择解析到完整行", chosen.model.config.id === "b-1" && chosen.model.config.name === "b", JSON.stringify(chosen.model));
		check("档位原样带过来", chosen.model.thinkingLevel === "high", String(chosen.model.thinkingLevel));

		// 没记录的会话回落到会话簇的默认行；簇没指名时回落内置默认行，再其次第一行。
		const plain = bag();
		sessionManager.applySessionDefaults({ model: "a" });
		const withDefault = resolveSettings(sessionManager.recordOf(plain), plain.entries, toolManager.toolDefaults(), modelView(), defaults(), known);
		check("会话簇的默认行是第二级", withDefault.model.config.name === "a", withDefault.model.config.name);

		// 簇默认的档位：会话没记录时跟随簇默认；记录了自己的档位时自己的赢。
		sessionManager.applySessionDefaults({ thinkingLevel: "low" });
		const withLevel = resolveSettings(sessionManager.recordOf(plain), plain.entries, toolManager.toolDefaults(), modelView(), defaults(), known);
		check("没记录档位时跟随簇默认", withLevel.model.thinkingLevel === "low", String(withLevel.model.thinkingLevel));
		check("记录过的档位压住簇默认", chosen.model.thinkingLevel === "high", String(chosen.model.thinkingLevel));

		// 另一个 home：目录里有行、但簇从未指名默认——回落链的后两级在这里走。
		const plainHome = mkdtempSync(join(tmpdir(), "my-agent-settings-plain-"));
		try {
			const plainRepo = new AgentFileStore({ home: plainHome, storeDir: join(plainHome, "sessions") });
			const plainSessions = new SessionManager({ agentRepository: plainRepo });
			const plainModels = new ModelManager({ agentRepository: plainRepo });
			plainModels.replaceRows(modelConfigList);
			const plainView = (): { rows: readonly ModelConfig[] } => ({ rows: plainModels.getModelConfigList() });
			check("没指名时簇默认缺席", plainSessions.sessionDefaults().model === undefined, String(plainSessions.sessionDefaults().model));
			const fallback = resolveSettings(sessionManager.recordOf(plain), plain.entries, toolManager.toolDefaults(), plainView(), plainSessions.sessionDefaults(), known);
			check("目录里没有内置默认行时落到第一行", fallback.model.config.name === "b", fallback.model.config.name);
			check("簇没指名档位时档位缺席", fallback.model.thinkingLevel === undefined, String(fallback.model.thinkingLevel));

			// 一行都没有的机器得到占位行，而不是一次异常：拒绝发送的是传输层。
			plainModels.replaceRows([]);
			const empty = resolveSettings(sessionManager.recordOf(plain), plain.entries, toolManager.toolDefaults(), plainView(), plainSessions.sessionDefaults(), known);
			check("无行目录得到占位行", empty.model.config.name === "my-agent:unconfigured", empty.model.config.name);
		} finally {
			rmSync(plainHome, { recursive: true, force: true });
		}

		// 模式指针：ToolManager 的 modes 表是工具集与审批基线的唯一来处；表改了内容，指向它的会话跟着变。
		toolManager.applyToolDefaults({ tools: ["read", "bash"], modes: [{ name: "reader", tools: ["read"], approval: { bash: true } }] });
		const pointed = bag();
		sessionManager.setMode(pointed, "reader");
		const reader = resolveSettings(sessionManager.recordOf(pointed), pointed.entries, toolManager.toolDefaults(), modelView(), defaults(), known);
		check("指针解析出预设的工具集", JSON.stringify(reader.tools) === JSON.stringify(["read"]), JSON.stringify(reader.tools));
		check("座位就是指针", reader.mode === "reader", reader.mode);
		check("预设的审批是基线", reader.approval.bash === true && reader.approval.write === true, JSON.stringify(reader.approval));

		toolManager.applyToolDefaults({ modes: [{ name: "reader", tools: ["read", "grep"], approval: { bash: true } }] });
		check("表改了内容会话跟着变", JSON.stringify(resolveSettings(sessionManager.recordOf(pointed), pointed.entries, toolManager.toolDefaults(), modelView(), defaults(), known).tools) === JSON.stringify(["read", "grep"]));

		// 悬空的指针——模式被删了——读作默认，但指针保留在快照上：模式再出生时重新挂上。
		toolManager.applyToolDefaults({ modes: [] });
		const dangling = resolveSettings(sessionManager.recordOf(pointed), pointed.entries, toolManager.toolDefaults(), modelView(), defaults(), known);
		check("悬空的指针读作默认", dangling.mode === undefined && JSON.stringify(dangling.tools) === JSON.stringify(["read", "bash"]), JSON.stringify(dangling.tools));
		check("但指针保留在快照上", sessionManager.getRecordedToolConfig(pointed).mode === "reader", sessionManager.getRecordedToolConfig(pointed).mode);

		// 簇默认的指针（ADR-0044）：会话自己的指针缺席时，跟随簇默认指名的预设；会话指了名的，
		// 自己的赢。簇指针也悬空时读作内置默认。
		const follower = bag();
		sessionManager.applySessionDefaults({ mode: "reader" });
		toolManager.applyToolDefaults({ modes: [{ name: "reader", tools: ["read"], approval: {} }] });
		const followed = resolveSettings(sessionManager.recordOf(follower), follower.entries, toolManager.toolDefaults(), modelView(), defaults(), known);
		check("没指名的会话跟随簇默认模式", followed.mode === "reader" && JSON.stringify(followed.tools) === JSON.stringify(["read"]), JSON.stringify(followed));
		sessionManager.setMode(follower, "writer");
		toolManager.applyToolDefaults({ modes: [{ name: "writer", tools: ["write"], approval: {} }] });
		const own = resolveSettings(sessionManager.recordOf(follower), follower.entries, toolManager.toolDefaults(), modelView(), defaults(), known);
		check("指了名的会话用自己的指针", own.mode === "writer" && JSON.stringify(own.tools) === JSON.stringify(["write"]), JSON.stringify(own));
		toolManager.applyToolDefaults({ modes: [] });
		const danglingDefault = resolveSettings(sessionManager.recordOf(follower), follower.entries, toolManager.toolDefaults(), modelView(), defaults(), known);
		check("簇指针悬空也读作内置默认", danglingDefault.mode === undefined, String(danglingDefault.mode));
	} finally {
		rmSync(workRoot, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
}

process.stdout.write(failures === 0 ? "\nsettings ok\n" : `\n${failures} 项失败\n`);
process.exitCode = failures === 0 ? 0 : 1;
