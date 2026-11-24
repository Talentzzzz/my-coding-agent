# 票 02：ContextManager 收端口 + Summarize 接缝退场 + context 公开面收敛

Status: resolved
Blocked-by: 01
Blocks: 03, 04
Spec: `.scratch/model-port-context/spec.md`（Implementation Decisions 4/5/6/7、User Story 1/2/4/6/7/14）

## 目标

context 包收敛为两个作用：`prepare`（阶梯）与 `spillIfOversized`（落盘）；`Summarize` 接缝退场，摘要改走 `ModelPort`。**零行为变化**——三段摘要 prompt 文本、预算函数（80% × 16384 与模型上限取小）、失败判别逐字节逐分支不变。

## A. 接缝退场与端口消费

1. `ContextManager` 构造收 `ModelPort`（与 `AgentRepository` 并列，两端口字段——与 SessionManager 的构造纪律同形）。
2. `ContextRequest` **重新收模型值与 signal**：模型配置行 + `thinkingLevel` + `signal?`。对 ADR-0050 字面的显式反转（注记在票 04 落）；0050 的"只收值"精神保留。摘要用哪个模型照旧由编排层从会话现行 `resolvedSettings` 解析成**值**递入，端口不解析设置（ADR-0013 纪律不变）。
3. `compact` 签名从"收 summarize 回调"改为"收端口 + 模型值 + signal"；三段 prompt 文本、预算、失败判别（error / length / aborted / toolCall 妄图 / 空摘要）逐字节逐分支不变。
4. 消亡清单：`Summarize`、`SummarizeRequest` 类型；`ContextRequest.summarize` 字段；`Agent.compactFor` 里的闭包（catalog 检查 + `unconfiguredStream` + `cacheRetention` 那几行）——编排层只负责解析设置值并递入。signal.aborted 判定留编排层，语义不变（aborted → `compaction_failed` 不发）。

## B. 公开面收敛

1. 子包 index 只出 6 个符号：`ContextManager`、`ContextManagerOptions`、`ContextRequest`、`ContextOutcome`、`SpillRequest`、`estimateTextTokens`（编排层量 overhead 用，ADR-0051 维持）。
2. `recordTrimmedArgs` / `recordClearedResults` / `recordCompaction` 转私有方法。
3. `TrimmedFact` / `ClearedFact` / `CompactionFact` 内联进 `ContextOutcome`（**字段名不变**，事件消费方零改动）；`CompactionPreparation`、`SummarizeRequest` 消亡；`CompactionResult` 降为 compaction 实现文件的包内类型。
4. 算法层函数（`compactionThresholdFor` / `shouldCompact` / `estimateTokens` / `prepareCompaction` / `compact` / `trimmableMessageIds` / `clearableToolResultIds` / `isCacheProbablyExpired` / `isClearedToolResult` / `REFETCHABLE_TOOLS` / `spillPathFor` / `archiveToolResult` 一族）不再是子包公开面，但**经 domain 根门面继续转出**——身份标注为"smoke 测试缝"（scripts 豁免守卫的既有先例，同 `removeGate`）；smoke 的 import 零改形。
5. `prepare` 与 `spillIfOversized` 两个作用、三步阶梯的顺序与语义（ADR-0037/0049/0051）一概不动；trim / clear / compaction / spill 四个实现文件不合并。

## 不做什么

- 四实现文件合并；`ModelManager` 职责与设置解析变动；overhead 计量归属变动。

## 验收

- `npm run check` 全绿；check-layering 守住 R2（子包互不 import）与成员禁令。
- 四个压缩事件（`tool_call_args_trimmed` / `tool_results_cleared` / `compaction` / `compaction_failed`）字段形状不变。
- smoke-tools / smoke-session / smoke-ledger-view / smoke-projection / smoke-sessions 全绿（本票不改 smoke——若 smoke 直接构造 `ContextManager` 导致编译失败，补假端口属于票 03，但本票结束时 check 必须绿，允许本票内先以最小假端口垫住、票 03 再按 spec 的 canned 断言扩）。
- spill 路径与文案、entry 形状、重投影逻辑零变化。
