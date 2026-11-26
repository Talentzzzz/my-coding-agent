// hooks 子包的公开面（2026-11-22 立，ADR-0041）：三个接缝的注册表——`context`、`before_tool`
// （审批闸门）、`after_tool`（改写即定稿）。形状半（HookMap 族）住根 types.ts（agent 包的限界
// 上下文，2026-11-24 起本包没有 types.ts）；
// 机制只有 `on` / `apply` 的顺序与逐字段合并语义。
//
// 这一包与它原先同住一个文件的写边界字节上限分开了：那个上限跑在 `finalizeToolResult`、要复用 tool
// 包的 `truncate`，而 R2 不许子包互指——它因此折进编排层自己的「写边界」一节（`agent.ts` 文件尾）。
export { createHooks } from "./registry.ts";
