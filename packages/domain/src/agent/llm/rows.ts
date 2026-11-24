// 模型簇的行与目录管理词汇（ADR-0054：llm 子包回归——「管理模型列表、模型配置」住这里）。
// 发请求不在这里：`Model` 纯记录与 `createModel` 的构造、事件流与端口契约住根 model-wire.ts，
// 本文件经子包向上的合法住址取用它们（R2 清单收 model-wire.ts）；目录行的持久化在 `model-manager.ts`
// 的持有者手上。消费方：编排层（resolveSettings 的行解析、占位流的名字）、trigger 的模型面、
// domain 根门面的模型词汇出口。
import { createModel, getSupportedThinkingLevels, type Model, type ModelChoice } from "../model-wire.ts";
import type { ModelConfig, ModelOption } from "../types.ts";

// ============================================================================
// 一行成为的一切（原 models.ts，2026-11-20 并入 model-manager；票 01 随词汇半归根 model-wire.ts，
// ADR-0054 随持有者回归 llm 子包）
// ============================================================================

/** 新行起步的默认值，让表单永远不出现空的数字字段。 */
export const NEW_MODEL_DEFAULTS = {
	contextWindow: 200_000,
	maxTokens: 8_192,
};

/**
 * 没有更具体的指名时，会话打开所在的那一行。
 *
 * 有意硬编码。装配曾用「用户写的第一行」来回答这个问题，那是个只在第一行恰好是用户想要的那行时
 * 才显得像答案的猜测：被修复脚本或 smoke 重写的 `models.json` 会悄悄挪动默认值，而存储的偏好指向
 * 一行已被删除的模型时又会挪一次。在这里点名模型，意味着凡是没有被谁推翻的会话都打开在
 * `deepseek-flash` 上，无论文件是什么顺序。
 *
 * 这是*默认*，不是覆盖：`settings.model` 仍为新会话指名，输入框仍能在窗口里挪动会话。机器一行都
 * 没有时，客户端种下的也是这个名字——见 `packages/web/src/default-model.ts` 的 `DEFAULT_MODEL`，
 * 那边重述一遍字面量，因为那个模块为浏览器打包，而这个跑在 Node 上。
 */
export const DEFAULT_MODEL_NAME = "deepseek-flash";

/**
 * 占位模型的名字，有意避开所有用户行。
 *
 * 名字如今是一行的全部身份，所以靠它拦住用户自己的行被误认成「未配置」。{@link coerceModelConfig}
 * 直接拒绝它，因为另一种做法——悄悄换个名字存下来——意味着设置面板显示一个用户没敲过的名字。
 */
const UNCONFIGURED_NAME = "my-agent:unconfigured";
const UNCONFIGURED_MODEL_ID = "no-model";

/**
 * 占位模型作答所用的字段表，也是无名选择回落到的那一份。
 *
 * 端点有意指向无处：对它的请求从不发出，因为编排层的占位流（{@link unconfiguredStream}，住
 * agent.ts）会在任何东西发出之前替占位模型作答。窗口是一个真实数字，让 usage 读数有可对照的量。
 */
const PLACEHOLDER_CONFIG: ModelConfig = {
	id: UNCONFIGURED_MODEL_ID,
	name: UNCONFIGURED_NAME,
	baseUrl: "http://127.0.0.1:1/v1",
	contextWindow: NEW_MODEL_DEFAULTS.contextWindow,
	maxTokens: NEW_MODEL_DEFAULTS.maxTokens,
};

/** 一个名字是否属于占位模型，而不是用户可能输入的某一行。 */
function isReserved(name: string): boolean {
	return name === UNCONFIGURED_NAME;
}

/**
 * 把一行进来的数据变成可存储的一行，做不到时返回 undefined。
 *
 * 这里不给名字做唯一化：名字*就是*行的身份，悄悄给重复名加后缀会改变每份提及它的会话记录的
 * 含义。冲突如何裁决由调用方决定——设置面板拒绝整份列表并明说——这里只拒绝根本无法存储的：
 * 保留名、缺 model id、缺 base URL。
 *
 * `label` 作为名字读取，服务于名字成为身份之前写下的行，升级时保住的是用户选过的名字，而不是
 * 他们从未见过的 slug。代价是旧 ref——它们由那些 slug 构成：按旧 ref 记录的会话打开时没有模型，
 * 并提示选一个。这与重命名或删除结的是同一笔账，一次付清，好过永远留一块满是 slug 的面板。
 */
export function coerceModelConfig(input: unknown): ModelConfig | undefined {
	if (!isRecord(input)) return undefined;

	// `id` 是这个字段如今的名字。在 config 变成行之前写下的每个文件都把它记作 `modelId`，所以两个
	// 都读：升级保住已有的端点，而不是清空用户手工录入的模型列表。
	const id = stringOrUndefined(input.id) ?? stringOrUndefined(input.modelId);
	if (id === undefined) return undefined;

	// 用户还没想好叫什么时添加的 config，拿 wire id 当名字——反正那个字段他们横竖要填。
	const name = stringOrUndefined(input.name) ?? stringOrUndefined(input.label) ?? id;
	if (isReserved(name)) return undefined;

	const baseUrl = stringOrUndefined(input.baseUrl);
	if (baseUrl === undefined) return undefined;

	// 只复制人能有意义指名的字段。`api`、`input`、`cost` 是本构建的常量，不从可能另有所称的文件里
	// 读回——与提交的 config 无权挑选自己的传输层是同一个道理。
	return {
		id,
		name,
		baseUrl,
		apiKey: typeof input.apiKey === "string" ? input.apiKey : "",
		contextWindow: positiveInt(input.contextWindow, NEW_MODEL_DEFAULTS.contextWindow),
		maxTokens: positiveInt(input.maxTokens, NEW_MODEL_DEFAULTS.maxTokens),
	};
}

/**
 * 用户一行都没输入时，会话运行所用的模型。
 *
 * 会话横竖得用*某个*模型构建，否则窗口开不到能告诉别人缺了什么的地方：失败必须以会话记录里
 * 一条消息的形态抵达——在那里才能描述怎么修——而不是以一台拒绝服务会话的服务器的形态。所以这
 * 是一个真实存在但其行不存在的模型，替它作答的是编排层的占位流。它的名字是那个保留名，
 * {@link isUnconfigured} 测的就是它，任何存储行都不得占用。
 */
export function placeholderModel(): Model {
	return createModel(PLACEHOLDER_CONFIG);
}

/** 一个模型是否是占位模型，而不是用户输入的东西。 */
export function isUnconfigured(model: { name: string }): boolean {
	return model.name === UNCONFIGURED_NAME;
}

/** 选择所点名的行，没有行应答时为 undefined。 */
export function rowFor(choice: ModelChoice, catalog: readonly ModelConfig[]): ModelConfig | undefined {
	return catalog.find((candidate) => candidate.name === choice.name);
}

/**
 * 选择点名的行，没有行应答时以占位行的事实、按被选的名字作答。
 *
 * 从 `modelFor` 的查找半抽出，供组合的设置（编排层的 `resolveSettings`，`agent.ts`；ADR-0040）与它共用：没有行
 * 应答的名字不抛错——会话横竖要能构建，快照、usage 表、失败消息都需要一个良构的模型——占位行
 * 替它作答，而编排层自己的「这个模型背后没有行」检查（占位流）才是拒绝发送的
 * 东西。保留被选的名字而不是替换掉：窗口看着一个行被删掉的会话时，该说的是它失去了哪个模型，
 * 而不是它没有模型。
 */
export function rowOrPlaceholder(choice: ModelChoice, catalog: readonly ModelConfig[]): ModelConfig {
	const row = rowFor(choice, catalog);
	if (row !== undefined) return row;
	return choice.name === undefined ? { ...PLACEHOLDER_CONFIG } : { ...PLACEHOLDER_CONFIG, name: choice.name };
}

/**
 * 一个选择所点名的模型：在目录里现查、现建、只用于一次请求、用完即丢。
 *
 * 查找按名字——行的名字是它的身份——且在这里、每次构造时进行，而不是提前铺进选择里。这正是让
 * 一把修正的密钥、一个挪走的端点、一个改过的窗口无需任何失效步骤、无需任何同步就抵达下一次请求
 * 的原因：没有副本会变陈旧。档位在 `createModel` 里规范化，应用叫不出名字的字符串落在 "off"，
 * 而不是端点会拒绝的值上。
 */
export function modelFor(choice: ModelChoice, catalog: readonly ModelConfig[]): Model {
	return createModel(rowOrPlaceholder(choice, catalog), choice.thinkingLevel);
}

/** 各行收窄成客户端可见的样子。密钥本身永不离开服务器。 */
export function listModelOptions(models: readonly ModelConfig[]): ModelOption[] {
	return models.map((config) => {
		const model = createModel(config);
		return {
			id: config.id,
			name: config.name,
			api: model.api,
			baseUrl: config.baseUrl,
			contextWindow: config.contextWindow,
			maxTokens: config.maxTokens,
			// 档位随行一起走，让要挪模型的输入框在挪动抵达服务器之前就拿到列表。每一行都是同样四个；
			// 字段保留是因为无论行是存储的、种下的还是会话报告的，输入框读的都是同一个形状。
			thinkingLevels: [...getSupportedThinkingLevels()],
			hasApiKey: (config.apiKey ?? "").length > 0,
		};
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveInt(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : fallback;
}
