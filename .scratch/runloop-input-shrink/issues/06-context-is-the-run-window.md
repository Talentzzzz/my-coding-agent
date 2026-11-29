# 06 — 窗口归运行：`Context` 就是请求窗口，账本退回写目标

Type: task
Status: done
Blocked-by: （无——用户在设计讨论中直接定向）

## 背景

票 01–05 按 spec 落了 0080 的形状（`RunInput.context` 只留 `system` + `tools`，`messages` 每轮从账本
重放；`runLoop(input, session)` 两个入参）。用户否掉这两条：

- 「`runLoop` 里不再操作 `Session` 里的 `messages` 数组了，而是都操作 `Context`，并且 `Context` 在进入
  `runLoop` 之前就已经拼装好了，后续 `prepareRequest` 也只是修改 `Context`，并且把修改落盘。」
- 「不要放到 `activeRun` 里，直接放到 `SessionState` 里。」

## 决定（ADR-0081）

1. `RunInput.context` 回到整只 `Context`（messages + system + tools），入口在循环之前拼好。
2. 窗口的消息数组**就是**账本投影的那一只（同一引用）：`appendMessageEntry` → `adoptAppend` 原地推进，
   落账即入窗；循环不再 push、不再从账本重放。
3. `prepareRequest(input, sessionState, …)` 从窗口出发跑压缩阶梯（阶梯读账本视图，它要 `messageIds` /
   `stamps`），结果写回 `input.context.messages`；`context` hook 的改写只服务本次请求、不回写窗口。
4. 账本挂 `SessionState.session`：`startRun` 在登记运行的同一条同步链上放进，`finishRun` 拿掉；`runLoop`
   因此只有一个入参，`runFromStart` / `prepareRequest` / `dispatchEvent` 都从状态上取。
5. 两处显式守卫：`prepareRequest` 进来时与压缩之后各检查一次窗口与账本投影是不是同一只数组。

## 改动

- `packages/domain/src/agent/types.ts`：`RunInput.context: Context`；`SessionState.session?: Session`；
  两处文档改写。
- `packages/domain/src/agent/session-state.ts`：工厂注释跟随（字段可选，不构造）。
- `packages/domain/src/agent/agent.ts`：`startRun` 拼整只窗口并把袋放进状态；`runLoop(input)` 单入参、
  删掉本地的空窗口与两处 push；`prepareRequest` 收窗口、两处同源守卫、把压缩结果写回窗口；
  `dispatchEvent(sessionState, event)`；新增 `ledgerOf`；`finishRun` 连袋一起交还。
- `docs/adr/0081-context-is-the-run-window.md` 新增；给 0035 / 0071 / 0076 / 0080 加注记；README 清单加一行。
- `CONTEXT.md`：`RunInput`、`SessionState`、`请求窗口的冻结半`、`Context（请求容器）` 四条同步。
- `docs/architecture.md`：L30 的入参枚举与循环一节的入参句。

## 验证

- `npm run check` exit 0。
- 九条 smoke 全 exit 0：`smoke-session`、`smoke-tools`、`smoke-subscribe`、`smoke-approval-recovery`、
  `smoke-approval-queue`、`smoke-resume`、`smoke-replay`、`smoke-prompt-content`、`smoke-ledger-view`。
- 票前既有红不变：`smoke-projection` 一条、`smoke-stream` 三条。

## Result

已落地。窗口与账本同源（同一只数组），压缩经阶梯落盘后窗口指向新视图；`runLoop` 只剩一个入参。
`agent_end.messages` 仍不含运行自己的那条 user 消息——那是 0080 已披露的例外，本篇不动。
