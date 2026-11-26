# 0033：每包一个 types.ts——导出类型集中收纳

日期：2026-11-22 · 状态：已接受，**已落地**（`npm run check` 四棒绿——R1/R1b/R2/R3 零改动全过；
smoke-tools / smoke-sessions / smoke-api / smoke-mux / smoke-models 全绿；零行为变化）

不取代任何 ADR——是 [0030](0030-five-module-layering.md) 类型布局条款的**延伸**：共享内核的规则
（被多个子包消费的定义独占根 `types.ts`）原样成立，本篇把它补全到「每个包的类型都有单一住址」。

被 [0055](0055-model-subpackage-and-one-types-home.md) **部分收窄**（2026-11-24）：包级规则不变（每个
包的导出类型仍集中在一份 `src/types.ts`），但 domain 的 `agent/types.ts` 不再只是「共享内核」——
它是 agent 包唯一的类型住址，八个子包不再各有 types.ts。

取代者：[0034](0034-ports-consolidated.md)（部分，2026-11-22——决定 3 锚点清单里端口接口的
住址：六个 `xxx-repository.ts` 并成 agent 根的一份 agent-repository.ts；`BashSettings` /
`ModeSettings` 与 Context 家族两族锚点不动）

## 背景

类型定义散落在各包的实现文件里：domain 约 190 个导出 interface/type 分布在 ~30 个文件（agent.ts、
session-manager.ts、model-manager.ts、snapshot.ts、events.ts……），web 42 个散在 16 个，trigger
16 个散在 8 个，case 的 hub.ts 与 protocol.ts 各有一份。共享内核的规则只管四子包**之间**，包根层
与其它包没有对应约定——「这个类型住哪个文件」没有单一答案，找类型靠 grep。

## 决定

1. **每包一个 `src/types.ts`**：app、trigger、case、infra、web 新建；domain 用现成的
   `src/agent/types.ts`——分层守卫的 R2 把它硬编码为共享内核地址、子包只准 import 它，改址要
   连带动守卫与文档，没有收益。
2. **搬移规则**：导出的 interface/type（连同 JSDoc）搬进所属单元的 types.ts；同包消费者的相对
   import 改指新家；**包门面（各 `src/index.ts`、`@my-agent/case/protocol` 子路径）导出面一字
   不变**——跨包消费者（trigger、web、app、scripts/）零改动。domain 内既有转发面
   （`llm/types.ts` 的 forwarding block、`session/session.ts` 的 entry 转发块、根 types.ts 末尾的
   BashSettings/ModeSettings 转发）原样保留。
3. **三类锚点不搬**：端口接口（六个 `xxx-repository.ts`，ADR-0030 的消费方包内原则）；
   [ADR-0028](0028-settings-ownership-per-manager.md) 钉住 `BashSettings` / `ModeSettings` 住
   `tool/manager.ts`；[ADR-0031](0031-context-folded-into-session.md) 钉住 Context 家族住
   `llm/types.ts`（且该文件是 `@ts-nocheck` 的裁剪副本，不往里加自有定义——llm 自用类型留原文件）。
   class 与非导出的文件内局部类型也不搬。**子包自用类型进子包自己的 types.ts**（session / tool
   已有，prompt 新建），不上提内核——内核只收跨子包/跨包词汇。
4. **根内核仍是运行期叶子**：搬进去的只有类型声明，新增边一律 `import type`，它对业务模块的
   运行期零依赖承诺不变。
5. **守卫零改动**：check-layering 的 R1/R1b/R2/R3 全部不受影响——R2 本来就允许子包指根
   types.ts，成员禁令扫的是访问形状、类型搬移不触碰。唯一构建面改动：根 tsconfig 的 `lib`
   增补 `"DOM"`（根工程经 smoke-liveness 一族拉进 `web/src/types.ts`，`ComposerHandlers` 引用
   `HTMLElement`）。

## 后果

- 每个包「类型在哪」只有一个答案；实现文件只剩行为，读代码不再被类型声明打断。
- case 的 `protocol.ts` 变成纯转发面（信封定义住 `types.ts`，域词汇网关原样）；trigger 的
  `frames.ts` 重新满足 [ADR-0025](0025-mux-is-the-connection-controller.md)「只有函数、没有类型」
  的头注。
- desktop 不参与：纯 `.cjs`/`.mjs` 外壳，没有 TypeScript 类型可收。

## 不可逆性与代价

机械可逆：类型搬回原址、import 改回去即可，无行为风险。真正的代价是一次大 diff，以及 JSDoc 里
随迁的 `{@link}` 指向原文件的常量/函数（悬空文档链接，只在注释层面）；换来的是类型的单一住址。
