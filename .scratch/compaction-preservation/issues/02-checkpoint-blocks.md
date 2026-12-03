# 02：检查点四块的纯函数与选取

Status: resolved

Blocked by: —

Type: task

## 范围

新建 `packages/domain/src/agent/context/checkpoint.ts`：把检查点的四块**纯函数**做出来，不接进
压缩调用（03 接）。只依赖 `../types.ts` 的 `Message` / `contentText` / `compactionSummaryOf`。

先读 [`../decisions.md`](../decisions.md) §1（文本格式）、§3（预算数字）、§4（选取来源），以及
勘察笔记 `C:\Users\a1368\Desktop\mc-worktrees\notes\exploration-tests.md` 与
`exploration-docs.md` §5（信封）。

## 公开面（形状建议，名字可调但要与 03 对齐）

```ts
/** 四块拼成的检查点正文（信封由投影外加，这里不套 `<summary>`）。 */
export function buildCheckpoint(checkpointInput: CheckpointInput): string;

export interface CheckpointInput {
	/** 模型写出的摘要正文。 */
	summary: string;
	/** 被摘要段（`messagesToSummarize`），选取只从这里扫。 */
	messages: readonly Message[];
	/** 上一份检查点的正文（`compactionSummaryOf(messages[0])`），没有就是 undefined。 */
	previous?: string;
	/** 四块合计的 token 预算；`0` 即退回今天的行为——只留模型摘要正文。 */
	budgetTokens: number;
}

/** 从一份检查点正文里抠出续传块；旧格式（没有标签）返回空。 */
export function checkpointBlocksOf(body: string): {
	skills: readonly LoadedSkill[];
	reads: readonly ReadFile[];
};
```

块内条目格式与降级规则见 decisions §1；预算与降级顺序见 §3；选取见 §4。要点：

- `<user-messages>` 逐字、按时间序、最多 40 条；超预算保留头尾、丢中段并留
  `<user-message omitted="N"/>`。
- `<loaded-skills>`：扫 `read` / `write` / `edit` 的 `arguments.path`，路径以 `SKILL.md` 结尾
  算技能，名字取父目录名；按路径去重取最近一次；单条超预算降级为 name + path
  （`truncated="true"`）；总量超预算从最旧的开始**降级，不删条**。
- `<recent-reads>`：其余读过的文件，按新近度、去重、最多 5 条；单条超预算降级为路径 + 说明；
  总量超预算从最旧的降级。
- 续传：`<loaded-skills>` / `<recent-reads>` 的条目按同一个键（技能的 `path`、文件的 `path`）
  与新扫到的合并，**同键取新**，再重新截断。
- 工具结果缺席（正文被清空 / 没有结果）时只留路径。
- 四块合计超 `budgetTokens` 时的收紧顺序：`<recent-reads>` 正文 → `<loaded-skills>` 正文
  （降级为 name + path）→ `<user-messages>` 中段。摘要正文本身不截（那是模型写的，截了就是撒谎）。

导出经 `packages/domain/src/index.ts` 的「smoke 测试缝」清单（与 `estimateTokens` 等同一段）。

## 断言（`scripts/smoke-tools.ts` 新增一段，纯函数直调，不跑会话）

- 用户原话逐字进块、按时间序；条数超限保留头尾并标出丢掉几条。
- 最近读按新近度排序、去重、最多 5 条；超过单条预算降级为路径 + 说明。
- 技能按路径去重（同一份 `SKILL.md` 读两次只留最近一次）、降级为 name + path、不因超总量被删。
- 续传：喂一份上一版检查点正文，同键取新、新键追加；旧格式（无标签）读作"没有块"，什么也不合并。
- `budgetTokens === 0` 时 `buildCheckpoint` 只返回模型摘要正文（今天的行为）。
- `checkpointBlocksOf(buildCheckpoint(...))` 往返：解析出来的条目与拼进去的一致。

## 验收

```bash
npm run check
node scripts/smoke-tools.ts
```

两条全绿（exit 0）。本票不改任何生产调用路径，所以其余冒烟应与基线一样。

## 结果

Status: resolved

改动（分支 `ticket/02-checkpoint-blocks`，提交 `eef0676`，merge 集成分支 tip 后 `6119642`）：

- 新增 `packages/domain/src/agent/context/checkpoint.ts`（纯函数，无 IO、无模型调用、无新依赖）：
  - `buildCheckpoint(input: CheckpointInput): string`
  - `checkpointBlocksOf(body: string): CheckpointBlocks`
  - `checkpointBudgetFor(contextWindow: number): number`（`floor(compactionThresholdFor(w) × 0.1)` 后夹在 2k/20k）
  - 导出类型：`CheckpointInput { summary; messages: readonly Message[]; previous?; budgetTokens }`、
    `LoadedSkill { name; path; body? }`、`ReadFile { path; body? }`、
    `CheckpointBlocks { skills: readonly LoadedSkill[]; reads: readonly ReadFile[] }`。
    03 直接 `import { buildCheckpoint, checkpointBlocksOf } from "./checkpoint.ts"` 即可。
- `packages/domain/src/index.ts`：新增上述三个函数到「smoke 测试缝」清单（与 `estimateTokens` 同段）。
- `scripts/smoke-tools.ts`：新增 `exerciseCheckpointBlocks()`（纯函数直调，32 条断言）与三个局部夹具
  helper（`userMessage` / `toolExchange` / `checkpointBlockOf`），在 main 里紧接 compaction 调用。

命令与 exit code（merge 前后各跑一遍，均 0）：

```
npm run check                  → 0（tsc + web tsc + tokens ok 137/111 + layering ok）
node scripts/smoke-tools.ts    → 0（all tool checks passed）
node scripts/smoke-session.ts  → 0（session ok，行为未变）
```

merge：`git merge integration/compaction-preservation` 干净合并（带进票 04 的 cwd 收窄，无冲突），
merge 提交 `6119642`；合并后重跑上面三条仍全 0。

口径解释（决定的落点，不是重开）：

- 信封内 `<compaction-summary>` 只在三块至少一块非空时出现；`budgetTokens === 0` 或三块全空时
  返回裸摘要正文，兑现 decisions §1「四块全空时 summary 就只是模型正文」。
- 总量预算含模型摘要（它永不截）；分块份额按 `budgetTokens` 的 40/35/25 先各自收紧，剩余仍超时
  按「read 正文 → skill 正文 → user 中段」收紧。断言里用「摘要很长」把总量逐步推到这三步。
- 三块的输出顺序是时间序（旧→新）：去重取最近一次、最近读只留最新 5 条、降级从列表头开始、
  续传「同键取新、新键追加」= 同键移到列表尾、新键追加到尾。
- 工具调用存在但结果缺席/正文被清空时，仍按调用留下路径条目（`truncated="true"` + 一行说明）；
  空正文（只有图片）的 user 消息不产生条目。
- 已知局限按要求写进模块头注释：正文不做转义，若正文含字面 `</user-message>` / `</skill>` /
  `</file>`，解析会提前收尾（只影响续传选取，拼装本身不受影响）。
