# 票 03：文档（ADR-0053 + 注记 + 术语）

Status: resolved
Blocked-by: 02
Blocks: 04
Spec: `.scratch/model-port-infra/spec.md`（Implementation Decisions 9、Further Notes ADR 清单）

## 做什么

1. 新增 `docs/adr/0053-model-port-the-only-road.md`：ChatTransport 退场、ModelPort 统一为唯一正路
   （流式契约，决策记录含"为什么流式进端口"——pumpAttempts 三件事全骑在流上）、实现半搬 infra
   （与 AgentFileStore 同构）、组合根必填清算（`?? anthropicMessages` wart 消亡，ADR-0052 曾挂账）、
   词汇半归根共享内核的清单。显式取代 ADR-0052 的"一次性补全、不流式"契约（引用编号）。
2. ADR-0052 加取代者注记（契约被 0053 取代）；ADR-0036 注记补"模型端口的实现半今住 infra"；ADR-0042
   "与存储域同形"措辞随 llm 目录搬家校订；ADR-0007 加注记（裁剪副本住址 domain → infra）。
3. AGENTS.md：llm / port / engine 术语句与布局行（llm 目录住址、词汇半、createModelPort、必填注入）。
4. architecture.md：传输层与装配节同步。
5. GLOSSARY.md / CONTEXT.md：ChatTransport 词条退场（或标注被 ModelPort 取代）、ModelPort 契约更新；
   _Avoid_: 双端口形态、domain 级模型缺省。
6. docs/adr/README.md 索引加 0053。

## 验收

- 引用编号显式、无静默覆盖；`npm run check` 全绿。
