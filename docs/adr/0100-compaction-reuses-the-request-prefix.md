# 0100：压缩请求复用本请求的前缀，检查点分四块保留

日期：2026-11-30 · 状态：已接受，**已落地**（`npm run check` exit 0；`node scripts/smoke-tools.ts`
exit 0；票 01–05 的验收命令随各自票据记录，本票只改文档，另跑了 `smoke-tools` 确认行为未动）

编号说明：本分支基线（`master` 113b6e2）最高的 ADR 是 0097；**0098 / 0099 已被同期两条分支占用**
（用量汇总、上下文计量），所以这里用 0100。本篇与 0098 / 0099 **没有取代关系**，也不要求它们让号。

本篇不取代任何 ADR——它取代的是一组**现役文档里的旧口径与旧实现**（见「被取代的是什么」）。
[ADR-0037](0037-context-split-from-session.md)、[0042](0042-skills-subpackage.md)、
[0048](0048-instructions-manager.md)、[0051](0051-compaction-measures-whole-request.md)、
[0053](0053-model-port-the-only-road.md)、[0081](0081-context-is-the-run-window.md)、
[0082](0082-runinput-retired-two-arguments.md)、[0084](0084-run-ledger-is-a-parameter.md)、
[0096](0096-project-instructions-arrive-as-a-context-message.md)、
[0097](0097-message-carries-its-entry-id.md) 的决定全部原样有效（逐条见「没有被取代的」）。

## 背景

压缩一直是一只**另起的请求**。`compact()` 自己造一只 `Context`：`system` 是摘要专用的
`SUMMARIZATION_SYSTEM_PROMPT`，`tools` 是空数组，`cacheRetention` 显式传 `"none"`，对话被
`serializeConversation` 序列化成一段 `<conversation>` 文本，上一份检查点以 `<previous-summary>`
嵌进提示词。那次调用因此自给自足；代价是它与真正要发的那只请求**从第一个字节起就不同**：system
不同、工具声明整段缺失、缓存保留策略不同，消息数组还是一段重写过的文本。prompt cache 的先验一点
用不上，而压缩恰好发生在上下文最大、最贵的那一刻。

同一条链上还有三个「压完就忘」的来源：

1. **用户原话**。摘要只留模型写的一段散文。用户最初的要求与中途的约束（「别动 theme.css」）被转述，
   压三次五次之后只剩越来越模糊的复述。
2. **刚读过的文件**。读文件的结果落在账本的工具结果里，压缩一起卷走；模型于是重复读同一个文件，或者
   更糟——凭记忆改错文件。
3. **已加载的技能正文**。用户点名一个技能、模型按提示读了 `SKILL.md`，正文活在一份工具结果里，压缩
   后消失，而模型并不知道自己已经不遵守那条规范了。

另外两条口径与「压缩」相邻、被同一次改动一并收紧：

- **项目指示沿祖先目录向上收集**。cwd 在子目录时，仓库根的规则会意外进入请求；请求开头那条项目指示
  消息（以及它后面检查点的位置）随 checkout 位置漂移。
- **点名即展开**。用户 `/名字` 点名技能时，`skillsForRun` 把 `SKILL.md` 正文展开进提示词。正文每请求
  重发、压缩够不着，而且这是实现层长出来的加法——ADR-0042 写的是「清单进 prompt、正文由模型用现成的
  `read` 按路径取」，从未写过「点名即装载」。

## 决定

### 1. 压缩请求 = 本请求的骨架 + 末尾一条摘要指令

`ContextRequest`（`packages/domain/src/agent/types.ts`）收一个 `RequestPrefix`（消息骨架 + 工具），
不再是两个平行字段：

```ts
/** 一次请求的骨架：打头的 system 消息、有项目指示时它那条 user 消息，以及工具实例。 */
interface RequestPrefix {
	messages: Message[];
	tools: Tool<any>[];
}
```

`compact(prefix, messages, model, signal, modelPort)` 发出：

```ts
{
	messages: [...requestMessagesOf(prefix.messages, messages), 指令],
	tools: [...prefix.tools],
}
```

`requestMessagesOf` 就是引擎用的那条装配路（`[...header, ...pairLateToolResults(去掉 system)]`）；
`RequestPrefix` 让「骨架 + 工具」总是一起旅行，两处不再各写一份。

- **不设 `context.system`**：与引擎的请求同形（引擎也把 system 放 `messages[0]`），wire 端的
  `buildParams` 用 `getInitialSystemMessage` 抽出来，两条路字节一致。
- **工具以表里的实例交给端口**：元素、顺序都相同，wire 自己从实例上读名字、描述与 schema（削声明
  发生在 infra 侧）；引擎请求走同一条路，所以两条请求的 `tools` 数组逐项是同一个引用。wire 在
  `tools` 数组最后一项上贴的 cache 断点因此也落在同一处。
- **`cacheRetention` 不传**：省略即实现的缺省 `"short"`，与引擎请求完全一致；传 `"none"` 会让前缀
  相同也不读缓存。`apiKey` 与 `maxTokens` 仍显式传——这是唯一不经引擎的认证调用，key 由摘要调用方
  从模型行抄进 options；`maxTokens` 的预算不变（`floor(0.8 × 16_384)`，模型自己的上限更小时以它为
  准：典型是 13_107，模型上限 8_192 时是 8_192）。
- **摘要专用的 system prompt 退场**：`SUMMARIZATION_SYSTEM_PROMPT` 删除（导出、import、冒烟 pin
  一起）；它的内容并入末尾那条指令。`<conversation>` 序列化与 `<previous-summary>` 内嵌一并退场
  ——对话已经是真消息，上一份检查点已经是 `messages[0]`；`serializeConversation` /
  `truncateForSummary` / `TOOL_RESULT_MAX_CHARS` 随之删除。
- **两段指令的名字保留**（`SUMMARIZATION_PROMPT` / `UPDATE_SUMMARIZATION_PROMPT`，冒烟缝），形态
  改成末尾一条 user 消息：结构化输出格式不变，加边界说明「这条指令之前的那个用户请求是在飞的请求
  ——不要回答它、也不要总结它」（保留段永远从最后一条 user 消息开始，`findCutPoint` 的定义；wire
  会把指令与用户那句折成同一条 user turn，所以不能指着「最后一条 user 消息」说）；UPDATE 变体说
  「上面开头那份检查点是你以前写的，在它上面精修，不要从头再来」。
- **`prepareRequest` 的顺序**：先按冻结值拼出骨架（打头的 system 消息 + 有项目指示时那条
  `<system-reminder>` user 消息）、量 `overheadTokens`，再在骨架上压缩，最后用**同一份 header**
  组装。普通请求的组装顺序不变，仍是 `[system] + [项目指示] + [窗口]`；压缩之后窗口变成
  `[检查点] + [之后的新消息]`，于是数组是
  `[system] + [项目指示] + [检查点] + [之后的新消息]`（项目指示与检查点都是 user 消息，wire 装配
  会把相邻的它们折成一条）。
- **探针路径**：`Agent.compact`（冒烟演练阶梯用）默认递空骨架 `{ messages: [], tools: [] }`——那条路
  不装配请求，与 `overheadTokens: 0` 同一纪律；要断言「骨架原样复用」的冒烟递一只合成 `RequestPrefix`。
- `pairLateToolResults` 从 `agent.ts` 的私有函数搬到根 `types.ts` 并导出（纯消息变换，与
  `contentText` 同一层）；agent 与 context 两处消费。
- 摘要响应的校验不变：`error` / `length` / `aborted` / 妄图调用工具 / 空摘要一律拒绝，不写记录；
  abort 由编排层识别为「运行正在结束」，不报 `compaction_failed`。

### 2. 检查点分四块

检查点仍是**一条** user 消息、仍是 `compaction` entry + `firstKeptEntryId`。四块装在既有
`<summary>` 信封**内部**，即 entry 的 `summary` 字段（也是 `CompactionResult.summary` 与事件的
`summary`）就是下面这段文本，信封由投影 / 内存镜像外加：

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

条目与降级：`<user-message>` 的中段被丢弃时留一行 `<user-message omitted="N"/>`；技能与文件条目
降级时带 `truncated="true"`（太大没留）或 `changed="true"`（`write` / `edit` 改过、没有当前正文），
正文位置分别是一行说明：`too large to keep in the checkpoint; read the file again if you need it`
与 `changed in this session; read it again if you need its current content`。某一块为空时整块连同
标签一起省略；三块全空（或 `budgetTokens === 0`）时 `summary` 就只是模型正文（今天的样子），
`<compaction-summary>` 也不出现。旧检查点没有这些标签 → 读作「没有块」，什么都不合并（天然兼容）。

四块的来源、上限与降级（token 数都用 `estimateTextTokens` 量，四个字符一个 token，与触发线同一把
尺子）：

| 块 | 来源（只扫**被摘要段** + 上一份检查点的续传） | 条目上限 | 单条上限 | 份额 | 超量时 |
|---|---|---|---|---|---|
| `<compaction-summary>` | 模型写出的摘要正文 | — | 不截 | — | 不截（截了就是撒谎） |
| `<user-messages>` | `role === "user"` 且 `compactionSummaryOf(message) === undefined`，`contentText` 取原文，按时间序；上一份检查点里的同名块排在新扫到的前面 | 40 条 | — | 40% | 保头尾、丢中段（至少留 2 条），留 `omitted="N"` |
| `<loaded-skills>` | `read` / `write` / `edit` 的 `arguments.path` 在**归一后**（`\` → `/`、去掉开头 `./`、合并连续 `/`）恰好是 `SKILL.md` 或以 `/SKILL.md` 结尾；名字取父目录名（裸 `SKILL.md` 回落成路径本身）。正文**只从 `read` 的结果取** | — | 5_000 token | 35% | 单条超限 → name + path（`truncated="true"`）；`write` / `edit` → name + path + 「改过、需要时重读」（`changed="true"`）；整块超量从最旧的开始降级，**不删条目** |
| `<recent-reads>` | 同三个工具的其他文件路径；按路径字符串归一去重、取最近一次。正文同样只从 `read` 取 | 5 条（按新近度保留最新 5 条） | 4_000 token | 25% | 单条超限 → 路径 + 一行说明（`truncated="true"`）；`write` / `edit` → 路径 + `changed="true"` + 一行说明；整块超量从最旧的开始降级为路径 |

- 选取只扫**被摘要段**（`messagesToSummarize`）＋上一份检查点的续传块；保留段原样还在上下文里，重复
  抄一遍等于把刚腾出的空间吃回去。
- 工具结果消息身上只有调用 id、没有路径，所以先扫 assistant 消息的 `toolCall` 建
  `id → { name, path }`（`arguments.path`，字符串才算），再按 `toolResult.toolCallId` 关联结果正文；
  只认 `read` / `write` / `edit`（`grep` / `glob` 不指向单个文件，`bash` 不可解析）。工具结果缺席或
  正文被清空时，这一条仍按调用留下路径条目（`truncated="true"` + 一行说明）。
- **`write` / `edit` 的结果不是文件正文**，是「头部 + diff」：把它们塞进 `<file>` 的 body 会被读成
  文件内容。所以 body 只从 `read` 的结果取；`write` / `edit` 只留路径，并用 `changed="true"` 与
  一行 `changed in this session; read it again if you need its current content` 区分「改过、需要时
  重读」与「太大没留」。同键取新意味着读后又被编辑的路径只剩后者。
- 技能靠路径约定识别，不为此在 context 包引入 skill 依赖；`.my-agent/skills/deploy/SKILL.md` 的名字
  是 `deploy`。技能与最近读按路径**字符串归一**去重（`\` → `/`、去掉开头的 `./`、合并连续 `/`）：
  同一份 `SKILL.md` 读两次只留最近一次。跨盘/相对绝对不统一——context 包没有 cwd，这条边界有意
  保留。
- 所有条目按时间序输出（旧 → 新），所以「从最旧的开始降级」是列表头。

**四块合计预算**，由 `checkpointBudgetFor(contextWindow)` 给出（住 `compaction.ts`，因为它读触发线）：

```ts
const threshold = compactionThresholdFor(contextWindow);
const floor = Math.min(2_000, Math.floor(threshold / 4));
Math.max(floor, Math.min(20_000, Math.floor(threshold * 0.1)))
```

`compactionThresholdFor` 仍是 `window − 33_000`（窗口拿不出 33k 时取它的一半），所以预算随触发线
缩放：200k 窗口上 16_700，1M 窗口顶到 20_000，32_768 窗口落回 2_000 地板，4_096 窗口则只有 512
（触发线 2_048 的四分之一）——小窗口的地板必须一起缩，否则检查点几乎必然过不了「没变小就不写」。
模型摘要正文**计入**总量、且永不截断——摘要越长，留给三块降级的余地越小。

分块份额先各自施加（技能与文件降到自己的份额内），剩余仍超总量时按固定顺序收紧：**`<recent-reads>`
的正文 → `<loaded-skills>` 的正文 → `<user-messages>` 的中段**；每一步都重新渲染、重新估算。前两步
只丢正文、不丢条目——技能是指令不是数据，最近读过哪些文件本身也是信息；第三步丢的是用户原话的中段，
仍保留头尾（且至少两条）。

**没变小就不写**的闸门：摘要响应校验通过、检查点拼好之后，
`estimateTextTokens(检查点) + estimateTokens(保留段) >= preparation.tokensBefore` 时抛错（保留段从
`firstKeptEntryId` 那一条消息起），由 `ContextManager.prepare` 收成 `compaction_failed`，账本一个
entry 都不写、视图原样。失败文本带两个数字（检查点加保留段的估算、压缩前的估算），与其他失败文本
同形（英文）。

### 3. 跨压缩续传由代码完成，不靠提示词

下一次压缩时，`checkpointBlocksOf(previous)` 从上一份检查点正文里按标签抠出 **`<user-messages>`、
`<loaded-skills>` 与 `<recent-reads>` 的条目**，与新扫到的合并：

- 用户原话按**逐字文本**去重、保留先出现的那一条；续传的（更旧）排在新扫到的前面，所以第一份检查点
  里最初的要求与中途的约束不会在第二次压缩时被折叠成摘要散文。`<user-message omitted="N"/>` 计数标记
  跳过，不贡献文本。
- 技能与文件按路径的字符串归一（`path`）合并：**同键取新、新键追加**（同键条目移到列表尾，新键追加
  到列表尾），再重新截断。
- `<compaction-summary>` 由模型重写，不需要跨压缩携带。

UPDATE 指令里那句「PRESERVE all existing information」保留，但只是补充：真正的续传不依赖模型的
服从。旧检查点没有这些标签时 `checkpointBlocksOf` 返回空（`{ users: [], skills: [], reads: [] }`），
什么都不合并——旧会话因此天然兼容。

### 4. 项目指示只读当前工作目录一层

`AgentFileStore.collect(cwd)` 只遍历 `cwd` 这一层、按 `PROJECT_INSTRUCTION_FILES` 的先后取相对
路径；不再沿祖先目录爬到文件系统根。超 64 KB（`MAX_PROJECT_INSTRUCTION_BYTES`）、不可读与空文件仍
静默跳过。这是行为变更：cwd 在子目录时不再拾取仓库根的规则。理由是让规则来源可预测，也让请求开头
那条项目指示消息（以及它后面检查点）的位置恒定。子目录 / 路径限定规则（`paths:` 那种按需加载的
规则）不在范围内。

不变的是它的其余全部语义：`instructionsForRun(cwd)` 仍在进入运行循环之前收一次、32k 字符预算、最近
的放最后，仍是请求开头那条 `<system-reminder>` user 消息，仍**不进 system prompt、不进账本、不进
快照**，压缩够不着它；`collectSkills` 仍按祖先收集（技能的作用域事实不变），端口 `collect` 的签名
与返回顺序不变。

### 5. 点名技能不再展开正文，改为「先 read」强指令

`skillsForRun(cwd, prompt)` 返回 `{ section, designatedNames }`：`section` 仍是清单段（名字 + 一句话
描述 + 相对工作目录的路径），`designatedNames` 是**已安装**技能名的有序数组（保留书写顺序、重复只留
第一次；未安装的 token 只留在用户原话里，不进这句强指令——否则模型会去读一个不存在的路径）。运行
prompt **一个字节都不改写**。

`SystemPromptInput` 增 `designatedSkills?: readonly string[]`；system prompt 的 Skills 段在清单之后、
只在点名非空时追加一句英文强指令：点名了哪些技能、读清单里各自的 `path`、先读再动手、别凭名字猜。
`Skill.content`、端口 `collectSkills` 的 `designatedNames` 参数、infra 的正文挂载、`expandPrompt` /
`skillBlockOf` 全部删除。正文从此由模型 `read`、由检查点接住。

### 6. 账本零变化

没有新 entry kind、没有新字段、不动版本：`recordCompaction` 的入参仍是
`{ summary, firstKeptId, tokensBefore, usage? }`，投影仍是
`COMPACTION_SUMMARY_PREFIX + summary + COMPACTION_SUMMARY_SUFFIX` 的一条 user 消息，
`compactionSummaryOf` 的 `startsWith` + `endsWith` 不变——多处消费（infra 投影、context 切口、
session 标题、web 卡片，以及根门面给冒烟的导出）一个都不用动。

事件形状不变：`compaction` 的 `summary` 字段现在是**最终检查点正文**（含各块），`compaction_failed`
多一条「没变小」的 message 文本；`tokensBefore` / `contextTokens` 仍是消息自己的估算，`summarized`
仍是被摘要的消息条数。摘要调用的花销仍折进账本用量。客户端不改。

## 后果

- **压缩请求与普通请求共享前缀**：system 文本、工具声明、缓存保留策略、消息逐条相同，只在尾部多一条
  指令。prompt cache 的先验因此命中；代价只是末尾指令那几个 token，而不是整段历史按全价重发。
- **压缩后模型看到的东西变了**：除了摘要，还能看到用户原话（逐字，跨多次压缩也带着）、已加载技能
  正文、最近读过的文件（上限内带正文，超了或改过只带路径）。「最贵的那几样」不再压一次忘一次。
- **检查点有硬上限**：四块合计不超过触发线的十分之一（2k–20k token），摘要正文计入其中；再加一道
  「没变小就不写」的闸门，压缩不会「压完还要重来」。
- **重复计费被挡住**：项目指示与技能清单每请求重来，**不写进检查点**；写进去等于每次请求重复计费。
- **失败出口收敛**：`error` / `length` / abort / 妄图调用工具 / 空摘要 / 没变小，全部经
  `ContextManager.prepare` 收成 `compaction_failed`（或按 abort 静默），账本原样，运行继续。
- **界面与账本同源**：`compaction` 事件的 `summary` 就是模型看到的检查点正文，卡片照旧显示它，排查
  「它为什么忘了」时有据可查；账本 entry 的 `summary` 是同一段文本，重启、分支、旧会话零迁移。
- **压缩请求不再更便宜**：它输入的就是这一轮本来要发的全部内容（外加一条指令），省下的不是输入
  token，而是缓存读回——第一次压缩之后，前缀部分按缓存价计。
- **项目指示收窄是可感知的行为变化**：cwd 在仓库子目录时，仓库根的 `AGENTS.md` 不再进入请求。规则
  来源变可预测，代价是用户得把规则放到工作目录本身。
- **多次压缩仍会退化**：摘要是摘要的摘要，四块的预算与闸门只压住体积，压不住信息损失；这是已知的、
  写下来的代价，不是遗漏。
- **「先 read」强指令可能被模型忽略**：它是一句 prompt，不是机制；正文是否真的被读，要看实际会话。

## 不可逆性与代价

改回来要动：`context/checkpoint.ts`（整个组成半）、`context/compaction.ts` 的 `compact` 与两段指令、
`context/manager.ts` 的 `prepare` 传参、根 `types.ts` 的 `ContextRequest` 与
`pairLateToolResults`、`agent.ts` 的 `prepareRequest` / `compactFor` / 探针 `compact`、
`skill/manager.ts`、`systemprompt/system-prompt.ts`、infra 的 `collect` / `collectSkills`、两份假件
与全部相关冒烟，以及六份文档（本 ADR、architecture.md、CONTEXT.md、AGENTS.md、0053 的注记、
`docs/notes.md` 的核对结论）。盘上格式不必迁移，但**已经写下的检查点会多出四块标签**——回退实现
会把它们当普通摘要正文读，信息还在，只是不再续传。

代价四条：

1. **检查点文本是给模型看的协议文本，没有转义**。正文原样写进标签之间；若一段正文里出现字面的
   `</user-message>`、`</skill>` 或 `</file>`，解析会提前收尾、后续条目读不出来。只影响续传的选取，
   拼装本身不受影响；转义会把模型读到的正文改掉，所以有意接受。
2. **预算是共享的一份**。摘要正文不截、又计入总量，所以一份很长的摘要会挤掉三块的空间；三块之间的
   40 / 35 / 25 只是初始份额，不是保证。压到极限时用户原话至少留两条，其余可以只剩路径。
3. **项目指示的收窄是一处能力损失**。从前在子目录里也能拾取仓库根的规则，现在不能；要恢复得把文件
   放到工作目录，或者以后另做「路径限定规则」。
4. **压缩请求携带完整工具声明与前缀**。它比旧那只「空 tools + 专用 system」的请求更大，收益依赖
   provider 真的按前缀命中缓存；缓存失效（例如很久没有请求）时，这次压缩就是一次全价的大请求。

## 被取代的是什么

这篇取代的不是某条 ADR，而是下面这些**现役文档与实现的旧口径**：

- **「摘要不逐字保留任何东西」**（architecture.md §压缩）：保留项如今进检查点四块；切点仍只落在
  turn start、仍只保留在飞那一轮——后半句不变。
- **摘要专用 system prompt + `<conversation>` 序列化 + `<previous-summary>` 内嵌**：三者一起退场，
  内容并入末尾指令。
- **压缩请求 `tools: []` 与 `cacheRetention: "none"`**：改成同一份工具声明与运行默认缓存策略。
  [ADR-0053](0053-model-port-the-only-road.md) 决定 2 的「谁决定」不变，变的只是那个实参的值——该篇
  已加注记。
- **「点名即装载 / 展开」**：这是实现层的加法，从未写进 ADR-0042；现在回到「清单 + 模型自己
  `read`」，并补一句强指令。ADR-0042 的清单形状因此被**恢复并澄清**，不是被取代。
- **`collect(cwd)` 沿祖先收集**：收窄成当前工作目录一层；ADR-0096 的「每请求前置、不进账本」不变。

## 被放弃的选项

- **技能正文进 system prompt**（spec 点名的替代之一）。这样正文每请求都在、压缩也够不着，看起来
  最省事；否决它有三个理由：它**每请求重发**（技能越多，固定成本越大，且与「运行面整轮冻结」的
  纪律冲突——正文可能在运行中途被编辑）；压缩**够不着**它，于是它永远占着窗口，不能按需腾地方；
  它与 **ADR-0042 的清单形状冲突**——0042 定的是「prompt 只放清单与路径，正文由模型用现成的 `read`
  取」，把正文塞进 system 等于把 0042 的整个取舍推翻，而换来的只是省一次 `read`。
- **保留原工具结果**（spec 点名的另一个替代）。让 `read` 的结果原样留在上下文里，比转写进检查点更
  「保真」；否决它：结果正文会**把刚腾出的空间又吃回去**（压缩的意义就没了，尤其 `read` 大文件），
  而且工具结果消息身上只有调用 id、没有路径，要保留就得**反查扫账本**、把「哪些结果指向哪个文件」
  重新算一遍——那正是检查点在选取时做一次就够的事，还要为每个结果付一份常驻 token。
- **把摘要指令留在 system**（旧形态的另一半）。system 从第一个字节就与普通请求不同，前缀必然作废；
  指令挪到末尾只多一条消息，前面全部可复用。
- **保留 `cacheRetention: "none"`**：前缀相同也不会读缓存，第一步的收益等于零；省略即 `"short"`，
  与引擎请求一致。
- **尾部保留最近 N 轮对话**：不在本次范围。本设计用「用户原话逐字进检查点」覆盖意图，不引入 tail
  预算——tail 会让检查点体积随轮数不可控，也会让「压缩之后数组是什么形状」多一个变量。
- **把四块拼成一条纯文本注释而不是标签**：模型读起来一样，但跨压缩续传要靠标签把技能与文件条目
  抠出来；标签同时让检查点在 wire 上仍是一条普通的 user 消息，账本零改形。

## 没有被取代的

- **[ADR-0037](0037-context-split-from-session.md) 的切点与标签**：检查点标签住根 `types.ts`、
  `prepareCompaction` / `findCutPoint` 的规则、`ContextManager` 三段阶梯与记录动词全不动；切点仍
  只落在 user 消息（turn start）上。
- **[ADR-0042](0042-skills-subpackage.md) 的清单形状**：prompt 只放名字 + 描述 + 路径，正文由模型
  用现成的 `read` 按路径取，不加专用工具。本篇是把它**恢复**到字面，不是取代。
- **[ADR-0048](0048-instructions-manager.md) 的收取时机**：`instructionsForRun` 仍在进入循环之前
  一次收完；磁盘上的编辑在下一次运行生效。
- **[ADR-0051](0051-compaction-measures-whole-request.md) 的整请求口径**：触发线量的仍是消息 +
  `overheadTokens`；项目指示与工具声明都计入；`tokensBefore` / `contextTokens` 的报数含义不变。
- **[ADR-0053](0053-model-port-the-only-road.md) 的选项族**：`ModelPort.request` 仍是唯一正路，
  `ModelPortRequestOptions` 仍是 `apiKey?` / `signal?` / `maxTokens?` / `cacheRetention?`；变的只是
  摘要调用方不再传 `cacheRetention`。
- **[ADR-0081](0081-context-is-the-run-window.md) / [0082](0082-runinput-retired-two-arguments.md) /
  [0084](0084-run-ledger-is-a-parameter.md) 的窗口**：`Context` 仍是运行窗口、`messages` 仍是账本
  投影的同一只数组、压缩仍由 `prepareRequest` 把窗口重新指向新视图；账本仍是运行实参。
- **[ADR-0096](0096-project-instructions-arrive-as-a-context-message.md) 的前置消息**：项目指示仍是
  每请求前置的第一条 user 消息、不进 system prompt / 账本 / 快照；本篇只改它**从哪一层收集**。
- **[ADR-0097](0097-message-carries-its-entry-id.md) 的行地址**：消息仍自带 `Message.id`，检查点
  消息仍没有 `id`、行地址仍由 `checkpointRowId` 持有。
- **账本格式与施加半**（[ADR-0008](0008-session-two-file-format.md)、
  [ADR-0035](0035-ledger-sinks-below-port.md)）：entry 形状、标签、版本、投影、分支与旧会话全部
  不动，零迁移。
- **运行级冻结与顺序**（[ADR-0069](0069-run-settings-frozen-per-run.md)、
  [ADR-0095](0095-recovery-before-prompt-fold.md)）：骨架与工具面整轮冻结；恢复遍仍排在 prompt
  折叠之前。
