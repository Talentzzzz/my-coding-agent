# 0040：设置组合折进编排层——`settings.ts` 退场，四个纯函数住它的唯一调用方

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 四棒绿——五模块 R1、六子包 R2、tokens
与两处 tsc；smoke-settings / smoke-sessions 绿，脚本一行未改）
部分取代：[0019](0019-settings-two-layers.md) 决定 1 的住址半（`Settings` 住「新文件
`settings.ts`」）与后果一节「解析语义集中在 `settings.ts` 一处可测的纯函数里」的文件字面

## 背景

0019 立组合视图时把它的家定成一个新文件：`Settings` 是两半组合出的有效视图，`resolveSettings`
是「这个会话此刻处于什么配置」的唯一答案，落在一处**纯函数**里——理由是它可测、可读、不欠任何人
状态。0028 把输入换成两个窄来源（`toolDefaults` / `modelView`）后，这个决定没动，文件的形状也没动。

落地至今这个文件是 114 行、四个导出、零状态：

- `approvalToolsOf` / `defaultToolNames` / `selectModelRow`——三个各十来行的取值半。
- `resolveSettings`——45 行的组合本体。
- **两个调用方，都在 `agent.ts`**：类上的 `resolvedSettings`（投影、审批读取、请求构建、prompt
  装配的共同读取点）与装配的 `assemble`（冷读路径）。
- **它不出包门面**：不被任何子包 import、不隐藏任何实现、不参与 R2 的边；`index.ts` 的 re-export
  只是为了两个 smoke 脚本能直接驱动这条解析链，与分层无关。

于是读者要在 `agent.ts` 与 `settings.ts` 之间来回跳：看 `resolvedSettings` 想知道「组合到底怎么
算」要开第二个文件，看完再跳回来。0039 已经为同一类账（`request-prompt.ts`：30 行、一个导出、一个
调用方）做过同样的裁决——胶水住在唯一调用点里，不单占一个文件。

## 决定

1. **删掉 `packages/domain/src/agent/settings.ts`**；四个函数就地住进 `agent.ts` 新增的一节
   「设置组合：会话侧与两个持有者的一次现读」，位置在「装配」节之前——`assemble` 是文件里第一个
   读它的地方，类上的 `resolvedSettings` 靠函数声明提升照旧可用。
2. **语义一字不动**：四个函数仍是纯函数（不读文件、不持有任何东西、产物只活在调用栈上）；模式指针
   的四种读法（缺席 / 内置「默认」/ 悬空但保留指针 / 命中预设）、审批「基线叠增量」、模型的四级
   回落链（记录的选择 → 设置默认 → 内置默认行 → 第一行）、无行应答时的占位行——全部原样。
3. **公开面零变化**：`index.ts` 仍导出这四个名字，只是来源从 `./agent/settings.ts` 改成
   `./agent/agent.ts`（并入既有的 `agent.ts` 导出块）。所以 `smoke-settings.ts` 与
   `smoke-sessions.ts` **一行都不用改**——测试驱动的仍是同一批纯函数，不升级成集成测试。
4. **同步指路的注释与文档**：`types.ts` 三处（`ModelView`、`Settings`、`GlobalSettings`）、
   `session/session-manager.ts` 的 `recordedSelectionOf`、`llm/model-manager.ts` 的
   `rowOrPlaceholder`、`docs/architecture.md` 两处（目录布局的 `agent.ts` 行、模型派生的那一段）。

## 后果

- **少一个文件、少一跳**：组合怎么算，从 `resolvedSettings` 往下翻（或在同一个文件的大纲里跳）就是
  答案，改回落链不必开第二个文件。文件头保留了「为什么这四条住在这里而不是单占一个文件」，读的人
  不会以为这是随手内联。
- **`agent.ts` 变长**：3295 → 3414 行。这已经是本仓库最长的文件，本条决定让它再长一点——这是真实
  的代价，不是零成本。缓解的是位置：新的一节有自己的章节头，排在装配节前，与
  「投影 / 引擎机件 / 设置组合 / 装配 / 两个出口」的既有骨架同构。
- **分层不变量不变**：纯函数住编排层（agent 根，不是子包）不产生任何跨包边；R2 的「子包互不 import、
  向上只许指 `types.ts` 与 `agent-repository.ts`」一个字都没动，`check-layering` 无需新规则。
- **可测性不变**：`smoke-settings` 拿到的还是四个纯函数，不构造 `Agent`、不碰 transport、不需要
  密钥——这是本条与「把 `resolveSettings` 做成 `Agent` 的私有方法」之间唯一的实质差别，也是没有选
  那条路的原因：私有方法会把一条纯函数测试变成集成测试，并让组合顺手够到 `this` 上的三个持有者。

## 不可逆性与代价

改回来要动：新开一个 114 行的文件、`agent.ts` 去掉一节并补一条 import、`index.ts` 换回来源、六处
注释与两处文档改回按文件名指路。这是一条**低不可逆**的决定，记下来的理由与 0039 相同：0019 明文把
「一处纯函数」写成了决定的一部分，不写这条，下一个人会以为两篇 ADR 互相矛盾。

真正的代价只有一条：设置组合的「家」从**按文件名能找到**变成**按大纲能找到**。所以章节头必须回答
三件事——它是谁、谁在读它、为什么它值得住在这里。

## 没有被取代的

- **0019 的组合视图本身**：唯一答案、每次现算的派生值、产物只活在调用栈上、从不进袋也不落盘。
- **0028 的归属表与输入换窄**：每簇一个持有者、一份自己的文件，`resolveSettings` 的输入是
  `toolDefaults` 与 `modelView` 两个窄来源。
- **0018 的指针语义**：会话只存模式指针与审批增量，指针悬空读作全局默认但指针保留。
- **`types.ts` 的 shapes 半**：`ModelView` / `Settings` 等形状仍住根 `types.ts`（ADR-0033），本条只
  搬运行期值。
