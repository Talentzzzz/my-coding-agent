# 0044：sessions.json 收编新会话默认——defaultModel 出走 models.json，会话簇 = 新会话的全份默认

日期：2026-11-23 · 状态：已接受，**已落地**
推翻 [0028](0028-settings-ownership-per-manager.md) 的一个归属裁定（`defaultModel` 归模型簇），
其余裁定原样成立。

## 背景

ADR-0028 把旧 `settings.json` 按主人拆家：工具行为归 `tools.json`、模型目录与默认 ref 归
`models.json`、两条队列归 `sessions.json`。拆完之后 `sessions.json` 只剩两个字段
（`steeringMode` / `followUpMode`），而「新建一个会话时它默认带什么」这个用户心智里的单一问题，
答案散在三份文件里：默认模型在 `models.json`、默认模式指针是硬编码的内置默认（不可配置）、
默认思考档位根本不存在。

问题出在归属的判据上。0028 按「字段的行为归谁懂」划分——默认模型由模型目录解析，所以归模型簇。
但「新会话默认打开在哪一行」回答的不是目录的问题，是**会话**的问题：它是会话的初始配置，目录只是
被它指名。按消费的领域而不是解析的机制归属，会话簇的文件就应当装着新会话默认的**全份**。

## 决定

**`sessions.json` 是「新会话的默认配置」的唯一之家；`SessionDefaultSetting` 是它的全份内容。**

1. **`SessionDefaultSetting` 从两条队列扩成五个键**：

   | 键 | 含义 | 缺席语义 |
   | --- | --- | --- |
   | `model` | 新会话默认打开的模型行（`name` 或 `<name>/<model-id>` ref） | 内置默认行（`DEFAULT_MODEL_NAME` → 第一行） |
   | `thinkingLevel` | 新会话默认的思考档位 | 请求不带档位 |
   | `mode` | 新会话默认指向的模式（`modes` 表里的名字） | 内置「默认」 |
   | `steeringMode` | steer 队列一个取走点注入几条（原样） | 内置默认 |
   | `followUpMode` | followUp 队列一个取走点注入几条（原样） | 内置默认 |

   三个新键都遵守同一条纪律：文件手可写，坏值在读取半被吸收（`stringOrUndefined`，空白与非字符串
   读作缺席）；语义校验发生在解析处——`model` 对目录、`mode` 对 `modes` 表、`thinkingLevel` 在
   `createModel` 处。session 子包不 import llm 子包（R2），所以档位表不进会话簇的规范化器。

2. **`defaultModel` 自 `models.json` 出走。** ModelManager 只剩目录行、`defaultModelSeeded`
   种子标记与 `retry`。`defaultRef()` / `modelSettings().defaultModel` / 补丁的 `model` 字段
   / `load()` 对 `defaultModel` 的迁移全部拆除。盘上残留的 `defaultModel` 键成为模型簇的**未知
   键**——不读、不写、原样保留（与所有未知键同一待遇）。

3. **迁移按键裁决（沿用 0028 §4.2 的读时迁移）。** SessionManager 的会话簇迁移现在两笔：
   队列模式的整文件首迁原样；`model` 键另案——`sessions.json` 缺这个键时，从 `models.json` 的
   `defaultModel` 捡（它曾住模型簇），其次从旧 `settings.json` 的 `model` 捡；捡到非空字符串才
   写。键已在（本票早已迁过或用户手编）时两份来源都被忽略。旧文件永不删除、永不写入。

4. **回落链改线，wire 不改口。** `resolveSettings` 的签名从「toolDefaults + modelView」扩为
   「toolDefaults + modelView(只含 rows) + sessionDefaults」；模型回落链变成「会话记录的选择 →
   会话簇默认 → 内置默认行 → 第一行」，模式指针变成「会话自己的指针 → 簇默认指针 → 内置默认」，
   档位变成「记录的 → 簇默认」。`ModelView` 因此失去 `defaultRef` 字段。
   `GlobalSettings` / `SettingsPatch` / `GlobalSettingsSnapshot` 增加 `thinkingLevel` 与 `mode`
   两个可选键；`model` 字段名不动——门面按字段名把 `model` / `thinkingLevel` / `mode` 路由到
   SessionManager，`defaultModelSeeded` 留在 ModelManager，wire 与 REST 面不因搬家而改口。

5. **REST 校验照「说出来」的旧规则**：`thinkingLevel` 空串是「收回为未设置」，非空必须指名本构建
   认识的档位；`mode` 空串收回为内置默认，非空必须指名现行模式或内置名字——与会话级 config patch
   的指针同一条规则。

## 后果

- `sessions.json` 的语义从「会话簇碰巧拥有的两个字段」变成一个完整的用户问题：「新会话带什么」。
  以后会话领域长出新的全局默认（例如默认压缩阈值），落点就是这份文件、这个类型，名字与定位不用动。
- `smoke-settings` / `smoke-model-manager` / `smoke-session-settings` / `smoke-session` /
  `smoke-sessions` 随签名与归属更新；`smoke-session-settings` 新增 `model` 按键迁移与三个新键的
  往返覆盖。
- 设置面板的「默认」页新增「默认思考强度」与「默认模式」两个编辑项，与默认模型并排——它们编辑的
  是同一份 `sessions.json`。
