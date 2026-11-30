# 上下文计量：provider usage 作锚，本地尺子只量增量

Status: done

## 问题

研究结论见同目录 [`research.md`](research.md)。两处缺陷：

1. **触发线用的是「全量消息字符数 ÷ 4」**（`packages/domain/src/agent/context/compaction.ts`
   的 `estimateTokens`），一次请求最坏扫 9 遍全体消息；而 provider 上一次响应已经报过精确的
   `usage`，状态栏用的就是它（`agent.ts` 的 `branchContextTokens`）。两把尺子，触发线与用户
   看到的百分比可以差出一个量级。
2. **中文被系统性低估 2.5–4 倍**（一汉字约 0.6–1.5 token，`/4` 算 0.25）。33k 保留量是绝对值，
   200k 窗口的触发线在 167k，而中文会话要估到 167k 需要约 67 万字符——**窗口先溢出，压缩还没
   触发**。ADR-0051 把 33k 写成"兜住中文低估"，实际兜不住。

## 决定

1. **计量分两段：实测锚 + 尾部增量。** `estimateContextTokens(messages, overheadTokens, model)`：
   - 找最近一条**可用**的 assistant 响应，用它报告的 `input + cacheRead + cacheWrite + output`
     当底——那是 provider 数出来的，含当时的 system prompt、工具声明与项目指示；
   - 锚之后新增的消息用本地尺子估，两段相加；
   - 没有可用锚时退回 `estimateTokens(messages) + overheadTokens`（与今天同一个数）。
2. **锚的可用性**（逐条判，见 `lastMeasuredAnchor`）：成功响应（`stopReason` 不是 `error` /
   `aborted`）、usage 非零、`api` 与 `model.id` 与本次请求相同、且它前面没有任何比它更新的消息
   （压缩检查点的时间戳比被保留的旧消息新，所以压缩之后旧锚自动失效）。
3. **一步改写过账本内容，锚就作废。** 阶梯里截短 / 清空之后退回全量估算：锚量的是改之前那一版。
   压缩之后本身不再需要判定（阶梯已经走到底）。
4. **尺子按字符类型加权。** ASCII 4 字符一 token（不变）；非 ASCII 一字符一 token（含 CJK、
   全角标点、emoji 的每个代理项）。`estimateTokens` 与 `estimateTextTokens` 同一把尺子。
5. **报告出去的数字不变。** `tokensBefore` / `contextTokens` 仍是消息自己的估算（ADR-0051
   决定 6），账本与事件契约零改形；状态栏继续读 provider usage。触发线与状态栏的差距因此从
   "两把尺子"缩成"尾部增量 + 保留量"。

## 行为表

| 场景 | 现在 | 改后 |
|---|---|---|
| 英文会话，第 N 次请求 | 全量字符 /4 + overhead | 上次 usage + 锚后消息估算（通常只有一轮新增） |
| 中文会话长到接近窗口 | 估算只有真实值 1/3，永远不触发 → 溢出报错 | 锚是 provider 数出来的，按真实占用触发 |
| 进程刚启动、还没发过请求 | 全量估算 + overhead | 同左（无锚） |
| 压缩之后第一次请求 | 全量估算 | 无锚（检查点时间戳更新）→ 全量估算 |
| 阶梯里截短 / 清空之后 | 再全量扫一遍 | 同左（锚作废） |
| 会话中途换模型 | 全量估算 | 锚的 `api`/`model` 与本次不符 → 全量估算 |
| 上一条是错误 / 中止响应 | 全量估算 + overhead | 跳过它，找更早的成功锚；没有则全量估算 + overhead |
| 工具声明与 prompt | `overheadTokens` 加上去 | 有锚时**不再加**：锚已含上一次请求的这两处；无锚时照旧加 |

## 实现

### `compaction.ts`

- `textCharacters(text)`：ASCII 记 1，非 ASCII 记 4（`NON_ASCII_CHAR_WEIGHT`），除以 4 得到一个
  token 级的数。`messageCharacters` 的正文、thinking、`JSON.stringify(arguments)` 都走它。
- `estimateContextTokens(messages, overheadTokens, model): number`。
- `lastMeasuredAnchor(messages, model)`：私有；前缀最大时间戳 + 成功响应 + 同模型。
- `shouldCompact(contextTokens: number, threshold: number): boolean`：收一个数，不再收消息。
- 注释改写：删掉「provider 报精确 usage 但请求前要一个数」那段（现在请求前也有实测锚），
  保留「刻意悲观」的说明给尾部估算。

### `manager.ts`

`prepare` 里的 `overThreshold` 闭包：

```ts
let anchorValid = true;
const overThreshold = (): boolean =>
	shouldCompact(
		anchorValid
			? estimateContextTokens(view.messages, overheadTokens, contextRequest.model)
			: estimateTokens(view.messages) + overheadTokens,
		threshold,
	);
```

截短、清空各把 `anchorValid = false` 放在视图替换之后。报告用的 `tokensBefore` /
`contextTokens` 不动。

### 导出

`packages/domain/src/index.ts` 的「smoke 测试缝」清单加 `estimateContextTokens`。

### 不做（另有票，见 research.md）

- 溢出后强制压缩一次再重试（C 项）。
- 改 33k 保留量为「比例 + 地板」（C 项）。
- 后台预压缩、tokenizer 依赖、状态栏 tooltip。
- 事件与账本里的 `tokensBefore` 改口径。

## 验收

- `npm run check` 绿。
- `node scripts/smoke-tools.ts`：锚路径（用量 80k 的锚决定触发）、尾部增量、overhead 不重复计、
  压缩后锚失效、模型不符回落、零 usage 回落、CJK 权重。
- `node scripts/smoke-session.ts`：既有压缩场景仍绿（假 transport 的 usage 由请求面算出，
  与estimate 同量级）。
- `node scripts/smoke-ledger-view.ts`、`smoke-replay.ts` 不回归（账本契约零改形）。

## 分票

- `issues/01-measure-usage-anchor.md`——`estimateContextTokens` + 导出 + 纯函数断言。
- `issues/02-cjk-ruler.md`——非 ASCII 加权。
- `issues/03-ladder-wiring.md`——`prepare` 接入与锚作废。
- `issues/04-docs.md`——ADR-0099、ADR-0051 注记、architecture、CONTEXT。
- `issues/05-verify.md`——两条 smoke + `npm run check` + 审阅 diff。
