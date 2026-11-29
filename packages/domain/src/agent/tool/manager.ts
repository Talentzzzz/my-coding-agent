// 本构建的工具侧：一张它认识的每个工具的表、一个 session 可以调用其中哪些的纯数据选择
// （ADR-0011），以及一次工具批的编排（ADR-0089）。
//
// 表是常驻的，选择不是。表里放的是纯行为——六个与目录无关的实例，加上测试注册的任何东西——所以
// 持有它们的代价是进程生命周期的常量，而不是一个 session 的状态。调用所需、且会随请求变化的一切
// 都随实参到达：会话事实（工作目录）走 `run`，工具自己的配置由本类按工具声明的 `settingsKey`
// 每次现读、现切、作为 `execute` 的第四个实参递进去——这正是让一个实例服务所有 session 的原因。
//
// 批执行同样不持有会话：一次批的声明面、cwd、审批映射、abort 信号与事件出口由引擎打包成
// `ToolBatchContext` 随调用抵达。事件仍经编排层的 `dispatchEvent` 落账并扇出（ADR-0083），本类
// 只决定发什么，不决定发给谁；审批映射也由引擎现读、整批共用。

import type {
	DanglingToolCall,
	ExecutedToolCallBatch,
	RunRecoveryOptions,
	Tool,
	ToolBatchContext,
	ToolCall,
	ToolCallAnswer,
	ToolResult,
	ToolResultMessage,
	ToolUpdateCallback,
	ValidatedResult,
} from "../types.ts";
// 类型方向：types.ts 从这里 import BashSettings/ModeSettings 的类型名（设置归属重构 §5 随簇搬迁），
// 但那一条是 type import，编译期即抹掉——运行期 types.ts 是不依赖业务模块的叶子，无加载环。
import { DEFAULT_BASH_SETTINGS, DEFAULT_GLOBAL_SETTINGS, DEFAULT_MODE_NAME } from "../types.ts";
// 工具侧的自用形状（ToolState / ToolFillContext / ToolManagerOptions）住 agent 根的 types.ts
// （2026-11-24 自 tool 子包的 types.ts 并入）；本文件从那里取用（type-only，无运行期边）。
import type { ToolFillContext, ToolManagerOptions, ToolState } from "../types.ts";
import type { AgentRepository } from "../agent-repository.ts";
import { createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createGlobTool } from "./glob.ts";
import { createGrepTool } from "./grep.ts";
import { createReadTool } from "./read.ts";
import { createWriteTool } from "./write.ts";
import { appendableTextOf, createErrorToolResult, createToolResultMessage, messageOf } from "./result.ts";
import { validateToolArguments } from "./validation.ts";

// ---------------------------------------------------------------------------- 工具簇设置

/**
 * `bash` 工具允许一条命令运行多久。
 *
 * 上限保留为设置而不是干脆取消，因为它防的是模型要求无界的运行——但这个数字由用户来改：一个要跑
 * 小时级构建的 checkout，会在自己的设置文件里写一个更高的值。类型随簇住进持有者（设置归属重构 §3
 * 「bash 归工具」）；默认值 {@link DEFAULT_BASH_SETTINGS} 由 types.ts 持有。
 */
export interface BashSettings {
	/** 调用未自带 `timeout_ms` 时使用。 */
	defaultTimeoutMs: number;
	/** 任何一条命令的上限，无论调用要求多长。 */
	maxTimeoutMs: number;
}

/**
 * 一个模式：工具与审批的命名预设，在应用级设置里编辑，整体应用到会话上。
 *
 * 两半都整体传输，与记录在会话快照上的选择遵循同一份契约（`.json` 快照的活跃集与审批映射）：
 * 模式是一个决定，所以应用它时不得与该会话之前持有的东西合并。名字是模式的身份——输入框靠把值与
 * 这份列表匹配来命名活跃模式，这就是重名被拒绝而不是被改成唯一名的原因。
 */
export interface ModeSettings {
	name: string;
	/** 模式应用的整体活跃工具集。空列表也是一个选择：什么都不活跃。 */
	tools: string[];
	/** 按工具名的逐工具审批；会话将其作为一个补丁整体应用。 */
	approval: Record<string, boolean>;
}

/**
 * 工具簇设置补默认后的视图：`<agent home>/tools.json` 每次现读的产物。
 *
 * `tools` 与 `modes` 可选——缺失表示「全部工具」与「没有用户模式」，是文件的真实状态而不是要补的
 * 缺口；`approval` 与 `bash` 永远整份给出，与它们在旧全局设置里的形状一致。
 */
export interface ToolDefaults {
	/**
	 * 全局默认活跃工具集。undefined 表示注册表的全集，即如今的会话打开时的样子——所以旧设置文件
	 * 无需迁移，也无需自己的字段。
	 */
	tools?: string[];
	/** 用户的模式，整体存放，按选择器列出的顺序。undefined 表示没有：内置默认模式从不存储（ADR-0004）。 */
	modes?: ModeSettings[];
	/** 运行前必须在 UI 里获得批准的工具，按工具名为键。 */
	approval: Record<string, boolean>;
	/** `bash` 工具允许一条命令运行多久。 */
	bash: BashSettings;
}

/** 工具簇的部分变更：{@link ToolDefaults} 各字段的可选子集，只动被点名的。 */
export interface ToolDefaultsPatch {
	/** 全局默认活跃工具集。整份列表，如同会话上的工具集。 */
	tools?: string[];
	/**
	 * 用户的模式，像 `tools` 一样整份发送（ADR-0004）：面板编辑的是一份列表，这里改名的模式与那里
	 * 删除的模式必须同落，要么都不落。
	 */
	modes?: ModeSettings[];
	/** 变动过的审批条目，按工具名为键；省略的键保持现行值。 */
	approval?: Record<string, boolean>;
	/** `bash` 工具允许一条命令运行多久。部分字段，让一个超时可以单独挪动。 */
	bash?: Partial<BashSettings>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function stringOrUndefined(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * 工具名列表，字段缺失或不是数组时为 undefined。
 *
 * 文件是手编的，所以不是非空字符串的条目被丢弃而不是拒绝——一行坏数据不该连累整个字段。空列表
 * 会被*保留*：缺失的字段表示「全部工具」（旧文件的行为），而显式空列表是一个选择——「什么都不
 * 活跃」——把一个选择悄悄改写成它的反面，是设置读取者唯一不可做的事。
 */
function stringListOrUndefined(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}

/**
 * bash 超时，逐字段落在默认值之上。
 *
 * 高于上限的默认值会被压到上限而不是照办：否则每一次未自带 `timeout_ms` 的调用都注定超时。
 * 默认值留守 types.ts 的 DEFAULT_BASH_SETTINGS（设置归属重构 §5 的随簇搬迁）。
 */
export function bashOr(value: unknown): BashSettings {
	const record = isRecord(value) ? value : {};
	const maxTimeoutMs = numberOr(record.maxTimeoutMs, DEFAULT_BASH_SETTINGS.maxTimeoutMs);
	return {
		defaultTimeoutMs: Math.min(
			numberOr(record.defaultTimeoutMs, DEFAULT_BASH_SETTINGS.defaultTimeoutMs),
			maxTimeoutMs,
		),
		maxTimeoutMs,
	};
}

/**
 * 用户的模式，逐条目处理，undefined 表示「从未写过」。
 *
 * 文件是手编的，其他列表字段的宽容同样适用这里：不是 record、没有自己的名字、或把非字符串当作
 * 工具名的条目自己被丢弃——一个坏模式不该连累其他模式的位置。重名保留第一次出现的，因为名字是
 * 输入框匹配的身份，两行同答一个名字会让匹配变成掷硬币。空列表会被*保留*：删光所有模式的用户
 * 做了一个选择，缺失字段必须与它保持可区分。
 *
 * 模式的审批映射在标准默认值之上规范化而不是被采信：UI 总是写全每个键，缺键即手编，而它回落到的
 * 答案正是全新会话打开时的那张映射。
 *
 * **簇间耦合（spec §11.4）**：这里的缺键回落读的是 `types.ts` 的 `DEFAULT_GLOBAL_SETTINGS.approval`
 * ——全局审批默认住在同一份工具簇里（`tools.json` 的 `approval`），两个簇同住一个持有者正是为了让
 * 这条线可见。将来把 `approval` 挪出工具簇会踩断模式规范化，届时这一段必须跟着走。
 */
export function modesOr(value: unknown): ModeSettings[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const modeSettingsList: ModeSettings[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) continue;
		const name = stringOrUndefined(entry.name);
		if (name === undefined) continue;
		if (modeSettingsList.some((mode) => mode.name === name)) continue;
		const tools = stringListOrUndefined(entry.tools);
		if (tools === undefined) continue;
		const approvalRecord = isRecord(entry.approval) ? entry.approval : {};
		const approval = { ...DEFAULT_GLOBAL_SETTINGS.approval };
		for (const [key, value] of Object.entries(approvalRecord)) {
			if (typeof value === "boolean") approval[key] = value;
		}
		modeSettingsList.push({ name, tools, approval });
	}
	return modeSettingsList;
}

// ---------------------------------------------------------------------------- 状态
//
// 工具选择的形状半（`ToolState` / `ToolFillContext`）住 agent 根的 types.ts（2026-11-24 自 tool
// 子包的 types.ts 并入）；本文件只留 fill 的运行期值。

/** 内置默认模式的名字，由设置配置持有（ADR-0004）。 */
export { DEFAULT_MODE_NAME };

/** 丢掉本构建不认识的名字，保留种子指名的顺序。 */
export function narrowToKnown(names: readonly string[], known: readonly string[]): string[] {
	return names.filter((name) => known.includes(name));
}

/**
 * 把一个模式种子填成完整的 {@link ToolState}。
 *
 * 产物是真相，种子只是指针：未知的模式名抛异常，因为被要求在一个没人定义过的模式里运行的 session
 * 没有任何配置可回落，必须说出来，而不是按调用方没打算要的配置跑起来。缺失或「默认」的种子就是
 * 内置默认模式——全局默认的活视图，全套工具加全局审批——不读任何存储的模式条目，因为这个模式
 * 从不落盘：它回答的就是设置文件本身，设置一改就是这个模式变了。
 *
 * 默认视图让 `approvalOverride` 保持 undefined 而不是把全局表拷进来：拷贝会把审批冻结在 fill 时刻，
 * 而 undefined 意味着「session 从未选择」，每个读者都对照活设置合并。与之相反，具名模式的审批表
 * *就是*一个选择，整体携带。
 */
export function fillTools(modeName: string | undefined, toolFillContext: ToolFillContext): ToolState {
	if (modeName === undefined || modeName === DEFAULT_MODE_NAME) {
		return { activeToolNames: narrowToKnown(toolFillContext.globalTools, toolFillContext.known) };
	}

	const mode = toolFillContext.modes.find((candidate) => candidate.name === modeName);
	if (mode === undefined) throw new Error(`Unknown mode: ${modeName}`);
	return {
		activeToolNames: narrowToKnown(mode.tools, toolFillContext.known),
		approvalOverride: { ...mode.approval },
	};
}

// ---------------------------------------------------------------------------- 表

/**
 * 六个内置工具，按提供给模型的顺序。零参工厂：一个工具不闭包任何东西，所以表可以把产物持有到
 * 进程结束。（技能不走工具——清单带文件路径，模型用 `read` 读，ADR-0042。）
 */
const builtIns: readonly (() => Tool<any, any, any>)[] = [
	() => createReadTool(),
	() => createWriteTool(),
	() => createEditTool(),
	() => createGlobTool(),
	() => createGrepTool(),
	() => createBashTool(),
];

/**
 * 一个进程认识的工具：持有每个实例的 `Map<name, Tool>`，加上注册进来的。
 *
 * 只有结构——什么存在于此，不是什么被选择。选择是从账本每次读取时推导的 {@link ToolState}
 * （`session/tool-config.ts` 的 `toolStateOf`），所以这张表从不回答「这个 session 可以调用它吗」：
 * 引擎对照它推导的名字回答这个问题。一个注册工具是否被提供是同一个问题，在同一个地方回答。
 *
 * 这个类还拥有的是调用本身——从「这一批调用怎么跑完」到「一次执行落到哪个实例」：{@link ToolManager.select}
 * 把本轮名单投影成实例、{@link ToolManager.validateCall} 解析并校验一个调用、{@link ToolManager.execute}
 * 解析一个名字并转发给它指名的实例。批编排的三个入口——{@link ToolManager.executeToolCalls}、
 * {@link ToolManager.failToolCalls} 与 {@link ToolManager.recoverPendingToolCalls}，以及它们共用的
 * 准备与执行步骤——收同一只 {@link ToolBatchContext}：声明面、cwd、审批映射、信号与事件出口都由引擎
 * 打包递进来，所以「手里有一份名单的调用方，把一个 tool call 变成一次执行不需要别的」仍成立。行为
 * 留在实例上；本类不认会话、不读盘上的会话设置，事件经上下文里的出口离开（ADR-0083、ADR-0089）。
 *
 * 在实例表之上，这个类还是工具簇设置的持有者（设置归属重构 §5）：默认工具集、模式表、审批与 bash
 * 超时住在 `<agent home>/tools.json`，经 {@link ToolManager.toolDefaults} 与
 * {@link ToolManager.applyToolDefaults} 每次现读——表是结构，设置是选择，两个半边在此同住。
 */
export class ToolManager {
	/** 本进程认识的每个工具，按提供给模型的顺序。从不替换。 */
	private readonly all = new Map<string, Tool<any, any, any>>();

	/** domain 对存储的唯一端口（ADR-0036）：工具簇设置文件（`tools.json` 及 legacy `settings.json`）的读写经它。 */
	private readonly agentRepository: AgentRepository;

	constructor(toolManagerOptions: ToolManagerOptions) {
		this.agentRepository = toolManagerOptions.agentRepository;
	}

	/**
	 * 这张表持有的每个工具的名字：六个内置，然后是注册的。
	 *
	 * 是读出来的，不是记住的——key 就是表自己的，所以之后注册的名字在下一次读取就会出现，不需要
	 * 失效任何东西。
	 */
	getToolNameList(): string[] {
		this.ensureFilled();
		return [...this.all.keys()];
	}

	/**
	 * 按名字取一个工具，本构建没有它时为 undefined。
	 *
	 * 每次都是同一个对象：表填充一次、条目从不替换，所以在 `prepareRequest` 持有实例的 run 和
	 * 在批次中途查找它的 run 看到的是同一个工具。
	 */
	get(name: string): Tool<any, any, any> | undefined {
		this.ensureFilled();
		return this.all.get(name);
	}

	/**
	 * 把一轮的活跃名单投影成实例数组——请求里 `Context.tools` 的那一份。
	 *
	 * 名单是调用方的选择（会话设置里本轮活跃的名字），本类只照它查表：不推导、不判断哪个工具「应该」
	 * 活跃。本表不认识的名字被丢掉——名单是手编文件与会话快照里的字符串，可能指向这张表已经没有的
	 * 工具，一次投影不该因此抛错。
	 *
	 * 数组每请求新建、元素恒为表里的同一个实例，所以「这轮声明了什么」与「执行时解析到谁」不可能
	 * 指向两个对象。
	 */
	select(activeToolNames: readonly string[]): Tool<any, any, any>[] {
		this.ensureFilled();
		const declaredTools: Tool<any, any, any>[] = [];
		for (const name of activeToolNames) {
			const tool = this.all.get(name);
			if (tool !== undefined) declaredTools.push(tool);
		}
		return declaredTools;
	}

	/**
	 * 解析并校验一个 tool call：在**本轮声明过的**实例里按名查，再对照它的 schema 校验参数。
	 *
	 * 通过时 `ok` 为真、不带原因——校验不改写参数，所以调用方拿这条调用自己的 `arguments` 去执行就行。
	 * 不通过时 `ok` 为假、带一句原因、不抛：名字不在名单里是 `Tool <name> not found`，参数不合 schema
	 * 是校验器那句「哪条路径错了、期望什么、收到的完整参数」。原因只是文字，落成给模型的结果归引擎
	 * ——与 `block`、中止、截断同一条路。`execute` 收到未知名字仍是上游的 bug，抛的是另一句话：走到
	 * 那里时名字必然已经在这里解析过。
	 *
	 * 名单由调用方递进来、不在这里推导——它是引擎的判活结果，本类只照它查表。于是「模型被告知什么与
	 * 它可以执行什么」这条不变量仍只有一处兑现：一个已经停用、表里却仍有实例的工具照样解析不到。
	 *
	 * 校验住在这里，是因为它与查表是同一件事的两半：表知道实例，实例声明 schema，而 schema 与真正
	 * 运行的代码是同一个对象（ADR-0011）。闸门、事件与结果写回仍归引擎——本类只回答「这个调用能不能
	 * 跑」，不回答「这次调用该不该被允许」。
	 */
	validateCall(declaredTools: readonly Tool<any>[], toolCall: ToolCall): ValidatedResult {
		const tool = declaredTools.find((candidate) => candidate.name === toolCall.name);
		if (tool === undefined) {
			return { ok: false, failure: createErrorToolResult(`Tool ${toolCall.name} not found`) };
		}
		const failure = validateToolArguments(tool, toolCall);
		return failure === undefined ? { ok: true } : { ok: false, failure };
	}

	/**
	 * 运行一次工具调用：查工具并转发，带上本次调用的 cwd 与本工具的配置。
	 *
	 * 配置每次调用现读：`toolDefaults()` 重读 `tools.json`（缺文件时先走迁移），按工具声明的
	 * `settingsKey` 切出已校验的那一块。工具不持有、也不缓存设置——面板改了或用户手编了文件，
	 * 下一次调用就是新值，没有要失效的副本。
	 *
	 * 它不决定这次调用是否被允许，也不做校验：这里出现未知名字是上游的 bug——引擎在请求调用之前
	 * 就解析并闸门过名字——所以它抛异常，而不是合成一个模型能看到的第二个 result。
	 */
	async execute(
		name: string,
		toolCallId: string,
		params: unknown,
		cwd: string,
		signal?: AbortSignal,
		toolUpdateCallback?: ToolUpdateCallback<any>,
	): Promise<ToolResult<any>> {
		const tool = this.get(name);
		if (tool === undefined) throw new Error(`Tool not found: ${name}`);
		const config = tool.settingsKey === undefined ? undefined : this.toolDefaults()[tool.settingsKey];
		return tool.execute(toolCallId, params as never, cwd, config, signal, toolUpdateCallback);
	}

	// ---------------------------------------------------------------------------- 批执行
	//
	// 三个入口收同一只 `ToolBatchContext`：引擎把「这一批用哪份声明面、在哪个 cwd、按哪张审批
	// 映射、事件往哪发」打包递进来，本类只做工具侧的决定。会话状态、账本与 `dispatchEvent` 都留在
	// 编排层，所以这个类仍然不认会话（ADR-0089）。

	/**
	 * 判一条被输出 token 上限截断的 assistant 消息里所有工具调用失败。
	 *
	 * 流式工具调用参数由尽力而为的 JSON 抢救解析器定稿，所以被截断的消息可能给出参数能解析、能过
	 * 校验、但暗中不完整的工具调用。它们没有一个可以安全执行；逐个报错，让模型重新发出。
	 */
	async failToolCalls(toolCalls: readonly ToolCall[], batch: ToolBatchContext): Promise<ExecutedToolCallBatch> {
		const toolResultMessageList: ToolResultMessage[] = [];
		for (const toolCall of toolCalls) {
			await batch.emit({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			});
			const result: ToolResult<unknown> = {
				content: [
					{
						type: "text",
						text: `Tool call "${toolCall.name}" was not executed: the response hit the output token limit, so its arguments may be truncated. Re-issue the tool call with complete arguments.`,
					},
				],
				details: {},
				isError: true,
			};
			await batch.emit({
				type: "tool_execution_end",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				result,
				isError: result.isError === true,
			});
			const toolResultMessage = createToolResultMessage(toolCall, result);
			await batch.emit({ type: "message_start", message: toolResultMessage });
			await batch.emit({ type: "message_end", message: toolResultMessage });
			toolResultMessageList.push(toolResultMessage);
		}
		return { messages: toolResultMessageList };
	}

	/**
	 * 执行一批助手工具调用：准备、判定，然后整批全跑、整批停驻或整批作废。
	 *
	 * 三段里的前两段都不碰工具，所以这一批「有没有问题」在任何调用跑起来之前就定了形状：
	 *
	 * - **准备失败 → 批作废**：名字不在本请求声明面里、参数过不了 schema 的调用让整批一条都不执行。
	 *   每个调用都写一条错误结果（失败的那个写它自己的原因，其余写「同批没跑」），**不弹审批卡片**，
	 *   运行继续——模型收到结果后重发。没人能跑的批不是该去请求许可的批（ADR-0086、ADR-0087、
	 *   ADR-0090 决定 2）。
	 * - **有受闸调用 → 批停驻**：整批一条都不执行、**一个结果都不写**，全部调用留作悬空，运行不发
	 *   请求就结束。问题集合 = 悬空 ∩ 受闸（ADR-0090）：卡片只问受闸的那些，答案从运行之外抵达、
	 *   由一次恢复运行续上（ADR-0005 §5）。
	 * - **中止 → 什么也不写**：中止既不作废也不停驻，一条结果都不留，悬空调用交给下一次运行的恢复遍
	 *   （ADR-0090 的边界 E1）。
	 * - **都干净 → 整批全跑**：其中任何一个如此说（`executionMode`）时就串行，否则并行。
	 *
	 * 批由调用点从 assistant 消息上派生好再递进来，本方法不收回整条消息：同一个数组在调用点还要判
	 * `hasMoreToolCalls` 与截断分支（{@link ToolManager.failToolCalls}），派生只发生一处才不会两边
	 * 漂移（ADR-0083 决定 5 的同一条判据——实参只带得动它真正读的东西）。
	 *
	 * 串行/并行的判断只看本请求声明过的实例：一个调用的行为是工具的属性，而实例是本请求声明过的
	 * 东西（ADR-0016 的解析不变量）。不在声明面上的名字在准备那一步就让批作废，轮不到它参与调度。
	 */
	async executeToolCalls(toolCalls: readonly ToolCall[], batch: ToolBatchContext): Promise<ExecutedToolCallBatch> {
		// 第一段：整批准备。中止之后不再准备余下的调用——它们保持悬空，由下一次运行的恢复遍接手。
		const preparedToolCallList: PreparedToolCall[] = [];
		for (const toolCall of toolCalls) {
			if (batch.signal?.aborted) break;
			preparedToolCallList.push(this.prepareToolCall(batch.declaredTools, toolCall, batch.signal));
		}
		// 中止既不作废也不停驻：一条结果都不写、一个批状态都不留（ADR-0090 的边界 E1）。
		if (batch.signal?.aborted) return { messages: [] };

		// 第二段：判定。准备失败是作废（不弹卡片、运行继续），有受闸调用是停驻（不写结果、整批悬空）。
		// 批里没有答案表：这些调用是模型刚发出的，只在恢复遍里才有 grant 可言（ADR-0079）。
		const failedToolCallList = preparedToolCallList.filter((prepared) => prepared.failure !== undefined);
		if (failedToolCallList.length > 0) {
			return { messages: await this.abortToolCallBatch(preparedToolCallList, failedToolCallList, batch) };
		}
		const awaitingApprovalToolCallIds = this.toolCallIdsAwaitingApproval(batch.approval, {}, preparedToolCallList);
		if (awaitingApprovalToolCallIds.size > 0) return { messages: [], suspended: true };

		// 第三段：整批全跑——能走到这里，每个调用都已经准备好、也没有一个要问人。
		const hasSequentialToolCall = toolCalls.some(
			(toolCall) => batch.declaredTools.find((tool) => tool.name === toolCall.name)?.executionMode === "sequential",
		);
		if (hasSequentialToolCall) {
			return this.executeToolCallsSequential(preparedToolCallList, batch);
		}
		return this.executeToolCallsParallel(preparedToolCallList, batch);
	}

	/**
	 * 作废一批：整批一条都不执行，每个调用都写一条错误结果；事件序与
	 * {@link ToolManager.failToolCalls} 同形（start → end → message_start → message_end）。
	 *
	 * 失败的那个调用取它在准备阶段拿到的错误；其余调用合成「同批没跑」——它们自己没错，但也不该
	 * 被执行：它们的语义前提（同批那个调用跑成功）从未成立。审批不走这一步：没人能跑的批不是该去
	 * 请求许可的批，所以作废从不弹卡片。
	 */
	private async abortToolCallBatch(
		preparedToolCallList: readonly PreparedToolCall[],
		failedToolCallList: readonly PreparedToolCall[],
		batch: ToolBatchContext,
	): Promise<ToolResultMessage[]> {
		// 失败的名字按调用顺序、去重：同名的两次坏参数只点名一次。
		const failedToolNameList = [...new Set(failedToolCallList.map((prepared) => prepared.toolCall.name))];
		const toolResultMessageList: ToolResultMessage[] = [];
		for (const prepared of preparedToolCallList) {
			const toolCall = prepared.toolCall;
			await batch.emit({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			});
			const result =
				prepared.failure ??
				createErrorToolResult(
					`Tool call "${toolCall.name}" was not executed: another call in the same batch could not run (${failedToolNameList.join(", ")}). Re-issue the batch once the arguments are valid.`,
				);
			await batch.emit({
				type: "tool_execution_end",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				result,
				isError: result.isError === true,
			});
			const toolResultMessage = createToolResultMessage(toolCall, result);
			await batch.emit({ type: "message_start", message: toolResultMessage });
			await batch.emit({ type: "message_end", message: toolResultMessage });
			toolResultMessageList.push(toolResultMessage);
		}
		return toolResultMessageList;
	}

	/**
	 * 在第一个请求之前，把运行带着进来的这一整批悬空调用收尾。
	 *
	 * 结束重启架构的恢复机件（ADR-0005 §5）：一次停驻留下的悬空调用是一整批，所以恢复遍也按「一批
	 * 是一个决定」收尾（ADR-0090）。判定顺序固定，四条短路先于执行：
	 *
	 * - **否决优先**：答案里只要有一条 `approved: false`，整批关闭——被拒的写它自己的 `reason`（没
	 *   有就写「用户拒绝」那句），其余写「同批被否决」并点名被拒的工具。已 grant 的也不执行：拒绝
	 *   任意一条等于放弃整批。
	 * - **半套答案整批按「未答」关闭**（E3）：不是「继续」而批里仍有受闸调用没被答案点名——崩溃在
	 *   两个答案之间留下的形状——就一条都不执行，整批写「没等到结果」的孤儿文本。半个应答的批不是
	 *   可执行的批，grant 过的那条也不该偷偷跑掉。
	 * - **纯「继续」整批重新挂起**：`resume` 且批里仍有受闸调用，就一个结果都不写、把 `suspended`
	 *   交回调用方，运行不发请求就结束，恰如活跃批的停驻；那些调用重新出现在审批卡片上（ADR-0070）。
	 * - **其余整批执行**：非受闸的悬空调用在这里**自动放行**——停驻时它们也没跑，所以它们不可能有
	 *   答案，恢复遍不能把它们当孤儿（这是「一批是一个决定」的必然配套）；受闸而 grant 的照跑。答案
	 *   表只装用户真的答过的，自动放行不会写下隐式 grant。
	 * - **准备失败整批作废**（E5）：停驻期间工具可能从声明面消失、参数也可能已经不再合法，所以整批
	 *   先准备；任一失败就整批一条都不执行，逐个写错误结果。它复用作废那一条的合成文本
	 *   （{@link ToolManager.abortToolCallBatch}），所以同一套措辞只有一处。
	 *
	 * 每个被关闭或执行的调用发出活跃批中的对应者会发出的事件，所以窗口与 store 获知它的方式与其他
	 * 工具结果一样；恢复的调用与模型刚发出的无从区分。
	 *
	 * 入参是这次恢复的纯数据与一批的执行上下文：声明面、cwd、审批映射与事件出口都由调用方给定，所以
	 * 本方法不读账本、也不认会话（ADR-0082、ADR-0083、ADR-0089）。
	 */
	async recoverPendingToolCalls(
		dangling: readonly DanglingToolCall[],
		recovery: RunRecoveryOptions | undefined,
		batch: ToolBatchContext,
	): Promise<ExecutedToolCallBatch> {
		const answers = recovery?.answers ?? {};
		const resume = recovery?.resume === true;
		const gated = (toolCall: ToolCall): boolean => batch.approval[toolCall.name] === true;

		// 第一段：否决优先。一条 deny 关掉整批，grant 的也不执行（ADR-0090 决定 4）。
		const deniedToolCallList = dangling.filter(({ toolCall }) => answers[toolCall.id]?.approved === false);
		if (deniedToolCallList.length > 0) {
			const deniedToolCallIds = new Set(deniedToolCallList.map(({ toolCall }) => toolCall.id));
			// 被拒的工具名按调用顺序、去重：同名的两条 deny 只点名一次。
			const deniedToolNameList = [...new Set(deniedToolCallList.map(({ toolCall }) => toolCall.name))];
			const toolResultMessageList: ToolResultMessage[] = [];
			for (const { toolCall } of dangling) {
				const text = deniedToolCallIds.has(toolCall.id)
					? (answers[toolCall.id]?.reason ?? `The user denied permission to run ${toolCall.name}.`)
					: `Tool call "${toolCall.name}" was not executed: the batch was vetoed because "${deniedToolNameList.join(", ")}" was denied.`;
				toolResultMessageList.push(await this.synthesizeToolResult(toolCall, text, batch.emit));
			}
			return { messages: toolResultMessageList };
		}

		// 第二段：崩溃留下的半套答案（E3）——整批按「未答」关闭，grant 过的也不例外。
		const hasUnansweredGatedToolCall = dangling.some(
			({ toolCall }) => gated(toolCall) && answers[toolCall.id] === undefined,
		);
		if (!resume && hasUnansweredGatedToolCall) {
			const toolResultMessageList: ToolResultMessage[] = [];
			for (const { toolCall } of dangling) {
				toolResultMessageList.push(
					await this.synthesizeToolResult(
						toolCall,
						`Tool call "${toolCall.name}" was left unanswered: the run that issued it ended before a result landed. Issue the call again if it is still needed.`,
						batch.emit,
					),
				);
			}
			return { messages: toolResultMessageList };
		}

		// 第三段：纯「继续」仍被闸着——整批重新挂起，与活跃批的停驻同一个出口（ADR-0070）。
		if (resume && dangling.some(({ toolCall }) => gated(toolCall))) {
			return { messages: [], suspended: true };
		}

		// 第四段：整批准备。任一失败 → 整批作废，合成文本与活跃批共用那一处（E5）。
		const preparedToolCallList = dangling.map(({ toolCall }) =>
			this.prepareToolCall(batch.declaredTools, toolCall, batch.signal),
		);
		const failedToolCallList = preparedToolCallList.filter((prepared) => prepared.failure !== undefined);
		if (failedToolCallList.length > 0) {
			return { messages: await this.abortToolCallBatch(preparedToolCallList, failedToolCallList, batch) };
		}

		// 第五段：整批执行——非受闸的悬空调用在这里自动放行，受闸而 grant 的照跑。
		const toolResultMessageList: ToolResultMessage[] = [];
		for (const prepared of preparedToolCallList) {
			const toolCall = prepared.toolCall;
			await batch.emit({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			});
			const result = await this.executePreparedToolCall(prepared, batch);
			await batch.emit({
				type: "tool_execution_end",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				result,
				isError: result.isError === true,
			});
			const toolResultMessage = createToolResultMessage(toolCall, result);
			await batch.emit({ type: "message_start", message: toolResultMessage });
			await batch.emit({ type: "message_end", message: toolResultMessage });
			toolResultMessageList.push(toolResultMessage);
		}
		return { messages: toolResultMessageList };
	}

	/**
	 * 串行跑完一整批：进入即全跑，所以这里没有跳过分支，也没有准备的失败——那两种结局在
	 * {@link ToolManager.executeToolCalls} 的判定段就已经离开。
	 */
	private async executeToolCallsSequential(
		preparedToolCallList: readonly PreparedToolCall[],
		batch: ToolBatchContext,
	): Promise<ExecutedToolCallBatch> {
		const toolResultMessageList: ToolResultMessage[] = [];

		for (const prepared of preparedToolCallList) {
			const toolCall = prepared.toolCall;
			await batch.emit({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			});

			const result = await this.executePreparedToolCall(prepared, batch);

			await batch.emit({
				type: "tool_execution_end",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				result,
				isError: result.isError === true,
			});
			const toolResultMessage = createToolResultMessage(toolCall, result);
			await batch.emit({ type: "message_start", message: toolResultMessage });
			await batch.emit({ type: "message_end", message: toolResultMessage });
			toolResultMessageList.push(toolResultMessage);

			if (batch.signal?.aborted) {
				break;
			}
		}

		return { messages: toolResultMessageList };
	}

	/**
	 * 并行跑完一整批：进入即全跑，所以这里没有跳过分支，也没有准备的失败——那两种结局在
	 * {@link ToolManager.executeToolCalls} 的判定段就已经离开。
	 *
	 * 执行阶段的中止仍然原样保留：开始执行之后运行被砍，已经能跑的那几件跑完并留下结果，排到但还没
	 * 开跑的那件以 `Operation aborted` 收场（ADR-0090 的边界 E1 只改「中止落在准备中」那一拍）。
	 */
	private async executeToolCallsParallel(
		preparedToolCallList: readonly PreparedToolCall[],
		batch: ToolBatchContext,
	): Promise<ExecutedToolCallBatch> {
		const toolResultMessageEntryList: (() => Promise<ToolResultMessage>)[] = [];

		for (const prepared of preparedToolCallList) {
			const toolCall = prepared.toolCall;
			await batch.emit({
				type: "tool_execution_start",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
			});

			toolResultMessageEntryList.push(async () => {
				if (batch.signal?.aborted) {
					const result = createErrorToolResult("Operation aborted");
					await batch.emit({
						type: "tool_execution_end",
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						result,
						isError: result.isError === true,
					});
					return createToolResultMessage(toolCall, result);
				}
				const result = await this.executePreparedToolCall(prepared, batch);
				await batch.emit({
					type: "tool_execution_end",
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					result,
					isError: result.isError === true,
				});
				return createToolResultMessage(toolCall, result);
			});
			if (batch.signal?.aborted) {
				break;
			}
		}

		const orderedToolResultMessages = await Promise.all(toolResultMessageEntryList.map((entry) => entry()));
		const toolResultMessageList: ToolResultMessage[] = [];
		for (const toolResultMessage of orderedToolResultMessages) {
			await batch.emit({ type: "message_start", message: toolResultMessage });
			await batch.emit({ type: "message_end", message: toolResultMessage });
			toolResultMessageList.push(toolResultMessage);
		}

		return { messages: toolResultMessageList };
	}

	/**
	 * 解析一个调用的工具，带它走完执行之前属于「这个调用本身」的各步（解析、校验），交回它执行之前
	 * 的样子。
	 *
	 * 结局全在返回值里，不抛：未知名字、参数不合法、已中止都是 `failure`；只有两个标志都不带才是
	 * 真的可以跑。`failure` 是数据而不是异常，因为它要原样成为模型看到的那条错误结果——与工具自己
	 * 抛出后落成的那条同形。
	 *
	 * **审批不在这里**：要不要问人是 {@link ToolManager.toolCallIdsAwaitingApproval}——与
	 * {@link ToolManager.executeToolCalls} 里准备那一段同级的一次显式声明（ADR-0087）。两件事分开
	 * 之后，「跑不了的调用从不被问」是结构性的：批在校验之后才走到审批那一步。
	 *
	 * 实例只在本请求的声明数组（`declaredTools`）里按名查——「模型被告知什么与它可以执行什么」的
	 * 不变量：调用只能解析到本请求声明过的工具。会话已关掉或本请求未声明的名字在这里解析成
	 * `Tool <name> not found`，与参数不合法一样落成错误结果——产生它的唯一地方在审批之前，因为没人
	 * 能运行的调用不是该去请求许可的调用。解析、校验都经 {@link ToolManager.validateCall}：名单由
	 * 调用方给定（判活归引擎），表与 schema 归工具服务，两者是同一个对象。
	 */
	private prepareToolCall(
		declaredTools: readonly Tool<any>[],
		toolCall: ToolCall,
		signal: AbortSignal | undefined,
	): PreparedToolCall {
		try {
			// 解析与校验是同一步的两半，都归工具服务；两种不通过都回来一条现成的错误结果，与工具自己
			// 抛出后落成的那条同形。
			const validated = this.validateCall(declaredTools, toolCall);
			if (!validated.ok) {
				return { toolCall, failure: validated.failure };
			}
			if (signal?.aborted) {
				return { toolCall, failure: createErrorToolResult("Operation aborted") };
			}
			return { toolCall };
		} catch (error) {
			return { toolCall, failure: createErrorToolResult(messageOf(error)) };
		}
	}

	/**
	 * 这一批里哪些调用要问人——引擎审批步骤的数据半边。
	 *
	 * 名字说的是它问什么，不是它做什么：它不批准任何调用，只交回「这批里哪几个 `toolCallId` 在等
	 * 一个人的裁决」。输入是这一批里「能跑」的那些（{@link ToolManager.prepareToolCall} 的产物）、
	 * 这次运行的答案（按 `toolCallId` 为键）与引擎递进来的有效审批映射（按工具名为键）。三条规则，
	 * 全在这里看得见：跑不了的调用不问（`failure` 进不了本方法的结果）、答案点名的调用不问（用户
	 * 已经对这一次作出裁决——允许即授权，拒绝由恢复遍自己合成结果，根本不走这里）、其余按审批映射
	 * 问。
	 *
	 * 返回的是要问的 `toolCallId` 集合，而不是把决定写回入参：调用方据此让**整批**悬空——一个结果
	 * 都不写，于是「在等什么」= 悬空 ∩ 受闸，卡片只报这个集合里的调用（ADR-0005 §5、ADR-0090）。
	 * 映射随批抵达、整批共用——它是会话的设置，同一个批里不会变。
	 */
	private toolCallIdsAwaitingApproval(
		approvalByToolName: Record<string, boolean>,
		answersByToolCallId: Record<string, ToolCallAnswer>,
		preparedToolCallList: readonly PreparedToolCall[],
	): ReadonlySet<string> {
		const awaitingApprovalToolCallIds = new Set<string>();
		for (const preparedToolCall of preparedToolCallList) {
			if (preparedToolCall.failure !== undefined) continue;
			if (answersByToolCallId[preparedToolCall.toolCall.id] !== undefined) continue;
			if (approvalByToolName[preparedToolCall.toolCall.name] === true) {
				awaitingApprovalToolCallIds.add(preparedToolCall.toolCall.id);
			}
		}
		return awaitingApprovalToolCallIds;
	}

	/**
	 * 运行一个过了审批的调用，经 {@link ToolManager.execute} 执行。
	 *
	 * 名字在这里解析、不随 `prepared` 携带，所以生产代码里唯一的 `Tool.execute` 调用就是表自己的
	 * （{@link ToolManager.execute}，ADR-0011）：本方法拥有的是围绕一次调用的编排——update sink、
	 * abort signal、以及把一次抛出变成模型可读的错误结果。cwd 与 signal 从上下文上取（ADR-0082），
	 * update sink 是这次调用自己的（{@link ToolManager.toolUpdateSinkOf}），两者都不落进会话。
	 * 此时仍未知的名字是上游的 bug（准备先解析），落在同一个 catch 里、同样以错误结果收场。
	 */
	private async executePreparedToolCall(
		preparedToolCall: PreparedToolCall,
		batch: ToolBatchContext,
	): Promise<ToolResult<unknown>> {
		const toolUpdateSink = this.toolUpdateSinkOf(batch.emit, preparedToolCall.toolCall);
		const updateEvents: Promise<void>[] = [];
		let acceptingUpdates = true;

		try {
			const result = await this.execute(
				preparedToolCall.toolCall.name,
				preparedToolCall.toolCall.id,
				preparedToolCall.toolCall.arguments,
				batch.cwd,
				batch.signal,
				(partialResult) => {
					if (!acceptingUpdates) return;
					updateEvents.push(Promise.resolve(toolUpdateSink(partialResult)));
				},
			);
			acceptingUpdates = false;
			await Promise.all(updateEvents);
			return result;
		} catch (error) {
			acceptingUpdates = false;
			await Promise.all(updateEvents);
			return createErrorToolResult(messageOf(error));
		} finally {
			acceptingUpdates = false;
		}
	}

	/**
	 * 一次工具调用的 update sink：把工具报的「此刻的全部输出」折成字符增量再发。
	 *
	 * 工具报的是累积快照（`bash` 每 150ms 一次全串），原样转发等于一次长输出的线上字节随输出长度
	 * 平方增长，窗口还得每帧整卡重排——`message_update` 早为同一个病发了 delta，这是它的另一半。
	 * 只有「新文本以旧文本开头」才发后缀：回退、替换、以及掺了非文本块的 result 都走完整快照。
	 *
	 * 基线是**上一帧让窗口显示的那个字符串**，不是上一次报的：一帧非纯文本的全量之后窗口的文本不再
	 * 可知（`undefined`），紧接着那次必须再发全量，差分只从一次纯文本全量之后开始。文本没动则什么也
	 * 不发——重复报同一个计数（`glob` 的「N matches」）不该占一帧。闭包的生命就是这次调用：每个调用
	 * 点都现造一个 sink，所以没有跨调用、跨会话的残留；出口是上下文递进来的 `emit`。
	 */
	private toolUpdateSinkOf(emit: ToolBatchContext["emit"], toolCall: ToolCall): ToolUpdateSink {
		let shown: string | undefined;
		return (partialResult) => {
			const text = appendableTextOf(partialResult.content);
			if (text !== undefined) {
				if (text === shown) return;
				if (shown !== undefined && text.startsWith(shown)) {
					const textDelta = text.slice(shown.length);
					shown = text;
					return emit({
						type: "tool_execution_update",
						toolCallId: toolCall.id,
						toolName: toolCall.name,
						args: toolCall.arguments,
						textDelta,
					});
				}
			}
			shown = text;
			return emit({
				type: "tool_execution_update",
				toolCallId: toolCall.id,
				toolName: toolCall.name,
				args: toolCall.arguments,
				partialResult,
			});
		};
	}

	/** 用合成的错误结果关闭一个未答调用，带上活跃批会带的事件。 */
	private async synthesizeToolResult(
		toolCall: ToolCall,
		text: string,
		emit: ToolBatchContext["emit"],
	): Promise<ToolResultMessage> {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const result = createErrorToolResult(text);
		await emit({
			type: "tool_execution_end",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			result,
			isError: result.isError === true,
		});
		const toolResultMessage = createToolResultMessage(toolCall, result);
		await emit({ type: "message_start", message: toolResultMessage });
		await emit({ type: "message_end", message: toolResultMessage });
		return toolResultMessage;
	}

	/**
	 * 把一个工具放进表。它加入；是否被提供是选择的事，不是这里的事。
	 *
	 * fill 先发生，所以与内置工具撞名的名字被拒绝注册的同一规则拒绝——而且之后的 fill 永远无法
	 * 盖过刚注册的东西。只接受新名字：没有 unregister、没有 replace、没有第二张表。
	 */
	register(tool: Tool<any>): void {
		this.ensureFilled();
		if (this.all.has(tool.name)) throw new Error(`Tool already registered: ${tool.name}`);
		this.all.set(tool.name, tool);
	}

	/**
	 * 把六个内置工具填进表，一次。
	 *
	 * 在第一次触碰时而不是构造函数里，因为一个装配了 session 但从不运行工具的进程不应该为六个
	 * 实例付代价——而且 fill 必须发生在任何回答「什么存在」的读取之前，也就是这里的每个公开方法。
	 * 六个一次填齐而不是按名逐个填，是这张表成为「什么存在」的唯一答案的原因：按名逐个填需要在
	 * 旁边再放一份静态名字清单，两份清单会不一致。
	 *
	 * 非空的表就是已填充的表：`register` 写之前先 fill，所以没有六个先就位、就不可能有东西进来。
	 */
	private ensureFilled(): void {
		if (this.all.size > 0) return;
		for (const create of builtIns) {
			const tool = create();
			this.all.set(tool.name, tool);
		}
	}

	// ---------------------------------------------------------------------------- 工具簇设置

	/**
	 * 工具簇设置补默认后的视图，每次调用都从 `tools.json` 现读（ADR-0013 的既定模式）。
	 *
	 * 首次读取执行一次性迁移（{@link ToolManager.migrateToolCluster}）：自己的文件尚不存在而旧
	 * `settings.json` 存在时，从旧文件捡走工具簇——此后旧文件被完全忽略；旧文件本身永不删除、
	 * 永不写入。
	 */
	toolDefaults(): ToolDefaults {
		return this.toolState().view;
	}

	/**
	 * 应用一次工具簇的部分变更，返回前写盘。
	 *
	 * 只有被点名的字段移动：`tools` 与 `modes` 整份列表替换（模式是一个决定，ADR-0004），`approval`
	 * 与 `bash` 嵌套逐键合并——改一个工具审批的补丁不碰文件里其他工具的条目。写前重读文件，进程外
	 * 的手编不被这里一次无关的变更回滚；文件的其余部分——无论是否手编——原样写回。
	 */
	applyToolDefaults(toolDefaultsPatch: ToolDefaultsPatch): void {
		const fields = Object.entries(toolDefaultsPatch)
			.filter(([, value]) => value !== undefined)
			.map(([field]) => field);
		if (fields.length === 0) return;

		const { layer } = this.toolState();
		const toolsLayer: ToolsLayer = {};
		for (const field of fields) {
			const value = (toolDefaultsPatch as Record<string, unknown>)[field];
			const inherited = layer[field];
			layer[field] = isRecord(inherited) && isRecord(value) ? mergeLayers(inherited, value) : value;
			toolsLayer[field] = layer[field];
		}
		// 写前重读：一次审批的变更不得弄丢用户在进程运行期间敲进文件的键。
		this.agentRepository.write("tools.json", mergeLayers(this.agentRepository.read("tools.json") ?? {}, toolsLayer));
	}

	/**
	 * `tools.json` 的一次现读：文件按写下的原样（层），加上补默认后的视图。
	 *
	 * 层是一次写入所操作的全部事实——未知键也在其中；视图是消费者拿到的答案。文件不在时先走一次
	 * 迁移。文件名是簇知识（spec §4.2），经端口的文件名参数递给实现。
	 */
	private toolState(): { layer: ToolsLayer; view: ToolDefaults } {
		const layer = this.agentRepository.read("tools.json");
		if (layer !== undefined) return { layer, view: viewOf(layer) };
		return this.migrateToolCluster();
	}

	/**
	 * 读时迁移（spec §4.2）：`tools.json` 不存在而旧 `settings.json` 存在时，用各自的规范化函数从
	 * 旧文件捡走工具簇，把补默认后的视图原子落盘——**簇字段全缺省也写出文件**，把「迁移过」变成
	 * 磁盘事实，避免旧文件在每次首读时复活。旧文件永不删除、永不写入；两边都缺时不落任何笔。
	 * 迁移编排是簇知识，留在持有者里；实现不懂「settings.json 是 legacy」。
	 */
	private migrateToolCluster(): { layer: ToolsLayer; view: ToolDefaults } {
		const legacy = this.agentRepository.read("settings.json");
		if (legacy === undefined) return { layer: {}, view: viewOf({}) };

		const toolsLayer: ToolsLayer = {
			approval: approvalOr(legacy.approval),
			bash: bashOr(legacy.bash),
		};
		const tools = stringListOrUndefined(legacy.tools);
		if (tools !== undefined) toolsLayer.tools = tools;
		const modes = modesOr(legacy.modes);
		if (modes !== undefined) toolsLayer.modes = modes;

		const view = viewOf(toolsLayer);
		this.agentRepository.write("tools.json", toolsLayer);
		return { layer: toolsLayer, view };
	}
}

/** 一个进程认识的表。内置工具就是本构建的常量；`options` 只递工具簇设置的端口。 */
export function createToolManager(toolManagerOptions: ToolManagerOptions): ToolManager {
	return new ToolManager(toolManagerOptions);
}

// ---------------------------------------------------------------------------- 批的形状
//
// 只在本文件的批执行方法之间传递，所以不导出：`ExecutedToolCallBatch` / `ToolBatchContext` 是
// 引擎要消费的两只，住 agent 根 types.ts 的工具簇一节。

/**
 * 一个调用被执行之前的样子：工具解析过、参数校验过。
 *
 * 只有两种结局，`prepareToolCall` 因此只有一个返回值：真的可以跑（不带 `failure`），或者没能准备好
 * （`failure` 是一条现成的错误结果，调用点把它写下去、不再执行）。**「要不要问人」不在这里**——那是
 * 审批那一步的产物（{@link ToolManager.toolCallIdsAwaitingApproval} 返回的 id 集合），所以一个
 * 「能跑」的调用可能仍被留作问题，而那份名单不进这个类型（ADR-0087）。
 *
 * 它点名工具并携带参数；不携带工具对象，也不携带另一份参数副本——执行时用的就是这条调用自己的
 * `arguments`（校验不改写它，所以「校验过的」与「跑的」是同一个对象）。名字到表上再解析一次，所以跑
 * 的是表的实例而不是早先取到的引用（表只增，两者本就是同一对象——{@link ToolManager.execute}，
 * ADR-0011）。
 */
type PreparedToolCall = {
	toolCall: ToolCall;
	/** 这个调用没能准备好：把它当结果写下去，不再执行。 */
	failure?: ToolResult<unknown>;
};

type ToolUpdateSink = (toolResult: ToolResult<unknown>) => Promise<void> | void;

// ---------------------------------------------------------------------------- tools.json 的层形状

/** 一份文件的内容：它实际携带的键，未知的也算。 */
type ToolsLayer = Record<string, unknown>;

/** 补丁的嵌套对象逐键合并进已有的值，其余字段整体替换。 */
function mergeLayers(base: ToolsLayer, overrides: ToolsLayer): ToolsLayer {
	const toolsLayer: ToolsLayer = { ...base };
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) continue;
		const inherited = toolsLayer[key];
		toolsLayer[key] = isRecord(inherited) && isRecord(value) ? mergeLayers(inherited, value) : value;
	}
	return toolsLayer;
}

/** 审批表：标准默认值之上保留文件里的布尔条目。 */
function approvalOr(value: unknown): Record<string, boolean> {
	const record = isRecord(value) ? value : {};
	const approval = { ...DEFAULT_GLOBAL_SETTINGS.approval };
	for (const [key, entry] of Object.entries(record)) {
		if (typeof entry === "boolean") approval[key] = entry;
	}
	return approval;
}

/** 工具簇一层补默认后的视图：approval 与 bash 永远整份，tools 与 modes 只在文件真的写了时给出。 */
function viewOf(toolsLayer: ToolsLayer): ToolDefaults {
	const toolDefaults: ToolDefaults = {
		approval: approvalOr(toolsLayer.approval),
		bash: bashOr(toolsLayer.bash),
	};
	const tools = stringListOrUndefined(toolsLayer.tools);
	if (tools !== undefined) toolDefaults.tools = tools;
	const modes = modesOr(toolsLayer.modes);
	if (modes !== undefined) toolDefaults.modes = modes;
	return toolDefaults;
}
