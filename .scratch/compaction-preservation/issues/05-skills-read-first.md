# 05：点名技能不再展开正文，改为"先 read"强指令

Status: resolved

Blocked by: —

Type: task

## 范围

提示词里只保留技能清单与路径；用户点名 `/名字` 时不再把 `SKILL.md` 正文展开进那条 user 消息，
而是在 system prompt 的技能段加一句强指令：先 `read` 它的文件再动手。正文从此由模型自己读、
由 03 的检查点接住。

先读 [`../decisions.md`](../decisions.md) §6 与勘察笔记
`C:\Users\a1368\Desktop\mc-worktrees\notes\exploration-tests.md` §2.4、§2.5。

## 要点

- `packages/domain/src/agent/types.ts`
  - `Skill` 删 `content` 字段（正文不再随收集旅行）。
  - `SystemPromptInput` 增 `designatedSkills?: readonly string[]`：本次运行点名的技能名。
- `packages/domain/src/agent/agent-repository.ts`：端口 `collectSkills(cwd)` 去掉
  `designatedNames` 参数，注释同步（正文由 `read` 取，不由收集方带）。
- `packages/infra/src/agent-repository.ts`：`collectSkills` / `readSkill` 同步去参数与正文挂载
  （`parseSkillFile` 若仍返回 body，保留解析但不再挂到记录上；不用的字段一并删干净）。
- `packages/domain/src/agent/skill/manager.ts`
  - `skillsForRun(cwd, prompt)` 返回 `{ section, designated }`：`section` 仍是清单段，
    `designated` 是 `designatedNamesOf(prompt)` 折成的有序名字数组；**不再返回/改写 prompt**。
  - 删 `expandPrompt`、`skillBlockOf`；`designatedNamesOf` / `leadingUserText` 保留（强指令要用）。
  - 注释改写：点名 = 让模型去读，不是装载。
- `packages/domain/src/agent/systemprompt/system-prompt.ts`：Skills 段在清单之后追加一句
  （只有点名非空时）：点名了哪些技能、每个的技能根是 `read` 的路径、先读再动手，别凭名字猜。
- `packages/domain/src/agent/agent.ts` 的 `prepareContext`：`prompt` 原样返回运行消息
  （不再用展开版），把 `designated` 递给 `buildSystemPrompt`；相关注释同步。
- 名字与路径仍是清单里那两行（`- name:` / `path:`），模型拿到的相对路径不变。

## 断言

- `scripts/smoke-skills.ts`
  - `collectSkills` 的"点名带正文"断言改为"点名不影响收集结果"（同一份记录、没有正文通路）。
  - `skillsForRun`：点名时 `designated` 含名字、`section` 不变；**prompt 一个字节都不被改写**
    （同引用或逐字相等）；没有点名时 `designated` 为空、`section` 照旧。
  - 清单格式化、同名优先级、跨盘绝对路径、空环境不出段落：保持绿。
- `scripts/smoke-prompt-content.ts`：点名的请求里 user 消息逐字保留 `/deploy 帮我部署`，
  技能正文不在请求的任何文本里；system prompt 里出现"先 read"那句与技能名；图片块留在原位
  的断言保持绿（若夹具里有）。
- `scripts/smoke-resume.ts`：`CountingStore` 的 `collectSkills` override 签名同步，仍绿。

## 验收

```bash
npm run check
node scripts/smoke-skills.ts
node scripts/smoke-prompt-content.ts
node scripts/smoke-resume.ts
node scripts/smoke-session.ts
```

五条全绿（exit 0）。注意 `smoke-skills.ts` / `smoke-prompt-content.ts` / `smoke-resume.ts`
不在 `tsconfig` 的 include 里，`check` 不会替你把它们对齐。

## 结果

已完成（2026-11-30，分支 `ticket/05-skills-read-first`）：`b212a79` 主体实现 + `7c7a11f` lead 修订
（点名只留已安装技能）；已合并集成分支 tip `2dcf821`，HEAD `045f061`。

改动：

- `packages/domain/src/agent/types.ts`：`Skill` 删 `content`；`SystemPromptInput` 增
  `designatedSkills?: readonly string[]`；`RunStart` 的注释同步（prompt 原样写账本，点名只动 system
  prompt）。
- `packages/domain/src/agent/agent-repository.ts`：端口 `collectSkills(cwd)` 去掉 `designatedNames`，
  注释改为「正文由模型 `read` 按清单路径取，收集方不带它」。
- `packages/infra/src/agent-repository.ts`：`parseSkillFile` 仍用正文做空正文判定与描述兜底，但不再
  把它挂到返回值；`collectSkills` / `readSkill` 去参数，删掉按点名剥 `content` 的那一段。
- `packages/domain/src/agent/skill/manager.ts`：`skillsForRun` 返回 `{ section, designated }`
  （`designated` 只留**已安装**的技能名，保留书写顺序、重复只留第一次；prompt 一个字节都不改写）；
  删 `expandPrompt` / `skillBlockOf`；`designatedNamesOf` / `leadingUserText` 保留；注释改为
  「点名 = 让模型去读，不是装载」。
- `packages/domain/src/agent/systemprompt/system-prompt.ts`：点名非空时在 Skills 清单之后追加英文强
  指令（点名了哪些技能、读清单里各自的 `path`、先读再动手、别凭名字猜）；没有点名时逐字如旧。
- `packages/domain/src/agent/agent.ts` 的 `prepareContext`：`prompt` 原样返回（`prompt: message`），
  `designated` 递给 `buildSystemPrompt`；`startRun` 与类字段的注释同步。
- `packages/domain/src/index.ts`、`packages/domain/src/agent/skill/index.ts`：门面注释同步。
- 冒烟：`smoke-skills.ts`（解析/收集不再有正文通路、`skillsForRun` 的 designated 与 prompt 不改写、
  清单格式/同名优先级/跨盘/空环境保持绿）；`smoke-prompt-content.ts`（点名 user 消息逐字保留、技能
  正文不在请求任何文本里、system prompt 出现强指令与技能名、图片块原位）；`smoke-resume.ts`
  （`CountingStore.collectSkills` 签名同步）。

命令与 exit code（worktree `C:\Users\a1368\Desktop\mc-worktrees\t05`，合并前后各跑一遍，均 0）：

| 命令 | exit |
| --- | --- |
| `npm run check` | 0 |
| `node scripts/smoke-skills.ts` | 0 |
| `node scripts/smoke-prompt-content.ts` | 0 |
| `node scripts/smoke-resume.ts` | 0 |
| `node scripts/smoke-session.ts` | 0 |

lead 修订后与合并 `2dcf821` 后各重跑一遍 `npm run check` / `smoke-skills` / `smoke-prompt-content` /
`smoke-session`（外加 `smoke-resume`），全部 exit 0。

额外回归（非票据要求）：`node scripts/smoke-tools.ts`、`node scripts/smoke-ledger-view.ts` 均 exit 0。

偏差 / 合并方注意：

- **与票面字面的有意偏差**（lead 2026-11-30 修订）：票写 `designated` 是
  `designatedNamesOf(prompt)` 折成的有序名字数组；实现只留**已安装**的技能名（保留书写顺序、重复
  只留第一次）。理由：强指令让模型去读清单里那一行，点名一个没有条目的技能会让那句话无法执行、
  诱使模型 `read` 一个不存在的路径。`/nonexistent do X` 因此只在 user 消息里留原 token，system
  prompt 一个字都不提它——与今天未知名字的行为一致。钉这条的断言是 `smoke-skills` 的「只收已安装
  的技能名，未安装的 token 留原话、不进 designated」与「重复点名只留第一次」。
- 未改 `docs/architecture.md` / ADR / `CONTEXT.md` / `AGENTS.md`（票 06 负责）；其中仍有「点名展开」
  的旧口径，合并后需要 06 一并改掉。
- 合并 `integration/compaction-preservation`（tip `7a79768`，含票 04）无冲突：Git automerge 了
  `packages/domain/src/agent/agent-repository.ts`、`packages/infra/src/agent-repository.ts`、
  `scripts/smoke-prompt-content.ts`；合并后重跑上面五条仍全绿。票 04 的
  `collect(cwd)` 收窄与新增的项目指示断言未受影响。
- 再次合并集成分支 tip `2dcf821`（含票 02 检查点分块）：无冲突，automerge 了
  `packages/domain/src/index.ts`（票 02 的新导出与我们的门面注释相邻）；新进的
  `context/checkpoint.ts` 与 `smoke-tools.ts` 断言不碰票 05 的技能路径。合并后四条必跑命令与
  `smoke-resume` 仍全绿。
