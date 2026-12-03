# 压缩之后保住什么：六家 upstream 的做法与本仓的取舍

Status: research
日期：2026-11-30
读的是源码与官方文档，不是二手博客。凡是「社区逆向出来的提示词」都单独标注——那几个仓库不是官方发布物，
只能当形状参考，不能当契约。

---

## 1. 问题

本仓现在的压缩只保一件事：**在飞的那一轮**。

- `packages/domain/src/agent/context/compaction.ts:213` 的 `findCutPoint` 从末尾往回找最新的 user 消息，
  那就是切点；它之前的每一条都进摘要。
- 同文件 `:176-181` 的注释把这件事写成了设计：「没有任何东西被原样保留……只有进行中的 turn 以消息形式
  存活」。
- 于是 `architecture.md:374` 也是一句话：「摘要不逐字保留任何东西」。

容易误会的一条：**项目指示其实已经活下来了**，但不是压缩的功劳。`agent.ts:2075` 在每个请求上把那条
`<system-reminder>` 重新前置一次，它不在账本里（ADR-0096），压缩够不着它；system prompt 同理
（`agent.ts:2067` 每请求重建）。所以「保 instruction」这件事本仓已经做到了，缺的是把它写成不变量，别让
以后的重构顺手把它折进账本。

真正丢掉的是三样：**用户说过的原话**（第一条任务与中途改口）、**最近几轮完整对话**、**读过/改过的
文件**。

---

## 2. 六家的做法

### 2.1 OpenAI Codex CLI（Rust，本地压缩路径）

`codex-rs/core/src/compact.rs`。它跟本仓的形状最像：一次摘要请求，然后把历史换成「摘要 + 保留项」。

- **切点之外的结构性保留**：`build_compacted_history_with_limit`（`:745`）从最新往回挑 **user 消息**，
  最多 `COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000`（`:69`）。超预算的那条不是整条丢，而是截到剩余额度
  （`:780-830`，`preserve_content` 分支），并在 harness metadata 上打「来源不完整」。
- **排序**：按位置升序重新拼回去（`:846`），摘要作为最后一条（`:854`）。
- **初始上下文重新注入**：`insert_initial_context_before_last_real_user_or_summary`（`:682`）把
  「规范初始上下文」（环境、规则那类东西）插到**最后一条真实 user 消息之前**；没有真实 user 消息时插到
  摘要之前——注释写得很清楚，目的是让摘要仍然是最后一条（`:720-723`）。
- **摘要提示词**（`codex-rs/prompts/templates/compact/prompt.md`）只有六行，是 handoff 语气：
  「你在做一次 CONTEXT CHECKPOINT COMPACTION……Current progress and key decisions / Important context,
  constraints, or user preferences / What remains to be done / critical data」。重新注入时套一个
  `summary_prefix.md`：「另一个模型开始解决这个问题并留下了摘要……用它接着做，别重复劳动」。
- 另一条路径（Codex 模型）走服务端 `responses.compact`，摘要被 Fernet 加密，客户端不能再改，防止往摘要里
  注入指令。这条与本仓无关，记一笔是因为它说明「摘要是一等公民、可校验」。

**启示**：user 消息是**结构上**保留的（独立消息项，不是摘要里的一段文字）；初始上下文是**压缩后**插回去
的，位置还很讲究。

### 2.2 Claude Code

官方文档 `code.claude.com/docs/en/context-window` 有一张表，标题就叫 **What survives compaction**——这是
六家里唯一把「压缩后什么还活着」写成产品契约的：

| 东西 | 压缩后 |
| --- | --- |
| system prompt 与 output style | 仍然生效 |
| 项目根 CLAUDE.md 与无路径限定规则 | 从磁盘重新注入 |
| auto memory | 从磁盘重新注入 |
| skill 描述 | 按当前技能重建、重新注入 |
| git status 快照 | 重新读一份新的 |
| plan mode 写下的计划 | 从磁盘重新注入 |
| 带 `paths:` 的规则、子目录 CLAUDE.md | 按需重载（即压缩时会被摘要掉） |
| Claude 读过/改过的文件 | **重读最多五个，最近修改的优先**；单个超 5,000 token 只回路径引用 |
| 已调用的 skill 正文 | 重新注入，单技能 5,000 token、合计 25,000 token，最旧的先丢 |
| 后台命令与后台子代理 | 继续跑，并提醒模型别重复启动 |
| hook 早先加进上下文的东西 | 与其余一起被摘要 |

摘要提示词（社区逆向，仓库 `Piebald-AI/claude-code-system-prompts`，标注 ccVersion 2.1.318）是九段式，
其中第 6 段直接就是**「All user messages」**：

> List ALL user messages that are not tool results. These are critical for understanding the users' feedback
> and changing intent. **Preserve any security-relevant instructions or constraints verbatim** so they remain
> in effect after compaction.

其余几段：Primary Request and Intent / Key Technical Concepts / Files and Code Sections / Errors and fixes /
Problem Solving / Pending Tasks / Current Work / Optional Next Step（要求引用最近对话的**逐字原文**，防止
任务解释漂移）。同一个服务的另一形态是**局部压缩**：`/rewind` 里的「Summarize from here」与「Summarize up
to here」，各有一份不同的提示词（后者要求「只读你的摘要 + 后面那些新消息的人也能接着干」）。手动
`/compact focus on the auth bug fix` 则把用户的话塞进摘要指令。

**启示**：分两层。能在磁盘上重取的（CLAUDE.md、技能、计划、文件）**不走摘要**，压缩后从源头重新注入；
只有对话本身进摘要，而摘要里用户原话是专门一段、要求逐字。

### 2.3 Gemini CLI（TS）

`packages/core/src/context/chatCompressionService.ts`。策略最激进也最工程化。

- 触发：`DEFAULT_COMPRESSION_TOKEN_THRESHOLD = 0.5`（窗口一半），本仓是 `window − 33k`。
- 保留：`COMPRESSION_PRESERVE_THRESHOLD = 0.3`，`findCompressSplitPoint`（`:380`）按 **JSON 字符数**
  （不是 token，注释承认这是代理指标）从尾部往前攒到 30%，切点必须落在 `role === "user"` 且**不含
  `functionResponse`** 的消息上——不能从工具结果中间切。攒不到就退回上一个合法切点；允许「全部压缩」的
  条件是最后一条是 model 且没有 `functionCall`（`:410-419`）。
- 压缩**之前**先做一次便宜的截断（`truncateHistoryToBudget`，`:462`）：最近 `RECENT_TURNS_PROTECTED = 3`
  个工具轮次全保，更老的 functionResponse 按**反向预算**（`COMPRESSION_FUNCTION_RESPONSE_TOKEN_BUDGET =
  50_000`）塌成前 2 KB 加一句「collapsed」；`read_file` / `grep` / `glob` 这类**检索类工具额外豁免**
  （`MAX_EXEMPT_RETRIEVAL_HISTORY_BYTES = 64 KB`）。
- 摘要：要求模型先在 `<scratchpad>` 里推理，再输出 `<state_snapshot>` XML（`<key_knowledge>` /
  `<recent_actions>` / `<current_plan>`）。有旧快照时指令改成「必须把仍然相关的信息并进新快照」。
- **第二轮自我批判**（`:770-799`，「Phase 3: The 'Probe' Verification」）：把摘要当 model 轮塞回去，
  再问「你漏了什么具体技术细节、路径、工具结果或用户约束？漏了就重出一份 FINAL 快照」。两次调用。
- 收尾：`extraHistory = [摘要 user 轮, 「Got it. Thanks for the additional context!」 model 轮, ...保留的
  history]`，再交给 `getInitialChatHistory(config, extraHistory)` 重建整份请求——也就是**初始上下文
  （environmentContext 那套）重新注入**，与我们 2.1 的 Codex 同一个套路。
- 闸门：如果新 token 数 **不小于** 旧 token 数，就判 `COMPRESSION_FAILED_INFLATED_TOKEN_COUNT`、什么
  都不改（`:850`）。这条闸门很重要——加上尾巴之后很容易「压完反而更大」。

**启示**：tail 用**比例**；切点必须落在 user 边界；压完要量一次，没变小就不写。

### 2.4 OpenCode（TS）

官方文档 `opencode.ai/docs/compaction` 加源码片段（`packages/opencode/src/session/compaction.ts`，仓库
最近换了组织名与目录，raw 拉不到，以下数字来自检索到的源码片段，未逐行核对）：

- 摘要请求**发整份对话**（不是只发要摘要的那段），为的是复用正常请求的 prompt cache——与本仓
  「一次性调用 `cacheRetention: "none"`」正好相反，各有各的道理。
- 保留 `preserve_recent_tokens = clamp(可用窗口 × 0.25, 2_000, 15_000)`
  （`MIN_PRESERVE_RECENT_TOKENS` / `MAX_PRESERVE_RECENT_TOKENS`）。
- 布局：`[system][summary][recent 15k][pending work]`——摘要放在保留段**之前**，与 Codex 把摘要放最后
  相反（Codex 的理由是「摘要必须是最后一条」，OpenCode 的理由没在文档里说）。
- 压缩之前先 prune：老工具输出（单条截 2,000 字符）在 `PRUNE_PROTECT = 40_000` token 之外才清，`skill`
  工具的输出受保护；`PRUNE_MINIMUM = 20_000` 是「至少要省出这么多才值得」的阈值。
- 后续压缩**更新同一份摘要**，不重开。

**启示**：prune 与 summarize 是两级，prune 免费、summarize 花钱；先 prune 再 summarize 已经是行业共识
（本仓的 trim → clear → compaction 阶梯正是这个顺序，且更细）。

### 2.5 OpenHands（Python SDK）

`openhands-sdk/.../context/condenser/llm_summarizing_condenser.py`：

- `keep_first = 2`（默认）：**开头的 system prompt 与第一条 user 消息永不进摘要**。注释明确写
  「condensation must never forget it -- otherwise the condensed view would open with a non-system
  message and violate the repo-wide 'system before first user' invariant」（`:31-43`）。
- `max_size = 240` 事件；尾部保留量 = 目标的一半减去 `keep_first`（`:301-333`，多个触发原因取**最严格**的
  那个）。
- 摘要插在 `summary_offset`——也就是 `keep_first` 之后、被遗忘段之前；后面是被保留的尾部原话。
- 切点对齐「操作边界」（`manipulation_indices.find_next`），不允许把一批工具调用切开（`:346-353`）。
- `minimum_progress = 0.1`：一次只忘掉不到 10% 就判定失败，别为 3 条消息花一次请求（`:434`）。
- 还有 `hard_context_reset`：只保 system prompt，其余全摘要；失败就按 0.8 缩放单条事件字符串重试。

**启示**：**第一条 user 消息是第二个锚点**，地位与 system prompt 并列。本仓目前把它摘要掉了，这是和
OpenHands 差得最远的一处。

### 2.6 Roo Code（Cline 同族）

`src/core/condense/index.ts`。它走的是另一条路：**fresh start**。

- 压缩后 API 只看到**一条** summary 消息（`getEffectiveApiHistory`，`:539`），其余消息只是被 `condenseParent`
  标记隐藏，文件里全文都在——本仓「日志永远保留全文」是同一种味道。
- 但它不靠「保留最近几条消息」续命，而是把**活的工件**塞进那条摘要消息：
  - 原任务里的 `<command>` 块（活动工作流），单独一块 `<system-reminder>`，注释写着「must be maintained
    across all future condensings」（`:388-408`）；
  - **折叠后的文件上下文**（`filesReadByRoo` + `generateFoldedFileContext`，只留符号/定义，不塞全文）；
  - 自动触发时还要塞 `environment_details`（因为下一个请求不会再注入一次），手动触发时不塞（下一轮会
    有新的）。
- 摘要调用本身要把 tool_use / tool_result 块**转成文本**再发（`:69-107`），因为有的 provider 见到工具块就
  要求带 tools 参数——本仓的 `serializeConversation` 已经在做同一件事。

**启示**：不保原话也能活，前提是你把**任务书、文件大纲、环境**这三样单独带过去。「fresh start + 工件」
与「tail + 摘要」是两条都成立的路，别混着做一半。

---

## 3. 横向

| | 触发 | 摘要之外保留什么 | 摘要看到什么 | 压缩后注入 |
| --- | --- | --- | --- | --- |
| Codex CLI | token 阈值（180k–244k） | 最新 user 消息最多 20k token（可截断） | 全量历史 | 规范初始上下文，插在最后一条真实 user 之前 |
| Claude Code | ~95% 窗口，可 `/autocompact` 调 | 摘要内「All user messages」逐字 + 五段结构 | 全量 | 5 个最近文件、CLAUDE.md、技能、plan、git status |
| Gemini CLI | 50% 窗口 | 尾部 30%（按字符，落在 user 边界）+ 最近 3 个工具轮次全保 | 压缩段（可高保真发原文） | 初始历史（environmentContext） |
| OpenCode | 窗口估值超限 | 最近约 15k token（25% 夹在 2k–15k） | 全量（为 cache 复用） | 无（summary 自身即是） |
| OpenHands | 事件数 / token / 显式请求 | `keep_first=2` + 尾部到目标一半 | 被遗忘段 | 无 |
| Roo Code | 阈值百分比 | 无原话；带 command 块、折叠文件、environment | 全量 | 摘要消息里内嵌 |
| **本仓** | `window − 33k` | **只有在飞的那一轮** | 被摘要段（工具结果截 2k 字符） | 无（但 instructions/system 在账本外，天然幸存） |

---

## 4. 反复出现的三个模式

1. **切点落在 user 轮边界**（Codex / Gemini / OpenHands / Claude Code 的 Summarize-from-here）。理由不是
   审美：从 assistant + toolResult 对中间切，provider 会拒绝「call 缺失的 result」。本仓 `findCutPoint`
   已经是这个形状，改 tail 预算时不能破坏它。
2. **tail 用比例、夹上下限**，不用固定条数。一轮对话可能 200 token 也可能 80k，条数是错的单位。
3. **能重取的东西不走摘要**：文件、项目规则、技能、计划，压缩后从源头重新注入。摘要只该承载「不可重取的
   对话」。本仓的 instructions 与 system prompt 已经天然在这一层，缺的是文件那一条。

反面模式也很清楚：**只保在飞那一轮**（本仓现状）在第一次压缩时最省，但会话越压越长——每一轮都要重写
同一份越来越大的摘要，而最早的任务描述只剩摘要里的一段散文。Claude Code 的第 6 段、Codex 的 20k user
预算、OpenHands 的 `keep_first=2`，是三家各自对同一个坑的回答。

---

## 5. 映射到本仓

| 想要保住 | 现状 | 落点 |
| --- | --- | --- |
| system prompt | 每请求重建（`agent.ts:2067`），天然幸存 | 不用改；补一条不变量与 smoke |
| 项目指示 / 技能清单 | 每请求前置（`agent.ts:2075`），账本看不见（ADR-0096） | 不用改；同上 |
| 检查点摘要 | 有（`recordCompaction`） | 不用改 |
| 最近几轮对话 | **只有最新一条 user 之后的部分** | `compaction.ts:213` `findCutPoint` + `:183` `prepareCompaction` |
| 第一条任务 / 用户原话 | **全丢**（`SUMMARIZATION_PROMPT` 只有 `## Goal` 一段散文） | 提示词（`compaction.ts:327`）+ 或记录形状 |
| 读过/改过的文件 | **全丢**（`REFETCHABLE_TOOLS` 只在清空那步用） | 从已落账的 tool call 参数里取路径，不需要新端口 |
| 被归档的工具结果路径 | 摘要后路径也没了 | 与上一行同一处 |

---

## 6. 提案（三步，各自可独立落地）

### 步 1：尾部预算（改切点，不改记录形状）

`findCutPoint(messages, startIndex, tailBudget)`：从末尾往回扫，只在「可作切点的 user 消息」处记账，
累计到超出 `tailBudget` 就停在**上一个**合法切点；至少保住最末那一轮（与今天等价的下限）。

- 常量：`TAIL_BUDGET_FRACTION = 0.1`，`clamp(window × 0.1, 4_000, 20_000)`（Claude Code 是 5 文件 /
  Codex 是 20k / OpenCode 是 2k–15k；取中间偏保守）。函数与 `compactionThresholdFor` 并排放。
- 闸门 1：被摘要段非空（今天的 `messagesToSummarize.length === 0 → undefined` 保留）。
- 闸门 2（新，抄 Gemini `:850`）：`estimateTokens(摘要) + estimateTokens(保留下来的)` 必须**小于**
  `tokensBefore`，否则不写记录、按 `compaction_failed` 报告。否则加了尾巴会出现「压完更大」。
- 影响面：`prepareCompaction` / `findCutPoint` / `CompactionPreparation`（可能只多一个 `keptTokens`
  供测试断言）、`architecture.md:374` 那段、`scripts/smoke-tools.ts:899-926` 与
  `scripts/smoke-session.ts:916` 的断言（它们现在断言「切点是最新 turn」，会红）。

### 步 2：用户原话

两条路，我推荐 **B**：

- **A（提示词）**：`SUMMARIZATION_PROMPT` 加「## All user messages」段，要求逐字。零结构改动，
  但靠模型自觉，且与 `## Goal` / `## Constraints` 重复。
- **B（机械）**：检查点文本 = `summary` + 机械拼的 `<user-messages>` 段（只取 role 为 user、非检查点、
  非 toolResult 的原文，按时间序，总额度夹住，超出就丢中间留头尾）。deterministic、可测、不动记录格式，
  并且可以顺手让提示词**不要**再列用户消息，避免两份。
- **C（结构）**：compaction entry 多一个 `keptUserEntryIds`，投影把它们排在摘要之后——最强，但要动
  infra 投影与 entry 形状（ADR-0008 的代际），现在不值得。

### 步 3：文件清单

不引入 IO 的最小版本：从保留段与待摘要段里扫 `read` / `write` / `edit` 的 `arguments.path`，去重取最后
N 个（Claude Code 是 5），与步 2 一起拼进检查点，标成「这些文件在本会话里被读过/改过，需要时用 `read`
重取」。真正的「压缩后自动重读内容」需要 domain 的 context 包能读盘——`AgentRepository` 今天只有
`writeIfAbsent`——这是新端口方法，属于下一件事，别混进来。

---

## 7. 不采用

- **OpenAI 服务端加密压缩**：绑定 `responses.compact`，本仓只有 Anthropic Messages 一条 wire。
- **Gemini 的第二轮自我批判**：一次压缩两次请求，代价翻倍；先做「别变小就不写」那道闸门，收益更大。
- **Claude Code 的 SessionStart hook / 后台任务提醒**：本仓第一版没有 hook 面。
- **`/compact focus ...`**：`Agent.compact` 今天还是私有演练缝（`agent.ts:2273`），没有手动压缩的命令面。
  要做是另一张票。
- 任何新依赖：一个都不需要，全是纯函数改动。

---

## 8. 风险

- **多次压缩退化**：摘要的摘要（JPEG 效应）——Codex 的 deep-dive 与 Roo 都把这条列为主要风险。本仓
  `UPDATE_SUMMARIZATION_PROMPT` 已经在做「在上一份摘要上精修」，方向对；用户原话机械保留是它的对冲。
- **缓存**：压缩一定让缓存失效。本仓把清空那一步限制在「一小时没调用」（`clear.ts:26`）是同一权衡；压缩
  是最后手段，不该因为加了尾巴而变得更频繁——所以尾巴的额度要小。
- **切点破坏工具配对**：只在 user 消息上切是唯一的安全线。
- **检查点自身撑大**：机械拼用户原话有上限，且要计入闸门 2。

---

## 9. 参考

- Codex `compact.rs`：<https://github.com/openai/codex/blob/main/codex-rs/core/src/compact.rs>；提示词
  <https://github.com/openai/codex/blob/main/codex-rs/prompts/templates/compact/prompt.md>、`summary_prefix.md`
- Claude Code 官方「What survives compaction」：<https://code.claude.com/docs/en/context-window>
- Claude Code 摘要提示词（社区逆向，非官方）：<https://github.com/Piebald-AI/claude-code-system-prompts/blob/main/system-prompts/agent-prompt-conversation-summarization-with-additional-instructions.md>；
  服务形态 <https://github.com/noelzappy/claude-code-system-prompts/blob/main/prompts/21_compact_service.md>
- Gemini CLI `chatCompressionService.ts`：<https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/context/chatCompressionService.ts>；
  保留 30% 的 PR <https://github.com/google-gemini/gemini-cli/pull/3049>
- OpenCode：<https://opencode.ai/docs/compaction/>；prune 阈值与安全讨论
  <https://github.com/anomalyco/opencode/issues/42437>
- OpenHands SDK condenser：<https://docs.openhands.dev/sdk/arch/condenser>；
  源码 `openhands-sdk/openhands/sdk/context/condenser/llm_summarizing_condenser.py`
- Roo Code：<https://github.com/RooCodeInc/Roo-Code/blob/main/src/core/condense/index.ts>
