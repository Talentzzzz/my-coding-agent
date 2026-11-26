# Glossary

一个带桌面 UI 的编码 agent 的领域词汇。单词在这里钉死含义；设计理由看 `docs/architecture.md` 与 ADR。

## Language

**Context（请求容器）**:
一次模型请求的完整输入——`messages`、`system`、`tools`。类型住 domain 根 `model-wire.ts` 的词汇内核（ADR-0053；wire 形状由模型访问定义，消费方是端口与编排层）；编排层的 `prepareRequest` 是它的装配点，不是它的归属。运行循环之内它是一次运行的工作袋。
_Avoid_: 把 context/ 子包说成它的家；叫它"上下文策略"。

**context（上下文策略）**:
回答"这一次请求占多少上下文"的时机与阶梯——压缩、截短、清空、超大结果归档。住 domain 的 `context/` 子包；输入是会话视图，输出是 messages 与事实，从不持有请求容器。
_Avoid_: 与大写 `Context` 类型混用同一个"领域"叙事。

**contextWindow（上下文窗口）**:
模型事实族的一员：一次请求能装多少 token 的静态上限。策略的触发线由它现算。
_Avoid_: 与策略、容器混称。

**ModelPort（模型端口）**:
domain 对模型的兄弟端口（根 `model-port.ts`，与存储端口归一文件并排同级，ADR-0052 立、ADR-0053 统一为唯一正路）：单方法 `request(model, context, options?)`，**流式返回** `AssistantMessageEventStream`——「一次性补全、不流式」的旧契约被 0053 显式取代，一次性是摘要消费方 `await stream.result()` 的用法、不是端口契约。请求只收值：`Model` 纯记录（词汇半住根 `model-wire.ts`）+ `Context` + 窄选项族 `ModelPortRequestOptions`（`apiKey?` / `signal?` / `maxTokens?` / `cacheRetention?`）；无重试循环、取消经 signal。「子包调模型」的唯一正路；它不仓储任何东西，所以不叫 ModelRepository。实现住 infra 的 `createModelPort()`（anthropic-messages 一条 wire，与 AgentFileStore 同构）；注入必填——domain 级模型缺省已消亡，组合根缺省 `createModelPort()` 是它自己的选择。
_Avoid_: 模型回调、summarize seam、ModelRepository（它不仓储）、ports 包、双端口形态（complete / stream 两条路——只有一条 `request`）、domain 级模型缺省（`?? anthropicMessages` 一族已清算）

**Skill**:
一份 `SKILL.md` 的目录事实：`name` / `description` / `absPath`，被 `/名字` 点名时才带 `content`。值对象（以属性值为标识、不可变、按值互换），不是实体——没有生命周期与可变状态。归 skill 包；跨包边界时唯一形态是折好的清单文本。
_Avoid_: 实体；在别的包里另造 `{name, description, absPath}` 副本。

**类型之家（root types.ts）**:
agent 包的 `agent/types.ts` 是**唯一**的类型住址（2026-11-24 起，ADR-0055）：共享内核（`Message`、`Tool`、`SessionLedgerView`、模型事实族）+ 引擎与 hook 契约 + 编排层与设置组合 + 八个子包原先各自 types.ts 里的全部形状。子包不再有自己的 types.ts，向上一律 import 它。它仍然是运行期的叶子：除 node 内建与 typebox 外零本仓依赖，指向子包的边全是 `import type`。
_Avoid_: 把子包之间的 import 限制（R2）理解成"限界上下文不能互用"——八个子包是同一上下文的子域；也别把它读成"公共倾倒场"——形状进这里是因为 agent 包只有这一份限界上下文，不是因为"谁都能往里扔"。

**子域（subdomain）**:
agent 限界上下文内部的八个子包。同一门语言（"一条消息""一次请求"各方同义）内的分工，按权威划分：session 管账本、tool 管工具、context 管预算、model 管模型列表与配置（ADR-0054；2026-11-24 自 `llm/` 改名，ADR-0055）；wire 翻译不住子包——模型的传输机械随网络归 infra 的 `llm/`（ADR-0053）。
_Avoid_: 把子包称作"限界上下文"——上下文边界是语义边界（一个词开始有两个含义），不是目录边界。

**限界上下文（bounded context）**:
一门领域语言的适用范围。核心上下文是 `packages/domain` 整包（子包 + 编排层 + 共享内核合起来才构成完整的 agent 语言，编排层不是边界本身）；infra 是顺从者、外加一处独占翻译（模型的 wire 翻译住它的 `llm/`，ADR-0053），trigger/web 是下游（发布语言），Anthropic 是外部。
_Avoid_: 把"domain 是一个上下文"读成"内部可以随便互用"——上下文边界管对外语言，权威规则管内部分工，两层纪律不互相替代。
