// ModelManager smoke：对一个临时 agent home 里的真实 models.json 与旧 settings.json 驱动
// 模型目录操作，并检查这张票立住的几条性质——defaultModelSeeded 的逐键读时迁移（false 原样
// 搬运）、写前重读（手编不被回滚）、未知键原样保留。
//
// ADR-0044 之后 defaultModel 不再是模型簇的键：默认模型归会话簇（sessions.json 的 model 键，
// 迁移编排见 smoke-session-settings）。对模型簇而言盘上残留的 defaultModel 是一个未知键——
// 不读、不写、原样保留，这里把这条性质钉住。
// 写入经由同一个 ModelManager 完成，再用对相同路径的*全新*读读回，因此必须能穿过
// JSON.stringify → parse → coerceModelConfig 回来。
// 这里不触网，无需服务器和 provider key。
// 运行：node scripts/smoke-model-manager.ts
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isUnconfigured, ModelManager, type ModelConfig } from "@my-agent/domain";
import { AgentFileStore } from "@my-agent/infra";

/** models.json 的落盘位置——文件名知识随端口化归持有者（spec §4.2），smoke 自己拼布局契约的名字。 */
function modelsJsonPath(home: string): string {
	return join(home, "models.json");
}

/** legacy settings.json 的落盘位置（迁移源）。 */
function legacySettingsPath(home: string): string {
	return join(home, "settings.json");
}

/** 单端口 manager 构造（ADR-0036 的「一只 AgentRepository」）：AgentFileStore 指到临时家。 */
function modelsOf(home: string): ModelManager {
	return new ModelManager({ agentRepository: new AgentFileStore({ home, storeDir: join(home, "sessions") }) });
}

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

function row(overrides: Partial<ModelConfig> = {}): ModelConfig {
	return {
		name: "mine",
		baseUrl: "http://127.0.0.1:1/v1",
		apiKey: "secret",
		id: "wire-model",
		contextWindow: 64_000,
		maxTokens: 4_096,
		...overrides,
	};
}

/** 在临时 home 里写下 models.json（手编的样子：未知键也带上）。 */
function seedModelsFile(home: string, content: Record<string, unknown>): void {
	writeFileSync(modelsJsonPath(home), `${JSON.stringify(content, null, "\t")}\n`, "utf8");
}

/** 在临时 home 里写下旧 settings.json（迁移源）。 */
function seedLegacySettings(home: string, content: Record<string, unknown>): void {
	writeFileSync(legacySettingsPath(home), `${JSON.stringify(content, null, "\t")}\n`, "utf8");
}

function modelsDisk(home: string): Record<string, unknown> {
	return JSON.parse(readFileSync(modelsJsonPath(home), "utf8")) as Record<string, unknown>;
}

// ------------------------------------------------- 1. 首读迁移：缺键 + 旧文件带字段

process.stdout.write("\nmodels：首读把旧 settings.json 的 seeded 键捡进 models.json，model 不跟来\n");

{
	const home = mkdtempSync(join(tmpdir(), "my-agent-model-manager-"));
	try {
		seedLegacySettings(home, { model: "deepseek-flash", defaultModelSeeded: false, tools: ["read"] });
		const manager = modelsOf(home);

		// 缺文件 = 空目录，与今天的 getSessionRowList() 现行为一致——但迁移照做。
		check("缺文件时目录为空", manager.getModelConfigList().length === 0, JSON.stringify(manager.getModelConfigList()));
		check("seeded 标记从旧文件捡来", manager.modelSettings().defaultModelSeeded === false, JSON.stringify(manager.modelSettings()));

		// 迁移是磁盘事实：models.json 现在带着 seeded 键，false 原样保留（它是「要求重新种回」
		// 的写法，变成缺失会让这个请求无法表达）。只属于设置簇的 tools 不跟过来；model 也不跟
		// ——ADR-0044 之后它是会话簇的键，捡它的动作发生在 SessionManager 的迁移里。
		const disk = modelsDisk(home);
		check("磁盘上不写 defaultModel", !("defaultModel" in disk), JSON.stringify(disk));
		check("磁盘上的 false 原样保留", disk.defaultModelSeeded === false, JSON.stringify(disk.defaultModelSeeded));
		check("设置簇的字段不跟过来", !("tools" in disk), JSON.stringify(disk));
		check("models 包裹键就位", Array.isArray(disk.models), JSON.stringify(disk));

		// 旧文件永不删除、永不写入：原样躺在原地。
		const legacy = JSON.parse(readFileSync(legacySettingsPath(home), "utf8")) as Record<string, unknown>;
		check("旧 settings.json 原样未动", legacy.model === "deepseek-flash" && legacy.defaultModelSeeded === false && Array.isArray(legacy.tools), JSON.stringify(legacy));

		// 迁移过就是迁移过：删掉旧文件再建一只 manager，答案不回到 undefined。
		rmSync(legacySettingsPath(home), { force: true });
		check("旧文件删了迁移结果还在", modelsOf(home).modelSettings().defaultModelSeeded === false, JSON.stringify(modelsOf(home).modelSettings()));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

// ------------------------------------------------- 2. 已带键：旧文件被忽略；defaultModel 是未知键

process.stdout.write("\nmodels：models.json 已带的键压住旧文件；盘上残留的 defaultModel 被当作未知键保留\n");

{
	const home = mkdtempSync(join(tmpdir(), "my-agent-model-manager-"));
	try {
		// defaultModel（如今是未知键）与 defaultModelSeeded 都在——迁移按键逐个裁决，不是按文件。
		seedModelsFile(home, { models: [row()], defaultModel: "mine", defaultModelSeeded: undefined });
		seedLegacySettings(home, { model: "旧主人", defaultModelSeeded: true });
		const manager = modelsOf(home);
		// 迁移是读时迁移：先让持有者读一次，再对盘上的文件作断言。
		manager.modelSettings();

		const disk = modelsDisk(home);
		check("缺的 defaultModelSeeded 被捡走", disk.defaultModelSeeded === true, JSON.stringify(disk.defaultModelSeeded));
		// 未知键不读不写：迁移只补自己认识的键，defaultModel 原样躺着。
		check("残留的 defaultModel 原样保留", disk.defaultModel === "mine", JSON.stringify(disk));
		check("行原样还在", manager.getModelConfigList().length === 1, JSON.stringify(manager.getModelConfigList()));
		check("视图里没有默认 ref", manager.modelSettings().defaultModelSeeded === true && !("defaultModel" in manager.modelSettings()), JSON.stringify(manager.modelSettings()));

		// 另一半：seeded 已在——旧文件被完全忽略，一个字节都不写。
		const home2 = mkdtempSync(join(tmpdir(), "my-agent-model-manager-"));
		try {
			seedModelsFile(home2, { models: [], defaultModelSeeded: false, defaultModel: "已有主" });
			seedLegacySettings(home2, { model: "捡我", defaultModelSeeded: true });
			const other = modelsOf(home2);
			check("false 压住旧文件的 true", modelsDisk(home2).defaultModelSeeded === false, JSON.stringify(modelsDisk(home2)));
			check("seeded 已在时 defaultModel 不被动", modelsDisk(home2).defaultModel === "已有主", JSON.stringify(modelsDisk(home2)));
			check("目录照常可读", other.getModelConfigList().length === 0, JSON.stringify(other.getModelConfigList()));
		} finally {
			rmSync(home2, { recursive: true, force: true });
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

// ------------------------------------------------- 3. applyModelSettings：只动点名的键

process.stdout.write("\nmodels：applyModelSettings 只动点名键，未知键（含 defaultModel）原样保留\n");

{
	const home = mkdtempSync(join(tmpdir(), "my-agent-model-manager-"));
	try {
		seedModelsFile(home, {
			models: [row()],
			defaultModel: "mine",
			defaultModelSeeded: true,
			手编的未知键: { nested: "别动我" },
		});
		const manager = modelsOf(home);

		// 补丁只点名 seeded：未知键、defaultModel、行都不许挪。
		manager.applyModelSettings({ defaultModelSeeded: false });
		const disk = modelsDisk(home);
		check("点名的 seeded 落盘", disk.defaultModelSeeded === false, JSON.stringify(disk.defaultModelSeeded));
		check("没点名的 defaultModel 不动", disk.defaultModel === "mine", JSON.stringify(disk));
		check("未知键原样保留", JSON.stringify(disk["手编的未知键"]) === JSON.stringify({ nested: "别动我" }), JSON.stringify(disk["手编的未知键"]));
		check("行不动", manager.getModelConfigList().length === 1, JSON.stringify(manager.getModelConfigList()));

		// 空补丁什么都不写：没有 models.json 的 home 上不得凭空造出文件。
		const fresh = mkdtempSync(join(tmpdir(), "my-agent-model-manager-"));
		try {
			modelsOf(fresh).applyModelSettings({});
			modelsOf(fresh).applyModelSettings({ defaultModelSeeded: undefined });
			let exists = true;
			try {
				readFileSync(modelsJsonPath(fresh), "utf8");
			} catch {
				exists = false;
			}
			check("空补丁不造文件", !exists, String(exists));
		} finally {
			rmSync(fresh, { recursive: true, force: true });
		}
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

// ------------------------------------------------- 4. replaceRows：整表替换，键与未知键保留

process.stdout.write("\nmodels：replaceRows 整表替换行，defaultModel / seeded / 未知键保留\n");

{
	const home = mkdtempSync(join(tmpdir(), "my-agent-model-manager-"));
	try {
		seedModelsFile(home, {
			models: [row()],
			defaultModel: "mine",
			defaultModelSeeded: false,
			手编的未知键: 42,
		});
		const manager = modelsOf(home);

		const next = [row({ name: "第二台", id: "wire-2" }), row({ name: "第三台", id: "wire-3" })];
		manager.replaceRows(next);
		check("整表替换当场可读", manager.getModelConfigList().length === 2 && manager.getModelConfigList()[1]!.name === "第三台", JSON.stringify(manager.getModelConfigList()));
		const disk = modelsDisk(home);
		check("defaultModel 活过整表替换", disk.defaultModel === "mine", JSON.stringify(disk));
		check("defaultModelSeeded 活过整表替换", disk.defaultModelSeeded === false, JSON.stringify(disk.defaultModelSeeded));
		check("未知键活过整表替换", disk["手编的未知键"] === 42, JSON.stringify(disk));

		// 规范化的行走 coerceModelConfig：缺 baseUrl 的行读不回来——写坏的数据不抵达调用方。
		seedModelsFile(home, { models: [row(), { id: "x", name: "没端点" }] });
		const coerced = modelsOf(home).getModelConfigList();
		check("读不回来的行被丢", coerced.length === 1 && coerced[0]!.name === "mine", JSON.stringify(coerced));

		// 无行目录读出占位行的事实由 rowOrPlaceholder 保证，这里只查目录本身不造假。
		check("目录行不是占位名", !isUnconfigured(coerced[0]!), coerced[0]!.name);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

// ------------------------------------------------- 5. 写前重读：手编不被回滚

process.stdout.write("\nmodels：写前重读——进程运行期间的手编不被一次无关的写入回滚\n");

{
	const home = mkdtempSync(join(tmpdir(), "my-agent-model-manager-"));
	try {
		seedModelsFile(home, { models: [row()], defaultModel: "mine" });
		const manager = modelsOf(home);

		// manager 构造之后、写入之前，用户在编辑器里加了一行、改了 defaultModel。
		seedModelsFile(home, { models: [row(), row({ name: "手编的", id: "wire-hand" })], defaultModel: "手编的" });

		// 一次与手编无关的写入不得把它滚回去：写入基于此刻的文件，不是构造时的快照。
		manager.applyModelSettings({ defaultModelSeeded: true });
		const disk = modelsDisk(home);
		check("手编的行活过补丁", manager.getModelConfigList().length === 2 && manager.getModelConfigList()[1]!.name === "手编的", JSON.stringify(manager.getModelConfigList()));
		check("手编的 defaultModel 活过补丁", disk.defaultModel === "手编的", JSON.stringify(disk));
		check("点名的 seeded 照常落盘", disk.defaultModelSeeded === true, JSON.stringify(disk));

		// 同一条性质对整表替换也成立：键取自写前重读的文件。
		seedModelsFile(home, { models: [row()], defaultModel: "again", defaultModelSeeded: false });
		manager.replaceRows([row({ name: "重读后的", id: "wire-again" })]);
		const reread = modelsDisk(home);
		check("replaceRows 取的是写前那一刻的键", reread.defaultModel === "again" && reread.defaultModelSeeded === false, JSON.stringify(reread));
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}

process.stdout.write(failures === 0 ? "\nmodel-manager ok\n" : `\n${failures} 项失败\n`);
process.exitCode = failures === 0 ? 0 : 1;
