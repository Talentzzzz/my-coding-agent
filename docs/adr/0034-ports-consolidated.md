# 0034：六份端口声明归一——agent 根一份 agent-repository.ts，子包不再自带仓储

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 四棒绿——R2 的子包向上清单从根
types.ts 一处扩为「types.ts + agent-repository.ts」两处；smoke-tools / smoke-models /
smoke-sessions / smoke-api / smoke-mux 全绿；零行为变化——接口名与桶导出不变，infra / case /
trigger / app / scripts 零改动）

取代：[0030](0030-five-module-layering.md)（部分，2026-11-22——决定 3 的「端口归消费方声明：
消费方包内专用 `xxx-repository.ts`」住址半；「不设独立 ports 包」与端口化本体不变）、
[0031](0031-context-folded-into-session.md)（部分，2026-11-22——决定 4 的 `AgentsMdRepository`
住消费方包内半）、[0032](0032-prompt-folded-into-domain.md)（部分，2026-11-22——决定 2 的端口
住址半；`AgentsMdFile` 本体仍住 prompt 子包）、
[0033](0033-per-package-types.md)（部分，2026-11-22——决定 3 锚点清单里端口接口的住址：六个
`xxx-repository.ts` 并成根 `agent-repository.ts` 一份）

**被部分取代（2026-11-22）**：「六份声明」这一半由 [0036](0036-agent-repository-one-interface.md)
收成**一个 `AgentRepository`**——六个具名接口并成一个、三份同形设置端口并成一对
`read` / `write`、infra 加组合类 `AgentFileStore`、注入面六字段收单字段。本篇其余决定（住址在
agent 根一份归一文件、不设 ports 包、子包不再自带仓储、infra 逐存储域实现）继续成立。

## 背景

ADR-0030 决定 3 把端口声明的住址定在「消费方包内专用 `xxx-repository.ts`」。六份文件散在四个
子包：session 三份（session / session-defaults / tool-results）、llm 一份（model）、tool 一份
（tool-defaults）、prompt 一份（agents-md）。同日的类型归拢（0033）把被跨包消费的类型集中进根
types.ts 之后，两个事实让「消费方包内」开始硌手：

1. **消费者不是子包，是编排层与彼此。** 六份声明的直接消费者全部在 agent 根（agent.ts /
   types.ts / session-factory.ts）与各子包内部（SessionManager、ModelManager、ToolManager、
   buildRequestPrompt、spill）——没有一份只属于声明它自己的那个子包。「住消费方包内」里的
   「消费方」对端口来说从来不是单一包。
2. **读端口面要跨五个目录。** domain 对存储的全部承诺（11 方法的 SessionRepository、三份同形
   home-json、只写归档、项目指示收集）没有单一住址；R2 守卫还要为「消费方包内」保住整个子包的
   自留地。

## 决定

六份声明并成 agent 根的一份 `packages/domain/src/agent/agent-repository.ts`；子包不再自带仓储
文件。纪律换形不换神：端口仍由 domain 自己声明、infra 逐存储域实现、组合根注入（ADR-0030 的
依赖倒置本体）；住址从「消费方包内」改为「与根 types.ts 同级的归一文件」——跨子包消费的定义
独占在根，这条共享内核纪律（0033）从类型扩展到端口声明。R2 的子包向上清单从一处变两处（根
types.ts、根 agent-repository.ts）。

## 后果

换来——domain 的端口面一眼看全、契约改动只落一份文件、`UnknownSessionError`（错误语义的那半
词汇）与其余端口词汇同住一处；R2 的例外面从「整个子包自留地」收窄成一个具名文件。背上——
agent 根多一份文件；「住消费方包内」在已接受 ADR 里的话要靠取代者注记对齐；session 子包失去
一个同名文件（`session-repository.ts` 曾是它的门口）。

## 不可逆性与代价

住址是纯机械事，可逆——名字与桶导出不变，把六份声明搬回去即恢复旧形。真正的代价与任何住址
决定相同：读者一旦依赖「读端口只去一处」，再散回去就是文档与代码失配。

## 被取代的是什么

1. **0030 决定 3 的住址半**：「消费方包内专用 `xxx-repository.ts`」→「agent 根一份
   `agent-repository.ts`」。「不设独立 ports 包」**保留**——归一文件不是 ports 包：没有目录、
   没有索引层，就是一份文件。
2. **0031 决定 4 的住址半**：`AgentsMdRepository` 住 prompt 子包 → 住根归一文件。
3. **0032 决定 2 的住址半**：端口接口随子包 → 端口接口住根；`AgentsMdFile` 本体仍住 prompt
   子包（它是指令文本词汇、`collect` 的返回形状，不是端口）。
4. **0033 决定 3 的锚点清单**：端口接口锚点从「六个 `xxx-repository.ts`」改为「根
   `agent-repository.ts` 一份」；`BashSettings` / `ModeSettings` 与 Context 家族两族锚点不动。

## 没有被取代的

- **R1 依赖方向与组合根注入**（infra → domain，app 构造实现）原样；domain 仍造不出 infra，
  端口全必填。
- **端口面 = 触盘动词**；袋子上的树操作不进端口。
- **hold 契约三条**仍写进 `SessionRepository` 的接口文档（随迁归一文件，一字未动）。
- **infra 逐存储域一个实现**（session-store / home-json / tool-results / agents-md）原样——
  home-json 一个实现满足三份同形声明的形状不变。
- **接口名、方法面、桶导出名字**全部不变——这是零行为变化的根据。
