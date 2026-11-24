# 票 03：smoke 改形（假端口）

Status: resolved
Blocked-by: 02
Blocks: 05
Spec: `.scratch/model-port-context/spec.md`（Implementation Decisions 8、Testing Decisions）

## 目标

按 spec 的机械清单改形 smoke：直接构造 `ContextManager` 的两处补 canned 假 `ModelPort`；其余调用点零改形。并新增假端口的行为断言。

## 做什么

1. **canned 假端口**（几行）：记录请求面（systemPrompt / prompt / maxTokens）、可编程 stopReason（stop / length / error / aborted）与正文（空、toolCall 妄图）。先例：假 transport（smoke-stream / smoke-session 在用）、`removeGate`。
2. **smoke-tools / smoke-ledger-view**：直接构造 `ContextManager` 处注入假端口。断言：
   - 摘要请求的文本与预算和今天逐字节一致（对照改动前的请求面基线——先跑票 02 之前的 smoke 抓基线，或在票内用同一段 prompt 重建）；
   - aborted → `compaction_failed` 不发（signal.aborted 判定留编排层）；
   - length / error → `compaction_failed`；
   - 空摘要 → 不写 entry、视图原样。
3. **零改形面**：`createSessionAgent` / `openAgent` 约 20 个调用点**零改形**（缺省推导吃掉）；smoke-session 的假 transport 经缺省推导（`modelPortOf(假 transport)`）继续全覆盖压缩全链，既有断言继续生效。smoke 的算法函数 import 经 domain 根门面，零改形。

## 验收

- `npm run check` + 重点 smoke（tools / session / ledger-view / projection / sessions）全绿。
- 断言只对外部行为：发出的四个事件、写下的 entry、假端口收到的请求字节、abort 与失败出口——不断言内部调用结构。
