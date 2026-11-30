# 0038：prompt 包拆成 `systemprompt` 与 `instructions`——项目指示认多家约定，组合点上提到 agent 根

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 四棒绿——五模块 R1、六子包 R2、tokens
与两处 tsc；smoke-tools 全绿，smoke-sessions 绿——它那条「第二次删除也是 404」的竞态断言在一次
运行里偶发，重跑即绿，与本次改动无关）
部分取代：[0032](0032-prompt-folded-into-domain.md)（决定 1「prompt 并入 domain 作**第四个子包**、
一个包收指令文本」——包仍住 domain，但拆成两个子包）
部分被取代：[0039](0039-request-prompt-inlined.md)（决定 2 与「不可逆性与代价」第 2 条——组合点并回
`Agent.prepareRequest`，`request-prompt.ts` 退场；两个子包与拆包决定全部成立）、
[0048](0048-instructions-manager.md)（决定 1 里 instructions 子包的文件划分与决定 3 的「清单住
`instructions/conventions.ts`」——两个纯函数文件并入 `manager.ts` 的一只 `InstructionsManager`，
清单常量与那五条政策原样保留；后果节「门面的语义」里的「项目指示仍按请求现读」改为进入循环之前
一次）、
[0096](0096-project-instructions-arrive-as-a-context-message.md)（决定 1 的「四段拼装」里的项目说明
一段与决定 3 的「折好的文本交给 `systemprompt` 拼」——项目指示自此走 `<system-reminder>` 的 user
消息，system prompt 只剩身份、上下文标签、环境、工具与技能；两个子包、清单、预算与标签规则不变）

## 背景

`prompt/` 这一个包里有两位主语：

1. **system prompt 拼装**——身份、环境、工具、项目说明四段，纯函数。
2. **项目指示**——认哪些文件、怎么折成一段（32k 预算、由近及远保留），以及它们的形状。

两位共处一包的理由在 ADR-0032 成立：那时它们刚从一个叶子包并进 domain，只有两个文件，而门面
`buildRequestPrompt` 正好把两者串起来。但项目指示这边的事实在变：

- **一家变多家。** 收集实现原本硬编码 `AGENTS.md` 与 `CLAUDE.md` 两个名字；而 agents.md 生态里
  同一类文件已经有一排：`GEMINI.md`（Gemini CLI，Copilot CLI / Antigravity 也读）、`.cursorrules`
  （Cursor 的旧约定，仓库里仍大量存在）、`.github/copilot-instructions.md`（Copilot 的仓库级指示，
  位置固定在 `.github/`）。加一家要改 infra 一个装饰性的字符串数组——那本该是一行政策。
- **两个名字都对不上。** `prompt` 太泛（它回答「prompt 里放什么」，而这只是其中一段）；类型名
  `AgentsMdFile` 在文件可能是 `GEMINI.md` 时已经说谎。业界对这批文件的叫法是 *repository
  instructions* / *project instructions* / *custom instructions*（GitHub Copilot 的官方词），
  Claude Code 叫 *memory*，Cursor / Windsurf 叫 *rules*——后两个是产品自己的、带 glob 与 trigger
  的作用域系统，不属于「整份文件就是指示」这一层。本仓代码里这一段本来就叫
  `## Project instructions`，端口文档也一直写「项目指示」，于是第二个包叫 `instructions`。
- **两半可以分开驱动。** 拼装不需要端口、不需要磁盘；格式化不需要知道身份段长什么样。共处一包
  只是省了一个组合点。

## 决定

1. **两个新子包，与 `context` / `llm` / `session` / `tool` 平级**：
   - `agent/systemprompt/`：`system-prompt.ts`（四段拼装）、`types.ts`（`SystemPromptInput`，项目
     指示是一段**已经折好的文本**，可为 `undefined`）、`index.ts`。
   - `agent/instructions/`：`conventions.ts`（`PROJECT_INSTRUCTION_FILES` 清单）、`types.ts`
     （`ProjectInstructionFile`）、`format.ts`（`formatProjectInstructions` 与 32k 预算）、`index.ts`。
   R2 的扫描面从五个子包升为六个。
2. **组合点上提到 agent 根的 `request-prompt.ts`**（原 `prompt/build-request-prompt.ts` 的三个参数
   与签名不变）。R2 不许子包互相 import，哪怕单向；「端口收 → instructions 折 → systemprompt 拼」
   正好跨两个包，于是这一行胶水住编排层自己的目录（与 `session-factory.ts` 同一类位置）。它没有
   状态、没有策略，不是第五个概念。
3. **认哪些文件名是 domain 的政策，收集是 infra 的实现**：`PROJECT_INSTRUCTION_FILES` 住
   `instructions/conventions.ts`，经 `@my-agent/domain` 转出，infra 的收集实现按它逐目录取相对
   路径——**文件名从 infra 里消失**，加一家约定只改这一行。清单顺序就是同一目录里的先后：
   `AGENTS.md` → `CLAUDE.md` → `GEMINI.md` → `.cursorrules` → `.github/copilot-instructions.md`。
4. **改名**：`AgentsMdFile` → `ProjectInstructionFile`；infra 的 `AgentsMdStore` →
   `ProjectInstructionsStore`、文件 `agents-md.ts` → `project-instructions.ts`。
5. **标签改成相对工作目录的路径**：`AGENTS.md`、`packages/web/AGENTS.md`、
   `.github/copilot-instructions.md`；上层目录的用 `../../AGENTS.md`，跨盘算不出相对路径的退回
   绝对路径。Windows 分隔符折成正斜杠——标签是给模型看的路径。
6. **预算与顺序不动**：总量 32_000 字符，由近及远保留（最近的最后出现），单文件 64 KiB 上限仍是
   infra 的存储政策。

## 后果

- 加一家约定 = `conventions.ts` 一行；加一处存储细节（大小上限、遍历策略）= infra；改一段拼装 =
  `systemprompt`。三件事不再互相牵连。
- 两半可各自单独驱动：`buildSystemPrompt` 是纯函数，`formatProjectInstructions` 是纯函数，都零触盘、
  都零端口。
- 公开面：domain 仍导出 `ProjectInstructionFile` 与 `PROJECT_INSTRUCTION_FILES`（infra 消费），
  `buildRequestPrompt` 仍不出包；`ProjectInstructionsStore` 从 `@my-agent/infra` 转出（原
  `AgentsMdStore`）。
- **行为变化**：`GEMINI.md` / `.cursorrules` / `.github/copilot-instructions.md` 从此会进 system
  prompt 的第四段（若工作目录或其上层存在）；`.github/copilot-instructions.md` 在每一层祖先目录都会
  被 stat 一次（找不到就是一次失败的 `stat`，成本可忽略）。标签从「非 workDir 的绝对路径」变为
  相对路径。盘上格式、wire、事件、会话行为零变化。
- smoke 不直接断言 prompt 文本，本次无 smoke 改动；`npm run check` 的 R2 从五子包名单换成六子包。

## 不可逆性与代价

改回来要动：两个包目录、R2 的名单与注释、门的 import、infra 的类名与文件名、domain 的导出、五处
文档与这条 ADR。

代价三条：

1. **包变多、文件变小**：三个文件变成六个（每个包各有 `index.ts`）。以「一包一主语」换目录数，这
   与 ADR-0037 把 context 拆出 session 是同一笔账。
2. **根上多一个文件**：`request-prompt.ts` 是为了不破坏 R2 而付的胶水钱。它只在 `prepareRequest`
   一处被调，读者不该把它当第二个编排层。
3. **清单只能表达「整份文件」**：带 frontmatter / glob / trigger 的产品规则系统
   （`.cursor/rules/*.mdc`、`.github/instructions/*.instructions.md`、`.agents/rules/*.md`）与
   用户级位置（`~/.claude/CLAUDE.md` 之类）不在这一层，也不打算在这一层——收它们要先解释作用域，
   那是另一个决定。

## 没有被取代的

- **ADR-0032 的模块形状**：仍在 domain 里、五模块 R1 不变、domain 对本仓零依赖；只是「第四个子包」
  变成「第五、第六个子包」。
- **ADR-0031 的端口化**：项目指示仍经 `AgentRepository.collect` 收（ADR-0036 的单接口），domain
  零触盘，fs 只在 infra。
- **R2 的纪律**：子包互不 import、向上的相对 import 只许指到根 `types.ts` 与根 `agent-repository.ts`。
  本次没有新增任何跨包边——这正是组合点上提的理由。
- **门面的语义**：项目指示仍按请求现读（磁盘上的一次编辑抵达下一个请求）、审批映射仍由编排层做、
  一条被捕获的 prompt 不会许诺会话已不再拥有的工具或审批。
