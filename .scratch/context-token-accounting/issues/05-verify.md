# 05：验证

Status: done

## 范围

- `npm run check`（两处 tsc + token 审计 + 分层守卫）。
- `node scripts/smoke-tools.ts`、`node scripts/smoke-session.ts`。
- `node scripts/smoke-ledger-view.ts`、`node scripts/smoke-replay.ts`（账本契约没动，确认不回归）。
- 审阅完整 diff：没有把估算口径混进事件 / 账本字段；`estimateTokens` 的调用点没有漏改签名。

## 验收

全绿，或红的地方与本改动无关且已说明。
