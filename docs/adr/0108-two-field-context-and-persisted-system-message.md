# 0108：`Context` 只剩两半，system prompt 落成账本第一行

日期：2026-12-02 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；九条核心 smoke 与
`smoke-prompt-content` 全绿，逐条见「验证」）

编号说明：`0107` 是落笔时的最高号，本篇取 `0108`。

注记（2026-12-02）：system prompt「落不落账」的判据随
[0111](0111-birth-belongs-to-the-port.md) 从「袋是否已诞生（`fileCreated`）」换成「链上有没有行」
（`session.entries.length === 0`）。行为上只有一处可见差别：`resetLeaf` 之后的新根现在也会落一条
system 行（此前只补进内存）；老会话（账本里没有 system 行、链上有行）仍只补内存，不迁移。

取代的：

- [0010](0010-llm-folded-into-core.md) **决定 3**（`Context` = `messages` + `system` + 必填
  `tools: Tool[]`）的字面：删掉 `system` 字段，`tools` 改名 `toolDefinitions` 且不再是可执行实例。
- [0071](0071-runinput-four-slots.md) / [0080](0080-runinput-frozen-half.md) / [0081](0081-context-is-the-run-window.md)
  里「窗口 = messages + system + tools」那句形状描述（窗口语义本身不变）。
- [0069](0069-run-settings-frozen-per-run.md) 与 [0038](0038-prompt-split-systemprompt-instructions.md)
  共同的隐含前提「system prompt 每次运行按活的设置与工具面重建」：现在它只在会话第一次运行时拼一次，
  之后从账本读。
- [0100](0100-compaction-reuses-the-request-prefix.md) 的「摘要请求带同一份工具实例数组」：实例换成
  工具定义（前缀逐字节相同这条不变）。

没有被取代的（读者不要顺手一起重开）：

- [0107](0107-running-window-is-the-context.md) 的窗口即事实、施加只有一份、两个写点先落账后改窗口。
- [0096](0096-project-instructions-arrive-as-a-context-message.md) 的项目指示走请求前置的 user 消息：
  它仍然每次运行都收、每次请求都前置，**没有**跟着 system prompt 一起冻结。
- [0011](0011-tool-manager-instance-table.md) 的实例表与「模型被告知什么与它可以执行什么」不变量：
  执行仍然回表解析，只是不再收随请求携带的实例。
- 盘上格式、版本、wire 帧与客户端：`Message` / `SystemMessage` 形状一行不改，新增的只是一条**本来就
  合法**的 `message` 行（role 为 `system`）。

## 背景

`Context` 曾经有三个字段：`messages`、`system`、`tools`。其中 `messages[0]` 其实已经是一条 system
消息（`prepareRequest` 拼出 header 后前置），传输层又优先读 `Context.system`——同一段 prompt 有两个
说法。`tools` 里装的是工具表的**可执行实例**，wire 只读其中 name / description / parameters，
`toToolDeclaration` 在 infra 侧再把可执行字段剥掉。

另一边，`buildSystemPrompt` 的环境段带着 `Today: <ISO 日期>`，而 prompt 每次运行都整体重建。跨天、
或跨一次工具/技能/审批设置的改变，同一会话的 prompt 文本就变了——provider 的 prompt cache 以它为首
段前缀，缓存随之作废。

这一版把两件事一起收口：

```
现在：  prepareContext 每次运行拼 prompt → Context.system + header
        Context.tools = 表里实例
之后：  会话第一次运行：拼 prompt → 写账本第一行；Context.messages[0] 就是它
        每次运行：从账本读那条 system；Context.toolDefinitions 只有三段声明
        执行：按名字回 ToolManager
```

## 决定

1. **`Context` 只有两个字段。**

   ```ts
   interface Context {
       messages: Message[];
       toolDefinitions: ToolDefinition[];
   }
   ```

   - `messages[0]` 是 system prompt（一条 `SystemMessage`）。它不在空间上另立字段：投影保证「账本里
     第一条 system 行」是窗口的第一个元素（`sessionViewOf` 把它提前），`prepareRequest` 直接取窗口
     首条作为请求的 `system`。
   - `toolDefinitions` 是 `ToolDefinition[]`：`name` / `description` / `parameters`，模型需要看到的
     全部。空数组合法；省略字段不合法。

2. **system prompt 从账本读，不每次重拼。**
   - 会话**第一次运行**时（`!session.fileCreated`、窗口里还没有 system 行）由 `prepareContext` 经
     `buildSystemMessage` 拼一次，`startRun` 用 `appendMessageEntry` 把它写成账本第一行——也就是这次
     出生的第一个行。
   - 此后每次运行，`getInitialSystemMessage(窗口.messages)` 取到同一个对象，不再收技能清单、不再拼。
     `Today`、工具段、审批段都停在出生那一刻。
   - 本次变更之前写下的会话没有 system 行，且账本只增、无处可插：它们退回旧行为，在内存里补一条
     system 消息、不落账——每次运行重拼，行为与旧版一致。
   - 投影的规则是「第一条 system 行提到窗口最前」：出生写在最前的会话是 no-op；导入的、或更早写下的
     会话里 system 行在中间时也能被读到。更晚的 system 行保持原位。
   - 上下文阶梯**不折叠它**：`contextEntriesFrom` 在检查点之前单独领回链上的第一条 system 行，否则
     第一次压缩之后窗口就没有 prompt 了。`prepareCompaction` 也把「对话的开头」认在 system 之后，
     上一份检查点因此仍被识别出来（精修变体）。
   - 客户端面（`sessionSnapshot` 的 `messages` 与 `sessionHistoryPageOf`）滤掉 system 行：它不是一条
     对话 turn，不该在 transcript 里画成一大段正文；历史分页也不把它当一页。

3. **对话中段的 system 消息归 infra 判断。** domain 不感知模型支不支持这个位置：
   - `AnthropicMessagesCompat` 新增 `supportsSystemMessages`（默认 `false`）。
   - wire 把窗口首条 system 放进请求顶层的 `system`；其余 system 消息：
     - `true`：原样以 `role: "system"` 发在它在数组里的位置（provider 的扩展，SDK 类型里用一次转型）。
     - `false`：正文按顺序并进顶层 `system` 文本（`\n\n` 分隔），对话里删掉它们。
   - `transformMessages` 不再假设「system 只可能在开头」；`convertMessages` 收一个
     `supportsSystemMessages` 标志。

4. **工具声明与执行分家，执行按名字。**
   - `ToolDefinition` 是 `Tool` 的父类型（`Tool extends ToolDefinition`，再加 `constrainedSampling`、
     `label`、`outputSchema`、`execute`、`replay`、`executionMode`）。
   - `ToolManager.definitionsOf(names)` 取代 `select(names)`：按活跃名单投影成定义数组，`parameters`
     每次深拷贝，请求与表上的实例不共享可变对象。
   - 批次入口从收 `declaredTools: Tool[]` 改为收 `toolDefinitions: ToolDefinition[]`：
     `validateCall` 先在本轮定义里按名判活，再 `get(name)` 回表取实例校验 schema；串行/并行判据也按
     名字回表读 `executionMode`。生产代码唯一的 `Tool.execute` 调用点仍是
     `ToolManager.executePreparedToolCall`（ADR-0011）。
   - `toToolDeclaration` 改名 `toToolDefinition` 并返回真正的 `ToolDefinition`（不再靠 `as unknown as
     Tool` 的谎言旅行）。

5. **`RequestPrefix` 跟着改。** `messages` 仍装「开头 system + 项目指示」，`tools` 改名
   `toolDefinitions`。`requestMessagesOf` 只把前缀已经携带的**那条**开头 system 从窗口里去掉，不再
   过滤所有 system——中段那几条要交给 infra 判断。

## 后果

换来的：

- **prompt 前缀跨运行逐字节稳定。** 同一会话的 system prompt 只写一次，prompt cache 不再因为跨天或
  工具/技能设置变化而整段失效。
- **`Context` 只有一个 system 说法。** 不再有「`Context.system` 与 `messages[0]` 谁优先」的问题，
  传输层也不用 `context.system ?? getInitialSystemMessage(...)` 的回落。
- **请求负载只有声明。** `Context.toolDefinitions` 里根本没有 `execute`；「请求不携带可执行字段」从
  约定的剥声明变成结构事实。

背上的（逐条是代价，不是附带说明）：

- **system prompt 停在出生那一刻。** 之后改工具集、审批、技能、cwd，已有会话的 prompt 都不会更新；
  `/技能` 点名也不再给已有会话补「先 read」的强指令。要新 prompt，就开新会话（或等将来做一次显式的
  「重建 prompt」命令）。
- **`Today` 也是一样。** 长会话里的模型会一直以为今天是会话出生那天。
- **出生多一次写。** 会话第一次运行写两行（system、首条 user）。若首条 user 的写入失败，盘上会留下
  一对只有 system 行的会话文件（此前失败的出生不留文件）——扫描视它为合法配对、侧栏显示「新会话」。
- **legacy 会话不迁移。** 旧文件没有 system 行，每次运行在内存里重拼；要落成账本得手动重写文件。
- **`resetLeaf` 的分支没有 system。** 新根之后重开这一支会走 legacy 回落（内存重拼），不再有持久化
  的 system 行。

## 不可逆性与代价

回滚意味着：把 `Context.system` 与 `tools` 装回去、把 `prepareContext` 的每次重拼装回去、把
`ToolManager.select` 与批次的 `Tool[]` 签名恢复、把 infra 的 system 合并分支删掉、把
`toToolDefinition` 改回 `toToolDeclaration`。机械但面广；而「同一段 prompt 跨运行稳定」这条一旦用
过就不会想丢——它正是这一版存在的理由。

**永久的部分**：system prompt 是窗口的第一个元素、也是账本里的一条消息行；工具请求只带声明、执行按
名字回表。

## 验证

- `npm run check` 四步全 exit 0（两次 `tsc` + token 审计 `137 defined, 111 referenced` + 分层守卫
  `ok`）。
- 核心 smoke 实跑 exit 0：`smoke-session` / `smoke-sessions` / `smoke-tools` / `smoke-ledger-view` /
  `smoke-branch` / `smoke-approval` / `smoke-resume` / `smoke-replay` / `smoke-instructions-nested` /
  `smoke-prompt-content` / `smoke-subscribe` / `smoke-approval-queue` / `smoke-approval-recovery`。
  既有红与改动前同色：`smoke-stream` 3、`smoke-boot` 1、`smoke-projection` 1、`smoke-liveness` 1。
- **新增/改写的断言**：
  - `smoke-prompt-content` 改为断言 system prompt 在出生时冻结（第二次运行与第一次逐字节相同，之后
    安装的技能与点名都不改写它）；「消息前不重拼」因此有真实运行的证据。
  - `smoke-instructions-nested` 的「窗口 == 重放投影」比较先摘掉投影开头那条 system（它由请求前缀
    携带）。
  - `smoke-sessions` 的出生计数与 fork 前缀跟着 system 行 +1。
  - `smoke-session` 的压缩夹具改为「非 system 的对话仍在线下，含 prompt 的窗口越线」。
- **一次独立的闭环验证**（`.scratch/context-system-tool-definitions/verify.ts`，不入 `check`）：
  账本第一行是 role `system` 的消息、请求 `messages[0]` 与它逐字段相同、只写一条 system 行、两次请求
  的 system 文本逐字节相同、`Context` 键恰为 `messages` / `toolDefinitions`、定义键恰为
  `name` / `description` / `parameters`；infra 两分支各跑一次真 `buildParams`（截获 fetch body）：
  不支持时顶层 `system` 含 `ROOT PROMPT\n\nMID RULE` 且对话无 system，支持时对话里保留 `role:
  "system"` 而顶层只有开头那条。
