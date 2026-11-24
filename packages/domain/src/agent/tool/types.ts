// 工具侧的运行期 helper 与自用类型（2026-11-22 类型归拢：Truncated / Launcher / DiffOptions /
// BashHooks / ToolState / ToolFillContext / ToolManagerOptions 自各自的原文件搬来——消费面不出
// 本子包）。与工具簇设置同形的类型（BashSettings / ModeSettings）与同形的视图/补丁（ToolDefaults /
// ToolDefaultsPatch）留守 manager.ts（设置归属重构 §5，ADR-0028）；六工具的参数别名
// （`Static<typeof parameters>`）随各自的 schema 常量留在工具文件里——类型引用到的运行期值不动。
import type { ToolResult } from "../types.ts";
import type { BashSettings, ModeSettings } from "./manager.ts";
import type { AgentRepository } from "../agent-repository.ts";

/** 把纯文本包装成 tool result。 */
export function textResult(text: string, details?: unknown): ToolResult<unknown> {
	return { content: [{ type: "text", text }], details };
}

/** run 已被取消时停止工具的工作，但不把它报告成工具失败。 */
export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new Error("Aborted");
}

// ---------------------------------------------------------------------------- 工具自用类型

/** `truncate` 的答案：截短后的文本，与丢了多少。 */
export interface Truncated {
	text: string;
	truncated: boolean;
	omittedChars: number;
}

/** 在当前平台启动 shell 命令的方式。 */
export interface Launcher {
	file: string;
	args: string[];
}

/** diff 报告的选项：上下文预算与行数上限（算法半住 diff.ts）。 */
export interface DiffOptions {
	/** 变更两侧各保留多少未变行。默认 {@link DIFF_CONTEXT}（diff.ts）。 */
	context?: number;
	/** `lines` 最多携带的行数；其余计入 `omitted`。默认无限制。 */
	maxLines?: number;
	/** 文件此前是否不存在。默认把 `before` 当作空的。 */
	created?: boolean;
}

/**
 * 工具改动的文件中的一行。
 *
 * 行号是文件自己的：1 起算，旧文件与新文件各有一套，所以窗口不用回读任何东西就能显示改动落在哪里。
 * 只有旧文件有的行不带新行号，反之亦然；`skip` 行代表报告省略的未改动行。
 *
 * （ADR-0043 自根 types.ts 迁入：报告由本包的 diff 算法产出，经 case/protocol 转发给 web。）
 */
export interface DiffLine {
	kind: "add" | "remove" | "context" | "skip";
	oldLine: number | null;
	newLine: number | null;
	text: string;
	/**
	 * `text` 中发生变化的那段半开区间，用于「一行删除加紧随其后的新增」其实是同一行被重写的情形。
	 * 整行变更时缺失，那种情况下行本身的颜色已把标记想说的话说完了。
	 */
	changed?: [number, number];
	/** 这条 `skip` 行所代表的未改动行数。 */
	skipped?: number;
}

/**
 * 一次工具调用对一个文件做了什么。
 *
 * 改动文件的工具在 `ToolResult.details` 里以此作答，与模型读的文本并列：文本写给模型，这份写给
 * 窗口。两者是同一处改动，所以视图永远不必解析文本——工具的文本也得以保持简短，对整个文件的
 * `write` 而言，这就是「点一下文件名」与「把内容再付一遍钱」的差别。
 *
 * 它搭引擎自己的 `tool_execution_end` 事件走，wire 无需为它加成员，而引擎记录的是整个结果
 * ——会话记录便把这份报告存在工具文本旁边。任何供应商都看不到它：请求携带工具结果时只携带
 * content。
 */
export interface FileDiff {
	/** 文件按工作目录的显示方式——目录内相对，之外绝对。 */
	relPath: string;
	lines: DiffLine[];
	added: number;
	removed: number;
	/** 文件此前不存在时为 true，每一行都是新增。 */
	created: boolean;
	/** 因改动超出报告上限而未进 `lines` 的行数。 */
	omitted: number;
}

/**
 * 工具传入一个接受 partial `ToolResult` 的回调。`Tool`——住根 types.ts——把
 * `onUpdate` 类型化为 `ToolUpdateCallback<TDetails>`，所以 `tools/index.ts` 里的包装把它收窄成
 * 这个形状。
 */
export interface BashHooks {
	signal?: AbortSignal;
	onUpdate?: (partial: ToolResult<unknown>) => void;
	/** 在其下运行的超时；调用方未指名时用默认值。 */
	timeouts?: BashSettings;
}

/**
 * 一个 session 所处的工具选择，纯数据：session 的 `.json` 快照记录的内容。
 *
 * `activeToolNames` 是模型可以调用的；`approvalOverride` 是 session 自己的审批表叠在全局默认之上，
 * session 从未选择、跟随全局时为 undefined。名字可以包含本构建已不认识的工具——记录的集合在 fill
 * 和装配时收窄，从不把收窄后的存回去，所以降级再升级仍能保住选择。
 */
export interface ToolState {
	activeToolNames: string[];
	approvalOverride?: Record<string, boolean>;
}

/**
 * 一次 fill 所依据的 context：种子要对照的设置。
 *
 * `globalTools` 是全局默认的工具集，按设置文件的拼写，未指名时是全集；`known` 是本构建实际能构建
 * 的，不在其内的名字被丢弃而不是被抛错——手改的设置文件不欠 catalog 任何顺序和任何成员资格。
 * 默认视图的审批一半不需要输入：它是「跟随全局审批」，读者通过合并活设置来实现。
 */
export interface ToolFillContext {
	modes: readonly ModeSettings[];
	globalTools: readonly string[];
	known: readonly string[];
}

/** {@link ToolManager} 的构造端口（ADR-0036 的一只对象）：工具簇的读写从它现取。 */
export interface ToolManagerOptions {
	/** domain 对存储的唯一端口：工具簇设置文件（`tools.json`，迁移源 `settings.json`）的读写经它。 */
	agentRepository: AgentRepository;
}
