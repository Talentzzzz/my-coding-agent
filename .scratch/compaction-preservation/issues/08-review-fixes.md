# 08：code-review 修复

Status: resolved

Blocked by: 07

Type: task

## 范围

两轴 code-review 在 `integration/compaction-preservation`（fixed point `master` 113b6e2）上提出的
全部问题，一次改完。**没有新功能**；行为只按第 1 条改变（续传用户原话），其余是口径、命名与一致性。

先读：`decisions.md`、`issues/01..07` 的 `## 结果`、`lead-findings.md`、新的
`docs/adr/0100-compaction-reuses-the-request-prefix.md`。

## 必修（spec 轴：缺的与错的）

1. **用户原话要跨多次压缩存活**（用户故事 3/4、问题陈述第 1 条）。现在
   `buildCheckpoint` 只从本次 `messagesToSummarize` 扫 user 消息，而第二份检查点把它们折进了
   第一份的摘要散文——压三次之后原话就没了。做法与技能/文件同一条：`checkpointBlocksOf` 既有的
   续传解析加一项 **`users`**（解析上一份检查点的 `<user-messages>`，跳过 `<user-message omitted="N"/>`
   标记），`buildCheckpoint` 把它排在新扫到的前面（更旧）、按**逐字文本**去重（先出现的留下），
   再一起截断。加断言：连压两次之后，第一次的用户原话仍逐字出现在第二份检查点的
   `<user-messages>` 里。
2. **回归断言缺失**（spec「不触发压缩的会话，请求与今天逐字节相同」）。在 `smoke-session` 加一条：
   一个远在触发线下的普通会话，它的请求消息数组**逐条等于** `header + 账本投影`（深度相等、
   `structuredClone` 比较），`tools` 数组逐项相同，`cacheRetention` 为 `undefined`，且没有任何
   一条消息含检查点标签或摘要指令。literal 跨分支 golden 不可表达，这条锁的是"形状与字节都没被
   压缩路径碰过"。
3. **去重键按路径字符串**（spec「同一份 `SKILL.md` 只留最近一次加载」）：`./src/a.ts` 与
   `src/a.ts`、`src\\a.ts` 与 `src/a.ts` 会各留一条。加一个**只做字符串归一**的键
   （`\` → `/`、去掉开头的 `./`、合并连续 `/`），技能与文件都用它；跨盘/相对绝对不统一
   （context 包没有 cwd），在注释里写清这条边界。
4. **小窗口下预算地板吃掉预算**：`checkpointBudgetFor` 的地板固定 2_000，而 4k 窗口的触发线只有
   2_048——检查点几乎必然过不了闸门。改成按触发线缩放：`floor = min(2_000, floor(threshold / 4))`，
   `budget = max(floor, min(20_000, floor(threshold × 0.1)))`。同步 ADR-0100 的数字表与断言。
5. **`write` / `edit` 的结果不是文件正文**（`lead-findings.md` 第 1 条）：它们是「头部 + diff」，
   塞进 `<file>` 的 body 会被读成文件内容。body 只从 `read` 的结果取；`write` / `edit` 只留路径，
   并用一个可见的降级说明区分「改过、需要时重读」与「太大没留」。
6. **指令的边界指代**（`lead-findings.md` 第 2 条）：wire 会把指令与用户那句折成同一条 user turn，
   "the last user message above" 于是指向含指令自己的那条。改成
   "the user request immediately before this instruction is the request in progress"。
7. **`smoke-tools.ts` 那条旧口径注释**（"Nothing is kept verbatim" / "nothing left but the turn it
   kept"）：断言本身测的是记录动词的视图（检查点 + 保留段 = 3 条），保留；注释改写，说明"逐字保留"
   发生在检查点的文本里，不在记录动词的条数里。

## 必修（standards 轴）

8. **公开面**：`toToolDeclaration` 不该为冒烟从根门面导出。`compact()` 改为把**原始工具实例**交给
   端口（与引擎同形，wire 在 infra 侧自己削声明，结果字节相同）；测试缝改记 `context.tools` 原样
   （实例同一引用，`JSON.stringify` 可比），删掉这个导出。
9. **类型之家**：`CheckpointInput` / `LoadedSkill` / `ReadFile` / `CheckpointBlocks`（改名为
   `CarriedBlocks`）搬进 `packages/domain/src/agent/types.ts`；`checkpoint.ts` 只留函数。
10. **模块环** `compaction.ts ↔ checkpoint.ts`：把纯测量（`estimateTokens`、`estimateTextTokens`、
    `messageCharacters`、`ESTIMATED_IMAGE_CHARS`）搬进新的 `context/tokens.ts`；
    `checkpointBudgetFor` 搬到 `compaction.ts`（它读触发线）。依赖变成
    `compaction → checkpoint → tokens`，无环。`index.ts` 的导出名不变。
11. **重复的请求装配**：`agent.ts` 与 `compaction.ts` 各写一遍
    `[...header, ...pairLateToolResults(去掉 system)]`——抽一个函数（`types.ts` 或
    `model-wire.ts`，与 `pairLateToolResults` 同处），两处调用。字节一致正是这次改动的要害，
    不要留两份。
12. **数据团**：`header` + `tools` 总是一起旅行（`ContextRequest`、`compactFor`、`compact` 六七个
    位置参数）。收成一个 `RequestPrefix { messages, tools }`（`types.ts`），
    `ContextRequest.prefix` 与 `compact(prefix, messages, …)` 都收它。
13. **命名**：`CheckpointBlocks` → `CarriedBlocks`；`skillsForRun` 的 `designated` →
    `designatedNames`；`<user-messages>` 的解析结果用 `users`。
14. **注释引用**：新增代码注释里引 "票 01/02/03" 的地方改为引 `ADR-0100`（票号对未来的读者没有
    信息）；保留 decisions 引用只在内部讨论性注释里，且至少与 ADR 并列。
15. **注释语言**：`smoke-session.ts` 新增的英文文档注释（"The messages the request carried…" 等）
    改成中文——`AGENTS.md` 的约定是源码注释用中文（断言 label 的英文混排是既有风格，不动）。
16. **引号**：`smoke-skills.ts` 新增的单引号字符串改成双引号（必要时转义）。
17. **文档一致性**：`docs/architecture.md` 的 context 段落与目录树补上 `checkpoint.ts`（以及
    `tokens.ts`）；`CONTEXT.md` 的 context 条目同样；ADR-0100 的预算数字与「续传」一节按第 1、4 条
    更新（续传现在也带用户原话；地板公式变了）。
18. **陈旧契约注释**：`packages/domain/src/agent/model-wire.ts:395` 附近仍写着"摘要显式传
    `cacheRetention: \"none\"`"，改成"省略即实现缺省"。
19. **技能路径分类**（lead-findings 第 4 条，合并前由 lead 提升进本票）：`endsWith("SKILL.md")` 会把
    `MY_SKILL.md` / `NOTSKILL.md` 也当技能。改为在 `pathKeyOf` 归一后的形式上判断：**恰好是
    `SKILL.md`，或以 `/SKILL.md` 结尾**；名字仍取父目录（裸 `SKILL.md` 回落成路径本身）。断言：
    `notes/MY_SKILL.md` 与 `skills/review/SKILL.md` 同夹具 → 恰好一条技能（真的那条），另一条只作为
    普通文件出现在 `<recent-reads>`。

## 不改（写进票里作为判断）

- **摘要正文不设独立预算**：它受模型的输出上限约束，截断模型写的摘要等于撒谎；总量闸门已经兜住。
  ADR-0100 已记录这条取舍，保持。
- **断言 label 的英文**：`smoke-session` / `smoke-tools` 既有 175 条英文 label，不在这张票里
  统一翻译。
- **`<user-message>` 正文里的字面闭合标签**：已知局限，已在 `checkpoint.ts` 文件头写明，不引入转义。

## 断言（新增或改写）

- 连压两次后第一次的用户原话仍在检查点里（第 1 条）。
- 等待/超过地板的小窗口：`checkpointBudgetFor(4_096)` 小于触发线的一半（第 4 条）。
- `write` / `edit` 的路径在 `<recent-reads>` 里、diff 正文不在（第 5 条）。
- 路径归一：`./src/a.ts` 与 `src/a.ts` 只留一条（第 3 条）。
- 不压缩的会话：请求逐条等于 `header + 账本投影`，无指令、无检查点标签（第 2 条）。
- `notes/MY_SKILL.md` 与 `skills/review/SKILL.md` 同夹具：技能块只有后者，前者只在 `<recent-reads>`
  （第 19 条）。
- 既有断言全部保持绿；既有的现役旧口径清零。

## 验收

```bash
npm run check
node scripts/smoke-tools.ts
node scripts/smoke-session.ts
node scripts/smoke-ledger-view.ts
node scripts/smoke-prompt-content.ts
node scripts/smoke-skills.ts
node scripts/smoke-resume.ts
node scripts/smoke-replay.ts
```

八条全 exit 0（`smoke-stream` / `smoke-projection` / `smoke:boot` 的既有红不归本票，见 07）。

## 结果

分支 `ticket/08-review-fixes`，commits `f338f38`（第 1–18 条）与 `2dc9a3e`（第 19 条，lead 合并前提升）；
基线 `19e9bca`，`git merge integration/compaction-preservation` 两次都返回 Already up to date，
合并后重跑验收仍全绿。

### 逐条处置

1. **用户原话跨压缩**：`checkpointBlocksOf` 多解析 `<user-messages>`（跳过 `<user-message omitted="N"/>`），
   返回 `users`；`buildCheckpoint` 把续传的（更旧）排在新扫到的前面、按逐字文本去重（保留第一次出现），
   再走既有的 40 条 / 份额 / 总量规则。断言：连压两次后第一段原话逐字仍在第二份检查点里；重复文本只写一次；
   往返解析出 `users`。
2. **回归断言**：`smoke-session` 新增 `exerciseUncompactedRequest`：两个请求逐条等于「骨架（只有
   system，无项目指示文件）+ 请求那一刻从盘上重放的账本投影」（`structuredClone` 深比较），工具数组逐项
   是工具表同一实例且两请求同元素，`cacheRetention === undefined`，消息里没有检查点标签与摘要指令，也没有
   `compaction(_failed)` 事件。
3. **路径归一**：`pathKeyOf`（`\`→`/`、去掉开头 `./`、合并连续 `/`）同时用于技能与文件的去重/合并键；
   注释写明不统一相对/绝对（context 包没有 cwd）。断言：`./src/a.ts`、`src//a.ts`、`src\a.ts` 只留一条。
4. **小窗口预算**：`checkpointBudgetFor` 改为 `max(min(2000, floor(threshold/4)), min(20000, floor(threshold*0.1)))`；
   断言 `checkpointBudgetFor(4096) === 512` 且小于触发线一半；ADR-0100 数字表同步。既有 canned 夹具窗口
   33_500（触发线 500 → 预算 125）随之把 fakeD 的第一问缩短，四块正文仍有位置。
5. **write/edit 正文**：body 只从 `read` 的结果取；`write`/`edit` 只留路径 + `changed="true"` + 一行
   `changed in this session; read it again if you need its current content`，与 `truncated="true"` 区分。
   断言：`<recent-reads>` 有两条路径、没有 diff 正文；读后被编辑的同一 `SKILL.md` 只留 `changed`。
6. **边界指代**：两段指令统一改成 “The user request immediately before this instruction is the request in
   progress — do not answer it or summarize it.”，其余文本未动。
7. **smoke-tools 旧口径注释**：改写成「逐字保留发生在检查点文本里，记录动词只回答切点之后的消息条数」；
   `messages.length === 3` 断言保留。
8. **公开面**：`toToolDeclaration` 从根门面删掉；`compact()` 与 fake 端口改记/传原始工具实例。**额外**：
   引擎的 `streamAssistantResponse` 原先也 `map(toToolDeclaration)`，为了让两条请求带同一组元素（
   ticket 说的「与引擎同形」）并兑现 `Context.tools` 的端口契约，一并删掉了那层映射；wire 本来就从实例读
   声明字段。`requestOverheadTokens` 仍用它量声明形状。
9. **类型之家**：`CheckpointInput` / `LoadedSkill` / `ReadFile` / `CarriedBlocks` 移入
   `packages/domain/src/agent/types.ts`；`checkpoint.ts` 只剩函数。
10. **模块环**：新增 `context/tokens.ts`（`estimateTokens` / `estimateTextTokens` / `messageCharacters` /
    `ESTIMATED_IMAGE_CHARS`）；`checkpointBudgetFor` 移到 `compaction.ts`；依赖 `compaction → checkpoint →
    tokens`，`npm run check` 的分层守卫绿。根门面导出名不变。
11. **重复装配**：新增 `types.ts` 的 `requestMessagesOf(header, messages)`，`agent.ts` 与 `compaction.ts`
    共用；`pairLateToolResults` 仍住同处。
12. **数据团**：`RequestPrefix { messages, tools }` 住 `types.ts`；`ContextRequest.prefix` 与
    `compact(prefix, messages, model, signal, modelPort)` 都收它；探针 `Agent.compact` / `maybeCompact` /
    smoke 的合成骨架同步。
13. **命名**：`CheckpointBlocks`→`CarriedBlocks`；`skillsForRun` 返回 `designatedNames`；解析结果 `users`。
14. **注释引用**：本特性新增/改写注释里的「票 01/02/03」改成 ADR-0100；其他特性的票号（模型端口
    票 01/02、删除/簿记票 03 等）原样保留。
15. **注释语言**：`smoke-session` 新增的英文文档注释改成中文（断言 label 的英文混排不动）。
16. **引号**：`smoke-skills` 新增的单引号字符串改成双引号转义。
17. **文档**：`docs/architecture.md` 的 context 段落与目录树补 `checkpoint.ts` / `tokens.ts`；`CONTEXT.md`
    的 context / compaction / 冻结半条目同步；ADR-0100 的预算公式与数字、续传一节（用户原话）、
    write/edit 降级、指令边界与 `RequestPrefix`/工具实例同步更新；`docs/adr/README.md` 未动。
18. **陈旧契约注释**：`model-wire.ts` 的选项族注释改成「`cacheRetention` 两边都不传，省略即实现的缺省」。
19. **技能路径分类**（lead-findings 第 4 条）：`checkpoint.ts` 的 `isSkillPath` 改为在 `pathKeyOf` 归一后的
    形式上判断（恰好 `SKILL.md` 或以 `/SKILL.md` 结尾）；`SKILL_FILE_SUFFIX` 常驻退场。断言：
    `notes/MY_SKILL.md` + `skills/review/SKILL.md` 同夹具 → 技能块恰好一条（`review`），`MY_SKILL.md`
    只作为普通文件出现在 `<recent-reads>`。ADR-0100 的来源列同步。

### 文件

`packages/domain/src/agent/{types.ts,agent.ts,model-wire.ts}`、
`packages/domain/src/agent/context/{checkpoint.ts,compaction.ts,manager.ts,index.ts,tokens.ts}`、
`packages/domain/src/agent/skill/manager.ts`、`packages/domain/src/index.ts`、
`scripts/{agent-internals.ts,fake-model-port.ts,fake-transport.ts,smoke-tools.ts,smoke-session.ts,
smoke-skills.ts,smoke-ledger-view.ts}`、`docs/architecture.md`、`CONTEXT.md`、
`docs/adr/0100-compaction-reuses-the-request-prefix.md`。

### 验证（worktree 根目录，全部 exit 0）

`npm run check`=0；`node scripts/smoke-tools.ts`=0；`smoke-session`=0；`smoke-ledger-view`=0；
`smoke-prompt-content`=0；`smoke-skills`=0；`smoke-resume`=0；`smoke-replay`=0。merge 之后重跑同一组仍全 0；
第 19 条落下后再跑 `npm run check`=0、`smoke-tools`=0、`smoke-session`=0（merge 返回 Already up to date 后重跑）。

### 偏差与判断（请 lead 过目）

- **#8 多改了引擎一段**：删掉 `streamAssistantResponse` 的声明映射（理由见上）。不改它就做不到「两条请求
  的工具数组逐项同一引用」，票里「与引擎同形」也不成立。
- **lead-findings 第 4 条已按 lead 指示提升为第 19 条**：上一轮曾按「行为只按第 1 条改变」判为另一张票；
  lead 在合并前把它提升进本票，已实现并加断言，分类改在归一后的路径上。
- **`decisions.md` §3 的固定 2_000 地板已过期**（本票第 4 条改了公式）：该文件是 lead 钉死的、本票不得
  编辑，故只在 ADR-0100 记新公式，请 lead 决定是否回写 §3。
- **#4 的夹具调整**：33_500 窗口的触发线 500 → 检查点预算 125，原四块夹具的第一问（200 字）会把预算
  吃光；把 fakeD 的第一问缩短，并加注释说明，断言意图未变。

