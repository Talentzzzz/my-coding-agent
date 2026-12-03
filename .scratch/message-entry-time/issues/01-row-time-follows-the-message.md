# 01 消息行写消息自己的时间

Type: task
Status: resolved
Blocked by: —

## Question

账本行写盘时，行的 `timestamp` 取**消息体自己的** `timestamp`，infra 不再生成第二个时刻。本票只动写入侧
与端口契约注释，不动任何类型形状（`stamps` 的删除是票 03）。

范围（spec「端口契约」第一条）：

- `packages/infra/src/agent-repository.ts` 的 `appendMessage`（诞生半 1316 行附近、已诞生半 1331 行附近）：
  `const timestamp = new Date(message.timestamp).toISOString();`。行的其余形状（`id` / `parentId` / 消息体）
  一个字节不变；`withoutEntryId` 不动；收据的 `at` 仍是 `Date.parse(timestamp)`（本票不删它，票 03 删）。
- 状态行**不动**：`recordStateJson` / `recordCompaction` 仍自己盖行时间——它们没有消息体可依。
- `packages/domain/src/agent/agent-repository.ts` 的 `appendMessage` JSDoc：补上这条契约，并写下全仓唯一
  的二分——**消息行读消息体自己的时间，状态行（压缩摘要 / 懒加载指示 / usage / 截短 / 清空 / leaf）读
  行自己的时间**。这也是 spec「投影」一节要求写进端口注释的那条。
- `scripts/smoke-ledger-view.ts`（主缝，spec Testing Decisions 接缝 1）：新增断言「每次追加后，盘上那一行的
  `timestamp` 等于消息体的 `timestamp`」。夹具已经给消息手写小时间戳（1..6），所以断言精确到毫秒、不依赖
  真实时钟（spec 故事 22）。

## TDD

先加断言并看它红（今天行时间是 `new Date()`，与消息时间不等），再改写入侧看它绿。用 `tdd` skill。

## 验收

- `& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1`（在 worktree 根目录跑；这台机器的
  `node_modules/.bin` 垫片缺失，`npm run check` 找不到 `tsc`，这个脚本跑等价的四步）
- `node scripts/smoke-ledger-view.ts` 与 `node scripts/smoke-tools.ts` exit 0（都不需要供应商密钥）

## Answer

- 动过的文件：
  - `packages/infra/src/agent-repository.ts`——`appendMessage` 的诞生半与已诞生半都改成
    `const timestamp = new Date(message.timestamp).toISOString();`；行的其余形状、`withoutEntryId`、
    收据的 `at: Date.parse(timestamp)` 未动；状态行（`recordCompaction` / `recordStateJson`）仍自己盖行时间。
  - `packages/domain/src/agent/agent-repository.ts`——`appendMessage` 的 JSDoc 补上端口契约与全仓唯一的
    二分（消息行读消息体自己的 `timestamp`；压缩摘要 / 懒加载指示 / usage / 截短 / 清空 / leaf 这些状态行
    读行自己的时间）。
  - `scripts/smoke-ledger-view.ts`——新增 `checkRowTimeFollowsMessage(label, absJsonl, message, receipt)`
    （按收据 id 找到盘上那一行，比对到毫秒），并把它接在首块每次追加之后。
- 断言名字：
  - `诞生那一行：行的 timestamp 等于消息体的 timestamp`
  - `追加那一行：行的 timestamp 等于消息体的 timestamp`
  - `工具调用的行：行的 timestamp 等于消息体的 timestamp`
  - `工具结果的行：行的 timestamp 等于消息体的 timestamp`
  - `第二条 user 的行：行的 timestamp 等于消息体的 timestamp`
- 命令 exit code：`& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1` = 0；
  `node scripts/smoke-ledger-view.ts` = 0；`node scripts/smoke-tools.ts` = 0。
- 提交：`5cab4d8 账本行时间取消息体自己的 timestamp`。`integration/message-entry-time` 仍是 `30ff374`，
  `git merge` 回答 already up to date，无冲突。
- 未出票范围：无（没有为过编译动别的文件）。
