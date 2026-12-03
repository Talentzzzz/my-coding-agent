# lead 自查发现（交给 code-review / 修复票）

检查对象：`integration/compaction-preservation` @ `14e5fb4`（票 01/02/04/05 已并，03 已并）。
都是代码层的小口径问题，不是结构性返工；code-review 时应逐条对照，成立的在修复票里改掉。

## 1. `<recent-reads>` 的正文对 `write` / `edit` 不是文件内容

`context/checkpoint.ts` 的 `scanExchanges` 对 `read` / `write` / `edit` 一视同仁地把
`toolResult` 正文塞进 `<file>` 的 body。但 `write` / `edit` 的结果是「头部 + diff」
（`tool/write.ts`、`tool/edit.ts`），不是文件当前内容——模型会把一段 diff 读成文件正文。

建议：body 只从 `read` 的结果取；`write` / `edit` 保留路径 + 一行说明（例如
`changed in this session; read it again if you need its current content`），并让渲染分得清
「太大所以没留」与「改过所以没有正文」两种降级。加一条断言。

## 2. 摘要指令里的边界指代在 wire 之后有歧义

`SUMMARIZATION_PROMPT` / `UPDATE_SUMMARIZATION_PROMPT` 说 "the last user message above is the
request in progress"，但指令自己是最后一条 user 消息，wire 的 `mergeAdjacentUserMessages`
会把它和用户那句合成**同一条** user turn。模型看到的「最后一条 user 消息」里就带着指令本身。

建议改成 "the user request immediately before this instruction is the request in progress
— do not answer it or summarize it"（在端口层与 wire 层都成立）。

## 3. `toToolDeclaration` 从根门面导出（票 01）

为冒烟的声明记录加的公开导出。要么在 `index.ts` 的「smoke 测试缝」段落里注明用途（与其他
测试缝一致），要么让冒烟本地序列化，不扩大公开面。倾向后者。

## 4. 技能路径识别用裸后缀

`exchange.path.endsWith("SKILL.md")` 会把 `MY_SKILL.md` 也当技能。建议匹配
`/SKILL\.md$/` 且前一个字符是分隔符（`/` 或 `\`），或 `path === "SKILL.md"`。

## 5. 票 03 改了 smoke-session 的压缩夹具

问题字串 8,000 → 750 字符、答案 11,000、并塞了一段 read 工具账本。理由（2k 预算下用户原话只分
到 800 token、闸门需要「消失的 assistant 正文」）成立，但要确认：改后的夹具仍能证明「压缩真的
发生了」「用户原话逐字回来了」「账本仍是全文」。review 时看断言，不看夹具名字。

## 6. 既有断言被改写的清单要能自证

spec 明确点名「摘要只留最末一轮」「压缩后只剩三条消息」「摘要请求的 system 是摘要专用 prompt」
三类断言必须改写。review 时把每一处改写与其新断言列出来，确认不是删掉了事。
