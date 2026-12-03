# 撤回 ADR-0105 的备份（2026-12-01）

所有者否决了「账本的行回到 domain」那一刀：袋只持会话视图（`messages` / `usage` / `leafId` / …），
domain 不认识 `SessionEntry`。工作区里与之无关的另一坨改动（工具批的五入口拆分，0089 / 0090 / 0104
的注记）原样保留。

被删掉的东西在这里各留一份：

- `0105-session-entries-back-into-domain.md`——那篇 ADR（从未提交，工作区里的稿）。
- `branch.ts` / `ledger.ts` / `title.ts`——当时新增的三个纯函数文件。

完整的工作区快照（含工具批改动）在 `git stash list` 的第一条：

```
stash@{0} backup: 0105 ledger + tool batch split
```

取回某个文件：

```bash
git checkout 'stash@{0}' -- <path>
```
