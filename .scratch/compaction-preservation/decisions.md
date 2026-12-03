# 压缩保留：跨票据的既有决定（lead 钉死，实现票不得各自重开）

日期：2026-11-30 · 分支：`integration/compaction-preservation`（基于 `master` 113b6e2）
规格：`C:\Users\a1368\Desktop\my-coding-agent\.scratch\compaction-preservation\spec.md`
勘察笔记（两个子代理产出，逐字引文 + 行号，全部以此为准）：

- `C:\Users\a1368\Desktop\mc-worktrees\notes\exploration-tests.md`（假端口、冒烟断言清单、缝）
- `C:\Users\a1368\Desktop\mc-worktrees\notes\exploration-docs.md`（architecture/ADR/wire 机械）

代码基线：`C:\Users\a1368\Desktop\mc-worktrees\integration`（**每个实现票在自己的 worktree 里工作**）。

---

## 1. 检查点仍然装在既有信封里（口径钉死）

`compactionSummaryOf` 靠 `COMPACTION_SUMMARY_PREFIX` / `COMPACTION_SUMMARY_SUFFIX` 的
`startsWith` + `endsWith` 识别检查点，五方消费（infra 投影、context 切口、session 标题、
case 协议、web 卡片）。**不改这对常量、不改 `compactionSummaryOf`、不改 entry 形状。**

四块放在信封**内部**，即 `summary` 字段的值就是下面这段（信封由投影/内存镜像外加）：

```
<compaction-summary>
{模型写出的摘要正文}
</compaction-summary>

<user-messages>
<user-message>
{账本里的 user 原话，逐字}
</user-message>
...
</user-messages>

<loaded-skills>
<skill name="deploy" path="skills/deploy/SKILL.md">
{正文}
</skill>
</loaded-skills>

<recent-reads>
<file path="src/a.ts">
{正文}
</file>
</recent-reads>
```

- 降级条目带 `truncated="true"`，正文位置是一行说明（`too large to keep in the checkpoint; read the file again if you need it`）。合并续传时，带 `truncated` 的同一键被新的完整条目取代。
- 四块里某一块为空时**整块连同标签一起省略**；四块全空时 `summary` 就只是模型正文（今天的样子）。
- 旧检查点没有这些标签 → 读作"没有块"，什么都不合并（天然兼容）。
- 事件的 `summary` 字段 = 这段正文（含各块），即 `CompactionResult.summary`。信封不加进去。

## 2. 压缩请求 = 本请求骨架 + 末尾一条 user 指令

`ContextRequest` 增两个字段（`packages/domain/src/agent/types.ts`）：

```ts
/** 这一请求的骨架：打头的 system 消息、有项目指示时它那条 user 消息。压缩请求原样复用。 */
header: Message[];
/** 本次请求声明的工具，与正常请求同一个数组、同一个顺序。 */
tools: Tool<any>[];
```

- 摘要请求 = `{ messages: [...header, ...pairLateToolResults(view.messages 去掉 system), instruction], tools }`。
- **不设 `context.system`**：与引擎的请求同形（引擎也把 system 放 `messages[0]`），wire 端
  `buildParams` 用 `getInitialSystemMessage` 抽出来，两条路字节一致。
- `pairLateToolResults` 从 `agent.ts` 私有函数挪到 `packages/domain/src/agent/types.ts`
  （纯消息变换，与 `contentText` 同一层），agent 与 context 两处消费；`agent.ts` 改为 import。
- 指令是追加的最后一条 user 消息：`{ role: "user", content: [{ type: "text", text: <指令> }], timestamp: Date.now() }`。
- **边界说明**：保留段永远从"最后一条 user 消息"开始（`findCutPoint` 的定义），所以指令文本要说
  "the last user message above is the request in progress — do not answer it or summarize it"。
- `SUMMARIZATION_SYSTEM_PROMPT` 退场（删导出、删 import、删冒烟 pin）；它的内容并入指令。
  `<conversation>` 序列化与 `<previous-summary>` 内嵌一并退场：对话已经是真消息，上一份检查点
  已经是 `messages[0]`。`serializeConversation` / `truncateForSummary` / `TOOL_RESULT_MAX_CHARS` 随之删除。
- `SUMMARIZATION_PROMPT` / `UPDATE_SUMMARIZATION_PROMPT` 两个名字保留（冒烟缝），文本改写为
  "指令"形态：结构化输出格式不变，加边界说明；UPDATE 变体说"上面开头那份检查点是你以前写的，
  在它上面精修"。
- **`cacheRetention` 不再传**（`undefined` 即实现的 `"short"`）。普通请求也只传
  `{ apiKey, signal }`；摘要这条唯一不经引擎的调用仍显式传 `apiKey` 与 `maxTokens`。
- 校验不变：`error` / `length` / `aborted` / 妄图 toolCall / 空摘要都拒绝，不写记录。

## 3. 预算与闸门（数字钉死，ADR 里记同一份）

`packages/domain/src/agent/context/checkpoint.ts` 的新常量（token 数，用 `estimateTextTokens` 量）：

- 总量：`clamp(compactionThresholdFor(contextWindow) × 0.1, 2_000, 20_000)`。
- 分块份额：`<user-messages>` 40%、`<loaded-skills>` 35%、`<recent-reads>` 25%。
- `<user-messages>`：按时间序，最多 40 条；超总量时保留头尾、丢中段，留一行
  `<user-message omitted="N"/>`。
- `<loaded-skills>`：按路径去重、同一份 `SKILL.md` 只留最近一次加载；单条上限 5_000 token、
  超了只留 name + path（`truncated="true"`）；总量超了从最旧的开始降级，**不整条删**
  ——技能是指令不是数据。
- `<recent-reads>`：按新近度、去重、最多 5 条；单条上限 4_000 token，超了只留路径 + 一行说明；
  总量超了从最旧的开始降级为路径。
- 三道预算都在纯函数里，`budgetTokens: number` 由调用方递入（纯函数不认识模型窗口）。
- **没变小就不写**：`estimateTextTokens(检查点) + estimateTokens(保留段) >= tokensBefore` 时
  不写 entry，以 `compaction_failed` 报告（新 message 文本，含两个数字）。闸门住在 `compact()`。

## 4. 选取来源

- 只扫**被摘要段**（`messagesToSummarize`）＋上一份检查点的续传块。保留段原样还在上下文里，
  重复抄一遍等于把刚腾出的空间吃回去。
- 先扫 assistant 消息的 `toolCall` 建 `id → { name, path }`（`arguments.path`，字符串才算），
  再按 `toolResult.toolCallId` 关联结果正文；只认 `read` / `write` / `edit`。
- 技能靠路径约定识别：路径以 `SKILL.md` 结尾（含 `\` 分隔符）；名字 = 父目录名。
- user 原话：`role === "user"` 且 `compactionSummaryOf(message) === undefined`，按时间序、
  `contentText` 取原文。

## 5. 测试缝（一处，两种假件都补）

- `scripts/fake-model-port.ts` 的 `RecordedRequest` 补：`messages`（`structuredClone`）、
  `tools`（`context.tools` 的声明化结果，`toToolDeclaration` 之后 `JSON.stringify` 可比）、
  `cacheRetention`（`options.cacheRetention`）。
- `scripts/fake-transport.ts` 的 `FakeState` 同样补这三个字段（在 `stream` 的记录点 push），
  供 `smoke-session` 做真会话的前缀断言。
- **不新增其他缝**。`systemPrompt` 字段改为从 `getInitialSystemMessage(context.messages)` 折出
  （两条路都不再有 `context.system`）。
- 前缀断言（smoke-session，真会话，`windowedRows(39_500)` 夹具）：
  `summaryRequest.messages.slice(0, previousRequest.messages.length)` 与
  `previousRequest.messages` 逐条相等（`JSON.stringify` 等价），system 文本、工具声明、
  `cacheRetention`（两者都是 `undefined`）相同，且 `summaryRequest.messages` 只多末尾一条指令。

## 6. 项目指示与技能（行为变更，ADR 与词条一起改）

- `AgentFileStore.collect(cwd)` 只读 `cwd` 这一层，不再向文件系统根爬（技能仍按祖先收集，不动）。
- `skillsForRun` 不再展开点名正文：返回 `{ section, designated }`，`prompt` 原样交给账本。
  `Skill.content`、端口 `collectSkills` 的 `designatedNames` 参数、infra 的正文挂载、`expandPrompt`/
  `skillBlockOf` 一并删除（正文改由模型 `read`，由检查点接住）。
- `SystemPromptInput` 增 `designatedSkills?: readonly string[]`；Skills 段末尾加一句强指令
  （点名了就 `read` 它的文件再动手），没有点名时不出现。

## 7. code-review 之后的修订（票 08，2026-11-30）

下面几条取代上文的对应表述；最终口径以代码与 ADR-0100 为准。

- **续传也带用户原话**（取代 §4/§1 只续传两种块的说法）：`checkpointBlocksOf` 现在把上一份检查点的
  `<user-messages>` 也抠出来，`buildCheckpoint` 把它排在新扫到的前面、按逐字文本去重后再截断。
  只续传技能与文件会让第二次压缩把第一次的用户原话弄丢。
- **预算地板随触发线缩放**（取代 §3 的固定 2_000）：
  `floor = min(2_000, floor(threshold / 4))`，
  `budget = max(floor, min(20_000, floor(threshold × 0.1)))`。固定的 2_000 在 4k 窗口上会大于它
  自己的触发线（2_048），闸门于是几乎必然否决。
- **`<recent-reads>` 的正文只来自 `read`**：`write` / `edit` 的结果是「头部 + diff」，不是文件内容；
  它们只留路径与一行"本会话改过、需要时重读"的说明。
- **路径键做字符串归一**：`\` → `/`、去开头的 `./`、合并连续 `/`；跨盘与相对/绝对不统一
  （context 包没有 cwd），这条边界写在代码注释里。
- **技能识别按归一后的整段**：等于 `SKILL.md` 或以 `/SKILL.md` 结尾，而不是裸后缀
  （`MY_SKILL.md` 不是技能）。
- **摘要指令的边界指代**改成 "the user request immediately before this instruction"，因为 wire 会把
  指令与用户那句折成同一条 user turn。
- **`write` / `edit` 与摘要正文不设独立预算**仍是既有取舍：前者没有正文可留，后者截断即撒谎；
  ADR-0100 记着。

## 8. 工期约定

- 每个实现票在自己的 worktree + 自己分支上做，基线是 `integration/compaction-preservation`；
  开工前确认基线、做完把集成分支 tip merge 进来再报完成。
- 只用 `npm run check` 与仓库既有冒烟验证；不新增运行时依赖。
- 文档与源码注释用中文；窗口文案与诊断日志用中文；线上协议保持英文。
- 票据文件住主仓 `.scratch/compaction-preservation/issues/`，**不进本分支**（worktree 里的 `.scratch`
  是空的）；实现票在票文件末尾 `## 结果` 下记命令与 exit code。
