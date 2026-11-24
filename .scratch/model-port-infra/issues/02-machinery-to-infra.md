# 票 02：机械半搬 infra + 注入清算

Status: resolved
Blocked-by: 01
Blocks: 03, 04
Spec: `.scratch/model-port-infra/spec.md`（Solution 2/3、Implementation Decisions 3/4/5/7/8）

## 目标

HTTP 机械住 infra（网络归 infra，同 fs）：`packages/infra/src/llm/`（api/ + 网络半 utils）+
`createModelPort(): ModelPort`。domain 级模型缺省清算：`CreateSessionAgentOptions.modelPort` 必填、
`chatTransport` 选项退场。谁想发就注入。

## 做什么

1. **搬家**：domain `llm/` 的 `api/` 全部、utils 的网络半（headers / json-parse / provider-retry /
   retry / overflow / sanitize-unicode / pi-user-agent / diagnostics / estimate / text / transcript /
   validation / typebox-helpers / abort* 等——按实际 import 链裁决）、Model 的请求组装半搬
   `packages/infra/src/llm/`；typebox 依赖进 infra/package.json。domain 的 `llm/` 目录消亡。
2. **infra 端口实现**：`packages/infra/src/model-port.ts` 导出 `createModelPort(): ModelPort`——
   anthropic-messages 一条 wire，内部吃 `Context` / 事件流词汇（从 @my-agent/domain import，R1 允许）。
   票 01 的 domain 内临时实现随之消亡。
3. **注入清算**：`CreateSessionAgentOptions.modelPort` 必填、`chatTransport` 消亡；`AgentConfig` 同步；
   domain 根 index 不再转出 `anthropicMessages` / `modelPortOf` / 机械符号，`@my-agent/domain` 的
   出口只剩词汇与编排面；infra index 转出 `createModelPort` 与必要机械词汇。
4. **组合根**：app/types.ts `StartOptions`——`chatTransport` 消亡、`modelPort?` 缺省
   `createModelPort()`（app import infra 合法；这是组合根的选择）；start.ts / desktop / serve /
   scripts/serve.ts 接线同步。
5. **smoke 改形**：fake-transport.ts → 假 `ModelPort`（记录 model/context/options、canned 事件序列、
   可编程失败——假件先例同 fake-transport/removeGate）；全部调用点补必填 `modelPort:`；smoke-models
   的 `anthropicMessages` / `createModel` import 改指 infra / domain 内核；除 import 与实参外断言
   零改形。
6. **check-layering**：R1 不变；R2 合法住址清单随搬家更新（子包 import 根 model-port.ts 仍合法；
   domain 禁 import infra 由 R1 天然把守）。

## 验收

- `npm run check` 全绿；全量 smoke 全绿（smoke-api 需外部服务器除外；smoke-projection 维持票前失败），
  输出与票 01 后逐字节一致。
- grep 证据：domain 无 llm 目录、无 `anthropicMessages`；`chatTransport` 全仓无残留。
