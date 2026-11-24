# 0042：技能独立成 `skill` 子包——清单带文件路径进 prompt，正文由模型用 `read` 按需取

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 四棒绿——五模块 R1、八子包 R2、tokens
与两处 tsc；`smoke-skills` 新增并全绿，smoke-session / smoke-tools / smoke-tool-settings /
smoke-modes / smoke-api 全绿）
不取代任何 ADR：是 [0038](0038-prompt-split-systemprompt-instructions.md) 子包族的第三个成员，
与 [0039](0039-request-prompt-inlined.md) 的组合点纪律、[0036](0036-agent-repository-one-interface.md)
的单端口形状（指存储域——端口归一按外界分两份：盘一个、模型一个
`ModelPort`，[0052](0052-model-port-and-context-convergence.md)）同形。

**注记（2026-11-24，[0053](0053-model-port-the-only-road.md)）**：上文「与 0036 的单端口形状
同形」的对照两侧如今完全对称——`AgentFileStore` 之于 `AgentRepository`、infra 的
`createModelPort()` 之于 `ModelPort`；模型端口的实现半与 llm 传输机械随 ADR-0053 住进 infra，
「端口归一按外界分两份」的纪律不变。

## 背景

仓库一直把 skills 写在「未构建」里（`README.md` 的状态节、`docs/architecture.md` 的
*未构建的东西*）。要做它的理由与项目指示当年被端口化的理由同源：

- **它是「给 agent 的指示」，只是带一层身份。** `AGENTS.md` 那类文件是「这个仓库怎么做事」的
  约束，技能是「这一类任务怎么做」的流程——后者可复用、有名字、**只在需要时才该占上下文**。
  按项目指示那套全量折进 prompt，技能一多就把窗口吃满，而 99% 的请求一条都用不上。
- **存储事实与政策又在两处。** 一个技能是「一个目录 + 一份 `SKILL.md`」：认哪个目录、文件叫什么、
  frontmatter 怎么折，是政策（domain）；真的去遍历、读文件、按大小上限跳过，是存储（infra）。
  这与 `instructions` 的分工一字不差——那边已经证明了这条缝值得存在。
- **它需要一个新的消费动词。** 项目指示只需要「收」，技能还需要「按名取正文」：清单在 prompt 里，
  正文在模型决定使用时才进来。多出来的这一半必须有端口（R3：全局技能的根在 agent home，工作目录
  推不出来）。

## 决定

1. **第八个子包 `agent/skill/`**，与 `instructions` / `systemprompt` 平级、互不 import（R2）。
   2026-11-23 起**整合为三文件、一只 `SkillManager`**（原 `conventions.ts` / `parse.ts` /
   `format.ts` 三个纯函数文件并入），同日再收成**两个对外方法**（技能的填充整体前移到进入运行
   循环之前，循环里的准备请求不碰技能）：`manager.ts`（`SkillManager`——无属性服务，构造只收端口
   （ADR-0036），实例动词两个：`getSkillNameList(abs)`（这个目录可用的全部技能名，给前端「输入 `/`
   弹列表」）与 `skillsForRun(abs, prompt)`（进入循环前一次做完——收集（点名从运行的 prompt 摘出）、
   Skills 清单段（填 systemMessage）、把 prompt 里的 `/名字` 展开成技能的全部，展开后的 prompt
   进账本与上下文）；**没有静态动词**——2026-11-23 晚把 `parse` / `isValidName` 迁去 infra 的
   `skill-file.ts`：解析与校验的消费者只有存储实现，挂在 domain 的公开面上就是两个没人用的静态
   动词；要用 `SkillManager` 的方法（含私有的 `skillList` / `expandPrompt` / `designatedNamesOf`）
   就得先有一只对象；磁盘约定常量
   `GLOBAL_SKILLS_DIR = "skills"`（相对 agent home）、`PROJECT_SKILLS_DIR = ".my-agent/skills"`
   （相对每一层目录）、`SKILL_FILE_NAME = "SKILL.md"` 随它出包。加一条约定 = 改这里一行）、
   `types.ts`（Skill，见下）、`index.ts`。编排层持一只（构造递它自己的端口）。
   - `parseSkillFile(text, absPath) → Skill | undefined`（infra 的 `skill-file.ts`，由 `SkillStore`
     调用）——frontmatter 的 `name` /
     `description` 与正文，路径由收集方传入、原样放进返回值（解析不触盘、不认目录）；正文随返回值
     以 `content` 带回（这次读取本来就有它），带不带进最终记录是收集方按点名决定的事；只认
     `key: 单行值`（两侧可带引号），`|` / `>` 块标量行整个忽略、描述退回正文兜底
     （2026-11-23 起砍掉块标量解析：这两个键现实中就是单行，多行写法遇到了再加）；没有
     frontmatter 时整份是正文；没有 `name` 或空正文都不是技能（2026-11-23 起砍掉目录名兜底：
     `name` 必须由 frontmatter 声明）。**不引 YAML 依赖**（本仓不加
     运行时依赖），只认技能文件的实际写法。
   - `skillList(skills, workDirAbsPath)`（`SkillManager` 的私有实例方法）——按名字排序，每个技能一个
     显式点名各字段的小块
     （`- name: …` / `description: …` / `path: …` 一行一个，description 缺席整行省略；路径相对工作目录，`read` 直接可用），
     8k 字符预算、超预算整条丢弃并留一行「还有 N 条没列出」。
   - **形状全住 `skill/types.ts`，且只有一个**：`Skill`——一份 `SKILL.md` 的目录事实（`name` /
     `description` / `absPath`）加一个可选的 `content`（2026-11-23 起加：被用户 `/名字` 点名的
     技能由收集方填充正文，没点名的技能没有这个字段）。**正文默认不是字段**：收集当然要读文件
     （frontmatter 的两个键、空正文的判定、描述的兜底、点名时的正文都来自那次读取），没点名就
     读完就丢——正文是模型决定使用某个技能时、用它自己的 `read` 按清单里的路径取的东西，替它
     预付一份多半不会用的上下文没有意义。**作用域也不是字段**：
     全局还是项目级是收集方的遍历顺序，不是模型该看到的事实。与 `ProjectInstructionFile` 住
     `instructions/types.ts` 同一条纪律——端口在自己文件里 import 子包的形状（根不是子包，R2
     不管它），infra 经 `@my-agent/domain` 的转出拿。根 `types.ts` 零新增：加载技能不需要新名字，
     用的就是工具段里已有的 `read`。
2. **端口加一个动词，infra 加第五个存储域**：
   - `collectSkills(workDirAbsPath, designatedNames?) → Skill[]`：目录事实一条带齐、已按名字去重
     （同名近者赢）；`designatedNames` 是用户 `/名字` 点名的名字集，命中的技能带 `content`（正文
     全文，同一次读取就有，不是第二次读），其余技能没有 `content` 字段。
     清单就是这份答案：prompt 折清单取名字、描述与相对路径，点名技能在**进入循环之前**由
     `SkillManager.skillsForRun` 把 prompt 里 `/名字` 那一段替换成技能的全部（名字、描述、路径与正文；
     展开后的 prompt 进账本与上下文，循环里的请求看见的都是展开版），
     其余正文由模型按路径用它自己的 `read` 取——不存在第二个按名查找的端口动词。
   - infra 的 `SkillStore`（`skill-store.ts`）构造收 `home`，全局根拼成 `<home>/skills`；项目级根是
     工作目录与每一层祖先的 `.my-agent/skills`，**由近及远、全局最后**，同名只留第一条——近的定义
     盖过远的。清单消费者（prompt 折段）与加载消费者（模型按路径 `read`）读的是同一次扫描的结果，
     「清单里有什么」与「read 得到什么」不可能漂移。
   - `AgentFileStore` 把五个存储域装进一只对象；组合根、注入面零改动（home 早就在）。
3. **prompt 加第五段，清单带文件路径，加载靠现成的 `read`**：`SystemPromptInput` 多一个
   `skills?: string`，`buildSystemPrompt` 在工具段之后、项目指示之前折一段 `## Skills`，段首一句话
   说明「任务对得上就 `read` 那份文件、照着做」。清单段在进入循环之前由 `SkillManager.skillsForRun`
   折好、随循环里的请求重建带上——每个技能一个显式点名各字段的小块
   （`- name: …` / `description: …` / `path: …` 一行一个），路径是相对工作目录的形式（`read` 的相对路径按工作
   目录解析，更短、prompt 里不带盘符），跨盘退回绝对路径。**没有专用的 `skill` 工具**：加载技能的
   手段就是工具段里已有的 `read`，不为它造第七个内置工具、不立名字常量；清单在技能存在时无条件
   出现，不对工具集做条件——`read` 是常驻内置，会话按自己的模式收窄是会话的选择，不是技能层的事。
5. **不认别家的目录**：只读 `<home>/skills` 与 `.my-agent/skills`，不读 `~/.claude/skills` 或
   `.claude/skills`。项目指示那边认多家文件名，是因为那些文件名本身就是既有生态的既成事实、且一份
   文件就是全部；技能的目录约定还带着「谁来执行 frontmatter 里的工具限制」这类语义，先只认自己的。

## 后果

- **行为变化**：磁盘上出现技能时，system prompt 多一段（此前没有）。工具集、审批、盘上格式、
  wire、事件、会话行为零变化；没有技能时 prompt 与今天逐字相同。
- **公开面**：domain 转出 `Skill`（三个目录事实字段）、skill 子包的约定常量与 `SkillManager`；infra
  转出 `SkillStore`、`SkillStoreOptions` 与 `SKILL.md` 文本半的两个函数（`parseSkillFile` /
  `isValidSkillName`——出包是为了 smoke 能直接驱动解析边界）。`AgentRepository` 的成员从 21 个变成
  22 个（`collectSkills` 一verb）。根 `types.ts` 不再有 skill 的任何词汇。
- **代价**：名字的字符集在两处各一份——domain 的 `SKILL_INVOCATION`（`/名字` 的 token）与 infra 的
  `isValidSkillName`（domain 不能反向 import infra），改一侧要同时改另一侧，两处注释互相点名。
- **测试**：新增 `scripts/smoke-skills.ts`（解析、优先级、向上遍历、兄弟目录不横向生效、坏名字与
  空正文被跳过、清单排序、相对路径与跨盘回退、空清单）。内置工具仍是六个，工具数量断言零改动。
- **R2 的扫描面**从七个子包升为八个；技能的词汇不外溢到根——两个形状住 `skill/types.ts`，根
  `types.ts` 零新增。
- **`read` 是唯一的加载手段**：正文经模型的 `read` 调用进对话，天然享受它已有的约束——大小上限、
  行数截断、图片识别；一份 64 KiB 的 `SKILL.md` 完全放得下，更大的文件在 infra 那侧就被跳过，连
  写边界都不用出手。

## 不可逆性与代价

改回来要动：一个子包目录、端口两个方法、infra 一个存储域与 AgentFileStore 的一行转发、
`ToolManager` 的内置清单、systemprompt 的第五段与 `prepareRequest` 的串联、R2 的扫描名单，
以及五处文档（AGENTS.md / CONTEXT.md / README.md / architecture.md / 本 ADR）。

代价三条：

1. **`skill` 是工具表里唯一的例外**：它的工厂收端口，「七个内置都由零参工厂造出」这句话从此有了
   一个注脚。换来的是领域内零 `node:fs`（R3 不动），以及清单与加载共用一份去重答案。
2. **每次请求多一次目录遍历**：`collectSkills` 走一遍工作目录的祖先链（每层一次 `readdir`），
   与项目指示的 `stat` 同量级；没有技能目录时是一次失败的 `readdir`。
3. **清单有预算，技能可能不出现**：超过 8k 字符的技能只进一部分，末尾一行说明还有多少条。选
   「整条丢弃 + 说明」而不是截断，是因为半条描述比没有描述更误导。

## 被放弃的选项

- **专用的 `skill` 工具（本 ADR 落地前的第一版走的就是它）**：按名加载、未知名字报错列可用集合，
  看着规矩，代价是第七个内置、一个名字常量、端口第二个动词、编排层一处「清单跟随工具集」的条件
  ——而加载一份已知路径的文件，`read` 本来就会。工具该为模型提供它**拿不到**的东西（写、跑命令），
  读一个清单里已经写明的路径不是。
- **正文全量注入 prompt**：实现最短，但技能是「按需」的东西，全量注入等于把每个技能的成本摊到
  每一次请求上——这正是本 ADR 要避免的。
- **让 `skill` 工具自己 `node:fs`**：工具包有 R3 的 fs 豁免，但豁免的理由是「用户工作目录的固有
  事实」，而全局技能的根在 agent home、是 infra 的构造知识。走端口让 domain 仍然不知道「真实的
  home」。
- **把收集结果缓存在会话上**：与项目指示「每次请求现读」的既定行为不一致——磁盘上的一次编辑不该
  等到重开会话才生效。技能目录很小，现读的代价可以忽略。（2026-11-23 起项目指示也改为**每次运行**
  现读、进入循环之前一次，见 [0048](0048-instructions-manager.md)；这条拒绝的仍是**跨运行**的会话
  级缓存。）
- **兼容 `.claude/skills`**：见决定 5。
- **在 UI 里做斜杠命令**：那是客户端的输入面，不是这一层的事；模型经工具加载已经覆盖了「用得上
  就自己取」的路径。
