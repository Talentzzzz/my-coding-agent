# 分诊标签

五个规范分诊角色到本仓库 tracker 实际字符串的映射（当前是恒等映射）。

| 角色 | 本仓库 | 含义 |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | 维护者需要评估这个 issue |
| `needs-info` | `needs-info` | 等待报告者提供更多信息 |
| `ready-for-agent` | `ready-for-agent` | 已完整规格化，可以交给 AFK agent |
| `ready-for-human` | `ready-for-human` | 需要人来实施 |
| `wontfix` | `wontfix` | 不予处理 |

本仓库用本地 markdown 追踪、没有标签系统：这些字符串写在 issue 顶部 `Status:` 行里，**不是** GitHub 标签。
