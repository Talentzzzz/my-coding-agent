# 04：项目指示只收当前工作目录一层

Status: resolved

Blocked by: —

Type: task

## 范围

`AgentRepository.collect(cwd)` 从"文件系统根 → 工作目录逐层收"收窄成**只读工作目录这一层**：
不再向祖先爬。规则来源可预测，检查点的位置也因此恒定。这是行为变更，代码注释与词条一起改
（词条归 06，本票只改代码注释 + 断言）。

先读 [`../decisions.md`](../decisions.md) §6，与勘察笔记
`C:\Users\a1368\Desktop\mc-worktrees\notes\exploration-tests.md` §2.6。

## 要点

- `packages/infra/src/agent-repository.ts` 的 `collect(cwd)`：只遍历 `cwd` 一个目录，仍按
  `PROJECT_INSTRUCTION_FILES` 的先后取相对路径，仍跳过超 `MAX_PROJECT_INSTRUCTION_BYTES`、
  不可读与空文件。
- `packages/domain/src/agent/instructions/manager.ts`：
  - 文件头与 `PROJECT_INSTRUCTION_FILES` 的注释改为"只认当前工作目录这一层"，说明这是刻意的
    收窄（子目录 / 路径限定规则不在范围内），并说明为什么（规则来源可预测、检查点位置恒定）。
  - `instructionsForRun` / `section` / `labelOf` 的行为不变：仍是每请求前置的一条 user 消息，
    仍不进 system prompt、不进账本。
- `packages/domain/src/agent/agent-repository.ts`（端口声明）的 `collect` 注释同步。
- 技能收集**不动**：`collectSkills` 仍按祖先收集。

## 断言

- `scripts/smoke-prompt-content.ts` 新增：
  - 祖先目录有一份 `AGENTS.md`、`cwd` 是它的子目录且自己没有 → 请求里没有项目指示那条消息
    （旧行为会带上）。
  - `cwd` 自己有一份 → 仍作为第一条 user 消息出现，标签是相对 cwd 的文件名。
  - 既有断言（包在 `<system-reminder>` 里、system prompt 里没有、账本里没有）保持绿。
- `scripts/smoke-resume.ts` 的 `CountingStore.override collect(cwd)` 不变（签名不动），仍绿。

## 验收

```bash
npm run check
node scripts/smoke-prompt-content.ts
node scripts/smoke-resume.ts
node scripts/smoke-session.ts
```

四条全绿（exit 0）。`smoke-prompt-content.ts` 不在 `tsconfig` 的 include 里，改完照样跑它。

## 结果

提交：`38e3829`（`ticket/04-project-instructions-cwd`）。

改动清单：

- `packages/infra/src/agent-repository.ts`：`AgentFileStore.collect(cwd)` 只读 `cwd` 这一层
  （`resolve(cwd)` 后按 `PROJECT_INSTRUCTION_FILES` 取相对路径），不再经 `ancestorsRootFirst` 向祖先爬；
  超 `MAX_PROJECT_INSTRUCTION_BYTES`、不可读、空文件仍静默跳过。`collectSkills` 的祖先行为与端口签名
  未动，仅同步 `ancestorsRootFirst` 的注释（现在只服务技能）。
- `packages/domain/src/agent/instructions/manager.ts`：文件头、`PROJECT_INSTRUCTION_FILES`、
  `MAX_TOTAL_CHARS`、`instructionsForRun` / `section` / `labelOf` 的注释改为「只认当前工作目录这一层」，
  写明是刻意收窄（规则来源可预测、请求开头检查点位置恒定；子目录 / `paths:` 式规则不在范围）。
  折段与标签行为未变。
- `packages/domain/src/agent/agent-repository.ts`：端口 `collect` 的声明注释同步（不向祖先爬、返回顺序
  是清单先后、技能仍按祖先收集），并修正「system prompt 每次运行收一次」的陈旧说法（ADR-0096）。
- `scripts/smoke-prompt-content.ts`：新增「项目指示：只认当前工作目录这一层，不向祖先爬」一节，
  三条断言：祖先目录的 `AGENTS.md` 不进请求、整条请求里没有祖先正文、`cwd` 自己那份仍是第一条 user
  消息且标签是相对 cwd 的 `AGENTS.md`（不含 `../AGENTS.md`、不含祖先正文）。先写断言跑红（3 FAIL），
  实现后转绿。

不变式断言：项目指示是每请求一条、在账本之外——既有断言已覆盖（「请求的第一条是 user 消息」、
「system prompt 里没有项目指示」、「真正的那条 prompt 仍是最后一条 user 消息」、「账本里没有那一条」），
按票面要求未重复添加。

命令与 exit code（合并 `integration/compaction-preservation` 前后各一遍，均 0）：

- `npm run check` → 0
- `node scripts/smoke-prompt-content.ts` → 0
- `node scripts/smoke-resume.ts` → 0
- `node scripts/smoke-session.ts` → 0

合并：`git merge integration/compaction-preservation` → `Already up to date`（无冲突，无需重解）。

偏差：无。提醒：`scripts/smoke-prompt-content.ts` 不在 `tsconfig` 的 include 里，`npm run check` 抓不到
它的类型错误，已显式运行。
