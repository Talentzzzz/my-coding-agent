# Glossary

一个带桌面 UI 的编码 agent 的领域词汇。单词在这里钉死含义；设计理由看 `docs/architecture.md` 与 ADR。

## Language

**Context（请求容器）**:
一次模型请求的完整输入——`messages`、`system`、`tools`。类型归 llm 传输层（wire 形状由传输定义、整份只有传输消费）；编排层的 `prepareRequest` 是它的装配点，不是它的归属。运行循环之内它是一次运行的工作袋。
_Avoid_: 把 context/ 子包说成它的家；叫它"上下文策略"。

**context（上下文策略）**:
回答"这一次请求占多少上下文"的时机与阶梯——压缩、截短、清空、超大结果归档。住 domain 的 `context/` 子包；输入是会话视图，输出是 messages 与事实，从不持有请求容器。
_Avoid_: 与大写 `Context` 类型混用同一个"领域"叙事。

**contextWindow（上下文窗口）**:
模型事实族的一员：一次请求能装多少 token 的静态上限。策略的触发线由它现算。
_Avoid_: 与策略、容器混称。

**ModelPort（模型端口）**:
domain 对模型的兄弟端口（根 `model-port.ts`，与存储端口归一文件并排同级，ADR-0052）：一个 `complete(request)` 的一次性补全——不流式、无工具声明、无重试循环、`cacheRetention: "none"` 固定在实现内；请求只收值（模型配置行 + `thinkingLevel?` + `systemPrompt?` + `prompt` + `maxTokens` + `signal?`），不收 `Model` 对象、不收 `ChatTransport`。「子包调模型」的唯一正路；它不仓储任何东西，所以不叫 ModelRepository。
_Avoid_: 模型回调、summarize seam、ModelRepository（它不仓储）、ports 包

**Skill**:
一份 `SKILL.md` 的目录事实：`name` / `description` / `absPath`，被 `/名字` 点名时才带 `content`。值对象（以属性值为标识、不可变、按值互换），不是实体——没有生命周期与可变状态。归 skill 包；跨包边界时唯一形态是折好的清单文本。
_Avoid_: 实体；在别的包里另造 `{name, description, absPath}` 副本。

**共享内核（root types.ts）**:
被两个以上子包消费的纯形状词汇的唯一住址——`Message`、`Tool`、`SessionLedgerView`、模型事实族。它不是"多个领域的公共倾倒场"：只有形状没有权威的类型才进，单主词汇住属主子包（ADR-0043）。
_Avoid_: 把子包之间的 import 限制（R2）理解成"限界上下文不能互用"——八个子包是同一上下文的子域；真正的上下文边界在 llm 的 wire 翻译与 trigger 的语言发布处。

**子域（subdomain）**:
agent 限界上下文内部的八个子包。同一门语言（"一条消息""一次请求"各方同义）内的分工，按权威划分：session 管账本、tool 管工具、context 管预算、llm 管 wire。
_Avoid_: 把子包称作"限界上下文"——上下文边界是语义边界（一个词开始有两个含义），不是目录边界。

**限界上下文（bounded context）**:
一门领域语言的适用范围。核心上下文是 `packages/domain` 整包（子包 + 编排层 + 共享内核合起来才构成完整的 agent 语言，编排层不是边界本身）；infra 是顺从者（零翻译），trigger/web 是下游（发布语言），Anthropic 是外部（llm 独占翻译）。
_Avoid_: 把"domain 是一个上下文"读成"内部可以随便互用"——上下文边界管对外语言，权威规则管内部分工，两层纪律不互相替代。
