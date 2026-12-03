# 07：全量验收

Status: resolved

Blocked by: 06

Type: task

## 范围

在集成分支 tip `19e9bca` 上跑一遍这个改动能触及的全套既有验证。不改功能。

## 结果

环境：Windows，Node v24.15.0，worktree `C:\Users\a1368\Desktop\mc-worktrees\integration`，
分支 `integration/compaction-preservation @ 19e9bca`（基线 `master` = `113b6e2`）。

| 命令 | exit | 结果 |
| --- | --- | --- |
| `npm run check` | 0 | tsc ×2、tokens 137/111、layering ok |
| `node scripts/smoke-tools.ts` | 0 | all tool checks passed |
| `node scripts/smoke-session.ts` | 0 | session ok |
| `node scripts/smoke-ledger-view.ts` | 0 | ledger view ok |
| `node scripts/smoke-prompt-content.ts` | 0 | prompt content ok |
| `node scripts/smoke-skills.ts` | 0 | skills ok |
| `node scripts/smoke-resume.ts` | 0 | resume ok |
| `node scripts/smoke-replay.ts` | 0 | replay ok |
| `node scripts/smoke-session-view.ts` | 0 | session-view ok |
| `node scripts/smoke-branch.ts` | 0 | branch ok |
| `node scripts/smoke-settings.ts` | 0 | settings ok |
| `node scripts/smoke-stream.ts` | 1 | **既有红**：3 条，见下 |
| `node scripts/smoke-projection.ts` | 1 | **既有红**：1 条，见下 |
| `npm run smoke:boot` | 1 | **既有红**：1 条，见下 |

基线对照：另建一只 `master`（113b6e2）worktree，同三条命令复跑，**失败断言逐字相同**：

- `smoke-stream`：「a cold read answers 405」「an unknown session is a 404 405」+ 一条
  `TypeError: Cannot read properties of undefined (reading 'messages')`——HTTP 方法/路由语义，
  与压缩改动无关。
- `smoke-projection`：「a new root is named from the message it started with」——标题派生，
  与本次改动无关（检查点是 user 消息，但它不在这些夹具里）。
- `smoke:boot`：「there is no landing question 405」（基线那一次还多一条进程句柄泄漏，flaky）。

结论：这三条红是分支基线自带的，不是本 spec 引入的；本 spec 触及的 11 条全绿。

## 自检

- `git diff --stat master..HEAD`：27 个文件、+2114/−459，全部是源码 / 冒烟 / 文档；没有
  `node_modules`、`.scratch`、`dist` 或构建产物。
- `git status --porcelain` 为空；`package.json`（根 + 五个包）未改——没有新运行时依赖。
- 旧口径现役说法已清零（`SUMMARIZATION_SYSTEM_PROMPT`、`cacheRetention: "none"` 实参、
  「点名展开」、「摘要不逐字保留任何东西」）；历史 ADR 的原文按规矩保留。
- `git log --oneline master..HEAD`：每张票一个 `票 NN：…` 提交 + 一个 `Merge branch 'ticket/NN…'`。
- 规格 `Status:` 已改 `done`；票 01–07 全部 `resolved`。

## 偏差

- `smoke-stream` / `smoke-projection` / `smoke:boot` 的既有红不在本票修（与本次改动无关，
  修它们属于另一件事）。
