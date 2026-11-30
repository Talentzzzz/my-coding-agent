# 01：`estimateContextTokens`——usage 锚 + 尾部增量

Status: done

## 范围

`packages/domain/src/agent/context/compaction.ts`：

- 加 `estimateContextTokens(messages, overheadTokens, model)`：找最近一条可用锚，返回
  `锚 + 其后消息估算`；没有锚时返回 `estimateTokens(messages) + overheadTokens`。
- 加私有 `lastMeasuredAnchor(messages, model)`：成功响应、usage 非零、`api`/`model` 相符、
  时间戳不早于它之前的任何消息（压缩检查点因此让旧锚失效）。
- `shouldCompact(contextTokens, threshold)` 改为收一个数。
- `packages/domain/src/index.ts` 的 smoke 测试缝导出 `estimateContextTokens`。

## 验收

`node scripts/smoke-tools.ts` 覆盖：锚生效、尾部增量相加、有锚时 overhead 不重复计、
压缩后回落全量、模型不符回落、零 usage 回落。`npm run check` 绿。
