# 0072：工具链接缝退场——引擎直接调用 Manager

日期：2026-11-28 · 状态：已接受，已落地（两个 tsc、`check-tokens`、`check-layering` 绿；approval-recovery / session / tools / resume / replay / ledger-view / prompt-content / approval-queue / modes / tool-settings smoke 全绿——本机 Node 22.14 跑 .ts 脚本需 `--experimental-strip-types`；projection 的标题断言为 [0070](0070-resume-run-start-and-live-approvals.md) 状态行登记的既有失败）

取代：[0071](0071-runinput-four-slots.md) 决定 2 的 toolChain 半（「`toolChain` 就地装配，闸门闭包
捕获 `start.answers`」）与 [0016](0016-loop-is-orchestration.md) 的「文件级机件以回调抵达」措辞
——闸门回调与执行回调打包成一只值的接缝整体退场；0071 的其余决定（四槽位、循环开头就地派生、
冻结语义、`ContextRequest` 直接收 `Model`）不变。

## 背景

[ADR-0016](0016-loop-is-orchestration.md) 把引擎的批处理机件（恢复遍、工具批、两个闸门的施加）
写成**文件级函数**、不持有会话：它们需要的接缝以实参抵达，于是 `runLoop` 循环开头把
`sessionId`、声明数组、`executeTool`（转发 `ToolManager.execute`）与两个闸门回调打成一只
`ToolChain` 穿进七个函数。

这只值的三样服务成员都是纯转发：`executeTool` 转发 `this.toolManager.execute`、
`decideBeforeTool` / `decideAfterTool` 转发 `Agent` 的同名私有方法（hooks 注册表的施加半）。
0071 已把引擎收回对象边界——`runLoop` 是 `Agent` 的私有方法、服务全在 `this` 上，且其「代价」
一节自认前提就是「循环是私有方法」。机件既然同住一个类，把 `this` 上现成的东西打成回调袋再递
给同类的文件级函数，是一层没有买任何东西的间接：既多一个类型、一次装配、一层间接，又让「这些
函数不碰 `this`」成为与事实相反的文档。

## 决定

1. **`ToolChain` 退场。** 类型族（`ToolChain` / `ToolChainExecute` / `ToolChainDecideBefore` /
   `ToolChainDecideAfter`）删除；`RunInput` 四槽不变（本就没它）。
2. **批处理机件收回 `Agent` 私有方法。** 收 `toolChain` 的七个文件级函数
   （`recoverPendingToolCalls` / `executeToolCalls` / `…Sequential` / `…Parallel` /
   `prepareToolCall` / `executePreparedToolCall` / `finalizeExecutedToolCall`）转为
   `private` 方法：执行直接调 `this.toolManager.execute`（生产唯一 `Tool.execute` 调用点仍是表
   自己，ADR-0011 不变）、裁决直接调 `this.decideBeforeTool` / `this.decideAfterTool`（hooks
   注册表的施加半，默认值仍由 `createSessionAgent` 经 `installDefaultHooks` 装）。无属主的纯
   辅助（`declaredToolOf` / `synthesizeToolResult` / `emitToolExecution*` /
   `shouldTerminateToolBatch` 等）保持文件级。
3. **每运行的冻结核降为普通实参。** 声明数组（`input.context.tools`，整轮同一份）、`sessionId`、
   `answers` 按需作为参数递进方法——不再是袋。**grant 旁路从闸门闭包移进 `prepareToolCall`
   方法体**：`answers[toolCall.id]?.approved === true` 时跳过闸门，语义与原闭包逐字相同
   （approved 跳闸、denied 与无答案过闸；恢复趟对纯「继续」的悬空调用照旧重新过闸，ADR-0070）。
4. **导出面收窄。** `recoverPendingToolCalls` 停止从 domain 的 index 导出；钉住恢复契约的
   smoke 改经 `agent-internals.ts` 的探针驱动（与 `compact` 同一模式，
   [ADR-0052](0052-model-port-and-context-convergence.md) 的「smoke 测试缝」先例）。死代码 `runToolCall` / `RunToolCallOptions`（本构建无调用者）一并删除。

   **（2026-11-29 注，[0089](0089-tool-batch-into-tool-manager.md)：决定 2 的「工具批收回 `Agent`
   私有方法」半被取代——批处理机件迁入 `ToolManager`，`recoverPendingToolCalls` 成为那里的公开入口。
   决定 1、3 与「引用 `ToolManager`、不夹带实例」的判据不变；`ToolChain` 仍然不存在，退场结论不变。
   决定 4 的探针仍然经 `agent-internals.ts`，只是形状跟着批的住址改成 `toolManager` +
   `toolBatchOf`。）**

## 代价

`prepareToolCall` / 恢复趟的参数面加宽（`declared` / `sessionId` / `answers` 显式列出）；恢复
机件不再是宿主可脱离运行驱动的导出契约——但它本来就是运行的第一轮之前的事，宿主面从不需要它。
闸门与执行的行为零变化。
