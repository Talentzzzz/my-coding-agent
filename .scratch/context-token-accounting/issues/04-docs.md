# 04：文档——ADR-0099 与旧决定的注记

Status: done

## 范围

- 新 `docs/adr/0099-context-measured-anchor.md`：背景、四条决定、后果（中文不再低估、
  每请求从最坏 9 遍全量降到「锚 + 增量」、事件数字口径不变）、被放弃的选项
  （状态栏也换成估算 / 33k 收窄 / 同时改事件口径）、不可逆性。
- `docs/adr/0051-compaction-measures-whole-request.md` 顶部加取代注记（只取代 1–2 条的
  「消息全量估算」计量，`overheadTokens` 的口径与决定 6 不动）。
- `docs/architecture.md` 第 362 行那段改写。
- `CONTEXT.md` 的 **context** / **压缩的算法半** 两条补一句计量口径。

## 验收

文档之间的引用互相一致；`npm run check` 不因文档改动变化。
