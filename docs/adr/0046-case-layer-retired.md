# 0046：会话应用层退场——删掉 `packages/case`，订阅与行折算搬进 trigger，wire 信封回到 domain

日期：2026-11-23 · 状态：已接受，**已落地**。决定 2、3 由 [0047](0047-subscriptions-into-agent.md) 取代（订阅与行折算改住 `Agent`，`SessionEvents` 退场）——本文件保留当时的判断与两处被否决的备选。

注记（2026-12-02）：正文里 `remove` 判存在性的那个 `fileAbsPathOf` 由
[0110](0110-session-address-belongs-to-the-implementation.md) 换成 `hasSession(id)`；两条不变量
（盘上没有 或 删除正跨闸 → 404）原样。

## 背景

`packages/case`（[ADR-0030](0030-five-module-layering.md) 的五模块之一）里装了三样东西：
`SessionHub`、协议信封（`types.ts`）、以及 trigger 与 web 共用的域词汇网关（`protocol.ts`，
[ADR-0033](0033-per-package-types.md)）。三样各有各的问题，但根子是同一个：这一层没有自己回答
的问题。

**`SessionHub` 的一半是转发。** 逐条数过它的公开面：`userModels` / `setModelConfigs` / `isLive` /
`snapshotOf` / `snapshotNow` / `fork` / `rename` 是七条一行转发（`snapshotNow` 多一句前置判定）；
`rows` / `groups` / `row` / `birth` / `refreshRow` / `close` 是把两次调用拼在一起的复合动词；
`remove` 是转发加一句存在性校验。真正只属于它的只有三样：**订阅表与 baseline 交付契约**、
**行折算**、以及删除与收摊的**顺序不变量**。而这三样没有一样是关于「会话」的——它们是关于
「这座进程里有几条连接、每条在看哪个会话」的，也就是传输层自己的事。

**网关的存在理由是「trigger 对 domain 盲」。** 那条规则本身是 [ADR-0030](0030-five-module-layering.md)
的一条选择，不是一条定理：它把一个 import 边换成了每个域词汇都要在 `protocol.ts` 里再写一遍的
转发。代价在每次新增词汇时结算一次，收益是「trigger 不认识 domain」——但 trigger 的 controller
本来就在按 id 拼 domain 的动词，盲的只是名字的来路。

**信封住在 case 是「谁离得近」的结论，不是「谁拥有它」的结论。** 它同时被 trigger 与 web 需要，
所以当时必须住在两者都够得到、又不把 domain 拖进浏览器的那一层（[ADR-0033](0033-per-package-types.md)）。
这个约束今天不再成立：web 已经经由网关传递性地依赖 domain，`vite.config.ts` 的 node 内建替身与
按模块的树摇就是为这件事写的；而 web 从网关拿的运行时值只有四个纯常量/纯函数
（`APPROVAL_TOOLS` / `addUsage` / `EMPTY_USAGE` / `compactionSummaryOf`）。

## 决定

**删掉 `packages/case`。trigger 直接对着 domain 说话；订阅、baseline 与行折算住 trigger；wire
信封住 domain。**

1. **模块表从五个变四个**：`app / trigger / domain / infra`。允许的 import 边收窄为
   `app → {domain, infra, trigger}`、`trigger → {domain, infra}`、`infra → {domain}`、
   `domain → 零本仓依赖`；`check-layering` 的 R1 表随之改写，R1b 的成员禁令只剩 trigger 一侧。
   「trigger 对 domain 盲」这条规则**撤销**——trigger 直接 import `@my-agent/domain` 的名字。

2. **`SessionEvents` 取代 `SessionHub` 的实体半。** 新文件 `packages/trigger/src/events.ts`：
   两张表（按会话的订阅表、全局通道）、`subscribe` / `snapshotFor` / `subscribeGlobal`、
   `deliverBaseline` 的活冷分岔、行折算（`onRowEvent` / `onRowState`）、`publishFailure` /
   `publishRow` / `publishGone` / `endSession`、`close`。**它没有转发动词**：controller 直接拼
   `Agent` 的公开面，这类动词一条都不搬。行读取的现算与活字段叠加住
   `packages/trigger/src/rows.ts`（`rowsOf` / `groupsOf` / `rowOf` / `refreshRow` / `withLiveFields`）。

3. **构造次序用一次显式绑定解决。** agent 的 sink 就是事件总线本身，所以组合根先造总线、把它
   作为 `sink` 交给 `createSessionAgent`、再 `bind(agent)` 交回来；第二次绑定是装配错误，抛。
   这段只有一份，住 `packages/app/src/surface.ts` 的 `createSessionSurface()`——`start` 与自建
   对象图的 smoke 共用它，smoke 因此不再各自拼一份 `new SessionHub({...})`。

4. **controller 收的是 `SessionDeps`**：`{ agent, events, workDirAbsPath, sessionId? }`——编排层本身、
   事件总线、服务器自己的两个默认值。没有一个成员是转发器。随之搬家的是三处行为：
   - `birth` 的路径解析与检查住 `packages/trigger/src/paths.ts`（`workDirAbsPathOrThrow` /
     `workDirAbsPathForCreate`）；controller 的出生方法直接调 `Agent.createAndPrompt`；
     **（这一半由 [0065](0065-birth-thin-controller-directory-port.md) 收窄：路径判定随
     `createAndPrompt` 住编排层、fs 机械经端口交给 infra，`paths.ts` 已删除。）**
   - `remove` 的两条不变量住 controller：存在性判定（`fileAbsPathOf` / `isDeletingSession` →
     `UnknownSessionError`）与**流先告别、行后 `session_gone`**的顺序，后者由
     `events.endSession` + listener 的 `onRemoved` 两半兑现；
   - `refreshRow` 与 `publishFailure` 由 `sessionListeners` 接上现成的 `agent` 与 `events`。

5. **wire 信封住 `packages/domain/src/wire.ts`**，逐字搬自 `case/src/types.ts`
   （`ServerMessage` / `StreamFrame` / `ConnectionFrame` / `ServerFrame` / `ClientFrame` 一族）。
   该文件**只有类型**、零 node 依赖；web 因此只需把 import 面从 `@my-agent/case/protocol` 换成
   `@my-agent/domain`，运行时值仍从那四个纯模块取，vite 的 node 内建替身照旧生效。

6. **`BootedServer` 的字段随之一换**：`sessionHub` 退场，改为 `sessionId`（钉住的会话或 `null`）、
   `agent`、`events`。`close()` 的次序是 mux → 事件总线 → http，语义不变。

## 后果

- **一处独立层消失，一条规则消失。** 新增域词汇只改 domain 的归属主，不再改一个网关文件；
  代价是 trigger 从此认识 domain 的类型与名字——方向仍由 R1 守着，R1b 只保证它不拼 Manager。
- **事件总线与连接层同住一个包**，三者的边界靠文件与职责：`events.ts` 是订阅与分流，
  `mux.ts` 是每条连接自己的观看与帧序，`frames.ts` 是纯函数。`MuxDeps` 因此从
  `{ sessionHub }` 变成 `{ agent, events }`。
- **web 直接依赖 domain**：`package.json` 的依赖、`tsconfig` 的 paths 与 vite 的 alias 一并换。
  bundle 里仍然只有 domain 的纯模块（树摇按 `packages/domain/` 关掉副作用），`build:web` 由
  `check` 之外单独跑，改动前后体积同量级。
- **没有变的东西**：会话仍是两个文件（[ADR-0008](0008-session-two-file-format.md)）；订阅不占闸、
  观看不让会话存活（[ADR-0023](0023-holds-into-session-manager-veto-delete.md)、
  [ADR-0025](0025-mux-is-the-connection-controller.md)）；baseline 的恰好一次与 no-gap 两半保证
  （[ADR-0009](0009-open-session-over-mux.md)）；行现算、不落内存（[ADR-0027](0027-rows-computed-not-stored.md)）。

**被否决的两个备选**：其一是把 case 削成「只装类型」的极薄包——那只是给同一层换个名字，网关的
维护成本一分不减；其二是把订阅表并进 `MuxServer`——sink 必须先于 mux 存在（agent 的构造要它），
而 mux 又要 agent 才能读行与快照，两者之间没有不自引用的一端。
