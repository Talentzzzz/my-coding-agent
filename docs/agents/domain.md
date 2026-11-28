# 领域文档

工程类 skill 探索本仓库时，按这里的顺序消费领域文档。

## 先读什么

- [`../../CONTEXT.md`](../../CONTEXT.md)——领域词汇；本仓库是**单上下文**，它覆盖全部 package。
- [`../adr/`](../adr/)——触及你即将动手的领域的 ADR。
- [`../architecture.md`](../architecture.md)——设计参考；改哪个子系统读对应那节。
- [`../../AGENTS.md`](../../AGENTS.md)——操作约定与一句话术语索引。

任何文件不存在就静默继续。不要指出缺失，也不要主动建议创建它们；`/domain-modeling` 会在术语或决定
**真正**被敲定时惰性创建。

## 本仓库是单上下文

`packages/app`、`trigger`、`domain`、`infra`、`desktop`、`web` 是**一个产品**，不是六个上下文。
没有 `CONTEXT-MAP.md`：多上下文仓库才会在根目录带一份它、每个上下文一份 `CONTEXT.md`、再加
`<context>/docs/adr/`；本仓库没有这样的 map，也不应该在明确决定拆分之前长出这个。

## 用术语表里的词

产出（issue 标题、重构提案、假设、测试名）命名领域概念时，用 `CONTEXT.md` 定义的词，不要漂移到它
`_Avoid_` 的同义词上。需要的概念不在表里，是要么你发明了项目不用的语言（重新考虑），要么是真实空缺
（记下来交给 `/domain-modeling`）。

## 与 ADR 冲突时

明确摆出来并引用编号，不要静默覆盖。与 `architecture.md` 里尚未写成 ADR 的决定冲突，同样说出来。
ADR 的门槛（难以逆转 + 没有上下文会困惑 + 真实取舍，三条同时成立）与编号规则只在
[`../adr/README.md`](../adr/README.md)；不够格的写 `docs/notes.md`。
