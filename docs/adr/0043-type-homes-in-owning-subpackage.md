# 0043：类型归家——单主子包的类型住该包的 `types.ts`，根共享内核只留跨子包词汇

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 全绿——两处 tsc、tokens、五模块 R1、
八子包 R2/R3；`smoke:boot` 全绿）
恢复 [0033](0033-per-package-types.md) 的搬移规则：撤回 2026-11-22 「类型归拢」把**单主子包**
的类型收进根 `types.ts` 的那一半——那一步越过了 0033 的「内核只收跨子包/跨包词汇」边界；
「跨子包词汇住内核」的共享内核规则本身原样成立。

> **被 [0055](0055-model-subpackage-and-one-types-home.md) 取代**（2026-11-24）：那篇把「单主子包
> 的类型住该包自己的 types.ts」整条撤掉——七个单主子包的 types.ts 已并入根 `agent/types.ts` 并
> 删除，根那份是 agent 包唯一的类型之家。本片的**出发点**（「跨包共享」与「上层消费」不是一回事）
> 与它撤回 2026-11-22 归拢的判断仍然成立；被取代的是由此推出的住址结论。

## 背景

2026-11-22 的类型归拢把 agent 根八个文件的导出类型**连同子包词汇**一起收进了根 `types.ts`——
会话行/分支族（SessionMeta / SessionInfo / BranchPoint / SessionRow 一族）、hooks 契约
（HookMap 一族）、diff 报告（DiffLine / FileDiff）、重试策略（RetrySettings）都离开了各自的
属主。结果是根 `types.ts` 膨胀到两千行，而读者想找「一个 session 的行长什么样」必须去 agent 根
找，session 包自己的 `types.ts` 只剩两个构造端口。这与本仓库「文件名 = 主角类型」的包内惯例
（`session.ts` 之于 `Session`）相反：类型的家不在定义它、演化它的那个包里。

归拢的原始动机是 ADR-0033 的共享内核：被多个子包消费的定义独占在根，子包互不 import（R2）。
但那条纪律只对**真正被多个子包消费**的词汇成立——消息与 tool result、`Tool`、模型事实族。把
「只有 session 自己说、上层消费」的行词汇也收进根，是把「跨包共享」与「上层消费」混为一谈。

## 决定

**判断标准只有一条：谁以这组类型为自己的语言，定义就住谁的 `types.ts`；只被上层（编排层、
case / infra / web）消费的，归定义属主的子包；被两个以上子包消费的，留根共享内核。**

1. **迁入 `session/types.ts`**：`SessionMeta`、`SessionInfo`、`BranchOption`、
   `BRANCH_LABEL_MAX`、`BranchPoint`、`SessionRef`、`SessionRow`、`SessionRowPatch`、
   `DirectoryGroup`、`SessionAppendResult`、`LedgerSummary`。消费者改从属主导入：编排层
   （`agent.ts`、`agent-repository.ts`）import `./session/types.ts`，case / infra / web 经包出口
   `@my-agent/domain` 拿到同一批名字。
   **例外**：`SessionLedgerView` 留守根——context 子包也消费它（`ContextManager` 的进件），
   R2 不许子包互指，跨子包词汇只能住根。
2. **迁入 `hooks/types.ts`**：`HookMap`、`HookName`、`HookEvent`、`HookResult`、`Hooks`。
   `registry.ts` 从同包导入；编排层（`agent.ts`、根 `types.ts` 的 `AgentConfig` 与工具链裁决
   签名）type-only 导入。hooks 契约是编排层与宿主的契约，但它的属主是 hooks 包——ADR-0041
   「本包因此没有自己的 types.ts」随之作废。
3. **迁入 `tool/types.ts`**：`DiffLine`、`FileDiff`——报告由本包的 diff 算法产出，case/protocol
   转发给 web，`diff.ts` 从同包导入。
4. **迁入 `llm/types.ts`**：`RetrySettings`——所有权本就随模型簇归 `ModelManager`（ADR-0028），
   归拢时滞留了根。`model-manager.ts` 从同包导入。
5. **留守根 `types.ts` 的**（跨子包消费，R2 决定）：
   - 消息与 tool result 词汇（session / context / tool / hooks 五方消费）；
   - `Tool` 与 `ToolRunContext`（llm 读声明半、引擎执行另一半、context 的 spill 消费
     `ToolResultContent`）；
   - 模型事实族（`ModelConfig` 被 session-manager 与 context 的压缩消费——后者自
     [0052](0052-model-port-and-context-convergence.md) 起只收配置行这个**值**、不再经根转发
     `Model` 对象，模型调用走根 `model-port.ts` 的兄弟端口；`Api` / `Model` 的 context 消费
     随 Summarize 接缝退场消亡）；
   - `QueueMode`（session 的默认值簇与根的队列、设置三方）、压缩检查点标签（context / session /
     infra 三方）、`ARG_TRIM_*` 政策（context / infra）、`contentText` / `uuidv7` /
     路径语义（多子包）；
   - 编排层自己的契约（运行事件、live 半、快照族、设置形状）——它们本来就没有子包属主。

## 后果

- 根 `types.ts` 从 2005 行降到约 1500 行；「找 session 的行词汇」的答案是 `session/types.ts`，
  与 `Skill` 之于 `skill/types.ts`、`ProjectInstructionFile` 之于 `instructions/types.ts` 同一纪律。
- R2 的机械守卫不变：子包仍然互不 import，session 的行词汇被 context 需要的那一个
  （`SessionLedgerView`）留根正是这条纪律的代价——它买来的是子包之间零耦合的可枚举性。
- 包出口 `@my-agent/domain` 的名字集合不变：case / infra / web / trigger / app 零改动。
- 方向仍然单向：子包 → 根（类型），根 → 子包（type-only），上层 → 包出口。没有新的环。
