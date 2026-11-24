# 票 05：终验与收尾

Status: resolved
Blocked-by: 02, 03, 04
Blocks: 无

## 做什么

1. `npm run check` 全绿。
2. 全量 smoke 跑一遍，重点五条（smoke-tools / smoke-session / smoke-ledger-view / smoke-projection / smoke-sessions）全绿 → 判零行为变化成立。
3. 核对零行为变化清单：REST 面、四个压缩事件字段形状、六种 entry 行、spill 路径与文案、三段摘要 prompt 文本、引擎重试面全部不变。
4. code-review（Standards + Correctness 两轴）并修复所有问题。
5. 合回 master，票 01–05 状态改 resolved，报告集成分支。
