# 0032：prompt 叶子包并入 domain——回到五模块

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 四棒绿——五模块 R1 与四子包 R2 的
新守卫面；smoke-tools / smoke-sessions / smoke-api / smoke-mux 全绿；零行为变化）

取代：[0031](0031-context-folded-into-session.md)（部分，2026-11-22——决定 3 整条退场：叶子包
并入 domain 作第四个子包；决定 5 的守卫半改写回五模块。决定 1/2/4 的实质——context 并入
session、`ContextManager` 类解散、AGENTS.md 收集端口化——原样成立，见该 ADR 的取代者注记）

取代者：[0034](0034-ports-consolidated.md)（部分，2026-11-22——决定 2 的端口住址半：六份端口
声明归一住 agent 根的一份 agent-repository.ts，prompt 子包不再自带仓储；`AgentsMdFile` 本体仍
住 prompt 子包）、[0038](0038-prompt-split-systemprompt-instructions.md)（部分，2026-11-22——
决定 1 的包形状：仍在 domain，但一拆为 `systemprompt` / `instructions` 两个子包，组合点上提到
agent 根；「在 domain 里」与五模块形状不变）

## 背景

ADR-0031 把 system prompt 拼装与 AGENTS.md 收集拆成叶子包 `@my-agent/prompt`，动机是
context 包的「包名与内容错位」与 R3 的路径豁免。落地一天后复盘，两个事实浮出来：

1. **叶子形状没有换来任何复用**。全仓只有一个消费者：domain 自己——`buildRequestPrompt` 的
   唯一调用点是引擎的 `prepareRequest`。叶子收益的预设（「全仓最容易被复用的一块」）没有
   兑现的路径。
2. **两个包为一片叶子付着特例税**。R1 多两条边（`domain → prompt`、`infra → prompt`）、
   R1 的模块清单多一项、文档里「五模块」与「六模块」的说法开始漂移（AGENTS.md 约定段写着
   六模块、括号里只列五个）。端口化的收益是真实的——fs 归 infra、端口全必填——但那是
   决定 4 的收益，与「单独成包」无关：端口一样可以住在 domain 的一个子包里。

## 决定

1. **叶子包并入 domain 作第四个子包**：`packages/prompt/src/` 的五个文件原样搬进
   `packages/domain/src/agent/prompt/`（保留文件名与子包 `index.ts`——与 llm / tool 同形；
   session 是唯一没有 index.ts 的子包，那是历史形状不是纪律）。包对本仓零依赖的性质原样
   保留，只是「叶子」的邻居从两个包变成自己的根。
2. **端口随包**：`AgentsMdRepository` / `AgentsMdFile` 住 prompt 子包（消费方包内原则不变），
   经 domain 桶转出；infra 的 `AgentsMdStore` 改从 `@my-agent/domain` 取端口类型，与
   `SessionRepository` 等五个端口同一条 import 路。公开面只加一个名字 `AgentsMdFile`
   （infra 实现需要）；`buildRequestPrompt` 不出包——它只被引擎调用。
3. **守卫改写回五模块**：R1 撤两条边——`domain → 零本仓依赖`（ADR-0030 原文恢复）、
   `infra → { domain }`；R2 子包清单 `["llm","session","tool"]` → `["llm","prompt","session",
   "tool"]`；R3 无涉（子包零触盘）。构建面各删一行：根 workspaces、install-deps 的包清单、
   tsconfig 的 paths 与 include。

## 被取代的是什么

- **0031 决定 3**：独立叶子包不再存在——system prompt 拼装与项目指示收集住 domain 的
  prompt 子包。
- **0031 决定 5 的守卫半**：六模块回到五模块，两条特例边消失；R2 子包清单回到四个。
- **0031 后果节第一条**（「domain 多一条本仓依赖边」）：随之失效，domain 重新对本仓零依赖。

## 没有被取代的

- **0031 决定 1 / 2**：context 并入 session、`ContextManager` 类解散、编排半归 `Agent`
  私有方法——原样。
- **0031 决定 4**：AGENTS.md 收集端口化、端口全必填、经 hub → 工厂 → `AgentConfig` 一路
  递到调用点——原样，只是端口的住址从叶子包变成子包。
- **0030 的五模块定义与端口纪律**：本篇正是让它们回到字面——五模块、domain 零本仓依赖、
  端口住消费方包内。

## 后果

- 分层守卫少两个特例（两条 R1 边、第六模块的清单项）；文档里「五模块」名实一致。
- domain 与 infra 的依赖清单各少一行 `@my-agent/prompt`；workspace、tsconfig 各少一行。
- prompt 子包是 R2 四个子包里唯一不 import 根 types.ts 的——它对共享内核也零依赖，
  叶性原样，只是不再需要为它开第六个模块的席位。

## 不可逆性与代价

回退等于重建 `packages/prompt`、恢复 R1 两条边与六模块清单、tsconfig 加回 paths——机械、
无行为风险；本 ADR 不保留退路。真正的代价与收益同源：一片零依赖的叶子重新耦合进了 domain
包的发布面（公开面只多 `AgentsMdFile` 一个类型名），换来的是模块清单与文档的说法重新对齐。
