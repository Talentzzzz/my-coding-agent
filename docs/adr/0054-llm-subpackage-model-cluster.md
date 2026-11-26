# 0054：llm 子包回归——模型簇的持有者与行/目录管理词汇住 domain 的 `agent/llm/`

日期：2026-11-24 · 状态：已接受，**已落地**（`npm run check` 绿；smoke-models / smoke-model-manager /
smoke-model-settings / smoke-session / smoke-tools / smoke-ledger-view / smoke-stream / smoke-boot /
smoke-settings 全绿，输出与改动前一致——产品行为零变化；smoke-sessions 当日偶发瞬态失败，复跑
三轮全绿，与本改动无关）

调整：[0053](0053-model-port-the-only-road.md)（**部分**——决定 4 的「domain 的 `llm/` 目录消亡，
子包清单回到七个」与「`agent/model-manager.ts` 按 import 方向留在 agent 根」：**管理词汇的住址**
被本篇调整，llm 子包以「模型簇管理」的身份回归；机械半搬 infra 与端口统一的决定**原样有效**）。
被 [0055](0055-model-subpackage-and-one-types-home.md) **部分调整**（2026-11-24）：子包名 `llm` 改为
`model`（`agent/model/`），决定 1–4 的编成、职责与方向纪律原样有效。
不取代：0053 的端口统一、流式契约、注入清算、词汇半归根 `model-wire.ts`（wire 半原样）；
[0028](0028-settings-ownership-per-manager.md) 的 `ModelManager` 职责；[0033](0033-per-package-types.md)
的内核规则；[0043](0043-type-homes-in-owning-subpackage.md) 的住址纪律。

## 背景

0053 把发请求的机械搬去 infra 时，把「模型簇管理」也一并请出了 llm 住址：`model-manager.ts`
落在 agent 根，行 helpers（`rowFor` / `rowOrPlaceholder` / `coerceModelConfig` / `listModelOptions` /
占位行一族）随词汇半落进根 `model-wire.ts`。落地后读包的人发现 model-wire.ts 同时住着两个主题——
「一次请求的协议面」（事件流、`Model` 纯记录、端口选项族）与「目录行的管理面」（行 helpers、
目录规则、占位行、客户端视图），而管理面的天然属主是模型簇的持有者。用户拍板：llm 包留下，
里面放着 modelmanager，主要是管理模型列表、模型配置等，只是不再管理发请求了。

## 决定

1. **llm 子包回归**：`agent/llm/` 三个文件——`model-manager.ts`（`ModelManager` +
   `ModelManagerOptions`，ADR-0028 的模型簇持有者）、`rows.ts`（行与目录管理词汇：
   `NEW_MODEL_DEFAULTS` / `DEFAULT_MODEL_NAME` / 占位行身份与 `PLACEHOLDER_CONFIG` /
   `coerceModelConfig` / `placeholderModel` / `isUnconfigured` / `rowFor` / `rowOrPlaceholder` /
   `modelFor` / `listModelOptions`）、`index.ts`（包面）。子包清单回到**八个**；check-layering 的
   R2 子包清单同步收 llm。
2. **wire 半留守 `model-wire.ts`**：`Model` 纯记录、`createModel`、事件协议与
   `AssistantMessageEventStream` 类型与工厂、`Context`、`ModelChoice`、档位表
   （`getSupportedThinkingLevels` / `normalizeThinkingLevel`）、`RetrySettings`、
   `AnthropicMessagesCompat`、端口选项族、消息词汇构造器。R2 合法住址清单的四处**不变**；llm
   子包按合法住址向上取用（`createModel` / `getSupportedThinkingLevels` / `Model` / `ModelChoice`），
   方向恒为子包→根，**无环**——model-wire 不 import 任何子包。
3. **`RetrySettings` 与 `ModelChoice` 不随迁**：前者被根 `types.ts` 的 `GlobalSettings.retry`（与
   `SettingsPatch`）引用——内核不能反依子包（ADR-0033 的方向纪律）；后者被 session 子包的行词汇
   消费——子包互不 import（R2），只能经根合法住址到达。所有权不变（都归模型簇，ADR-0028），
   住址在根 `model-wire.ts`（0053 已如此，本篇确认）。
4. **发请求不回归**：机械仍在 `packages/infra/src/llm/`、实现仍走 infra 的 `createModelPort()`
   （0053 决定 4 原样有效）。llm 子包对「怎么发送」零知识——`Model` 是纯记录，「发送」是注入的
   `ModelPort` 的契约。domain 根 index 的模型出口名不变，来源改指 llm 子包。

## 决策记录

- **为什么行词汇随持有者回归**：行 helpers 回答的是**管理**问题——「什么才允许被存下来」
  （`coerceModelConfig`）、「会话运行在哪一行」（`rowOrPlaceholder` / `modelFor`）、「目录在窗口里
  长什么样」（`listModelOptions`）。问题的属主从来是模型簇的持有者（ADR-0028）；管理词汇住持有者
  旁，读包的人从 `llm/` 一处看到「模型列表与配置的一切」，而 wire 文件不再长出第二个主题。
- **为什么 `ModelChoice` / `RetrySettings` 留根**：这是方向纪律的代价，不是遗忘——它们的消费方
  （session 子包、根内核）只能经根合法住址到达，落进子包就造出根/内核对子包的反依，比「管理
  词汇分居两处」更糟。
- **为什么不是把 model-manager 留在 agent 根（0053 现状）**：agent 根的编制是编排半与端口归一
  文件；持有者曾有自己的包（0028 之前的 llm），回归子包恰好接上这段历史——「一簇一个持有者、
  一份自己的文件」（ADR-0028）的自然外壳就是子包。

## 后果与代价

- 八子包；`llm/` 对发请求零知识；R2 清单不变（四处根住址）。
- 代价两条：子包清单 +1 的心智面积；管理词汇与 wire 半分居两处（`rows.ts` 经合法住址取
  `createModel`）——换来的是两个主题各自只有一个属主。
- 改回来要动：`llm/` 三个文件、`model-wire.ts` 的删除段、`agent.ts` / `types.ts` / 根 index 的
  import、check-layering 的 R2 清单、本篇与 0053 / AGENTS.md / architecture.md / GLOSSARY.md。

## 被放弃的选项

- **全部词汇留 `model-wire.ts`（0053 现状）**：管理词汇没有属主，wire 文件长成两个主题——本篇
  的出发点。
- **连 `createModel` / `Model` 一起搬进 llm**：context 子包要经 R2 取 `createModel`，落子包就断；
  且 `Model` 纯记录是端口契约的一半（`request` 的参数类型），属 wire 不属管理。
