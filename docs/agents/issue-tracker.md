# Issue tracker：本地 markdown

issue 与 spec 是 `.scratch/` 下的 markdown 文件。

## 约定

- 一个功能一个目录：`.scratch/<feature-slug>/`；spec 是 `spec.md`。
- 实施类 issue 一个 ticket 一个文件：`issues/<NN>-<slug>.md`，从 `01` 编号。绝不合并成一个 tickets 文件。
- 分诊状态写在文件顶部附近的 `Status:` 行（字符串见 `triage-labels.md`）。
- 评论与对话历史追加到文件底部 `## Comments` 之下。

## skill 这么说时

- **发布到 issue tracker**——在 `.scratch/<feature-slug>/` 下新建文件（必要时建目录）。
- **取出相关 ticket**——读用户给出的路径或编号对应的文件。

## Wayfinding（`/wayfinder`）

- **Map**——`.scratch/<effort>/map.md`，承载 Notes / Decisions-so-far / Fog。
- **子 ticket**——`.scratch/<effort>/issues/NN-<slug>.md`；`Type:` 记 `research` / `prototype` /
  `grilling` / `task`，`Status:` 记 `claimed` / `resolved`。
- **阻塞**——顶部 `Blocked by: NN, NN`；列出的文件全部 `resolved` 即未阻塞。
- **前沿**——打开、未阻塞、未认领的文件中编号最小者，优先处理。
- **认领**——动工前设 `Status: claimed` 并保存。
- **解决**——在 `## Answer` 下写答案，设 `resolved`，再向 `map.md` 的 Decisions-so-far 追加要点与链接。
