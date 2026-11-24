# 0039：prompt 的组合点就地住进 `prepareRequest`——`request-prompt.ts` 退回编排层

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 四棒绿——五模块 R1、六子包 R2、tokens
与两处 tsc；smoke-tools / smoke-sessions 绿）
部分取代：[0038](0038-prompt-split-systemprompt-instructions.md) 的决定 2 与「不可逆性与代价」第 2 条
（组合点住根 `request-prompt.ts`）
部分被取代：[0048](0048-instructions-manager.md) 决定 2 改了本篇决定 2 里「项目指示仍按请求现读
（磁盘上的一次编辑抵达下一个请求）」那半句——收取前移到进入循环之前一次，组合点仍住
`prepareRequest`

## 背景

0038 把 prompt 拆成 `systemprompt` 与 `instructions` 两个平级子包时，需要一处胶水把「端口收 → 折段 →
拼装」串起来：R2 不许子包互相 import，哪怕单向，于是那一行住到了 agent 根的
`request-prompt.ts`，并作为代价被点名记下——「根上多一个文件」「读者不该把它当第二个编排层」。

落地后看这个文件，它是 30 行、一个导出、一个调用方：

- **一个调用方**：`Agent.prepareRequest`，只有这一处。
- **四个参数全由调用方先算好**：`agentRepository`、`workDirAbsPath`、`toolNames`、
  `approvalTools`（后者是 `approvalToolsOf(resolved.approval)`，settings 知识归编排层）。函数自己不
  做任何决定，只把三次调用排了个顺序。
- **没有换来隔离**：它不是门面（不隐藏任何实现、不被任何子包 import，也不出包），只是一段在唯一
  调用点旁边就能站住的三行代码，被搬到另一个文件里。

代价读得出来：从 `prepareRequest` 跳到 `request-prompt.ts`，再跳回两个子包——两跳换零收益。0038
权衡时把这笔账记成了「胶水钱」，但它够不上一个文件。

## 决定

1. **删掉 `packages/domain/src/agent/request-prompt.ts`**；三次调用就地写进 `prepareRequest`：
   `agentRepository.collect(workDirAbsPath)` → `formatProjectInstructions(files, workDirAbsPath)` →
   `buildSystemPrompt({ workDirAbsPath, toolNames, approvalTools, projectInstructions })`。
   `workDirAbsPath` 提成一个局部变量，避免三次拼写 `session.settings.workDirAbsPath`。
2. **语义一字不动**：项目指示仍按请求现读（磁盘上的一次编辑抵达下一个请求）、审批映射仍由编排层
   在调用前算、工具集仍是本轮 `toolFace.names`、两半仍是纯函数、四段仍是同一个顺序。
3. **R2 的纪律不变，只是本轮不再为它付一个文件**：子包互不 import 仍然成立；编排层（agent 根，
   不是子包）是唯一能同时 import 两者的地方，而它恰好也是唯一调用点。这不是放行一条跨包边，是把
   胶水放在唯一合法且唯一需要它的位置。
4. **同步文档与注释**：`AGENTS.md`（布局行、engine 条）、`CONTEXT.md` 的 `Agent` 条、
   `docs/architecture.md` 四处（分层表、分层与端口、目录布局、端到端）、`check-layering.ts` 的两条
   注释、以及 `types.ts` / `session-factory.ts` / `index.ts` / `instructions/index.ts` /
   `systemprompt/system-prompt.ts` 五处就地注释。

## 后果

- **少一个文件、少一跳**：prompt 怎么拼，读 `prepareRequest` 就看完；改拼装顺序不必开第二个文件。
  注释里保留了「为什么 R2 让这行只能住在这里」，读代码的人不会以为这是随手内联。
- **`prepareRequest` 长三行**（含一个局部变量与四行调用）。它已经是本次运行唯一的装配方法，多三行
  调用不改变它的形状，也没有把策略带进编排层——`buildSystemPrompt` 与 `formatProjectInstructions`
  各自仍是纯函数，政策仍住两个子包。
- **公开面、行为、协议零变化**：`buildRequestPrompt` 自始不出包，删掉它不触及任何导出；wire、盘上
  格式、事件、smoke 断言全不受影响。

## 不可逆性与代价

改回来要动：新开一个 30 行文件、`agent.ts` 的两行 import 换成一行、八处文档与注释改回指向它。这是
一条**低不可逆**的决定，之所以仍然记下来，是因为 0038 明文把「根上多一个文件」记成过代价——不写
这一条，下一个人会以为两篇 ADR 互相矛盾。

## 没有被取代的

- **0038 的拆包**：`systemprompt` / `instructions` 两个子包、约定清单住 `conventions.ts`、收集住
  infra 的 `ProjectInstructionsStore`、端口走 `AgentRepository.collect`——全部不动。
- **0038 的其余决定**：认哪些文件名是 domain 的政策、标签用相对路径、32k 预算与由近及远保留。
- **R2 本身**：子包互不 import、向上的相对 import 只许指到根 `types.ts` 与根 `agent-repository.ts`。
