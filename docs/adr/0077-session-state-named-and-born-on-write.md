# 0077：`SessionState` 归活的会话，盘上那份叫 `SessionRecord`——状态在第一次写入时出生

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` 绿；smoke 见「验证」）

更名：[0075](0075-live-half-carries-no-id.md)、[0076](0076-run-bag-is-a-parameter.md) 正文里的 `Live` 自此
叫 `SessionState`；盘上那份原本也叫 `SessionState` 的类型改叫 `SessionRecord`。两者的形状与寿命不变，
行为零变化——本篇只改名字，并把一条一直存在、但没写下来的驻留规则明文写下来。

## 背景

「活的那一半」这个名字一直不太顺：类型叫 `Live`，是个形容词当名词用。按行业惯例它该叫
`SessionState`（codex 的 `Session { state: Mutex<SessionState> }` 就是这个用法）。但这个名字在本仓库
**已经被占**：`SessionState` 是 `.json` 快照的类型——盘上的那一半。

两者的碰撞不是学术问题。试改过一次，`tsc` 立刻报：

```
error TS2300: Duplicate identifier 'SessionState'
error TS2717: Subsequent property declarations must have the same type. Property 'model' ...
```

两个同名接口在 `types.ts` 里被合并成一个，`.json` 的 `model` 与活半的 `model` 当场打架。所以要用这个
名字，得先给盘上那份让路。

哪边该让？盘上那份的正文第一句就是「session 的 `.json` 那一半」，术语表里它的名字是**会话记录**。
`SessionRecord` 比 `SessionState` 更准：它是记录，是文件的内容；而「状态」这个词留给进程里活着的那
一份，才符合「表回答它在做什么、文件回答它说过什么」这条贯穿全仓的分界。

名字之外，这一篇还钉死一件一直在做、但从没写进任何决定的事：**这份状态什么时候出生。**

## 决定

1. **盘上那份改名 `SessionRecord`。** `SessionState` → `SessionRecord`，六个文件（domain 的
   `types.ts` / `agent-repository.ts` / `session-manager.ts` / `index.ts`，infra 的
   `agent-file-store.ts` / `session-store.ts`）。它仍是 `.json` 的形状、仍由端口读写，语义不动。
2. **活的容器改名 `SessionState`。** 连带四个词：工厂 `createLive` → `createSessionState`；表
   `liveMap` → `sessionStateMap`；谓词 `hasLiveHalf` → `hasSessionState`；装配门
   `assembleLiveBySession` → `assembleSessionState`；只读路径上的临时值 `liveHalfOf` →
   `sessionStateOf`。文件 `agent-state.ts` → `session-state.ts`。
3. **出生时机：第一次写入要它的时候。** 五条写入路径——出生（`createAndPrompt`）、开始一次运行
   （`prompt`）、恢复（`resume`）、交审批答案（`approve`）、显式激活（`openAgent` / mount）——造一只并
   放进表里。**观察不创建**：`snapshotOf` / `snapshot`、侧栏行、订阅都走 `sessionStateOf` 造的一次性
   临时值，用完即弃，从不进表。
4. **出表规则不变**：运行结束且空闲、没有排队消息、没有停驻审批时，随运行的结束路径出表；abort 的
   收尾与删除会话是另外两条出口（ADR-0013）。

## 为什么不是「有人看就创建」

这是本篇要挡的那个直觉。三条理由：

1. **省不掉任何东西。** 会话的持久半不在状态里——快照的投影仍然要重放那份 `SessionRecord`。一个
   只被看着的会话，即使给它建了状态，那只状态也是空的（没有队列、没有运行），投影一个字段都用不上
   它。建它只得到一次 `Map.set` 和一份要维护的生命周期。
2. **内存改随窗口数增长。** 打开十个会话就是十份常驻状态，而它们不回答任何问题。ADR-0013 当年否决
   「读即装配」用的正是这条账。
3. **`hasSessionState` 的语义会塌。** 它是驻留的唯一判据：删除否决、`isRunning`、冷热行的叠加都读
   它。如果观察也创建，「表里有它」就不再等于「它有文件回答不了的东西」，这条判据要退回成
   「它有没有被看过」——而那不是一个能拿来做决定的性质。

顺带一提：订阅已经解决了「有人在看」的问题，而且它刻意不持有会话（ADR-0062：订阅不拥有会话）。
`smoke-stream` 里有一条断言就叫「the lane went nowhere: watching is not holding」。让观看去创建状态，
等于把那条设计反过来。

## 被否决的选项

- **给活的那份换个别的名字**（`LiveState` / `SessionLive` / `RuntimeState`）：绕开碰撞，但两边都不
  到位——`LiveState` 读起来像「直播状态」，`SessionLive` 不是任何人用的词。碰撞的正确解法是让占错
  名字的那一方回到它的术语。
- **保留 `Live`，只把跑通的部分写下来**：名字的别扭不会自己消失，而每多写一次 `Live`，下一处文档就
  多一次「这到底指什么」。
- **观察时创建（懒进表）**：见上一节。

## 后果

换来的：

- **名字与术语对齐**：`SessionState` 是活的，`SessionRecord` 是盘的，`SessionSnapshot` 是读出来给人看
  的投影。三个词各占一件事，不再有第二个 `SessionState`。
- **驻留规则第一次被写成决定**，不再依赖读代码时的直觉。这条比改名本身值钱。

背上的：

- 一次机械重命名横跨十万级字符的散文（`Live` 在 0075 / 0076 的正文里仍保留原名，靠本篇的注记指路）。
- `SessionRecord` 与端口里的 `record` 字段（`load(): { record, view }`、`getSessionPairList()` 的配对、
  `appendMessage` 的 `request.record`）一度并存过 `state`（2026-11-29 改掉）：字段名不是类型名的时
  候，同一个词就指了两件事。`readSnapshot` 这类动词原样保留。

## 验证

- `npm run check` 绿（两次 tsc + token 审计 + 分层守卫）——它同时也是这次重命名的编译器闸：任何漏改
  的引用都会当场报错。
- `smoke-session` / `smoke-sessions` / `smoke-approval` / `smoke-resume` / `smoke-replay` /
  `smoke-ledger-view` / `smoke-tools` 全绿，`smoke-subscribe` / `smoke-mux` 亦全绿。
- 票前既有、与本篇无关：`smoke-stream` 三条、`smoke-projection` 一条（见 0070、0074），以及
  `smoke-boot` 一条 `there is no landing question`——`GET /api/sessions/*` 退场后路由对任何 id 都
  答 405，而这条断言（2026-11-26 写下）仍按退场前的 404 写。`packages/trigger` 与 HEAD 逐字节
  相同，2026-11-29 复核时确认它不是本篇引起的。
