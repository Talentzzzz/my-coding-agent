// hooks 子包的形状半（ADR-0043 自根 types.ts 迁入）：三个接缝的契约——`context`、`before_tool`
// （审批闸门）、`after_tool`（改写即定稿）。机制（注册表、注册序即运行序、`apply` 逐字段合并）住
// registry.ts；本包自 2026-11-22 立（ADR-0041），形状曾住根 types.ts 的编排节，现归定义属主——
// 编排层（agent.ts、根 types.ts）与 case 从这里导入。HookMap 的签名引用的消息词汇
// （`Message` / `ToolResultContent`）住根 types.ts 的共享内核（R2：子包只准读根）。
import type { Message, ToolResultContent } from "../types.ts";

/** 处理器的答案，或它的 promise：审批闸门在用户作答之前无法作答。 */
type MaybePromise<T> = T | Promise<T>;

/**
 * 每次运行都经过的接缝（自 hooks.ts 收编；机制自 2026-11-22 住 `hooks/` 子包，ADR-0041）。
 *
 * 处理器只返回它决定的部分，没有处理器的 hook 什么也不改变。{@link Hooks.apply} 按注册顺序运行
 * 处理器，后注册的在前者的答案上精修，而不是整体推翻决定。每有一个消费者就往这张映射里加一条；
 * 在有东西调用 hook 之前，加一条是空操作。
 *
 * 每个事件都点出其运行所属的会话。这个面本身是进程级配置（ADR-0006 §6）：一个 `Hooks` 服务本进程
 * 跑的所有会话，所以需要靠闭包才知道自己会话的处理器，就成了这条接缝本来要消灭的 per-session
 * 对象。处理器拿这个 id 现取其余一切——工作目录、会话记录、审批映射。
 */
export interface HookMap {
	/** 改写给供应商的内容。默认：全新的 system 消息 + 账本的消息。 */
	context: (event: { sessionId: string; messages: Message[]; systemPrompt: string }) => MaybePromise<
		{ messages?: Message[]; systemPrompt?: string } | undefined
	>;
	/** 在工具调用之前运行。默认：审批闸门。 */
	before_tool: (event: { sessionId: string; toolCallId: string; toolName: string; args: unknown }) => MaybePromise<
		{ block?: { reason: string }; args?: unknown; terminate?: boolean; suspend?: boolean } | undefined
	>;
	/**
	 * 在结果上运行。默认：无——改写即定稿，`agent.ts` 里的写边界是没人约束过的结果的兜底。
	 */
	after_tool: (event: {
		sessionId: string;
		toolCallId: string;
		toolName: string;
		content: ToolResultContent;
		isError: boolean;
	}) => MaybePromise<{ content?: ToolResultContent } | undefined>;
}

export type HookName = keyof HookMap;

/** hook 收到的东西：它的事件，已带上先前处理器设置的字段。 */
export type HookEvent<TName extends HookName> = Parameters<HookMap[TName]>[0];

/** hook 的答案：其处理器设置的字段，无人设置时为 undefined。 */
export type HookResult<TName extends HookName> = Awaited<ReturnType<HookMap[TName]>>;

export interface Hooks {
	/** 注册一个处理器。它排在已注册的处理器之后；返回的函数用于移除它。 */
	on<TName extends HookName>(name: TName, handler: HookMap[TName]): () => void;
	/** 按顺序运行一个 hook 的处理器，以它们共同决定的结果作答。 */
	apply<TName extends HookName>(name: TName, event: HookEvent<TName>): Promise<HookResult<TName>>;
}
