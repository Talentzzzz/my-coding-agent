# 0048：项目指示也收成一只 `InstructionsManager`——与 `SkillManager` 同形，收取前移到进入循环之前

日期：2026-11-23 · 状态：已接受，**已落地**（`npm run check` 绿——四模块 R1、八子包 R2、tokens 与两处
tsc）
部分取代：[0038](0038-prompt-split-systemprompt-instructions.md) 后果节「门面的语义」里的「项目指示仍按
请求现读（磁盘上的一次编辑抵达下一个请求）」与 [0039](0039-request-prompt-inlined.md) 决定 2 的同一句
——收取时机改为**进入运行循环之前一次**。
部分被取代：[0096](0096-project-instructions-arrive-as-a-context-message.md)（决定 1 里
`instructionsForRun` 的产物形态——它仍是一次拿全「收取 + 折段」，但折出的这一块是请求开头那条
`<system-reminder>` user 消息的正文，不是 prompt 的第四段；收取时机、预算、标签与 `collect` 端口不变）
不取代：0038 的拆包、0039 的组合点纪律、[0036](0036-agent-repository-one-interface.md) 的 `collect`
端口；[0042](0042-skills-subpackage.md) 拒绝「把技能缓存到会话上」的取舍也不受影响——两边都是**每次
运行现读**，不是跨运行缓存。

## 背景

[0042](0042-skills-subpackage.md) 落地后，两个「给 agent 的指示」子包是同一个分工、两副形状：

| | 认哪些文件 | 折成 prompt 文本 | 对外形态 | 收取时机 |
|---|---|---|---|---|
| `skill/` | `PROJECT_SKILLS_DIR` 等常量（`manager.ts`） | `SkillManager.skillsForRun` 的私有半 | 一只 Manager，两个实例方法，零静态动词 | 进入循环之前一次 |
| `instructions/` | `conventions.ts` 的 `PROJECT_INSTRUCTION_FILES` | `format.ts` 的 `formatProjectInstructions` | 两个导出常量与函数，包本身没有主语 | **每个请求一次** |

别扭分两处。

**形状**：

1. **同一个分工，消费者要记两套调用方式。** 技能那边是「先有一只 Manager，再问它」，项目指示这边是
   「import 一个自由函数」。编排层因此在 `prepareRequest` 里亲手调端口的 `collect`、再把手里的数组
   递给 `formatProjectInstructions`——两行都把子包的内部步骤（先收、再折）摊在调用方，而技能那条路
   早就收进了一次调用。
2. **「谁生产这一段文本」没有答案。** `formatProjectInstructions` 是个纯函数，人人都能拿任意
   `ProjectInstructionFile[]` 折一段；代码里没有一个对象可以问「这次运行的项目指示是什么」。技能那边
   这个问题有答案（`SkillManager`），项目指示没有——纯粹因为它是先落地的那一个。
3. **文件数比内容多。** `conventions.ts` 是五行常量加一段政策注释，`format.ts` 是一个函数加一个
   私有 helper；两者都零状态、零触盘，却各占一个文件，`index.ts` 只做转发。

**时机**：项目指示是**工作目录的事实**，一次运行之内不会变，却被放在每个请求的填充链里重读。代价是
实打实的——`collect` 要从工作目录一路爬到文件系统根，每层对清单里的五个文件名各做一次 `stat`，再读
命中文件的全文；一个二十轮的运行会为一份不变的事实付二十次目录遍历与读盘。它还把一次磁盘 I/O 的
`await` 放进请求路径，与 abort 抢位置（`runEngine` 里「请求构建期间运行可能被砍短」那条注释指的就是
这里的 await）。技能早就按「运行级事实读一次」处理了；项目指示是同一类事实，却没有同一个时刻。

## 决定

1. **`instructions/` 收成三文件、一只 `InstructionsManager`**（与 `skill/` 同形）：`manager.ts` /
   `types.ts` / `index.ts`。`conventions.ts` 与 `format.ts` 删除，内容并入 `manager.ts`：
   - `PROJECT_INSTRUCTION_FILES` 仍是导出常量（infra 的 `ProjectInstructionsStore` 按它逐目录找），
     现在住 `manager.ts`——名字与内容一字不改，加一家约定仍是加一行。
   - `MAX_TOTAL_CHARS = 32_000` 仍是模块私有常量（预算政策不对外）。
   - `InstructionsManager`：无属性服务（符合 ADR-0006 的口径——构造只收端口，每次调用收视图），
     一个对外方法 **`instructionsForRun(workDirAbsPath) → Promise<string | undefined>`**：转发端口的
     `collect`，把结果折成 prompt 的第四段（32k 预算、最近的放最后、标签用相对工作目录的路径）。
     没有一份文件时 `undefined`——那一段连同标题都不出现，与今天逐字相同。
   - 折段本身是私有方法 `section`，标签函数 `labelOf` 是模块级私有 helper（与 `SkillManager` 的
     `skillLines` / `readablePathOf` 同一层次）。`formatProjectInstructions` 这个导出名随文件一起
     退场：本包没有静态动词，要用它就得先有一只 Manager。
2. **收取前移到进入运行循环之前，与 `skillsForRun` 同一时刻。** `Agent.run` 里两行相邻：技能拿回
   `{ section, prompt }`，项目指示拿回一段文本；两者都作为运行自己的局部变量，随循环里每次请求重建
   的 prompt 原样带上（`prepareRequest` 多收一个 `instructionsSection` 参数，只做拼装）。方法名带
   `ForRun` 说的就是这件事：**一次运行一份**，不是一次请求一份。
   - 这不是行为上的免费午餐：磁盘上的一次编辑从此**在下一次运行生效**，而不是下一个请求。项目指示
     是「这个仓库怎么做事」的规则，运行中途换规则本来就该重开一次运行；换来的是请求路径上没有这次
     磁盘 I/O，以及一次运行之内 prompt 的第三段是稳定的。
   - 与技能同一时刻也让「两段来自磁盘的文本」有同一个生命周期，读者不必记两套时机。
3. **编排层持一只，与 `SkillManager` 并列。** `Agent` 的构造从同一个注入端口各造一只
   （`new InstructionsManager(config.agentRepository)`）；`prepareRequest` 不再亲手调端口的 `collect`、
   不再自己拼两行，也不再为它多一次 await。
4. **公开面**：`@my-agent/domain` 转出 `InstructionsManager` 与 `PROJECT_INSTRUCTION_FILES`、
   `ProjectInstructionFile` 不变；`formatProjectInstructions` 从公开面退场（唯一消费者是编排层，
   已在决定 3 里改道）。infra、端口、盘上格式、wire、prompt 文本零改动。

## 后果

- **prompt 文本零变化**：同一份清单、同一个 32k 预算、同一个「最近的放最后」与截断标记；没有项目
  指示时 prompt 与今天逐字相同。唯一可观察的差异是**时机**：运行开始后磁盘上的编辑要等下一次运行。
- **请求路径瘦一圈**：每次运行一次目录遍历，而不是每个请求一次；`prepareRequest` 的 await 只剩压缩
  那一次，abort 竞争的窗口随之变窄。
- **子包形状对齐**：`instructions/` 与 `skill/` 现在能并排读——常量、一个 Manager、一个 types.ts、
  一个 index.ts，连「进循环前一次」的时刻都一致。R2 的子包名单不变（八个），`check-layering` 零改动。
- **一次调用换掉两步**：编排层不再需要知道「项目指示是收一次、再折一次」，也不必持有
  `ProjectInstructionFile[]` 这个中间值；它只知道「这次运行的项目指示是哪一段」。
- **测试**：`formatProjectInstructions` 此前没有 smoke 直接驱动（grep 全树只有编排层一处调用），
  所以没有测试要改写；要驱动折段边界时，用一只假 `AgentRepository` 造 `InstructionsManager` 即可
  ——与 `smoke-skills` 驱动 `SkillManager` 的方式同形。

## 不可逆性与代价

改回来要动：一个子包目录（三个文件回到四个）、`agent.ts` 的构造、`runEngine` 的一处调用与
`prepareRequest` 的一个参数、`domain/src/index.ts` 的两行转出，以及五份文档（AGENTS.md /
CONTEXT.md / architecture.md / 本 ADR / 0038 与 0039 的注记）。

代价三条：

1. **纯函数不再能裸调**：折一段文本现在要先有一只对象。这正是 ADR-0042 在技能上认下的同一笔账
   ——「要用它就得先有对象」是无属性服务纪律的代价，不是疏漏；换来的是「谁生产这一段」有一个明确的
   答案。
2. **公开面少一个名字**：`formatProjectInstructions` 退场。外部若有人 import 它（今天为零），会
   在编译期发现——这比留一个没人用的静态动词更诚实。
3. **运行内的编辑不即时生效**：这是决定 2 明码标价的取舍。需要中途换规则时，重开一次运行；这与技能
   清单的行为一致，也不再有两套时机需要解释。

## 被放弃的选项

- **保留按请求收取**：每轮为一份运行期内不变的事实付一次祖先链遍历与读盘，还把一次磁盘 I/O 留在
  请求路径上。它换来的「编辑在下一个请求生效」在项目指示这一层几乎没有价值——改 AGENTS.md 的人通常
  正要重开一次运行。
- **把段落缓存在会话上（跨运行）**：与 0042 拒绝技能缓存同一条理由——磁盘上的编辑不该等到重开会话。
  「每次运行读一次」是对这件事的正确折中。
- **保留两个纯函数，另加一只薄壳 Manager 转调**：同一件事两个名字，读者要猜该用哪个；`skill/` 那边
  已经把纯函数并进 Manager，多一层转发只是把旧形状供起来。
- **让 `InstructionsManager` 出两个方法（`collect` + `section`）**：调用方必须知道先收再折的顺序，
  而这正是本次要收进子包的内部步骤；技能那边也只有一个 `skillsForRun` 做完整件事。
- **把 `PROJECT_INSTRUCTION_FILES` 挪进根 `types.ts`**：它不是类型，是认哪些文件名的政策；根
  `types.ts` 只收跨子包消费的词汇与政策常量，而这份清单的消费者是 infra 的存储实现与同包的
  Manager——留在本包、随它出包，与技能的目录常量同一条纪律。
- **把折段留成导出的自由函数供 smoke 直接驱动**：`skill/` 已经证明「解析与校验这类只碰文本的工序
  归存储侧」；折段的边界要驱动时，造一只 Manager 比在公开面上留一个只给测试用的动词便宜。
