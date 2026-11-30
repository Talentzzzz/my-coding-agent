# 别的 agent 怎么算上下文 token、怎么触发自动压缩

调研时间：2026-11-30（Asia/Shanghai）。对象：10 个开源仓库（aider、cline、opencode、codex、gemini-cli、
goose、crush、continue、zed、pi）+ Claude Code 官方文档。
每条结论都附源码 URL（`blob/<commit-sha>/...` 形式的行锚点）与 ≤15 行片段。

---

## 一句话结论

**没有一家把「每次请求把整个会话的字符数重算一遍再除以 4」当作唯一判据。** 主流做法是
*provider 报的 input tokens 当锚点 + 它之后新增消息的本地估算*（pi、opencode、codex 三家几乎同构，
cline 把它当"校准系数"用），或者干脆只用 provider usage（crush、zed，允许滞后一步）；
aider / continue 用真 tokenizer 全量重算，gemini-cli 用分字符类型的启发式但**优先采信 provider 的数字**，
goose 是"有 usage 用 usage、没有才跑 tiktoken"。
阈值几乎都是「窗口的比例」或「窗口减 reserve」，并且 **system prompt + 工具声明基本都被计入**
（cline 直接估整个 request；goose 有逐工具的常数项；本仓库已有 `overheadTokens`，方向一致）。

---

## 五个问题的直接答案（先给结论，细节在下面的分节）

1. **数字从哪来** —— 三种流派：`provider usage + 尾部本地估算`（pi、opencode、codex、cline 的校准系数）、
   `只用 provider usage`（crush、zed、goose 优先）、`本地 tokenizer / 启发式全量重算`
   （aider、continue 真 tokenizer；gemini-cli 分字符类型启发式；本仓库 chars/4）。
   **真跑 tokenizer 的只有 goose（每次判定）、continue（每次请求）与 aider（每轮一次、只量历史）**；
   没有任何一家把 tiktoken 当唯一来源（gemini-cli 甚至优先用 provider 的数字，tokenizer 只做兜底）。
2. **何时算、算多少** —— `每请求全量`（cline、continue、本仓库）、`每请求只算增量`（pi、opencode、codex）、
   `响应后一次`（pi、crush、zed）、`后台提前算好、到期换入`（aider 的线程、opencode 的 precompute）。
   所有"重算"的实现都配了缓存：cline 的 WeakMap、gemini-cli 的 node Map + GC、goose 的 LRU(1024)。
3. **触发条件** —— 主流是「窗口 × 比例」（cline 0.9、codex 0.9、zed 0.9、goose 0.8、gemini-cli 0.5）
   或「窗口 − reserve」（pi 16384、opencode `max(15%, 16k)`、本仓库 33000、crush 20k/20%、aider `input/16`）。
   **system prompt 与工具声明几乎都被计入**（cline 估整个 request、goose 逐工具常数、continue 显式减掉、
   codex 的 item 字节含 instructions），只有 aider 例外（只量聊天历史）。
   Claude Code 用绝对 token 的 "auto-compact window"（1M 模型约 967K）。
4. **请求前的 pending 增量** —— `measured + Δ` 三家里 Δ 就是"锚点之后的所有消息（含本轮新输入与工具结果）"；
   只信 usage 的几家（crush、zed、goose、gemini-cli）**允许滞后一步**，靠阈值余量吸收；
   本仓库没有这个问题（直接全量重算），代价是每次都贵。
   gemini-cli 另有硬保护：本次请求单独估一次，超了**直接放弃这一轮**，不触发压缩。
5. **注释/文档里的坑** —— 有明确记录的：cline（3 字符/token 是刻意的过度估计；摘要预算 4096→8192 因为
   推理模型会把预算吃光）、opencode（"字符估算会高估被 provider 丢弃的 reasoning"；p99 单步增长 22k；
   缓存 TTL 与后台摘要的时机）、codex（字节估算是 coarse lower bound）、goose（225k 是价格档不是窗口）、
   gemini-cli（CJK 系数、>100k 字符的快速路径、EMA 防抖动）、crush（窗口未知就不压）、
   zed（<80k 窗口不压）、pi（压缩前的旧 usage 会误触发）、continue（tokenizer 太重所以用乘 1.23 的近似）、
   aider（token 计数失败静默返回 0）。

---

## 调研方法（可复现）

本机直连 GitHub 失败，全部走代理 `http://127.0.0.1:7890`。GitHub REST API 未认证额度已耗尽
（`GET /repos/cline/cline` 返回 `API rate limit exceeded for 134.195.101.197`），所以**没有用 API 取文件树**，
改为：

1. 整仓 tarball：`curl.exe -x http://127.0.0.1:7890 -sL -o <name>.tgz https://codeload.github.com/<owner>/<repo>/tar.gz/refs/heads/<branch>`，
   解包到 `%TEMP%\research\src\<name>`，本地 `grep`/`read` 找文件（避免逐文件盲抓）；
2. 分支头 SHA：`git ls-remote https://github.com/<owner>/<repo> refs/heads/<branch>`（走同一代理），
   用来把行锚点钉死在 commit 上；
3. 交叉校验：对引用的关键行，用 `https://raw.githubusercontent.com/<owner>/<repo>/<sha>/<path>`
   回读该行文本，逐条比对（已核对的 15 处全部一致）。

引用的快照：

| 仓库 | 分支 | commit sha |
| --- | --- | --- |
| cline/cline | main | `d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87` |
| Aider-AI/aider | main | `5dc9490bb35f9729ef2c95d00a19ccd30c26339c` |
| sst/opencode | dev | `4c8f882613b7f4c173549ff8db68db3e0de13050` |
| openai/codex | main | `39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c` |
| google-gemini/gemini-cli | main | `60f8082b14ffa7f10b608270232f3f57b5abbec8` |
| block/goose | main | `c546eaa1cd02696e4cd628e203df51429e158175` |
| charmbracelet/crush | main | `ca5ca5584d16f1044eefe0556d55b0ca191124ed` |
| continuedev/continue | main | `5522c6f44ca0ac3528b37244818fbfa39b5af470` |
| zed-industries/zed | main | `008f850512daa8334231736c5230f27dbde3048b` |
| earendil-works/pi | main | `a9ee7a3580995af02a81e3c0f230bfac18e1cecb` |

---

## 0. 本仓库的基线（先钉住"我们现在是什么"）

- 尺子：`estimateTokens` = 全量消息字符数 `/4`，图片按 4800 字符占位。
  [`compaction.ts#L45-L55`](../../packages/domain/src/agent/context/compaction.ts)：

  ```ts
  export function estimateTokens(messages: readonly Message[]): number {
  	let characters = 0;
  	for (const message of messages) characters += messageCharacters(message);
  	return Math.ceil(characters / 4);
  }
  ```

- 触发线：`window − 33_000`（窗口不足 33k 则放弃一半），比较的是「消息估算 + overhead」。
  [`compaction.ts#L75-L99`](../../packages/domain/src/agent/context/compaction.ts)
- overhead = system prompt + 工具声明 JSON + 项目指示那一条，用同一把尺子量。
  [`agent.ts#L3270-L3274`](../../packages/domain/src/agent/agent.ts)
- 阶梯：触发 → 截短 →（缓存过期才）清空 → 摘要，**每一步之后重新全量计量**。
  [`manager.ts#L80-L140`](../../packages/domain/src/agent/context/manager.ts)
- 状态栏另一把尺子：`contextTokens = input + cacheRead + cacheWrite + output`，来自 provider usage。
  [`agent.ts#L3428-L3435`](../../packages/domain/src/agent/agent.ts)，
  客户端只是 `contextTokens / contextWindow`。[`statusbar.ts#L65-L70`](../../packages/web/src/render/statusbar.ts)

**全量扫描次数（实测代码路径，不是估计）**：`prepare` 最坏情况一条请求扫 **9 遍**全体消息——
初始触发 1（`manager.ts:87`）、截短 `tokensBefore`+`contextTokens`+再触发 3（`manager.ts:95,99,100`）、
清空 3（`manager.ts:107,111,112`）、摘要 `tokensBefore`+末次 `contextTokens` 2（`compaction.ts:126` 与
`manager.ts:137`）。没触发时只扫 1 遍；触发但无截短/清空候选时 3 遍。每次扫描里
`JSON.stringify(toolCall.arguments)` 逐条执行（`compaction.ts:388`）。

---

## 1. pi（earendil-works/pi）—— 与本仓库高度相似（疑似同源），已改成"usage 锚 + 尾部增量"

`packages/agent` 之外，pi 的 `packages/coding-agent` 与本仓库的 context 包几乎是同一套词：
`estimateTokens`（chars/4）、`ESTIMATED_IMAGE_CHARS = 4800`、`tokensBefore/firstKeptEntryId`、
`retryAssistantCall`。差别在**触发用的数字**：

**数字从哪来**：先取最后一条带 usage 的 assistant 消息，用 provider 的数字当底，再对它**之后**的消息本地估算。

[`compaction.ts#L196-L224`](https://github.com/earendil-works/pi/blob/a9ee7a3580995af02a81e3c0f230bfac18e1cecb/packages/coding-agent/src/core/compaction/compaction.ts#L196-L224)：

```ts
export function estimateContextTokens(messages: AgentMessage[]): ContextUsageEstimate {
	const usageInfo = getLastAssistantUsageInfo(messages);
	...
	const usageTokens = calculateContextTokens(usageInfo.usage);
	let trailingTokens = 0;
	for (let i = usageInfo.index + 1; i < messages.length; i++) {
		trailingTokens += estimateTokens(messages[i]);
	}
	return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: usageInfo.index };
}
```

其中 [`calculateContextTokens`](https://github.com/earendil-works/pi/blob/a9ee7a3580995af02a81e3c0f230bfac18e1cecb/packages/coding-agent/src/core/compaction/compaction.ts#L140-L142)
是 `usage.totalTokens || input + output + cacheRead + cacheWrite`。

**何时算**：**响应之后**。一次 run 结束后拿刚到的 `assistantMessage.usage` 判一次，
超了就压，压完再 `continue()`。带 context_edit 的会话才退回全量估算。

[`agent-session.ts#L3219-L3253`](https://github.com/earendil-works/pi/blob/a9ee7a3580995af02a81e3c0f230bfac18e1cecb/packages/coding-agent/src/core/agent-session.ts#L3219-L3253)：

```ts
const directContextTokens = assistantMessage.usage ? calculateContextTokens(assistantMessage.usage) : 0;
if (hasContextEdits) {
	contextTokens = estimateProjectedContextTokens(projection, branch).tokens;
} else if (assistantMessage.stopReason === "error" || directContextTokens === 0) {
	...
	contextTokens = estimate.tokens;
} else {
	contextTokens = directContextTokens;
}
if (shouldCompact(contextTokens, contextWindow, settings)) {
	return await this._runAutoCompaction("threshold", false);
}
```

**触发条件**：窗口减 reserve，reserve 默认 16384，recent keep 20000。

[`compaction.ts#L126-L130`](https://github.com/earendil-works/pi/blob/a9ee7a3580995af02a81e3c0f230bfac18e1cecb/packages/coding-agent/src/core/compaction/compaction.ts#L126-L130) +
[`#L267-L270`](https://github.com/earendil-works/pi/blob/a9ee7a3580995af02a81e3c0f230bfac18e1cecb/packages/coding-agent/src/core/compaction/compaction.ts#L267-L270)：

```ts
export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
	enabled: true,
	reserveTokens: 16384,
	keepRecentTokens: 20000,
};
...
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled) return false;
	return contextTokens > contextWindow - settings.reserveTokens;
}
```

**坑（注释里写明的）**：压缩后保留的旧消息带着"压缩前那个更大上下文"的 usage，
会让刚压完就再次触发，代码专门比对时间戳剔除：`agent-session.ts#L3234-L3246`
（"Kept pre-compaction messages have stale usage reflecting the old (larger) context and would falsely
trigger compaction right after one just finished."）。另外 overflow 只有一次恢复机会
（`_overflowRecoveryAttempted`，`agent-session.ts#L3212`）。

> 与本仓库的关系：两者重合的部分（`estimateTokens` 的 chars/4、`ESTIMATED_IMAGE_CHARS = 4800`、
> reserve、checkpoint 形状）说明我们是这一支演化来的；但 `AGENTS.md` 只把 `packages/infra/src/llm/`
> 记作 pi-ai 0.99.2 的裁剪副本，**context 阶梯的同源是代码形状推断，不是文档事实**
> （见文末「事实 vs 推测」）。

---

## 2. cline/cline —— "3 字符/token 全量估整个 request" + "provider 实测值反压预算"

cline 有两代实现（VS Code 扩展 `apps/vscode`、SDK `sdk/packages/core`），核心是 SDK 的
`extensions/context/*`。

**数字从哪来**：本地字符启发式，**3 字符/token（不是 4）**，并据此估**整个 request**（system + messages + tools）。

[`tokens.ts#L1-L12`](https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/shared/src/llms/tokens.ts#L1-L12)：

```ts
/**
 * Conservative chars-per-token approximation used for compaction triggering
 * and request-size diagnostics. Uses 3 chars/token (slightly over-counts vs
 * the conventional 4) so trigger thresholds fire before provider rejection
 * rather than after.
 */
export const CHARS_PER_TOKEN = 3;
export function estimateTokens(chars: number): number {
	return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN));
}
```

[`tokens.ts#L90-L129`](https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/shared/src/llms/tokens.ts#L90-L129) 里
`estimateRequestInputTokens` 把 `{systemPrompt, messages, tools}` 一起 `JSON.stringify` 后量，
图片的 base64 用 replacer 抹成空串再按每张 1600 token 补回。

**何时算**：每次请求前（`prepareTurn`），但**每条消息的结果进 WeakMap 缓存**，所以是"每请求重算总量、每条不重算"。

[`compaction-shared.ts#L214-L238`](https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/core/src/extensions/context/compaction-shared.ts#L214-L238)：

```ts
export function createTokenEstimator(): EstimateMessageTokens {
	const cache = new WeakMap<object, number>();
	return (message) => {
		const ref = message as unknown as object;
		const cached = cache.get(ref);
		if (typeof cached === "number") return cached;
		...
		const value = estimateTokens(serialized.length) + images * ESTIMATED_TOKENS_PER_IMAGE;
		cache.set(ref, value);
		return value;
	};
}
```

**触发条件**：`requestInputTokens >= maxInputTokens * 0.9`，而 `maxInputTokens` 会被 provider 实测值**缩小**。

[`compaction.ts#L337-L371`](https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/core/src/extensions/context/compaction.ts#L337-L371)：

```ts
// The char-based estimate under-counts dense content (disassembly, image
// dumps, minified sources). When the provider's actual count for the
// PREVIOUS request already exceeds our estimate for the (larger) current
// transcript, the estimator is demonstrably under-counting, so scale the
// whole budget down by that ratio.
const underestimateFactor =
	actualPreviousInputTokens > 0 && requestInputTokens > 0
		? Math.min(MAX_INPUT_UNDERESTIMATE_FACTOR, Math.max(1, actualPreviousInputTokens / requestInputTokens))
		: 1;
const maxInputTokens = rawMaxInputTokens / underestimateFactor;
const requestTriggerTokens = maxInputTokens * COMPACTION_TRIGGER_RATIO;
```

常量（`COMPACTION_TRIGGER_RATIO = 0.9`、`MAX_INPUT_UNDERESTIMATE_FACTOR = 4`、`DEFAULT_TARGET_RATIO = 0.7`、
`DEFAULT_PRESERVE_RECENT_TOKENS = 20_000`、`DEFAULT_SUMMARY_MAX_OUTPUT_TOKENS = 8_192`）与注释在
[`compaction-shared.ts#L15-L38`](https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/core/src/extensions/context/compaction-shared.ts#L15-L38)，
其中 8k 那条注释是明确的踩坑记录：*"Raised from 4096: models that reason by default can spend part of a
tight budget on thinking and return no summary text at all, which skips compaction entirely."*

**pending 增量**：靠 `previousRequestInputTokens` 这个"上一轮实测"传进来当证据。

- 记录：[`agent-runtime.ts#L2002-L2012`](https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/agents/src/agent-runtime.ts#L2002-L2012)
  ```ts
  case "usage": {
  	// Record the provider's own input-token count for this request so
  	// the prepare-turn pipeline can trigger compaction on real usage
  	// rather than a character-based estimate.
  	if (typeof event.usage.inputTokens === "number" && event.usage.inputTokens > 0) {
  		this.state.lastRequestInputTokens = event.usage.inputTokens;
  	}
  ```
- 传递：[`agent-runtime.ts#L2277-L2280`](https://github.com/cline/cline/blob/d92f9393acec3f7f6d8b2bdf59f2c7e1d23ccb87/sdk/packages/agents/src/agent-runtime.ts#L2277-L2280)
- 语义有**注释与实现不一致**的地方，值得注意：字段的文档注释说它是"下限（floor）"
  （`compaction.ts#L56-L61`：*"used as a floor on the char-based estimate so dense content still triggers
  compaction"*），而实现是拿它当**比值去缩小预算**（见上面的 `underestimateFactor`）。两种写法在
  "实测 > 估算" 时结论一致，在"实测 < 估算"时不同（floor 不改判，缩预算会推迟触发）——
  抄的时候要挑清楚。

**另外两条值得抄的**：① provider 已拒绝（context_window_exceeded）→ 强制走**确定性 basic 压缩**，
"recovery must not depend on another successful LLM request"（`compaction.ts#L498-L563`）；
② 模型未知窗口时 auto 模式直接不压，避免"用猜的窗口压新会话"（`compaction.ts#L325-L336`）。

---

## 3. sst/opencode —— 最完整的"实测 + 增量 + 后台预压缩 + 逐级收缩"

**数字从哪来**：两段相加的 `{ measured, estimated }` 结构体，注释直接写在类型上。

[`compaction.ts#L60-L61`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/session/compaction.ts#L60-L61)：

```ts
/** A prompt's size: `measured` is what the provider reported at the latest response, `estimated` is the text since. */
export type Estimate = { readonly measured: number; readonly estimated: number }
```

[`compaction.ts#L1177-L1202`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/session/compaction.ts#L1177-L1202)：

```ts
export const estimatePrompt = (context: SessionContext.Loaded): Estimate => {
	const anchorIndex = context.messages.findLastIndex((message) => hasMeasuredPrompt(message, context.model.ref));
	const base = transcript(context, context.messages.slice(Math.max(0, anchorIndex)));
	const sent = SessionModelRequest.boundImages(
		SessionModelRequest.unsupportedParts(base.messages, context.model.capabilities),
	);
	const unmeasured = sent.filter((message) => message.role !== "assistant" || message.id !== anchor?.id);
	...
	return {
		measured: tokens.input + tokens.cache.read + tokens.cache.write + tokens.output + tokens.reasoning,
		estimated: unmeasured.reduce((sum, message) => sum + estimateMessage(message), 0),
	};
};
```

本地那一段是 `Token.estimate = round(len/4)`（[`util/token.ts#L1-L5`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/util/token.ts#L1-L5)），
工具声明也按 `name + description + JSON.stringify(inputSchema)` 计入（`compaction.ts#L1282-L1294`）。

**锚点的有效性**有明确规则：只有**同一 provider、同一 model+variant、同一 agent** 且成功响应的 usage 才算数
（`hasMeasuredPrompt`，`compaction.ts#L1234-L1243`；`measuredPrompt`，`#L1246-L1256`）——换模型就作废。

**何时算**：每个 step（= 每次模型请求）前算一次，先判 due，再预压缩。

[`runner/llm.ts#L255-L262`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/session/runner/llm.ts#L255-L262)：

```ts
const estimate = SessionCompaction.estimatePrompt(loaded)
const compacted = yield* compaction.compact({ reason: "auto", context: loaded, estimate })
if (compacted.status === "failed") return yield* new StepFailedError({ error: compacted.error })
if (compacted.status === "completed") { assistantMessageID = SessionMessage.ID.create(); continue }
yield* compaction.precompute(Effect.succeed(loaded), estimate)
```

**触发条件**：`窗口 − max(15%, 16k)`，注释解释了为什么留这么宽。

[`compaction.ts#L128-L137`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/session/compaction.ts#L128-L137) 与
[`#L1204-L1217`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/session/compaction.ts#L1204-L1217)：

```ts
const RESERVE_MIN = 16_000
/**
 * Share of the window kept free before automatic compaction. Above `RESERVE_MIN`, the margin between it and
 * `summaryRoom` absorbs a large step past the trigger, so the whole conversation still goes out unchanged and reuses
 * the cache. Single steps grew by up to ~22k tokens at p99 in real sessions.
 */
const RESERVE_SHARE = 0.15
...
const calculateCeiling = (limit, buffer) => {
	const window = inputWindow(limit)
	if (window <= 0) return Number.POSITIVE_INFINITY
	const tokens = typeof buffer === "string" ? Math.round((window * Number.parseFloat(buffer)) / 100) : buffer
	if (tokens !== undefined && tokens < window) return window - tokens
	return window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0)
}
```

**pending 增量**：`estimate.estimated` 就是"锚点之后的所有消息（含这一轮新输入 + 新工具结果）"。

**后台预压缩**（本报告里最新颖的一条）：距上限还差 `PRECOMPUTE_LEAD = 60_000` 时就开始在后台写摘要，
写完**先不换入**（换入会重写前缀、丢掉 prompt cache），到期才 swap；并且只在最近的响应还活在 cache TTL 内时启动。

[`compaction.ts#L155-L173`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/session/compaction.ts#L155-L173)：

```ts
/**
 * Tokens before the ceiling at which a background summary starts. Writing one takes 30–60 s, and in that time the
 * conversation grows by a few thousand tokens at the median but by 25k or more one time in twenty, when large file
 * reads arrive together. How far ahead to start depends on that growth, not on the window, so the lead is fixed.
 */
const PRECOMPUTE_LEAD = 60_000
/** Prompt caches expire this long after their last use unless the model sets `cache.ttl`. */
const CACHE_LIFETIME = 5 * 60_000
```

**被拒之后**：按 85% / 70% / 50% / 35% 逐级重试，且"字符估算还说能装下"时改用文本化 transcript。

[`compaction.ts#L128-L129`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/session/compaction.ts#L128-L129)：
`/** After each "too long" rejection, the next attempt aims at this share of the first rejected request's size. */ const SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35]`；
[`#L700-L723`](https://github.com/sst/opencode/blob/4c8f882613b7f4c173549ff8db68db3e0de13050/packages/core/src/session/compaction.ts#L700-L723) 是实现。

**已知的坑（注释）**：*"Characters overstate a conversation whose old reasoning the provider drops."*（`compaction.ts#L519-L523`）
——即字符估算在"provider 会丢弃旧 reasoning"时**高**估，方向与本仓库担心的中文低估相反，所以两类误差都要用实测校准。

---

## 4. openai/codex —— 只用 provider usage，字节启发式只补"最后一截"

**数字从哪来**：`last_token_usage.total_tokens` + `items_since_last_usage` 的字节估算。

[`history.rs#L1290-L1314`](https://github.com/openai/codex/blob/39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c/codex-rs/core/src/context_manager/history.rs#L1290-L1314)：

```rust
pub(crate) fn get_total_token_usage(&self) -> i64 {
    let last_tokens = self.token_info.as_ref()
        .map(|info| info.last_token_usage.total_tokens).unwrap_or(0);
    let unreported_tokens = self.estimated_tokens_since_last_usage();
    if self.token_info.as_ref().is_some_and(|info| info.last_usage_includes_reasoning == Some(true)) {
        last_tokens.saturating_add(unreported_tokens)
    } else {
        last_tokens.saturating_add(self.get_non_last_reasoning_items_tokens())
            .saturating_add(unreported_tokens)
    }
}
```

本地那一段是"模型可见字节 / 4"：`estimate_item_token_count_with_audio` →
`approx_tokens_from_byte_count_i64`（[`output-truncation/src/lib.rs#L499-L506`](https://github.com/openai/codex/blob/39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c/codex-rs/utils/output-truncation/src/lib.rs#L499-L506)，
`APPROX_BYTES_PER_TOKEN = 4`）。注释自认是下界：*"This is a coarse lower bound, not a tokenizer-accurate count."*
（`history.rs#L965-L966`）。

**触发条件**：三层——auto-compact 限额（窗口的 90%，可被 model catalog / config 更小的值覆盖）、
缓冲（fallback buffer）、以及"整个窗口"这个硬上限。

[`openai_models.rs#L575-L586`](https://github.com/openai/codex/blob/39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c/codex-rs/protocol/src/openai_models.rs#L575-L586)：

```rust
pub fn auto_compact_token_limit(&self) -> Option<i64> {
    let context_limit = self.resolved_context_window().map(|context_window| (context_window * 9) / 10);
    let config_limit = self.auto_compact_token_limit;
    if let Some(context_limit) = context_limit {
        return Some(config_limit.map_or(context_limit, |limit| std::cmp::min(limit, context_limit)));
    }
    config_limit
}
```

[`context_window.rs#L100-L120`](https://github.com/openai/codex/blob/39e7013b3fe7639f6f64e5dd3c0f9ed16729dc4c/codex-rs/core/src/session/context_window.rs#L100-L120)：

```rust
let auto_compact_fallback_buffer_tokens = config.token_budget.as_ref()
    .map_or(0, crate::config::TokenBudgetConfig::fallback_buffer_tokens);
let buffered_auto_compact_limit = auto_compact_scope_limit
    .map(|limit| limit.saturating_add(auto_compact_fallback_buffer_tokens));
let full_context_window_limit_reached =
    full_context_window_limit.is_some_and(|limit| active_context_tokens >= limit);
let token_limit_reached = buffered_auto_compact_limit
    .is_some_and(|limit| auto_compact_scope_tokens >= limit)
    || full_context_window_limit_reached;
```

**"scope"这个设计值得注意**：可以选 `Total`（整个上下文）或 `BodyAfterPrefix`（只算首包之后新增的部分，
用 server 观测到的 prefill 当基线），见 `context_window.rs#L64-L84` 与
`state/auto_compact_window.rs#L103-L128`（`ServerObserved` 优先于 `Estimated` 基线）。

**何时算**：每个 turn 里 pre-turn / mid-turn / post-turn 三个点（前采样点 `turn.rs#L511`，
后采样点 `turn.rs#L726-L757`），还有 async 后台压缩候选（`session/async_compaction.rs`）。

**坑**：`estimated_tokens_since_last_usage` 的注释——*"Keep failed or usage-less output in the estimate until
a usable count covers it."*（`history.rs#L1281-L1288`）；provider usage 缺失/失败时不能让计数归零。

---

## 5. google-gemini/gemini-cli —— CJK 单独加权 + node 级缓存 + EMA 在线校准

**数字从哪来**：分字符类型的启发式，**非 ASCII（含 CJK）按 1.5 token/字符**，ASCII 按 `1/charsPerToken`；
外加逐 turn 常数 5、图片 3000、PDF 25800。

[`tokenCalculation.ts#L11-L24`](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/core/src/utils/tokenCalculation.ts#L11-L24)：

```ts
// ASCII characters (0-127) are roughly 3-4 chars per token.
// We use 0.33 (~3 chars/token) as a conservative baseline for mixed text and code.
export const ASCII_TOKENS_PER_CHAR = 0.33;
// Non-ASCII characters (including CJK) are often 1-2 tokens per char.
// We use 1.5 as a conservative estimate to avoid underestimation.
export const NON_ASCII_TOKENS_PER_CHAR = 1.5;
// Structural overhead per Content turn (role prefixes, separators).
export const MSG_OVERHEAD_TOKENS = 5;
const IMAGE_TOKEN_ESTIMATE = 3000;
const PDF_TOKEN_ESTIMATE = 25800;
```

**超长文本有快速路径**（>100k 字符直接 `length / charsPerToken`），
[`#L26-L57`](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/core/src/utils/tokenCalculation.ts#L26-L57)：
*"Above this, we use a faster approximation to avoid performance bottlenecks."*

**缓存**：node 级 `Map<nodeId, tokens>`（节点不可变，成本不变）+ `WeakMap<part, tokens>`，
并按 live 集合 GC（`contextTokenCalculator.ts#L54-L111`）。

**在线校准（本报告里唯一"学习型"实现）**：用 provider 每次返回的 ground truth 做 EMA，学一个
`learnedWeight ∈ [0.5, 2.0]` 乘到启发式上，单步最多动 0.15，并把目标比例夹在 `[0.5x, 2x]` 防止异常值。

[`adaptiveTokenCalculator.ts#L54-L96`](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/core/src/context/utils/adaptiveTokenCalculator.ts#L54-L96)：

```ts
const actualGraphTokens = Math.max(0, actualTokens - overheadTokens);
const rawTargetWeight = actualGraphTokens / promptBaseUnits;
const oldWeight = this.learnedWeight;
// Dampen extreme outliers *before* applying the EMA ...
const targetWeight = Math.max(oldWeight * 0.5, Math.min(rawTargetWeight, oldWeight * 2.0));
let newWeight = oldWeight * (1 - this.learningRate) + targetWeight * this.learningRate;
if (newWeight > oldWeight + this.maxStep) newWeight = oldWeight + this.maxStep;
if (newWeight < oldWeight - this.maxStep) newWeight = oldWeight - this.maxStep;
this.learnedWeight = Math.max(0.5, Math.min(newWeight, 2.0));
```

**触发条件**：**优先用 provider 上次的 promptTokenCount**，没有才退回本地估算；阈值默认窗口的 **50%**。

[`chatCompressionService.ts#L649-L673`](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/core/src/context/chatCompressionService.ts#L649-L673)：

```ts
const lastPromptTokenCount = chat.getLastPromptTokenCount();
const originalTokenCount =
  lastPromptTokenCount > 0
    ? lastPromptTokenCount
    : estimateTokenCountSync(curatedHistory.flatMap((c) => c.parts || []));

if (!force) {
  const threshold = (await config.getCompressionThreshold()) ?? DEFAULT_COMPRESSION_TOKEN_THRESHOLD;  // 0.5
  const isOverModelThreshold = originalTokenCount >= threshold * tokenLimit(model);
  if (!isOverModelThreshold) return { newHistory: null, info: { ..., compressionStatus: CompressionStatus.NOOP } };
}
```

`lastPromptTokenCount` 的来源是响应里的 `usageMetadata.promptTokenCount`
（[`geminiChat.ts#L1888-L1893`](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/core/src/core/geminiChat.ts#L1888-L1893)），
所以**判定用的是上一轮的数字**（滞后一步）。

**pending 增量单独处理**：本次请求另算 `estimatedRequestTokenCount`（含 media 时走 `countTokens` API），
超了就**直接放弃这一个 turn**并抛 `ContextWindowWillOverflow`，不触发压缩。

[`client.ts#L740-L759`](https://github.com/google-gemini/gemini-cli/blob/60f8082b14ffa7f10b608270232f3f57b5abbec8/packages/core/src/core/client.ts#L740-L759)：

```ts
const remainingTokenCount = tokenLimit(modelForLimitCheck) - this.getChat().getLastPromptTokenCount();
const estimatedRequestTokenCount = await calculateRequestTokenCount(request, this.getContentGeneratorOrFail(), modelForLimitCheck);
if (estimatedRequestTokenCount > remainingTokenCount) {
  yield { type: GeminiEventType.ContextWindowWillOverflow, value: { estimatedRequestTokenCount, remainingTokenCount } };
  return turn;
}
```

**其它机制**：压缩前先把老 tool response 折叠成摘要（`COLLAPSE_HISTORY_BYTE_THRESHOLD = 256KB`、
`RECENT_TURNS_PROTECTED = 3`、检索类工具豁免），压缩保留尾部 30%（`COMPRESSION_PRESERVE_THRESHOLD = 0.3`）。
本地估算与 API 实测的偏差还有一条后台对账 `performCalibration`（误差 >20% 记 error 日志）。

---

## 6. block/goose —— 真 tiktoken + LRU 缓存，阈值取"比例与绝对 tokens 的较小者"

**数字从哪来**：`tiktoken_rs::o200k_base()` 真编码；带 blake3 hash 键的 LRU(1024) 缓存。

[`token_counter.rs#L10-L24`](https://github.com/block/goose/blob/c546eaa1cd02696e4cd628e203df51429e158175/crates/goose/src/token_counter.rs#L10-L24) +
[`#L56-L76`](https://github.com/block/goose/blob/c546eaa1cd02696e4cd628e203df51429e158175/crates/goose/src/token_counter.rs#L56-L76)：

```rust
static TOKENIZER: OnceCell<Arc<CoreBPE>> = OnceCell::const_new();
const MAX_TOKEN_CACHE_SIZE: usize = 1_024;
pub(crate) const TOKENS_PER_MESSAGE: usize = 4;
const REPLY_PRIMER_TOKENS: usize = 3;
// token use for various bits of a tool calls:
const FUNC_INIT: usize = 7;
...
pub fn count_tokens(&self, text: &str) -> usize {
    let cache_key = TokenCacheKey::from_text(text);
    if let Some(count) = self.token_cache.lock().expect("token cache mutex poisoned").get(&cache_key).copied() {
        return count;
    }
    let tokens = self.tokenizer.encode_with_special_tokens(text);
```

**算多少**：system prompt + 每条消息（含 tool call/response）+ 工具声明（按 OpenAI 的
`FUNC_INIT/PROP_INIT/…` 常数逐 schema 累加）+ 3 token 回包引导。

[`token_counter.rs#L156-L179`](https://github.com/block/goose/blob/c546eaa1cd02696e4cd628e203df51429e158175/crates/goose/src/token_counter.rs#L156-L179)。

**触发条件**：`min(配置比例, token_limit/context_limit)`，默认比例 0.8、绝对上限 225k。

[`context_mgmt/mod.rs#L27-L57`](https://github.com/block/goose/blob/c546eaa1cd02696e4cd628e203df51429e158175/crates/goose/src/context_mgmt/mod.rs#L27-L57)：

```rust
/// Starts compaction with headroom below OpenAI's long-context price tier
/// (above 272k input tokens). This is not a maximum request size.
pub const DEFAULT_AUTO_COMPACT_TOKEN_LIMIT: usize = 225_000;
...
pub fn capped_compaction_threshold(threshold: f64, token_limit: usize, context_limit: usize) -> f64 {
    if threshold <= 0.0 || threshold >= 1.0 || context_limit == 0 { return threshold; }
    threshold.min(token_limit as f64 / context_limit as f64)
}
```

**数字来源是"有 usage 就用 usage，没有才估算"**，并且标了出处字符串：

[`context_mgmt/mod.rs#L119-L143`](https://github.com/block/goose/blob/c546eaa1cd02696e4cd628e203df51429e158175/crates/goose/src/context_mgmt/mod.rs#L119-L143)：

```rust
let (current_tokens, _token_source) = match session.usage.total_tokens {
    Some(tokens) => (tokens as usize, "session metadata"),
    None => {
        let token_counter = create_token_counter().await?;
        let estimated: usize = messages.iter()
            .filter(|message| message.is_agent_visible())
            .map(|message| token_counter.count_message_tokens(message)).sum();
        (estimated, "estimated")
    }
};
let usage_ratio = current_tokens as f64 / context_limit as f64;
let needs_compaction = if threshold <= 0.0 || threshold >= 1.0 { false } else { usage_ratio > threshold };
```

注意 `usage.total_tokens` 是**上一次响应的 input+output**（`session_manager.rs` 里按 `usage.total_tokens`
累积/覆盖），所以同样是滞后一步；且"agent 不可见的消息计 0"（`token_counter.rs#L132-L136`）。

**坑（注释）**：225k 不是窗口，而是"别掉进 OpenAI 长上下文计价档"的产品决定；
provider 自己管上下文时直接跳过（`if provider.manages_own_context() { return Ok(false); }`）。

---

## 7. charmbracelet/crush —— 只用 provider usage，阈值是"剩余量"

**数字从哪来**：`session.PromptTokens + session.CompletionTokens`，每个 step 由 provider 返回的 usage 累加，
provider 不报时用 chars/4 兜底（`usage_fallback.go#L18-L34`、`#L171-L176`：
`return int64((len(s) + 3) / 4)`）。

**触发条件**：大窗口（>200k）留固定 20k，小窗口留 20%。

[`agent.go#L56-L63`](https://github.com/charmbracelet/crush/blob/ca5ca5584d16f1044eefe0556d55b0ca191124ed/internal/agent/agent.go#L56-L63) +
[`#L1260-L1281`](https://github.com/charmbracelet/crush/blob/ca5ca5584d16f1044eefe0556d55b0ca191124ed/internal/agent/agent.go#L1260-L1281)：

```go
	// Constants for auto-summarization thresholds
	largeContextWindowThreshold = 200_000
	largeContextWindowBuffer    = 20_000
	smallContextWindowRatio     = 0.2
...
	StopWhen: []fantasy.StopCondition{
		func(_ []fantasy.StepResult) bool {
			cw := int64(largeModel.CatwalkCfg.ContextWindow)
			// If context window is unknown (0), skip auto-summarize
			// to avoid immediately truncating custom/local models.
			if cw == 0 {
				return false
			}
			tokens := currentSession.CompletionTokens + currentSession.PromptTokens
			remaining := cw - tokens
```
```

**何时算**：每个 step 结束（`fantasy.StopWhen`），也就是"回答完 → 判 → 该压就压 → 下个 step 前换入"。
另有 provider 报溢出时的强制 summarize（`agent.go#L1392`，`compactTriggerAuto`）与手动 `/compact`
（`#L1549-L1555`）；`PreCompact` hook 可以否决（`ErrCompactionBlocked`）。
TUI 的上下文百分比也是同一个数：`ui/model/header.go#L172-L173`。

---

## 8. Aider-AI/aider —— 真 tokenizer，但只量"聊天历史"；摘要提前在后台线程跑

aider 的架构与其他项目不同：请求的大头是 repo map 与文件内容，**对话史只被允许占窗口的 1/16**。

**数字从哪来**：真 tokenizer（`litellm.encode` / `litellm.token_counter`），失败时**静默返回 0**。

[`models.py#L647-L670`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L647-L670)：

```python
    def tokenizer(self, text):
        return litellm.encode(model=self.name, text=text)

    def token_count(self, messages):
        if type(messages) is list:
            try:
                return litellm.token_counter(model=self.name, messages=messages)
            except Exception as err:
                print(f"Unable to count tokens: {err}")
                return 0
```

**阈值**：不是"窗口减 reserve"，而是"输入窗口的 1/16，夹在 1k–8k"——它压的是**聊天历史**，
不是整个请求。

[`models.py#L355-L358`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L355-L358)：

```python
        max_input_tokens = self.info.get("max_input_tokens") or 0
        # Calculate max_chat_history_tokens as 1/16th of max_input_tokens,
        # with minimum 1k and maximum 8k
        self.max_chat_history_tokens = min(max(max_input_tokens / 16, 1024), 8192)
```

**判定**：逐条 `token_count` 求和后比上限（`ChatSummary.too_big`），
[`history.py#L15-L25`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/history.py#L15-L25)：

```python
    def too_big(self, messages):
        sized = self.tokenize(messages)
        total = sum(tokens for tokens, _msg in sized)
        return total > self.max_tokens

    def tokenize(self, messages):
        sized = []
        for msg in messages:
            tokens = self.token_count(msg)
            sized.append((tokens, msg))
        return sized
```

**何时算**：用户一轮结束时把 `cur_messages` 移进 `done_messages`，**立刻**起一个后台线程做摘要；
下一次拼请求时在 `format_chat_chunks` 里 `join`。所以摘要不阻塞用户等待。

[`base_coder.py#L1002-L1012`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1002-L1012)：

```python
    def summarize_start(self):
        if not self.summarizer.too_big(self.done_messages):
            return

        self.summarize_end()

        if self.verbose:
            self.io.tool_output("Starting to summarize chat history.")

        self.summarizer_thread = threading.Thread(target=self.summarize_worker)
        self.summarizer_thread.start()
```

join 点在 [`base_coder.py#L1276-L1279`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1276-L1279)
（`summarize_end()` 紧跟 `chunks.done = self.done_messages`）。

**摘要怎么切**：保留尾部约半个预算，头部整体摘要；消息少于 4 条或递归超过 3 层就整段摘要；
摘要模型优先用 `weak_model`。`history.py#L33-L96` 的 `summarize_real` 带完整的分裂/递归逻辑。

**另一套独立的预算（值得借鉴的分工）**：拼好的 `chunks` 之和与 `max_input_tokens` 只用来决定
"要不要塞 system reminder"——**塞不下就干脆不塞**，而不是压缩：

[`base_coder.py#L1297-L1321`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1297-L1321)：

```python
        messages_tokens = self.main_model.token_count(chunks.all_messages())
        reminder_tokens = self.main_model.token_count(reminder_message)
        cur_tokens = self.main_model.token_count(chunks.cur)
        ...
        max_input_tokens = self.main_model.info.get("max_input_tokens") or 0
        # Add the reminder prompt if we still have room to include it.
        if (
            not max_input_tokens
            or total_tokens < max_input_tokens
            and self.gpt_prompts.system_reminder
        ):
            if self.main_model.reminder == "sys":
                chunks.reminder = reminder_message
```

真正超窗口时它**不压、只警告并问用户**（`check_tokens`，`base_coder.py#L1396-L1417`：
*"It's probably safe to try and send the request, most providers won't charge if the context limit is
exceeded."*）。

---

## 9. continuedev/continue —— 真 tiktoken，但按模型家族乘"安全系数"

**数字从哪来**：`js-tiktoken` 的 `gpt-4` 编码或内置 llama tokenizer（模型模板类型决定），
再乘一个按家族定的系数。

[`getAdjustedTokenCount.ts#L1-L38`](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/core/llm/getAdjustedTokenCount.ts#L1-L38)：

```ts
// Importing a bunch of tokenizers can be very resource intensive (MB-scale per tokenizer)
// Using token counting APIs (e.g. for anthropic) can be complicated and unreliable in many environments
// So for now we will just use super fast gpt-tokenizer and apply safety buffers
const ANTHROPIC_TOKEN_MULTIPLIER = 1.23;
const GEMINI_TOKEN_MULTIPLIER = 1.18;
const MISTRAL_TOKEN_MULTIPLIER = 1.26;
...
  return Math.ceil(baseTokens * multiplier);
```

**何时算**：每次 `streamChat` 前全量重算（`countTokens.ts#L112-L132` 逐 part encode；
`index.ts#L1133-L1145` 每次请求都 `compileChatMessages`）。没有跨请求缓存——这是"真 tokenizer"的代价。

**触发/裁剪**：不是"压缩"而是**丢弃最老消息**，并保证 system + tools + 最后一段 tool 序列不被裁。

[`countTokens.ts#L481-L531`](https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/core/llm/countTokens.ts#L481-L531)：

```ts
const contextLength = knownContextLength ?? DEFAULT_PRUNING_LENGTH;   // 128000
const countingSafetyBuffer = getTokenCountingBufferSafety(contextLength);
const minOutputTokens = Math.min(MIN_RESPONSE_TOKENS, maxTokens);
let inputTokensAvailable = contextLength;
inputTokensAvailable -= countingSafetyBuffer;
inputTokensAvailable -= minOutputTokens;
inputTokensAvailable -= toolTokens;
inputTokensAvailable -= systemMsgTokens;
inputTokensAvailable -= lastMessagesTokens;
...
while (historyWithTokens.length > 0 && currentTotal > inputTokensAvailable) {
	const message = historyWithTokens.shift()!;
	currentTotal -= message.tokens;
	didPrune = true;
	while (historyWithTokens[0]?.role === "tool") { ... }   // 不留孤立 tool result
}
```

安全缓冲是"2% 且不超过 1000"（`countTokens.ts#L368-L375`），最小回包 1000（`#L377`）。
system / tools / 最后一条 user 序列**都算进预算**（上面前四行减法）。
返回值里还有 `contextPercentage = inputTokens / (contextLength - buffer - minOutput)`，
界面上那个百分比就是它算的，而非 provider usage。

---

## 10. zed-industries/zed —— 官方 agent 只用 usage，阈值可配百分比/已用/剩余

**数字从哪来**：`context_usage`（来自 provider 的 TokenUsage），input 侧含 cache。

[`thread.rs#L5095-L5100`](https://github.com/zed-industries/zed/blob/008f850512daa8334231736c5230f27dbde3048b/crates/agent/src/thread.rs#L5095-L5100)：

```rust
fn total_input_tokens(usage: language_model::TokenUsage) -> u64 {
    usage.input_tokens
        .saturating_add(usage.cache_creation_input_tokens)
        .saturating_add(usage.cache_read_input_tokens)
}
```

**触发条件**：`active_tokens = input + output` 与阈值比；阈值三种表达（百分比 / 已用 tokens / 剩余 tokens），默认 90%。

[`thread.rs#L4855-L4868`](https://github.com/zed-industries/zed/blob/008f850512daa8334231736c5230f27dbde3048b/crates/agent/src/thread.rs#L4855-L4868)：

```rust
fn compaction_message_target_ix(&self, cx: &App) -> Option<usize> {
    if !self.auto_compaction_enabled(cx) { return None; }
    let auto_compact = AgentSettings::get_global(cx).auto_compact;
    let max_input_tokens = self.input_token_capacity()?;
    let usage = self.context_usage?;
    let active_tokens = total_input_tokens(usage).saturating_add(usage.output_tokens);
    let compaction_threshold = auto_compact_threshold_token_count(auto_compact.threshold, max_input_tokens);
    if active_tokens < compaction_threshold { return None; }
```

[`agent_settings.rs#L148-L163`](https://github.com/zed-industries/zed/blob/008f850512daa8334231736c5230f27dbde3048b/crates/agent_settings/src/agent_settings.rs#L148-L163)：

```rust
pub enum AutoCompactThreshold {
    Percentage(f64),
    TokensUsed(u64),
    TokensRemaining(u64),
}
impl AutoCompactThreshold {
    /// The threshold used when none is configured, or when the configured value
    /// is invalid (90% of the context window).
    pub const DEFAULT: Self = Self::Percentage(0.9);
}
```

**两条产品化细节**：① 窗口 < 80k 直接**关闭**自动压缩，让 UI 去警告用户，而不是硬压
（`thread.rs#L122-L126`：*"For smaller models there isn't enough headroom for a compaction pass to be
worthwhile"*）；② 输入容量要扣掉 output 预留（`compaction_input_capacity`，`thread.rs#L5151-L5160`），
并把"最后一条 user 还没回复"的位置排除在摘要之外（`#L4870-L4874`）。
另外压缩后的保留量用的是**字节预算**而不是 token：`COMPACTION_RETAINED_USER_MESSAGES_BYTE_BUDGET = 80_000`
+ 注释 *"Using the heuristic that 1 token is about 4 bytes"*（`thread.rs#L128-L129`）。

---

## 11. Claude Code（闭源，仅官方文档）

来源：[`model-config.md#context-window-and-auto-compaction`](https://code.claude.com/docs/en/model-config.md#context-window-and-auto-compaction)
与 [`statusline.md`](https://code.claude.com/docs/en/statusline.md)（2026-11-30 抓取）。

- **阈值是"窗口"概念，不是比例常量**：*"The auto-compact window is how full the context window can get before
  Claude Code compacts the conversation."*；默认 *"compacts when the conversation reaches the model's context
  limit"*，但原生 1M 窗口的模型 *"compact before the window fills, at about 967K tokens by default"*。
- **可配**：`/autocompact 500k`、settings 的 `autoCompactWindow`、`--autocompact`、
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW`，都被 *"caps it at the model's context window"*。
- **状态栏的数字与触发线明确不是一回事**：*"The status line's `used_percentage` measures against the model's
  full context window, so while the variable is set, that percentage doesn't indicate when compaction will run."*
- **状态栏数字来自 provider**：*"Token counts currently in the context window, from the most recent API response.
  Input includes cache reads and writes"*（statusline 字段表）。
- 压缩后保留什么有完整表格（system prompt/CLAUDE.md/auto memory/最近 5 个文件/技能正文上限 5k+25k 等），
  见 `context-window.md#what-survives-compaction`。

**未找到**：闭源，无法确认它是本地估还是直接读 usage 来触发；文档只从行为上描述"compacts when reaches the
window"。

---

## 横向对比

| 项目 | 当前 context 数字的来源 | 何时算 | 触发阈值 | system prompt / 工具声明计入? | 请求前 pending 增量怎么处理 | tokenizer 缓存 / 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| **本仓库** | 消息字符 `/4`（图片 4800 字符） | 每次请求前，阶梯每步后重算（最坏 9 遍全量） | `window − 33_000`（不足则 `window/2`） | 是（`overheadTokens`，同一把尺子） | 不存在：直接全量重算 | 无缓存；注释承认中文是低估，用 33k 余量兜 |
| **pi** | provider usage（`totalTokens` 或四段和）+ 其后消息 chars/4 | **响应后**判一次 | `window − 16384` | 间接：usage 已含 system/tools | `trailingTokens`（usage 之后的消息） | 无缓存；专门剔除"压缩前旧 usage"避免立即二次压缩 |
| **cline** | request 级 `JSON.stringify(system+messages+tools)` / 3 字符 | 每次请求前（`prepareTurn`），逐条 WeakMap 缓存 | `maxInput × 0.9`，且 `maxInput` 被 provider 实测/估算比缩小（≤4×） | 是（整 request 一起量） | 全量重算 + `previousRequestInputTokens` 当校准证据 | 逐消息 WeakMap；注释记录"推理模型吃掉摘要预算"从 4096 提到 8192 |
| **opencode** | `measured`（usage 五段和）+ `estimated`（锚点后 chars/4） | 每个 step 前；另有 60k 提前量的**后台**摘要 | `window − max(15%, 16k)`，可配 buffer | 是（tools 按 name+desc+schema 计） | `estimated` 段 | 无 tokenizer 缓存，但有"缓存 TTL 内才后台摘要"的门；模型/variant 变了锚点作废 |
| **codex** | `last_token_usage.total_tokens` + 未上报 item 的 bytes/4 | 每 turn 的 pre/mid/post 三个点 + 后台 | `min(catalog, window×0.9)`（+fallback buffer），并有 `window` 硬上限 | 是（item 级字节里含 instructions/tools；scope 可选只算 body） | `estimated_tokens_since_last_usage` | 注释自认"coarse lower bound"；reasoning 是否含在 usage 里要单独判 |
| **gemini-cli** | **优先** `usageMetadata.promptTokenCount`，否则本地启发式 | 每次请求前（滞后一步） | `window × 0.5`（可配） | 本地估算含 turn overhead 5/条 + 工具 JSON | 另算本次 request（含 media 走 countTokens API），超了**直接放弃 turn** | node 级 Map + WeakMap + GC；CJK×1.5；EMA 在线校准权重 |
| **goose** | `session.usage.total_tokens`，无则真 tiktoken | 请求前（滞后一步） | `min(0.8, 225k/window)` | 是（system + 逐工具 schema 常数） | usage 滞后，靠配置阈值留余地 | tiktoken o200k + LRU(1024) by blake3 |
| **crush** | `PromptTokens + CompletionTokens`（provider） | 每个 step 后（`StopWhen`） | 大窗口剩 20k，小窗口留 20% | 是（usage 已含） | 滞后一步；溢出后强制 summarize | 无；provider 不报 usage 时 chars/4 兜底；窗口未知(0) 不压 |
| **continue** | 真 tiktoken（gpt-4/llama）× 家族系数 | **每次请求**全量重算 | 不用比例：`context − 2%(≤1000) − min(1000,maxTokens) − tools − system − 最后序列`，超了丢最老 | 是（显式减掉） | 全量重算（把新消息算进去） | 无脏缓存（每次全量）；系数 1.23/1.18/1.26 是"安全垫"式补偿 |
| **aider** | 真 tokenizer（litellm），失败静默 0 | 一轮结束后起**后台线程**，下次拼请求时 join | 不看窗口：`min(input/16, 8192)` 且 ≥1024，只管聊天历史 | **否**：只量 `done_messages`；system/repo map/文件另算，塞不下就省掉 reminder | 全量重算 done_messages，不含本轮新输入 | 无缓存；超窗口只警告 + 问用户，不压 |
| **zed** | provider usage（input+cache+output） | 每 turn，压缩前 | 默认 `max_input × 0.9`，可配 %/已用/剩余；窗口 <80k 关闭 | 是（usage 已含） | 滞后一步 | 无；保留量用字节预算 80KB |
| **Claude Code** | 文档未说触发用哪个数；状态栏明确来自最近一次 API response | 文档未说 | "auto-compact window"（默认≈窗口，1M 模型≈967K），可配 | 未知（文档只列压缩后保留项） | 未找到 | 未找到 |

---

## 对本项目的启示

按"能解决用户提的哪一个问题"分组。代价都写清楚了。

### A. 数字从哪来：把 provider usage 当锚，而不是把字符数当唯一真值

pi / opencode / codex 三家独立收敛到同一个形状：`measured + Σ(锚点之后的消息估算)`。
它同时回答了两个诉求：**中文被低估**（答案是：锚点来自 provider，本地只负责"最后一小段"，误差不再累积到
整个会话）和**每次全量重算**（答案是：只估增量）。

对本仓库的具体改法（最小侵入）：

1. 账本里的 assistant 消息已经带 `usage`（`agent.ts:3428` 的同一份数据），把 `contextTokens` 记进消息；
2. `estimateTokens(messages)` 换成 `anchorUsage(最后一条带 usage 的 assistant 且模型未变) + estimateTokens(其后消息)`；
3. 锚点失效条件照抄 opencode：provider/model/variant 变了、发生过 compaction/clear/trim、或该消息是错误响应。

代价：① 压缩后旧消息的 usage 会"说谎"（pi 的 `agent-session.ts#L3234-L3246` 就在处理这个），需要把
compaction 之后的锚点清空并退回全量估算；② 首次请求没有锚点，仍要全量估一次；③ 与"触发线量整个请求
（含 overhead）"的口径要对齐，overhead 那一份仍然是本地估算。

### B. 什么时候算：把"每请求 9 遍全量"降成"1 遍全量 + N 次增量"

现成的三种省法，按代价从低到高：

1. **缓存每条的字符数**（cline 的 WeakMap、gemini-cli 的 node Map）：消息不可变是前提，本仓库的
   `Message` 是值对象且压缩会整体换数组，正好适配；收益是"重算总量"变成"加总缓存值"，
   但 `JSON.stringify(arguments)` 仍会跑——可以在缓存里连 stringify 长度一起存。
2. **只在真正需要时重算**：现在截短/清空之后都要再触发判定一次（`manager.ts:100,112`），
   其实每步之后"省了多少"是已知的（截短/清空自己算出的 `tokensBefore − contextTokens`），
   可以直接减，不必再扫一遍。
3. **后台预压缩**（aider 的 `summarize_start` 线程 + `summarize_end` 在 `format_chat_chunks` 里 join；
   opencode 的 `precompute`）：摘要那一次请求是 30–60 秒级，放在关键路径上就是用户等待。
   aider 的做法最简单：消息移入 `done_messages` 时就起线程，下次拼请求前 join
   （[`base_coder.py#L1002-L1012`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1002-L1012)、
   [`#L1276-L1279`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L1276-L1279)）。

代价：后台摘要会与实际内容漂移（opencode 用 `keepID` + 首条消息 id 校验，重启/分支/撤销都要丢弃），
本仓库的"账本即真相"模型下还要为"预生成的摘要 entry"设计一条不落账的旁路，成本不低。

### C. 触发条件：`window − 33000` 这种固定 reserve 可以用，但最好有比例兜底 + 溢出后手

现在的常数有两个问题：① 对 128k 窗口它留了 26%，对 1M 窗口只留 3.3%，同一份代码在两端表现完全不同
（cline 用 `maxInput × 0.9` 的纯比例；opencode 用 `max(15%, 16k)` 这种"比例 + 地板"；crush 干脆按窗口大小
两套规则；zed 允许用户选 %/已用/剩余）。② 33k 只够吸收"下一次回答 + 估算误差"，一旦某次工具结果突增
（opencode 注释：真实会话 p99 单步增长 ~22k）就会直接溢出。

**建议**：`threshold = window − max(0.15 × window, 16k)`（对齐 opencode）或保留 33k 作为下限，
再加一条**溢出恢复**：捕获 provider 的 context-length 错误 → 强制压缩一次（走确定性路径，不再依赖模型）
→ 重试一次；cline / opencode / codex / pi 四家都有这条，且都限一次。

本仓库的现状是"识别得到、恢复不了"：`isContextOverflow` 已经有一套覆盖十几个 provider 的
正则（[`overflow.ts#L5-L34`](../../packages/domain/src/agent/overflow.ts)），但命中后只做一件事——
抛 `ContextOverflow`、在重试循环之前把它拦下来（避免溢出被当成瞬时错误重试），最终**落成一条错误消息**：

[`agent.ts#L2133-L2136`](../../packages/domain/src/agent/agent.ts)：
```ts
if (message.stopReason === "error" && isContextOverflow(message, model.contextWindow)) {
	// 上下文溢出是压缩的问题、绝非瞬时的：在重试循环把它归类成值得再试的东西之前就拦住它。
	throw new ContextOverflow(message);
}
```
所以缺的不是识别，而是**识别之后的动作**：压一次 + 重试一次。

代价：多一条"压缩 → 重试"的控制流（要防止无限重试，`ContextOverflow` 只允许一次），
以及"压缩一次仍然装不下"的收尾文案。

### D. 中文低估：两个已有开源答案，但都可以更便宜地解决

先说清楚本仓库的设计意图：33k 保留量**本来就是**为中文低估准备的缓冲，ADR-0051 明确写了
"它现在只兜住量不到的两件——即将生成的那条回复、以及「四字符一 token」对中文这类文本的低估"
（[`docs/adr/0051`](../../docs/adr/0051-compaction-measures-whole-request.md)，
另见 [`docs/architecture.md#L362`](../../docs/architecture.md)）。所以问题不是"没人想到"，
而是**用一个固定大数去兜一个只在中文会话里出现的比例误差**：纯英文会话白留 33k，
中文会话可能仍然不够（一汉字 ≈ 1–2 token，`/4` 把它算成 0.25，低估 4–8 倍；
一个 20k 汉字的历史在尺子上只有 5k，真实可能 20k–40k，33k 的余量刚好抵消甚至不够）。

开源里的两个答案：

- gemini-cli：非 ASCII 按 **1.5 token/字符**（`NON_ASCII_TOKENS_PER_CHAR = 1.5`）——
  这是唯一在计量层面正视 CJK 的实现；
- cline：把除数从 4 改成 3，并用 provider 实测比例**反压预算**（上限 4×）。

如果按 A 改成"usage 锚 + 增量"，中文低估只剩"最后一段"的误差，量级小得多；若暂时不改，
把 `messageCharacters` 改成按字符类型加权（ASCII 1、非 ASCII 1.5，再除 4 或直接当 token 计）
是最小改动、且只动 `compaction.ts` 这一个实现点。
代价：`estimateTokens` 是纯函数、被事件与账本复用（`tokensBefore` / `contextTokens` 的语义是
"消息自己的估算"），换尺子会让历史 entry 里的数字与新数字不同单位；要在 ADR 里写清楚"哪一天换了尺子"，
否则跨天比较两次压缩的 `tokensBefore` 就是错的。

### E. 状态栏与触发线的"两个数"要不要统一

设计意图同样有记录：`contextTokens` 是"活跃分支最后一条带 usage 的 assistant 消息报出的占用量"
（[`docs/architecture.md#L356`](../../docs/architecture.md)），触发线量的是 `estimateTokens + overhead`
（ADR-0051）——两个数从设计上就不同源。

Claude Code 的做法值得直接抄：**明确不统一**，并把差异写进用户文档——状态栏百分比用 API 返回的数字，
自动压缩按自己的 window 判，官方文档还特意提示"这个百分比不表示何时压缩"。
本仓库在 ADR 与架构文档里有解释，但**用户能看到的界面（状态行 tooltip）里没有**；
一旦用户按状态栏的 40% 去预期"还早"，而触发线算出来已经 90%，就会出现"莫名压缩"。

代价：只需文案/事件，不需要改数；但只要两把尺子仍在，就永远要解释。真正的解法还是 A。

---

## 事实 vs 推测

**有源码证据（可直接核对）**

1. pi / opencode / codex 的 `measured + delta` 结构、以及各自的锚点失效规则（上文逐条给了行号）。
2. cline 的 3 字符/token、0.9 触发比例、4× 低估上限、`previousRequestInputTokens` 的传递链。
3. codex 的 0.9 限额、fallback buffer、`Total` vs `BodyAfterPrefix` 两种 scope。
4. gemini-cli 的 CJK 1.5、node 级缓存、EMA 校准、0.5 阈值、`ContextWindowWillOverflow` 直接放弃 turn。
5. goose 的 tiktoken + LRU、`min(0.8, 225k/window)`、usage 优先。
6. crush 的 20k / 20% 两套阈值、`StopWhen` 时机、chars/4 兜底。
7. continue 的 tiktoken + 家族系数、2%/1000 安全垫、裁最老消息、`contextPercentage` 自算。
8. zed 的 usage-only、90% 默认、三种阈值形态、80k 最小窗口、字节预算保留量。
9. aider 的 litellm tokenizer 计数、`max_chat_history_tokens = input/16 ∈ [1024, 8192]`、
   后台摘要线程与 join 点。
10. 本仓库的 `/4`、33k reserve（及其"兜中文低估"的书面理由，ADR-0051 / `architecture.md#L362`）、
    9 遍全量扫描、`isContextOverflow` 只识别不恢复、状态栏来自 usage（行号已给）。

**推测 / 仅有间接证据**

1. **本仓库的 context 阶梯源自 pi**：`estimateTokens` 的 chars/4、`ESTIMATED_IMAGE_CHARS = 4800`、
   `firstKeptEntryId` / `tokensBefore`、`retryAssistantCall`、摘要 prompt 的结构都与 pi 一致；
   但仓库里只有 `packages/infra/src/llm/` 被文档记为 pi-ai 的副本，**context 包的同源关系没有文档证据**。
2. **aider 的 `token_count` 是"精确"的**：它调 `litellm.token_counter`，后者内部用什么编码取决于
   litellm 与模型名；我们只看到调用，没验证它对中文/non-OpenAI 模型的行为。
3. **crush / zed / goose 的 usage 一定"滞后一步"**：从代码看判定发生在响应之后、
   下一次请求之前，所以少算了"下一次请求将要新增的内容"。这对它们是否构成问题取决于 provider
   是否把待发内容算进 usage（不会），因此**它们其实都有一步的乐观偏差**，只是阈值余量吃掉了一部分。
4. **Claude Code 的触发数字来自 provider usage**：文档只说状态栏来自 API response，没说自动压缩的判据；
   "auto-compact window ≈ 967K for 1M models" 暗示它在窗口下留了约 3.3% 的固定余量，但这是从数字反推。

**未找到 / 查不到**

1. **Claude Code 的源码**：闭源。所有相关结论只到官方文档层面（`model-config.md`、`context-window.md`、
   `statusline.md`）。没有找到"它是否本地估算 token"的任何一手材料。
2. **cline 两代实现的关系**：`apps/vscode/src/sdk/sdk-compaction.ts` 与
   `sdk/packages/core/src/extensions/context/compaction.ts` 并存，前者是旧路径；没有找到说明二者
   迁移关系的文档，本报告只引用后者。
3. **任何一家对"中文低估"的量化数据**：gemini-cli 给了 1.5 这个系数但没给依据（只写了"often 1-2 tokens
   per char"）；cline/pi/codex 都没有 CJK 专门处理。**"一汉字约 1–2 token"是本报告的常识性推断，
   不是从这些仓库里读到的实测数据。**
4. **opencode 的 `inputTokens` 预算如何传到 provider 的 `max_tokens`**：只追到
   `SessionModelRequest.outputLimit(limit, input)` 的调用点，未展开该函数实现。
5. **Zed 的 ACP 外部 agent（Claude Code / Gemini via ACP）路径**：`crates/acp_thread` 只有协议与
   压缩事件转换（`compaction.rs` 全是 v1→v2 的 schema 转换），外部 agent 的 token 记账不在 Zed 仓内，
   未找到。

---

## 附：引用清单（按项目）

- pi：`compaction.ts` L126-L130 / L140-L142 / L196-L224 / L267-L270；`agent-session.ts` L3219-L3253
- cline：`shared/src/llms/tokens.ts` L1-L12 / L90-L129；`core/src/extensions/context/compaction.ts`
  L304-L397 / L498-L563；`compaction-shared.ts` L15-L38 / L214-L238；`agents/src/agent-runtime.ts`
  L2002-L2012 / L2277-L2280 / L1387-L1422
- opencode：`core/src/util/token.ts` L1-L5；`core/src/session/compaction.ts` L60-L61 / L128-L173 /
  L466-L475 / L700-L723 / L1173-L1256 / L1282-L1320；`core/src/session/runner/llm.ts` L255-L262
- codex：`core/src/context_manager/history.rs` L965-L999 / L1281-L1314；`core/src/session/context_window.rs`
  L56-L133；`protocol/src/openai_models.rs` L575-L586；`core/src/session/turn.rs` L726-L757；
  `core/src/state/auto_compact_window.rs` L103-L128
- gemini-cli：`core/src/utils/tokenCalculation.ts` L11-L57 / L154-L186；`core/src/context/utils/contextTokenCalculator.ts`
  L54-L111；`core/src/context/utils/adaptiveTokenCalculator.ts` L54-L96；`core/src/context/chatCompressionService.ts`
  L41-L50 / L649-L673；`core/src/core/geminiChat.ts` L1888-L1893 / L1950-L1952；`core/src/core/client.ts` L733-L759
- goose：`crates/goose/src/token_counter.rs` L10-L24 / L56-L76 / L156-L179；`crates/goose/src/context_mgmt/mod.rs`
  L27-L57 / L86-L144；`crates/oi-kit-context-management/src/lib.rs` L34
- crush：`internal/agent/agent.go` L56-L63 / L1260-L1281 / L1392；`internal/agent/usage_fallback.go` L18-L34 / L171-L176
- continue：`core/llm/countTokens.ts` L112-L132 / L368-L377 / L422-L551；`core/llm/getAdjustedTokenCount.ts` L1-L38；
  `core/llm/constants.ts` L4；`core/llm/index.ts` L1133-L1145
- aider：`aider/models.py` L355-L358 / L647-L670；`aider/history.py` L15-L25 / L33-L96；
  `aider/coders/base_coder.py` L1002-L1012 / L1276-L1279 / L1297-L1321 / L1396-L1417
- zed：`crates/agent/src/thread.rs` L122-L129 / L4855-L4883 / L5095-L5100 / L5151-L5175；
  `crates/agent_settings/src/agent_settings.rs` L148-L163
- Claude Code：`https://code.claude.com/docs/en/model-config.md#set-the-auto-compact-window`、
  `...#default-auto-compact-thresholds`、`https://code.claude.com/docs/en/context-window.md#what-survives-compaction`、
  `https://code.claude.com/docs/en/statusline.md`
