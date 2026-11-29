# 04 文档：ADR-0090 与四处同步

Type: task
Status: ready-for-agent
Blocked by: 无（可与 01、05 并行）

## 目标（一句话）

为「一批调用是一个决定」写新 ADR `docs/adr/0090-atomic-tool-batch.md`，并让 0086 / 0087 / 0089 /
0005、`docs/adr/README.md`、`docs/architecture.md`、`AGENTS.md` 的口径与它一致。

## 指针（不要凭记忆，按行读）

- Spec：`.scratch/atomic-tool-batch/spec.md` —— 读「决定」五条、「行为表」、「实现」、全部「边界」
  与「风险」；「文档」一节就是本票的清单。
- 先读这三篇的**格式与语气**（中文、`日期：… · 状态：…` 头、`取代` / `没有被取代的`、`## 背景` /
  `## 决定` / `## 后果` / `## 不可逆性与代价`）：
  `docs/adr/0086-batch-approval-per-call-decisions.md`、
  `docs/adr/0087-approval-is-an-explicit-step.md`、
  `docs/adr/0089-tool-batch-into-tool-manager.md`；
  以及 `docs/adr/0005-stateless-session-architecture.md` §5（恢复与结束重启）。
- `docs/adr/README.md`：表里 0086–0089 那几行（约 `:110-113`），新行加在末尾。
- `docs/architecture.md`
  - 循环第 5 步（约 `:228`）：工具批三步的描述。
  - 扩展点一节（约 `:256`）：现在写着「同一批里不受闸的调用照跑…逐调用裁决：deny 只关闭它点名的
    那个（一条带理由的错误结果），同批被允许的照跑」——这段整段按新语义重写。
  - 决策表（约 `:609`，含「审批作为 `Agent` 内部的逻辑」那一行）。
- `AGENTS.md`：`approval` 条目（约 `:51`，「一批调用准备完之后它回答『哪些要问人』」那句）。
- `CONTEXT.md`：没有 approval 条目（只有 `phase` 与零散引用）；grep `照跑` / `审批` / `悬空`，
  若有与「其余照跑」「拒绝只关它点名的那个」同义的跨引用则同步措辞，没有就在结果里写明「无跨引用」。

## 改动（逐条）

1. **新 ADR `docs/adr/0090-atomic-tool-batch.md`**，标题
   「0090：一批调用是一个决定——作废与停驻两条短路」。内容至少覆盖：
   - 决定五条（整批、作废、停驻、任一 deny 即作废、卡片集合 = 悬空 ∩ 受闸），写清
     `executeToolCalls` / `recoverPendingToolCalls` 两条路径各自的短路点；中止不属于这两者
     （不写结果、不留批状态，下一次运行的恢复遍接手）。
   - 取代清单：0086 决定 3 / 4（「其余照跑」与「逐调用裁决」）、0087 决定 2 里「只关闭它点名的
     那一个」的半、0089 决定 1 里 `executeToolCalls` 的语义句；0005 §5 的派生化改成
     「悬空 = 全部调用，问题 = 悬空 ∩ 受闸」。
   - 同行的对照与本文选择的理由：Gemini CLI 默认整批级联但可关、Claude Code 无理由拒绝 = 停轮、
     Codex 逐调用 + 显式 Abort。
   - 后果：可观察的变慢（默认模式下 `read` 与 `bash` 混批时 `read` 也要等批 `bash`）、一次参数
     笔误多花一轮往返；E3（崩溃半套答案整批关闭）、E4（停驻期间改模式：卡片消失、答案 409、点
     「继续」让恢复遍把非受闸的自动放行）、E5（停驻期间工具被停用 → 恢复时整批作废）。
   - 没有变的：`failToolCalls`（截断）、wire/mux 帧、`ToolManager` 的住址（0089）、审批只属于活
     进程（0070）。
2. **0086 / 0087 / 0089 顶部各加一条当日注记**，沿用现有 `**2026-11-29 注**：…` 格式，点名被取代
   的决定编号与 0090 的链接。**改 0005 §5** 的派生化措辞（或用同格式注记指向 0090），让「悬空 =
   全部调用 / 问题 = 悬空 ∩ 受闸」只在这一个地方有权威说法。
3. **`docs/adr/README.md`** 加一行 0090（照现有列的写法：标题式摘要 + 状态与验证证据 + 取代关系）。
4. **`docs/architecture.md`** 三处按新语义改写：循环第 5 步（准备失败 → 整批作废、有受闸 → 整批
   停驻、进入即全跑）、扩展点一节的整段、决策表那一行。
5. **`AGENTS.md`** 的 `approval` 条目加一句（spec 原话）：「一批是一个决定：任一步短路则整批不跑；
   拒绝任意一条等于放弃整批。」并把「同批其余照跑」的措辞换掉。
6. **`CONTEXT.md`** 按第 5 条同口径检查跨引用；没有就记录「无跨引用」。

## 不要做

- 不改任何源码、smoke、`packages/web`；不改 spec 本身（spec 由收尾时统一改状态）。
- 不重开已定决策；ADR 里不写实现步骤清单，只写决定、理由、后果与代价。
- 不把「逐调用卡片」写成被取消——卡片与逐条允许/拒绝仍然保留，废弃的是「逐调用裁决」。

## 验收

```bash
npm run check
node scripts/check-tokens.ts packages/web/src/tokens.css packages/web/src/style.css
```

- 两条 exit 0（本票预计零源码改动，用于证明没碰坏东西）。
- 自检：`grep -rn "其余照跑\|照跑" docs/ AGENTS.md CONTEXT.md`（中文，用编辑器工具或 rg 均可）——
  只允许出现在描述**过去**或被取代语义的句子里，且同句带 0090 链接。
- 收尾：`Status: done`，`## 结果` 列出新增/改动的文件与自检结论。
