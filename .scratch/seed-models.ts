// 给 smoke-api 的临时服务器种一行模型（它假设目标服务器上已有可用的行）。用完即删。
import { join } from "node:path";
import { ModelManager } from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";

const home = process.env.MY_AGENT_HOME;
if (home === undefined || home === "") throw new Error("MY_AGENT_HOME is required");

new ModelManager({ agentRepository: new AgentFileStore({ home, storeDir: join(home, "sessions") }) }).replaceRows([
	{
		name: "anthropic",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "unused-by-the-scripted-transport",
		id: "claude-sonnet-4-5",
		contextWindow: 200_000,
		maxTokens: 8_192,
	},
]);
process.stdout.write("seeded\n");
