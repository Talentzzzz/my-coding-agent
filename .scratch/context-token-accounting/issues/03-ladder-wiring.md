# 03：阶梯接入锚点，并在改写过内容后作废

Status: done

## 范围

`packages/domain/src/agent/context/manager.ts` 的 `prepare`：

- 第一次判定用 `estimateContextTokens(view.messages, overheadTokens, model)`。
- 截短、清空各把 `anchorValid = false` 放在视图替换之后，之后用 `estimateTokens + overhead`
  （锚量的是改之前那一版）。
- 报告用的 `tokensBefore` / `contextTokens` 保持 `estimateTokens` 口径。
- 注释说明为什么锚在这一请求里只能用一次。

## 验收

`node scripts/smoke-session.ts` 的压缩场景仍绿；新增的纯函数断言覆盖作废口径（调用点行为由
既有场景间接覆盖）。
