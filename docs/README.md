# 文档索引

本目录是文档入口。`docs/`、`README.md`、`AGENTS.md` 与 `CONTEXT.md` 的正文用中文；代码标识符、路径、
命令、API 名与线上协议保持英文。

## 先读哪一份

| 目的 | 读这份 |
| --- | --- |
| 改代码前搞清楚子系统怎么设计 | [architecture.md](architecture.md) |
| 领域词汇、以及不该用的同义词 | [`../CONTEXT.md`](../CONTEXT.md) |
| 装什么、怎么启动、怎么配 key | [`../README.md`](../README.md) |
| 哪些决定不得重开、踩过哪些坑 | [notes.md](notes.md) |
| 某个决定为什么是现在这样、被改过没有 | [adr/](adr/) |
| 工程类 skill 的仓库约定 | [agents/](agents/) |

## 文档清单

### [architecture.md](architecture.md)——设计参考

请求流程、wire、以及每个选择背后的理由；改哪个子系统，就读它对应的章节。

### [notes.md](notes.md)——实施记录与遗留问题

重开过的与不得重开的决定、验证过的陷阱、技术债。改 `hold`、传输（mux 订阅与连接层）、分支、审批之前
**先读这份**。

### [adr/](adr/)——决定记录

一条 ADR 只回答一个问题：这个决定为什么是现在这样，以及它被改过没有。正文的实况在
[architecture.md](architecture.md)，术语定义在 [`../CONTEXT.md`](../CONTEXT.md)，门槛、编号规则与写法见
[adr/README.md](adr/README.md)——三处都不重复理由。

### [agents/](agents/)——工程 skill 的仓库配置

供 triage、to-tickets、to-spec、code-review、domain-modeling 等 skill 读取：

- [agents/issue-tracker.md](agents/issue-tracker.md)——issue 与 spec 存放在 `.scratch/<feature>/`，含 `/wayfinder` 的 map / claim / resolve 规则
- [agents/triage-labels.md](agents/triage-labels.md)——五个规范分诊角色到实际标签字符串的映射
- [agents/domain.md](agents/domain.md)——领域文档的使用规则；本仓库是**单上下文**

## 还没有的文件

`CONTEXT-MAP.md` 不存在，这是预期状态：多上下文仓库才有它。本仓库在出现真正的上下文拆分决定之前，
只有根目录一份 `CONTEXT.md`。
