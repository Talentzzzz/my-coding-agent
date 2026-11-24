# 票 04：终验与收尾

Status: resolved
Blocked-by: 01, 02, 03
Blocks: 无

## 做什么

1. `npm run check` + 全量 smoke 全绿（重点：smoke-stream / smoke-session / smoke-tools /
   smoke-ledger-view / smoke-models / smoke-model-manager / smoke-sessions）。
2. 核对产品行为零变化：流式事件序列、四压缩事件、entry、spill 文案、摘要 prompt 文本、重试三事件
   与 backoff、REST 面。
3. code-review 两轴并修复所有硬违规。
4. 合回 master，票 01–04 resolved。
