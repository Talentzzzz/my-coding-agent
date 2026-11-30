# 03：ADR 0101 与文档收账

Status: ready-for-agent
Blocked by: 无（与 01 并行；名字以 01 号票的表格与 `../spec.md` 为准。集成分支上 01 落地后，动笔前读一遍最终代码）

本票只写文档，不碰代码。读者是未来改引擎的人：他们要知道两条通路分界在哪、为什么「已加载」不落盘。

## 做什么

1. `docs/adr/0101-nested-instructions-load-on-demand.md`（编号 0101：0099 已被在飞的上下文计量工作占用，
   0100 是另一条线上已合的压缩前缀 ADR，不重号）。分节照 0096 的篇幅，写清：
   - **为什么懒加载走账本行而不是每请求重放**：窗口是账本的投影（ADR-0035），行让重放逐字可复原；每请求
     重放会另造一份「什么进过上下文」的侧写状态。
   - **与 ADR-0096 的两条通路分界**：启动集是运行级（请求开头、不进账本、每次运行重收），懒加载是会话级
     （跟着工具结果进账本、压缩即消失）；两者共用同一个 `<system-reminder>` 外框与同一份标签规则。
   - **「已加载」是推导量**：`SessionLedgerView.loadedInstructions` 由活跃链加压缩切口现算，分支变短、压缩
     清空、fork 继承、resume 复原都不需要各自的账；`SessionState` 不缓存它。
   - **预算取舍**：单文件 40,000 字符上限（超了送开头 + 一句指路），不设单轮总量上限——压缩是阀门
     （ADR-0037 的阶梯本来就在量整个请求，ADR-0051、0099）。
   - **触发口径**：`read` / `write` / `edit` 三个工具、只认成功结果、路径同 `resolveToolPath`；
     `grep` / `glob` / `bash` 不触发（Claude Code 的 bash「算作读」清单要按平台分 sh/cmd，第一版不做）。
   - **事件与快照**：`instruction_loaded` 只带显示用相对路径；投影出的 user 消息没有消息 id、不进
     `SessionSnapshot.messages`，客户端零改造（除那一行提示）。
2. `docs/architecture.md`：项目指示那节补第二条通路与两个端口动词；请求流程处说明「启动集那条 + 窗口里的
   懒加载行」。
3. `CONTEXT.md`：术语表加 nested instructions（懒加载的项目指示）一条；`project instructions` 词条补两句
   两条通路的分界。
4. `docs/notes.md` 若已有与新端口/事件同族的坑，追加一条；没有就不写。

## 约束

- 中文散文，标识符/路径/命令/协议名英文；ADR 形状照 0096。
- 不发明与代码不符的名字：以集成分支上的代码为准（端口动词、事件负载、上限数字、行种类 `type: "instruction"`）。

## 验收

- 文档与代码逐项对得上（名字、事件负载、40,000 这个数字、`type: "instruction"`）。
- `npm run check` 绿（文档不影响，仍跑一次）。
- 收尾合并集成分支 tip。

## Comments
