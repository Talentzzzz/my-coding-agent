# 0109：会话的创建时刻是文件的事实——袋、wire 与侧栏都不再带它

日期：2026-12-02 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；十条 smoke exit 0，
`smoke-projection` 一条为改动前既有失败，见「验证」）

> **2026-12-02 注记**：本篇「没有被取代的」里「袋 = 叶子链 + `leafId` + `usage`」的 `leafId` 那一格
> 已由 [0112](0112-leaf-is-the-chain-tail.md) 取代——叶子用 `leafIdOf(session)` 现算。「袋上不长
> 第二只非链字段」与创建时刻归文件全部不变。

编号说明：`0108` 是落笔时的最高号，本篇取 `0109`。

取代的：

- [0045](0045-wire-single-row-shape.md) 决定 1 的「`SessionRow` 身份四字段（id、workDirAbsPath、
  createTime、title）」：行的身份只剩 id、cwd 与 title，`createTime` 从 wire 退场。
- [0035](0035-ledger-sinks-below-port.md) 决定 4 / [0106](0106-session-entries-back-into-domain.md)
  的袋字段表里那一格 `Session.timestamp`：袋的身份半少一只字段。（袋只持链、`usage` 是唯一非链
  字段那条规则不变——这次是**删**字段，不是新增。）
- `SessionSnapshot.createTime` 与 `SessionRow.createTime` 对窗口的承诺：时间只剩一个，`modifyTime`。

没有被取代的（读者不要顺手一起重开）：

- [0008](0008-session-two-file-format.md) 的两文件格式与 `CURRENT_SESSION_VERSION = 6`：`.json` 里
  **仍然**写着 `timestamp`，值不变、读半照旧把它当身份字段。
- [0106](0106-session-entries-back-into-domain.md) 的「袋 = 叶子链 + `leafId` + `usage`」与
  「袋上不长第二只非链字段」。
- [0027](0027-rows-computed-not-stored.md) 的行是现算的，快照只有一个构造者；
  [0103](0103-one-message-one-timestamp.md) 的「一条消息一个时间戳」。
- `modifyTime` 的口径：账本流自己的文件修改时间，行上唯一的「何时动过」。

## 背景

创建时刻来自 v4 header，两文件格式把它带进 `.json`，此后一直是快照的身份字段之一。袋收窄成叶子
链之后（[0106](0106-session-entries-back-into-domain.md)），它仍然留在袋上，只服务两件事：`stateOf`
把它写回快照、`buildSessionRow` / `sessionSnapshot` 把它变成 `createTime` 递给窗口。

副作用在两次迁移之后才显出来：这个字段在 domain 里**没有读者**。`fillSession` 把它搬进袋的同一
行又原样交给 `stateOf`；没有任何决定读它，没有排序用它（列表按 `modifyTime` 排），没有投影读它。
窗口这一侧同样如此——`createTime` 只出现在侧栏 tooltip 的「创建于 …」一行，以及 `modifyTime`
缺席时的文本回落；`formatDate` 的存在理由就是那一行 tooltip。

代价却是每次写快照都要付：快照是整体重写的，所以创建时刻必须被端上袋、再被写回去；谁忘了搬它，
下一次读就会被读半当成「不是本构建的 session」删掉。一条只为一个 tooltip 存在的搬运链，横跨
domain 的两个翻译点、wire 的两种形状与窗口的三种行。

## 决定

1. **袋上不再有创建时刻。** `Session.timestamp` 删除；`newSession` 不再盖它，`fillSession` 不再搬
   它，`forkFrom` 不再自己造一个（fork 是新的文件对，创建时刻由写半在诞生那一刻决定）。
2. **盘上保留，归口径的写半。** `.json` 的 `timestamp` 仍是身份字段：infra 的 `readStateFile` 照旧
   校验它。domain 的 `SessionRecord` 不再声明它；infra 用 `StoredSessionRecord = SessionRecord &
   { timestamp: string }` 表示盘上的形状，`writeStateFile` 在旧快照在场时沿用它的创建时刻、不在场
   （诞生）时盖下 `new Date().toISOString()`。字段顺序保持 `version, id, timestamp, cwd, …`，
   与旧文件的写法同序。
3. **wire 与窗口不再带它。** `SessionSnapshot.createTime`、`SessionRow.createTime` 删除；侧栏 tooltip
   的「创建于 …」一行、它的 `RowParts.created` 记账与 `formatDate` 一起退场。行的时间只剩
   `modifyTime`；草稿行用 `Date.now()` 填它（它本来也是草稿行的时间）。
4. **不迁移、不升版本。** 旧文件里的 `timestamp` 原样读取（读半把它折进 `StoredSessionRecord`，不回
   到 domain）；新文件照旧写。盘上格式没有别的变化——变的只是谁决定这个值：infra，而不是调用方。

## 后果

- **一条搬运链消失。** 袋的字段表少一格，`stateOf` / `fillSession` / 三个构造函数各少一行；写快照
  时创建时刻不再取决于调用方是否记得传，重写不可能把它丢掉。
- **代价一：每次重写快照多一次小文件读。** `writeStateFile` 要读旧 `.json` 才能沿用创建时刻；快照
  写入本来就是 temp + rename 的整文件替换，这次读与它同量级，且只在状态变更时发生（改名、选模式、
  选模型），不在每次 token 上。
- **代价二：旧快照被外部改坏时创建时刻落回「此刻」。** 读不出来就没有可沿用的值，写半盖一个新的
  ——文件对仍然可打开，比留下一个永远打不开的配对好；代价是那个会话的创建时刻会换一次。
- **用户可感知的变化只有一处**：侧栏行 tooltip 不再显示创建日期。这是刻意的减法——那条信息没有
  任何排序或过滤依赖，而它换来的是一条横跨三层的搬运链。
- **未来若要显示它**：先读端口的盘上字段（`readSnapshot` 类型上的 `timestamp`），或按
  0106 的三问重新论证「袋上再长一只字段」。不要在 `SessionRecord` 上把它加回来——那会让 domain
  重新为一只没有读者的字段负责。

## 不可逆性与代价

- **回退要同时改四处**：袋字段、`stateOf` / `fillSession` / 两个构造函数、infra 的写半（诞生盖 /
  重写沿用要退回「调用方给什么写什么」）、wire 两种形状与侧栏的 tooltip，以及构造 `Session` /
  `SessionRecord` / `SessionRow` 的全部脚本。盘上字段没变，所以回退**不需要迁移数据**——但「谁盖
  这个时刻」要重新想过一次，这正是本篇记下来的那个取舍。
- **失去一种可观测性**：想知道一个会话何时被创建，盘上还读得到（`.json` 的 `timestamp`），窗口里
  读不到了。要它回到窗口，应该走「从端口读」这条路，而不是把它重新塞回袋。

## 验证

`npm run check` 四步全 exit 0（两次 `tsc` + token 审计 `137 defined, 111 referenced` + 分层守卫
`ok`）。十条 smoke exit 0：`smoke-tools`（含新增的两条「重写快照沿用同一个创建时刻」「并带上新标
题」）/ `smoke-session` / `smoke-sessions` / `smoke-ledger-view` / `smoke-replay` / `smoke-sidebar` /
`smoke-instructions-nested` / `smoke-mux-client` / `smoke-resume` / `smoke-branch`。`smoke-projection`
1 条失败（「a new root is named from the message it started with」）是改动前的既有红——它断的是
`resetLeaf` 之后的标题派生，与本篇无关；README 里 0096 / 0097 / 0104 / 0108 各条记的「既有红」里
就有这一条。`smoke-tools` 的「stamped with an ISO time」从对 `getState` 的断言改成对盘上快照的断言
——创建时刻归文件，断言也归文件；另加了「重写快照沿用同一个创建时刻」这一条，钉住写半的沿用。
