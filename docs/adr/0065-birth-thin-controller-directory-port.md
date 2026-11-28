# 0065：出生与 prompt 变薄——目录准备经端口下沉，模型选择由编排层组装

日期：2026-11-27 · 状态：已接受，**已落地**（同日：两个 tsc、`check-tokens`、`check-layering` 绿；
smoke-sessions / api / approval-queue / approval-recovery / session / subscribe / projection 绿）

收窄：[0046](0046-case-layer-retired.md) 决定把「出生落点的解析与检查」留在
`packages/trigger/src/paths.ts` 的那条——该文件的唯一调用者本就是出生端点，但它做的事里有一半是
domain 的知识；本篇把它拆开，按各自的属主安置。

## 背景

`SessionController.birth` 在 2026-11-27 之前自己做了三件事：`resolve(cwd)`、`cwdForCreate`（stat，
以及「本机已有会话的目录在消失时放回来」的 mkdir），以及把 `{ model, thinkingLevel }` 组装成
`ModelSelection`。`prompt` 也有一份同样的 selection 组装。于是 controller 的失败语义被迫知道两种
拒绝：坏目录是 400，未知模式/模型是 409——但判断它们的知识（会话存储、模型目录、工作目录政策）
全都住编排层。

当初把路径检查放 trigger 的理由写在 `paths.ts` 的头注释里：唯一的调用者是出生端点，hub 退场后没有
必要让这条政策继续署在一个门面名下。这个理由只对了一半：**调用者**是出生端点，**知识**却属于
domain——「这个目录是不是一个已有项目」是 `SessionManager.hasSessionsFor` 回答的问题，而「拼错的
路径不得变成一个没人要求的文件夹」是出生路径的政策，与「两个文件在同一个请求里原子出生」在同一
条链上。

硬约束是分层的 R3：domain 不 import `node:fs`（例外只有 `tool/` 包），所以 stat / mkdir 这类机械
不能搬进 `agent.ts`。它们必须经 domain 自己声明的端口交给 infra——端口面本来就是「触盘动词」。

## 决定

1. **controller 只做传输层的事。** `birth` 与 `prompt` 只保留三件：把未指名（缺席或空串）的落点补成
   服务器自己的 root（`start({cwd})` 是启动配置，不是领域逻辑）、把 typed 失败映射成 status、把
   出生行的发布交给 `listeners.onCreated`。其余一律转发。
2. **目录准备拆成「判定」与「机械」两半。** `AgentRepository` 新增两个触盘动词：
   `directoryStatus(absPath) → "directory" | "missing" | "not-a-directory"` 与
   `makeDirectory(absPath)`（递归 mkdir）。判定住编排层的新私有方法 `Agent.prepareDirectory`：
   存在且是目录即通过；**缺席且** `SessionManager.hasSessionsFor(absRoot)` 才重建（用户在我们背后
   挪过项目文件夹，侧栏里的组仍是那个路径）；其余以新类型 `InvalidDirectoryError` 拒绝。
   非目录的路径连 `hasSessionsFor` 都不问——它不可能被 mkdir 变成目录。
3. **快速路径只有一次 stat。** 常规出生（目录本来就在）不碰 `hasSessionsFor` 的整仓扫描，与
   `paths.ts` 时代的顺序一致；只有落点缺失时才付那次扫描。
4. **模型选择由编排层组装。** `Agent.createAndPrompt` 与 `Agent.prompt` 的 options 从
   `{ selection?: ModelSelection }` 改为 `{ model?: string; thinkingLevel?: string }`；两者共用私有
   方法 `selectionFrom`（两边都缺席即整份缺席）。`ModelSelection` 仍是 domain 的选择值，`writeModelSelection`
   / `applyModelSelection` 的签名不动——变的只是「谁把两个字符串折成它」。
5. **`packages/trigger/src/paths.ts` 删除**，`cwdForCreate` / `cwdOrThrow` 从 `@my-agent/trigger`
   的公开面移除；错误类型 `InvalidDirectoryError` 与 `UnknownSessionError` 同住
   `agent/agent-repository.ts`，由 `@my-agent/domain` 转出，controller 只做 `instanceof` 映射。
6. **行为零变化**：`POST /api/sessions` 仍是 201 `{ sessionId }`；坏目录仍 400（包括 mkdir 失败——
   它被折进同一个类型）；未知 mode / model 仍 409；`text` 缺失仍由路由层 400；`cwd` 缺席仍落回
   服务器目录。

## 后果

- **换来**：controller 不再持有任何领域决策；出生路径的两种拒绝有了类型（400 / 409 的映射在一个
  `instanceof` 里）；`selection` 的组装规则只剩一处；`paths.ts` 这个「transport 里的 domain 政策」
  消失。
- **背上**：端口多两个成员（与「端口面 = 触盘动词」一致，但不是存储域）；每一个出生多一次 stat
  （目录存在时的那一条路），以及落点缺失时的一次 `hasSessionsFor` 扫描（与旧行为相同）。
- **不可逆性**：`Agent.prompt` 的 `selection` 选项退场，仓库内直接调用它的 smoke 已同步改为
  `{ model }` / `{ thinkingLevel }`；这是公开面的收窄，外部消费者若存在需要同样的机械替换。删除
  `paths.ts` 后没有第二条进入「出生落点检查」的路——所有内部调用者都必须经过 `createAndPrompt`，
  这正是 ADR-0046 原注释想要、却放错楼层的那条不变量。
