// hooks 子包的机制半（2026-11-22 自 agent 根的 hooks.ts 独立成包，ADR-0041）：一张按名字键控的
// 处理器表，与它的两个动词。形状半（`HookMap` / `HookName` / `HookEvent` / `HookResult` / `Hooks`）
// 住根 types.ts（agent 包的限界上下文，2026-11-24）——编排层与宿主从那里导入。
import type { HookEvent, HookMap, HookName, HookResult, Hooks } from "../types.ts";

/** 处理器的答案，或它的 promise：审批闸门在用户作答之前无法作答。 */
type MaybePromise<T> = T | Promise<T>;

/** 已注册的处理器，擦除成所有 hook 共享的唯一形状。 */
type AnyHandler = (event: never) => MaybePromise<unknown>;

/**
 * 构建进程分发所经的 hook 面。
 *
 * 注册顺序是唯一的顺序：先安装的默认处理器先运行，后注册的宿主看到它们的答案并可在其上精修。
 * 状态按每次调用持有、别无他处，所以运行中途注册的处理器自然会被下一次调用看到。
 */
export function createHooks(): Hooks {
	// 按名字为键而不是每个 hook 一个字段：按名字查找无法把名字自带的类型穿过 `Map`，所以知道名字的
	// 两个边缘——`on` 和 `apply`——做类型断言，中间的任何东西都不用。
	const handlers = new Map<HookName, AnyHandler[]>();

	const hooks: Hooks = {
		on<TName extends HookName>(name: TName, handler: HookMap[TName]): () => void {
			const entry = handler as AnyHandler;
			const registered = handlers.get(name) ?? [];
			registered.push(entry);
			handlers.set(name, registered);
			// 用 splice 而不是重建：留下的处理器保持它们加入时的顺序。
			return () => {
				const index = registered.indexOf(entry);
				if (index !== -1) registered.splice(index, 1);
			};
		},
		async apply<TName extends HookName>(name: TName, hookEvent: HookEvent<TName>): Promise<HookResult<TName>> {
			let current: Record<string, unknown> = { ...hookEvent };
			let decided: Record<string, unknown> | undefined;
			for (const handler of handlers.get(name) ?? []) {
				const answer = await handler(current as never);
				if (answer === undefined) continue;
				const fields = defined(answer as Record<string, unknown>);
				// 后来的处理器逐字段胜出，并能看到先前处理器设置的字段——这正是让一个 hook 能精修另一个的
				// 答案而不是单纯取代它的原因。
				decided = { ...decided, ...fields };
				current = { ...current, ...fields };
			}
			return decided as HookResult<TName>;
		},
	};

	return hooks;
}

/** 处理器真正设置的字段：省略一个字段不是抹掉先前设置的指令。 */
function defined(patch: Record<string, unknown>): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	for (const [field, value] of Object.entries(patch)) if (value !== undefined) fields[field] = value;
	return fields;
}
