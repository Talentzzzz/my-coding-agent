# 0041：hooks 独立成子包——注册表搬出去，写边界的兜底留在编排层

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 绿——五模块 R1、七子包 R2；smoke-session /
smoke-tools / smoke-sessions / smoke-approval 全绿；公开面、wire、盘上格式与行为零变化）

**2026-11-29：本 ADR 已被 [0088](0088-hook-surface-retired.md) 整体取代**——hook 面退场，本子包删除，
下面全部内容仅作历史。

不取代任何 ADR——是对 [0030](0030-five-module-layering.md) / [0037](0037-context-split-from-session.md) /
[0038](0038-prompt-split-systemprompt-instructions.md) 子包清单的**增补**（第七个），并就地判定形状半继续
住根 `types.ts`（0033 的跨包词汇条款）。

## 背景

`agent/hooks.ts` 是 agent 根上唯一一个「有机制、没有类型、被 `architecture.md` 单列一节」的文件。100 行里
装了两件互不相关的东西：

1. **三个接缝的注册表**——`createHooks`：注册序即运行序、`apply` 逐字段合并、`on` 反注册；
2. **写边界的字节上限**——`MAX_TOOL_RESULT_BYTES` / `boundToolContent`：spill 写不出去时，把一次工具结果
   截在 200 KB 之内。

形状半（`HookMap` 族）在 2026-11-22 的类型归拢里已搬进根 `types.ts`（[0033](0033-per-package-types.md)），
所以剩下的两半彼此没有关系：一半是宿主扩展点（有理由独占一个包），一半是一次写盘前的长度裁决（没有）。

## 决定

1. **`agent/hooks/` 立为第七个子包**（与 context / instructions / llm / session / systemprompt / tool 平级），
   只装机制：`registry.ts`（`createHooks` + `defined`）、`index.ts`（桶）。**没有 `types.ts`**——本包没有一个
   自己拥有的类型；形状半是编排层与宿主之间的契约，按 0033 住内核「编排节」，不是子包自用词汇。
2. **写边界那半折进 `agent.ts`**，成为文件尾的一节「写边界：一条工具结果落账前的最后一道长度闸」（位置在
   「事件投影」之前）：`MAX_TOOL_RESULT_BYTES` / `NOTICE_RESERVE_BYTES` 两个常量，`boundToolContent` /
   `contentBytes` / `charsForBytes` 三个纯函数。判据与紧邻的「事件投影」一节相同——**消费者都在本文件里，
   所以不单占一个文件**；这里更极端，唯一的读者是类里的 `finalizeToolResult`，一个消费者、零状态。它也不能
   进 context 包：那里没有 `truncate`，而子包之间不许互指（R2）。
3. **公开面一字不变**：`@my-agent/domain` 仍导出 `createHooks` / `boundToolContent` / `MAX_TOOL_RESULT_BYTES`，
   只是源路径各改一处（前者来自 `agent/hooks/index.ts`，后两者现在与 `resolveSettings` 一族一样直接来自
   `agent.ts`）；`HookMap` 族仍从根 `types.ts` 转出，外部消费者零改动。
4. **守卫扩一行**：`check-layering` 的 R2 扫描面加 `hooks`（六 → 七），规则文本不动。

**被放弃的选项**（按考虑顺序）：

- **写边界独立成 agent 根的 `bound.ts`**——第一版就是这么做的，同日撤回。它只有 30 行、一个消费者、没有
  状态，多出来的那个文件不承担任何判断，只让人在读 `finalizeToolResult` 时多跳一次；这正是
  [0040](0040-settings-folded-into-agent.md) 与 `snapshot.ts` 并回编排层时用过的同一条尺子。
- **把 `boundToolContent` 一并搬进 `hooks/`**：diff 最小，但一个叫 hooks 的包里装着与 hook 无关的尺寸上限
  ——包名说谎，正是本条想消除的那种困惑。
- **搬进 `context/`**（与 spill 同住最贴 0037 的判据）：被 R2 挡住——它要复用 `tool/truncate.ts`。

## 后果

- `hooks.ts` 不再同时是两个话题的家：找扩展点的人进 `hooks/`，找「结果太大怎么办」的人去 `agent.ts` 的
  写边界一节或 `context/spill.ts`。
- hooks 包成为 R2 最容易守的子包：它只 import 根 `types.ts`，没有任何外部依赖；守卫的探针（临时植入
  `../tool/truncate.ts`）确实报 R2 违例——这包被真正扫到了，不是名单上的一行字。
- 默认处理器仍在 `agent.ts` 的 `installDefaultHooks`、**不在包里**：包是机制，编排层是政策
  （[0016](0016-loop-is-orchestration.md) 的三动词仍是 `Agent` 的私有方法）。
- 写边界的两个函数与它的唯一调用点重新住进同一个文件——它们之间那行 `spilled ?? bound` 现在是上下两屏
  之内的事。

## 不可逆性与代价

机械可逆：`hooks/registry.ts` 搬回一个文件、两处 import 改回去即可，无行为风险。代价是 `agent.ts` 又长了
约 50 行（与 settings / snapshot 并回时同一个方向），以及「hooks 不再是一个文件而是一个目录」的那点导航
成本；换来的是包名不再说谎、写边界的判据回到它唯一的读者旁边，以及守卫能替这条接缝看住边界。
