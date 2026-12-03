# 04 文档与 ADR

Type: task
Status: resolved
Blocked by: 03

## Question

把「一条消息一个时间戳、账本行原样采用」这条规则写进文档，让下一个人不用从代码反推（spec 故事 21、
Further Notes 的「文档」一条）。

范围：

- **新 ADR** `docs/adr/0103-*.md`（名字自取，主题：一条消息一个时间戳 / 删掉 `stamps`）。
  按 0097、0098 的写法（文首「日期 · 状态：已接受，已落地」带 `npm run check` 与实际跑过的 smoke 结果、
  背景 / 决定 / 后果 / 不可逆性与代价）。它取代 ADR-0035 里「会话视图 = `messages` + 与它逐位对齐的 `stamps`」
  那条形状——继 0097（`messageIds`）之后再削一条平行数组。必须写下：行时间取消息体时间、盖章点只有一个
  且在消息第一次出现在事件里之前、唯一的可感知行为变化（缓存计时起点从响应写完提前到响应开始）、
  不迁移 / 不升版本 / 旧文件怎么读。
- `docs/adr/0035-ledger-sinks-below-port.md`：文首注记区加一条（2026-12-01），指向新 ADR。
- `docs/adr/README.md`：表格加新 ADR 一行（与相邻行同格式）。
- `docs/architecture.md`：会话视图那段（342 行附近）删「与它对齐的 `stamps`」，改成「每条消息带着自己的
  时间戳」，并写清「消息行读消息体、状态行读行时间」的二分；全文对其他 `stamps` 的当前时态说法一并扫。
- 陈旧措辞清扫：`scripts/smoke-session-view.ts`（293–294、311、321 行的 "stamps" 说法）、以及
  `docs/adr/0092`、`docs/adr/0081`、`docs/adr/0035` 里那些**在说当前形状**的句子。历史 ADR 的正文不改，
  靠新 ADR 的取代注记指路（本仓库惯例）。

## 验收

- `& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1`（在 worktree 根目录跑）
- `node scripts/smoke-ledger-view.ts` exit 0
- `git grep -n stamps` 只剩历史 ADR 正文与取代注记；`packages/` 与 `scripts/` 下为零

## Answer

新 ADR：`docs/adr/0103-one-message-one-timestamp.md`，标题「0103：一条消息一个时间戳——账本行原样采用，
不再维护平行的时间数组」。按 0097 / 0098 的笔法：文首带日期与「已接受，已落地」、`npm run check` 与
smoke 结果（注明本机 `node_modules/.bin` 垫片缺失，用等价脚本 `check.ps1` 跑同样四步）、取代 0035 里
「`messages` + 与它逐位对齐的 `stamps`」这条形状（连同袋 v2 字段表的 `stamps` 与收据的 `at`）；正文
背景 / 决定 / 被取代的是什么 / 没有被取代的 / 后果 / 不可逆性与代价。写清的四条：行时间取消息体时间
（写盘不盖第二个时刻）、盖章点只有一个且在消息第一次出现在事件里之前（user 取走写账、assistant 响应
开始、toolResult 生成、状态行取行时间）、唯一可感知的行为变化（缓存过期计时起点从响应写完提前到响应
开始）、不迁移 / 不重写 / 不升版本且旧文件照常读消息时间（引 `smoke-ledger-view` 的旧文件一例：行时间
2000、消息体 1000，交回 1000 且文件字节不变）。

改过的文档：

- `docs/adr/0103-one-message-one-timestamp.md`（新建）——新 ADR。
- `docs/adr/0035-ledger-sinks-below-port.md`——注记区在三条 2026-11-29/11-30 之后加 2026-12-01 一条，
  指向 0103：会话视图不再有与 `messages` 对齐的 `stamps`（连同袋字段与收据的 `at` 一起退），是继 0097
  之后再削一条平行数组；正文未动。
- `docs/adr/README.md`——清单表格在 0102 之后加 0103 一行（与相邻行同格式）。
- `docs/architecture.md`——「SessionManager 是真相之源」的会话视图描述删掉「与它对齐的 `stamps`」，改成
  每条消息带着自己的 `timestamp`；补进「消息行读消息体、状态行读行时间」这唯一二分并链到 0103；全文
  其余 `stamps` 的当前时态说法为零（只剩历史 ADR 正文与注记）。
- `docs/adr/0081-context-is-the-run-window.md`——注记区加 2026-12-01 一条：决定 4 与被否决选项里
  「阶梯要 `messageIds` / `stamps`」的两个字段都已不在视图上（0097 收 id、0103 删 stamps）；正文未动。
- `docs/adr/0092-queued-input-is-content.md`——复核后**未改**：它写的时刻口径（user 的戳在取走点盖、
  入队不盖章）与单盖章点一致，没有在说已经变了形状的句子。
- `scripts/smoke-session-view.ts`——复核：票 03 已把三处英文注释里的 `stamps` 改成 item 自己的
  timestamp，无残留。

`git grep -n stamps` 剩下的（`packages/` 与 `scripts/` 为零，exit 1 即无匹配）：

- `docs/adr/0035` 正文两处（第 53、70 行的历史形态描述）＋ 新加的 2026-12-01 注记；
- `docs/adr/0081` 正文两处（第 55、74 行）＋ 新加的 2026-12-01 注记；
- `docs/adr/0097` 取代行里对旧形状的命名（「`messageIds` + `stamps`」）；
- `docs/adr/README.md` 的 0097 与 0103 两行清单（历史叙述与本次决定的描述）；
- `.scratch/` 下其他 feature 的历史票与调研快照，不属文档面。

验证（worktree 根目录，全部改完之后重跑）：

- `& C:\Users\a1368\Desktop\message-entry-time-harness\check.ps1` → 0
- `node scripts/smoke-ledger-view.ts` → 0（另跑了 `node scripts/smoke-instructions-nested.ts` → 0）
- `git grep -n stamps -- packages scripts` → 无匹配（exit 1）

commit `2f470ad`（分支 `ticket/04-docs`，基于 `fdf3a04`）。未改 `packages/` 与 `scripts/` 任何一行，未
push，未动主检出里除本票以外的文件。
