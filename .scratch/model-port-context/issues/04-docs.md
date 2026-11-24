# 票 04：文档（ADR-0052 + 注记 + 术语）

Status: resolved
Blocked-by: 02
Blocks: 05
Spec: `.scratch/model-port-context/spec.md`（Implementation Decisions 9、Further Notes）

## 做什么

1. **新增 ADR-0052**：模型请求端口化（兄弟端口 `ModelPort`，不挂在 `AgentRepository` 上）、`Summarize` 接缝退场、context 包收敛为两个作用的公开面纪律。含决策记录：为什么是兄弟端口而不是并入 repository（两种形状注入代价相同，分歧在接口身份——`AgentRepository` 的接口文档是承重墙，塞进 HTTP 会让每个读接口的人问"为什么文件仓储会发请求"；模型不是第五个存储域）。
2. **ADR-0050 加取代者注记**：`ContextRequest` 重新收模型值与 signal——字面反转（当年移出 `Model` 与 `signal` 的理由是"回调闭包拿着"，接缝退场后值必须旅行），"只收值"精神保留（收配置行与 thinkingLevel，不收 `Model` 对象、不收 `ChatTransport`）。注记要显式引用 ADR-0052。
3. **ADR-0036 加注记**：端口归一按外界分两份（盘一个 `AgentRepository`、模型一个 `ModelPort`）；"唯一端口"的措辞指存储域。引用 ADR-0052。
4. **ADR-0037 / 0042 / 0043 / 0049 / 0051**：随 context 收敛同步校订引用句（record 动词转私有、fact 内联、index 收敛等措辞更新）。
5. **AGENTS.md**：context / port / engine 术语句更新（ModelPort、Summarize 接缝退场、公开面收敛）。
6. **architecture.md**：压缩节与装配节同步。
7. **GLOSSARY.md 与 CONTEXT.md**：加 `ModelPort` 词条；`_Avoid_`: 模型回调、summarize seam。

## 验收

- 文档内引用编号显式、无静默覆盖；`npm run check` 全绿（文档改动不影响 check，但保持绿色习惯）。
