import type { AgentRepository } from "../agent-repository.ts";
// 模型行的公开词汇（`ModelConfig` / `ModelOption`）与档位自 2026-11-22 类型归拢起住根 types.ts
// （被 case/protocol 与 infra 消费）；本文件从内核取用——R2 下子包向上的相对 import 只许指到它。
import { DEFAULT_GLOBAL_SETTINGS, type ModelConfig } from "../types.ts";
// 重试策略的形状与「一行成为的一切」的 wire 半（Model 纯记录、createModel）住根 model-wire.ts
// （ADR-0054：model 子包回归——持有者与行/目录管理词汇住这里，不再管理发请求）；行词汇本身住
// 本子包的 rows.ts。
import type { RetrySettings } from "../model-wire.ts";
import { coerceModelConfig } from "./rows.ts";

/**
 * 模型簇的持有者：目录里的行、默认指向的行、「内置默认已种下」的标记，以及重试策略（ADR-0028）。
 * 行与选择的词汇——可存储的形状、无行时的占位、选择的窄形状与客户端视图——住本子包的
 * {@link ./rows.ts}（原 models.ts，2026-11-20 并入；ADR-0054 随持有者回归本子包）；发起请求的
 * 能力不住这里（ADR-0053：请求走注入的 `ModelPort`，实现半住 infra）。
 *
 * 设置归属重构（ADR-0028）把目录行的种子标记交给模型自己：它原本住在旧 `settings.json`——现在住
 * `models.json` 的可选键 `defaultModelSeeded`，旧文件缺键即「未设置」，天然向后兼容。默认 ref
 * （`defaultModel`）曾同住这份文件，ADR-0044 把它交给会话簇——新会话默认是会话的配置，不是目录
 * 的；`models.json` 只剩目录、种子标记与 retry。
 *
 * 重试（`retry`）同住这份文件（ADR-0028 修正，2026-11-20）：它描述的是「模型调用失败后怎么重试」，
 * 唯一合理的家就是模型簇自己的持有者。原 `EngineSettings`（`engine.json`）随迁退场——迁移按
 * 「键」走：`models.json` 缺 `retry` 键时，先从 `engine.json` 捡（旧持有者的文件，只作迁移源），
 * 再从旧 `settings.json` 捡；键已在则两份旧文件都被忽略。旧文件永不删除、永不写入。
 *
 * 与其他持有者同形：无状态门面、每次现读（ADR-0013 的既定模式）——文件又小又可手编，用编辑器
 * 改了什么的人下一次调用就得到答案，没有需要失效的东西。文件读写直接内联，不引入存储抽象。
 *
 * 票 01 之后本类是纯设置持有者：词汇 helpers（一行成为的一切）归根共享内核，这里只留目录与
 * retry 的读写。
 */
export class ModelManager {
	private readonly agentRepository: AgentRepository;

	constructor(modelManagerOptions: ModelManagerOptions) {
		this.agentRepository = modelManagerOptions.agentRepository;
	}

	/**
	 * 本安装运行的模型行，每次调用都从文件读取。
	 *
	 * 行走 {@link coerceModelConfig} 规范化——来自文件或文本编辑器的条目还不是本应用愿意发送的
	 * config，读不回来的行被丢。缺文件 = 空目录。
	 */
	getModelConfigList(): readonly ModelConfig[] {
		const disk = this.load();
		const entries = Array.isArray(disk.models) ? disk.models : [];
		const modelConfigList: ModelConfig[] = [];
		for (const entry of entries) {
			const config = coerceModelConfig(entry);
			if (config !== undefined) modelConfigList.push(config);
		}
		return modelConfigList;
	}

	/**
	 * 替换全部行。整表写入正是名字与文件不漂移的原因。
	 *
	 * 行之外的一切——两个新键与未知键——取自写前重读的文件，原样保留。
	 */
	replaceRows(rows: readonly ModelConfig[]): void {
		const disk = this.load();
		disk.models = rows;
		this.persist(disk);
	}

	/**
	 * 默认模型侧补默认后的窄读视图：种下标记。
	 *
	 * 门面的读模型（`Agent.getGlobalSettings()` 组装 `GlobalSettings` 形状的视图）从这里取——与
	 * {@link applyModelSettings} 的补丁字段同形，磁盘键（`defaultModelSeeded`）不外露。可选字段按
	 * 「未设置」保持 undefined，与文件各自的缺席规则一致。
	 *
	 * （默认 ref 已不在这里：ADR-0044 把它交给会话簇，`sessions.json` 的 `model` 键是它唯一的家。）
	 */
	modelSettings(): { defaultModelSeeded?: boolean } {
		const disk = this.load();
		const view: { defaultModelSeeded?: boolean } = {};
		if (typeof disk.defaultModelSeeded === "boolean") view.defaultModelSeeded = disk.defaultModelSeeded;
		return view;
	}

	/**
	 * 应用一次默认模型侧的部分变更，返回前写盘。
	 *
	 * 只有被点名的字段移动，所以改种下标记的补丁不碰行——`false` 是「要求重新种回内置行」的写法，
	 * 必须能原样写下去，不得被读成缺席。写入只落在 `models.json` 上，行与未知键取自写前重读的文件。
	 */
	applyModelSettings(patch: { defaultModelSeeded?: boolean }): void {
		// 与今天 applySettings 相同的点名规则：值缺席的字段不是变更。
		const named = Object.entries(patch).filter(([, value]) => value !== undefined);
		if (named.length === 0) return;

		const disk = this.load();
		for (const [field, value] of named) disk[field] = value;
		this.persist(disk);
	}

	/**
	 * 供应商调用失败时的重试策略，补默认后的副本：改它不动任何东西。
	 *
	 * 读路径按 {@link retryOr} 补默认——`models.json` 缺 `retry` 键（或缺文件）读到的就是缺省视图。
	 */
	retrySettings(): RetrySettings {
		return retryOr(this.load().retry);
	}

	/**
	 * 应用一次重试策略的部分变更，返回前写盘。
	 *
	 * 写路径与 {@link applyModelSettings} 同一条纪律：写前重读（本类本就不持常驻袋）、只动被点名
	 * 的字段（`retry` 对象嵌套合并）、`retry` 里的未知键原样保留。写入只落在 `models.json` 的
	 * `retry` 键上，行与其余键取自写前重读的文件。
	 */
	applyRetry(patch: Partial<RetrySettings>): void {
		const named = Object.entries(patch).filter(([, value]) => value !== undefined);
		if (named.length === 0) return;
		const disk = this.load();
		disk.retry = mergeLayers(isRecord(disk.retry) ? disk.retry : {}, Object.fromEntries(named));
		this.persist(disk);
	}

	// ---------------------------------------------------------------------------- 读与迁移

	/**
	 * 文件此刻的内容：读 + 逐键迁移，本类一切方法的共同入口。
	 *
	 * 迁移按「键」裁决（`models.json` 今天就存在，不能整文件一刀切）：`defaultModelSeeded` 检查
	 * ——缺这个键、且旧 `settings.json` 带着对应字段，就从旧文件捡走、原子写回。`retry` 键同理，
	 * 但旧持有者的 `engine.json` 优先于旧 `settings.json`（原 `EngineSettings` 首读时已把 retry
	 * 正式落盘过）。一旦键已在，旧文件的对应字段被忽略；没有东西可捡时一个字节都不写，机器上没有
	 * `models.json` 的现状保持原样。旧文件本身永不删除、永不写入。
	 *
	 * （`defaultModel` 的迁移已随 ADR-0044 离开这里：默认模型归会话簇，捡它的动作在 SessionManager
	 * 的会话簇迁移里——从本文件的 `defaultModel` 键或旧 `settings.json` 的 `model` 捡进
	 * `sessions.json`。本类对盘上残留的 `defaultModel` 键不再读、不再写，未知键原样保留。）
	 */
	private load(): Record<string, unknown> {
		const disk = this.agentRepository.read("models.json") ?? {};

		const legacy = this.readLegacySettings();
		let migrated = false;
		if (legacy !== undefined) {
			if (!("defaultModelSeeded" in disk)) {
				// 两种取值都原样搬运：`false` 是手编文件要求重新种回内置行的写法，把它变成缺失会让
				// 这个请求无法表达。
				if (typeof legacy.defaultModelSeeded === "boolean") {
					disk.defaultModelSeeded = legacy.defaultModelSeeded;
					migrated = true;
				}
			}
		}

		// retry 的迁移源按优先级：engine.json（退场持有者的文件）→ 旧 settings.json。值原样搬运，
		// 规范化是读路径的事（retryOr）——「不重试」（maxRetries=0）这样的显式设置不得被读成缺席。
		if (!("retry" in disk)) {
			const engine = this.agentRepository.read("engine.json") ?? {};
			const source = isRecord(engine.retry) ? engine : legacy;
			if (source !== undefined && isRecord(source.retry)) {
				disk.retry = source.retry;
				migrated = true;
			}
		}

		if (migrated) {
			if (!("models" in disk)) disk.models = [];
			this.agentRepository.write("models.json", disk);
		}

		return disk;
	}

	// ---------------------------------------------------------------------------- 写路径

	/**
	 * 把整份内容写到文件上。
	 *
	 * 写前已重读（每个写方法都先过 {@link load}），所以进程运行期间的手编不被这里一次无关的变更
	 * 回滚——一次默认模型切换不得弄丢用户刚敲进文件的行。经同目录 temp + rename 落盘：读者要么
	 * 看到旧文件要么看到新文件，绝不会看到写到一半的。
	 */
	private persist(disk: Record<string, unknown>): void {
		if (!("models" in disk)) disk.models = [];
		this.agentRepository.write("models.json", disk);
	}

	/**
	 * 旧 `settings.json`，迁移的只读源头。
	 *
	 * 缺的文件、空文件、解析不了的文件、不是对象的文件，都返回 undefined——迁移跳过。旧文件被拒绝
	 * 的那些建构在 ADR-0028 之前的统一门面读取上就会以异常显形，不该在这里以每读必炸的形态复活；而
	 * 「永不删除」意味着一旦开始炸就永远炸下去。键值按消费方的规则各取所需：`model` 收非空字符串，
	 * `defaultModelSeeded` 收布尔——两种取值都是值，`false` 不是缺席。与主文件（坏 JSON 直接拒绝）
	 * 不同的这份宽容，是迁移源自己的裁定（ADR-0028 的「内联副本的已知分歧」随实现走）。
	 */
	private readLegacySettings(): Record<string, unknown> | undefined {
		try {
			const layer = this.agentRepository.read("settings.json");
			return isRecord(layer) ? layer : undefined;
		} catch {
			return undefined;
		}
	}
}

/** {@link ModelManager} 的构造端口（ADR-0036 的一只对象）：模型簇的读写从它现取。 */
export interface ModelManagerOptions {
	/** domain 对存储的唯一端口：模型行（`models.json`）与迁移源（`settings.json`、`engine.json`）的读写经它。 */
	agentRepository: AgentRepository;
}

// ---------------------------------------------------------------------------- 规范化（随簇内联，一行不共享——ADR-0028）

/**
 * 重试策略，逐字段落在默认值之上（ADR-0028 修正：规范化器随簇住在持有者文件里）。
 *
 * `maxRetries` 是唯一可以为零的计数——「不重试」是一个设置，不是缺值——所以按非负整数解析，
 * 而不用 {@link numberOr}。默认值留守 `types.ts` 的 `DEFAULT_GLOBAL_SETTINGS`。
 */
function retryOr(value: unknown): RetrySettings {
	const record = isRecord(value) ? value : {};
	return {
		enabled: typeof record.enabled === "boolean" ? record.enabled : DEFAULT_GLOBAL_SETTINGS.retry.enabled,
		maxRetries: countOr(record.maxRetries, DEFAULT_GLOBAL_SETTINGS.retry.maxRetries),
		baseDelayMs: numberOr(record.baseDelayMs, DEFAULT_GLOBAL_SETTINGS.retry.baseDelayMs),
		maxAgentDelayMs: numberOr(record.maxAgentDelayMs, DEFAULT_GLOBAL_SETTINGS.retry.maxAgentDelayMs),
	};
}

function countOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** 有限正数，否则回落。私有副本，刻意不与其他持有者共享抽象（ADR-0028：复制是买的保险）。 */
function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 补丁的嵌套对象逐键合并进已有的值，其余字段整体替换。 */
function mergeLayers(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
	const merged = { ...base };
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) continue;
		const inherited = merged[key];
		merged[key] = isRecord(inherited) && isRecord(value) ? mergeLayers(inherited, value) : value;
	}
	return merged;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
