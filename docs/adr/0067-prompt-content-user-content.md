# 0067：用户输入的内容口径——入口收 `UserContent`，不收 `UserMessage`

日期：2026-11-27 · 状态：已接受，**已落地**（同日：两个 tsc、`check-tokens`、`check-layering` 绿；
新增 `smoke-prompt-content` 绿，`smoke-sessions` / `smoke-skills` / `smoke-subscribe` / `smoke-tools`
绿。`smoke-projection` 与 `smoke-api` 各一条红是票前既有——ADR-0064 / ADR-0066 已登记，与本篇无关）

## 背景

用户输入在这一层一直是 `text: string`：

```ts
createAndPrompt(cwd, text: string, options)
prompt(id, text: string, options)
```

而它下游的每一层早就不是文本了：`UserMessage.content` 是 `string | (TextContent | ImageContent)[]`；
`RunStart.prompt` 是 `Message`；`skillsForRun` 收 `Message`；wire 的 `anthropic-messages` 能把 image
block 直发给供应商；`read` 工具产出的图片走的是同一条形状。缺口只在入口：REST 的
`birthRequest` / `promptRequest` 只认 `text`，`Agent` 的两个入口只收字符串，所以图片永远到不了
账本——尽管账本、投影、wire 与窗口都准备好了。

同时，三个地方各手工拼同一条消息：`createAndPrompt`、`startPromptedRunOn`、`enqueuePrompt`。它们
都把 `role`、`content` 的单文本块与 `timestamp: this.nextStamp(session)` 写一遍。

## 决定

**入口收内容，不收消息。**

1. **词汇。** `UserContent = string | (TextContent | ImageContent)[]` 住 domain 根 `agent/types.ts`，
   `UserMessage.content` 改用它，门面导出。它是 `UserMessage["content"]` 的载荷词汇，不是账本记录。
2. **签名。** `createAndPrompt(cwd, content, options)` 与 `prompt(id, content, options)` 收
   `UserContent`。`role` 恒为 user、`timestamp` 由 `nextStamp` 盖住——两者都是编排层的不变量，
   调用方写不了；`UserMessage` 是账本类型，直接收它等于让 REST 客户端构造存储记录。
3. **一个构造点。** 私有 `userMessageOf(session, content)` 取代三处重复；字符串按既有约定去掉首尾
   空白、折成单个文本块，blocks 内容原样（账本形状与旧版逐字节一致）。
4. **空判定。** `isEmptyUserContent`：字符串去空白后为空、**且**一张图都没有才算空。两边的既有语义
   不变——出生抛错，`prompt` 静默返回（空输入不挪动选择、不碰会话）。
5. **REST 形状。** body 保留 `text?`，新增 `images?: { data, mimeType }[]`；两者至少一个非空。
   解析器（`trigger/controllers/requests.ts`）把每项补成 `{ type: "image", data, mimeType }`，
   并定死：MIME 限 `image/jpeg | image/png | image/gif | image/webp`；一条消息最多 6 张；单张
   base64 最多 2,600,000 字符（约 1.95 MiB 原始字节）；只收带补齐、不带 `data:` 前缀的 base64。
   解析后的请求形状（`BirthRequest` / `PromptRequest`）只带 `content`——客户端不写账本词汇。
6. **body 上限。** `MAX_BODY_BYTES` 从 1 MB 升到 16 MB：它现在是「一条消息 + 它随身的几张图」的
   总闸，单张与张数的上限在第 5 条。
7. **技能点名。** `/名字` 只从消息开头的文本里认：字符串内容，或 blocks 的第一个块（仅当它是文本）。
   展开只替换那一块，图片与其余块顺序不变。图片先到或没有文本时没有点名。
8. **压缩估算。** 图片按固定占位 4,800 字符（≈1.2k token）计入，与 infra 估算里的同名常量同量级。
   不数它会让塞满图的会话估成零、压缩永不触发。
9. **顺带修复的转发遗漏。** `AgentFileStore.collectSkills` 此前只转发 `cwd`，把 `designatedNames`
   丢了——点名技能的 `content` 从未被加载，`/名字` 在生产里其实一直没展开过。`SkillStore` 自己的
   smoke 直接调存储实现，所以从未变红。本次一并修好，由 `smoke-prompt-content` 覆盖。

## 后果

- **窗口客户端不变**：它仍发 `{ text }`（仍是合法的 body）。图片目前经 REST / curl 可达，窗口的
  附件选择与缩略图是后续票。
- **消息下行不变**：`Message`、wire 信封、账本行格式都没动；图片块本来就能下行，窗口也已经在画
  `[图片]`。
- **token 账变了一点**：带图消息现在会被压缩触发线计入。这是修 bug，不是新政策。
- **已知成本（本篇不解决）**：base64 原样进 `.jsonl`，写边界的超大结果归档只罩工具结果；带图
  消息在 baseline / history 上按整条传输，`WebSocketConnection` 的 4 MiB 写队列是真实约束。
  这两件事是「附件 UI」那张票要一起定的事。

## 不可逆性与代价

- 线上 body 新增两个可选字段，旧客户端不受影响；`BirthRequest` / `PromptRequest` 的内部形状换了，
  但它们的构造点只有解析器自己。
- domain 两个公开方法签名变更；仓库内的调用点（smoke、mount-session、controller）都仍传字符串，
  所以 `UserContent` 的 `string` 一半让它们零改动。
- 账本格式零变化：旧消息可读，新消息只是可能多出 image block。

## 没有被取代的

- **落盘点**：所有 user 消息仍在引擎的第一个取走点落盘（[ADR-0066](0066-prompt-written-at-first-drain.md)），
  202 的「已接受、运行已在飞」措辞不变。
- **模型的输入模态门**：`transform-messages` 对 `model.input` 不含 `image` 的模型用占位文本替换图片；
  这是既有的 wire 行为，不随入口形状改变。
- **写边界的归档政策**（[ADR-0049](0049-spill-decision-into-context-manager.md)）：只罩工具结果，
  用户附件不在其中。
- **`Message` 与账本行的形状**：入口收内容，不是为了改账本。
