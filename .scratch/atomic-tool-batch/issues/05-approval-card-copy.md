# 05 窗口：审批卡片写明「拒绝即放弃整批」并置灰

Type: task
Status: ready-for-agent
Blocked by: 无（可与 01、04 并行）

## 目标（一句话）

审批卡片保留「一张卡片 + 逐条允许/拒绝」，但要在卡片上说清拒绝任意一条等于放弃本批，并在出现拒绝时
把其余「允许」置灰——只改文案与禁用态，**不改协议**。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/atomic-tool-batch/spec.md` ——「实现」§5 与「行为表」第二行。
- `packages/web/src/main.ts`：`approvalBatchCard(pending)`（约 `:1401-1465`）。现状：每项默认允许、
  可单独翻成拒绝、`denyAll` 一次全拒、`confirm` 提交；答案本来就是一次发全批（约 `:1436-1453`）。
- `packages/web/src/style.css`：`.approval-card` / `.approval-strip` / `.approval-item` /
  `.approval-choice`（约 `:1940-2055`）与全局 `.button:disabled`（约 `:2549`）；颜色只准用
  `tokens.css` 里的 `--dsw-*` 变量，**style.css 里不许出现字面颜色**。
- `packages/web/src/tokens.css`：需要新 token 时加在这里；`npm run check` 会拒绝被引用却未定义的
  `--dsw-*`。
- 测试缝：没有 smoke 渲染审批卡片（grep `approval-card` / `approvalBatchCard` 在 `scripts/` 下是空
  的），所以本票靠 `npm run check`（web tsc + token 审计）与 `npm run build:web` 验证。

## 改动（逐条）

1. 在条目列表之后、动作按钮之前加一句说明，例如：「拒绝任意一条将放弃本批全部操作」。样式用
   `tokens.css` 里已有的静音色 token；新增 class（如 `approval-veto-hint`）时同步在 `style.css`
   里加一条只用 `var(--dsw-*)` 的规则。
2. 禁用态：`decisions` 变化后重画所有条目——当**存在任何一条拒绝**时，决策仍为「允许」的那些条目的
   「允许」按钮置 `disabled = true`（已拒绝的条目保留自己的「允许」可点，用于撤销）；「拒绝」按钮
   始终可点。抽一个 `repaint()` 在 `paint` 里调用即可，别引入全局状态。
3. 不要改动 `submit` 的答案形状、`denyAll`/`confirm` 的行为、`aria-pressed` 的语义；置灰只加
   `disabled`。若卡片上已有「全部拒绝」文案与新说明重复，优先保留一个清楚的说法。

## 不要做

- 不改 `packages/web/src` 之外的任何文件；不改 HTTP/mux 协议；不把卡片改成「一键批批准」。
- 不新增字面颜色、不引入新运行时依赖。

## 验收

```bash
npm run check
npm run build:web
```

- 两条 exit 0。逐条跑。
- 收尾：`Status: done`，`## 结果` 写改了哪几行、文案原文、禁用态规则、命令结果。
