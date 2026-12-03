# 袋只剩链

Status: ready-for-agent

## 需求

1. **`Session` 只留 `sessionId` / `cwd` / `entries`**，删 `title` / `model` / `mode` /
   `resumable` / `usage`。
2. **盘上 `.json` 的 `title` / `model` / `thinkingLevel` / `mode` 保留**。写快照从「整份替换」
   改成 patch：端口 `patchSnapshot(id, patch)` 读旧 record、合并、写；`appendEntry` 不再收
   `record`（它只在诞生用过，诞生值由 `beginSession` 的登记回答）。
3. **`resumable` 从服务端删干净**：`SessionRecord.resumable` 与 `pendingApproval` 兼容读、
   `SessionRow.resumable`、`SessionSnapshot.resumable`、`status` 帧、侧栏「可继续」、
   `setResumable` 与运行结束的调用、fork 复制。`resumableOf` 保留并从包门面导出。
4. **`usage` 不进袋**：`SessionManager.viewOf` 每次从 `readEntries` 现折。快照与 `status` 帧
   照旧带 `usage`（客户端不自己累加）。
5. **baseline 带 `entries`（链尾一页），不带 `messages`**。分页单位是行；`oldestEntryId` 就是
   页首行的 id；只有尾页投影，更早的页按原始历史渲染。历史端点同样返回 entries。
6. **`branchGraph` 出快照**：新增 `GET /api/sessions/{id}/branch-graph`（`Agent.getBranchGraph(id)`），
   分支页打开时才取。打开会话不再算图（今天是一次多余的整份读）。
7. **客户端**：baseline 用 `sessionViewOf(entries, usage).messages` 折一次，之后 `message_end`
   追加；「继续」用 `resumableOf(messages)` 现算；侧栏去掉「可继续」；分支页按需拉图。

## 约束

- 盘上版本不动；旧文件多出的 `resumable` / `pendingApproval` 读时忽略、不再写。
- `entry` 帧形状不变（仍只带 id + 时间戳）；客户端不维护账本链。
- 新 ADR（0113）记这七条决定、取代关系（0070 决定 6、0015、0106 的 usage 例外、0111 字段表、
  0112 的图、0047 的分页）与代价。文档、注释用中文。
- 绿点是 `npm run check` 加 README 的 smoke 清单；01–05 的中间状态允许红。

## 代价（写进 ADR）

- 每个状态帧一次整份 `.jsonl` 读（`usage` 现折）。
- 每次改名 / 换模型 / 换模式多一次 `readSnapshot`（小文件）。
- baseline 载荷约 1.2–1.4 倍；同样 N 行能看到的对话更少（状态行占名额）。
- ~130 处 smoke 的 `snapshot.messages` 要改成投影。

## 验收

1. `Session` 只有三个键（`Object.keys` 断言）。
2. 改名、换模型、换模式之后 `.json` 里其余字段不丢。
3. baseline 有 `entries`，没有 `messages` / `branchGraph` / `resumable`。
4. 侧栏没有「可继续」；中断、冷启动、审批停驻三种情形的「继续」行为与今天一致。
5. 只有打开分支页才产生图请求。
6. `npm run check` 绿；README 的 smoke 全绿（既有红照旧登记）。
