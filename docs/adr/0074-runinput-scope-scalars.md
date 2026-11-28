# 0074：`RunInput` 只带作用域值——账本袋改由 live 半携带

日期：2026-11-29 · 状态：已接受，已落地（`npm run check` 绿；smoke-tools / sessions / resume / replay /
ledger-view / approval-queue / approval-recovery / session-view / subscribe / prompt-content / modes 全绿；
`smoke-projection` 只剩本任务前既有的 `a new root is named from the message it started with` 一条失败）

部分取代：[0073](0073-runinput-ledger-slot-is-data.md) 的**结论方式**——它记的是「袋必须由入参递进来」，
本篇改成「袋由 `live.session` 携带，入参只带 id 与 cwd」。[0071](0071-runinput-four-slots.md) 的冻结语义
与「运行入参里没有服务」两条不变。
取代者：[0076](0076-run-bag-is-a-parameter.md)（同日）取代决定 2 的**落点**——袋不再挂在 `live.session`
上，改为运行入口的实参，0013 的口子随之关回去；本决定 1、3、4 继续成立。

## 背景

0073 的推理是对的，但结论停在半步：它证明了**运行的写必须落在入口开的那只袋上**（重开一只只会得到副本；
`persist: false` 的会话连文件都没有，`open(id)` 无从重放），于是让入参背上整只 `Session`。问题在于入参的
形状：`RunInput.session` 是一整只袋，读者无法从签名上看出这次运行只用它的两个值——id 与 cwd——其余全是
该由 `this` 上的服务自己管的事。

想要的形状很朴素：**入参只有值**，两个作用域值就够（会话 id、工作目录），方法一个都不带。剩下的问题只有
一个：那只袋放哪儿。

## 决定

1. **`RunInput = { agentState, sessionId, cwd, context, start }`。** 五个槽，全是值；没有任何方法、回调或
   包装对象，也没有袋。
2. **袋挂在 `agentState.live.session`，只活一次运行。** 入口 `startRun` 在 `agent_start` 之前放进去，它
   自己的 `finally` 拿走（与 `live.model` 同一条规则）。跨运行读到的是 `undefined`，不是上一只副本。
3. **`runLoop` 从 live 半取袋**，与 `live.model`、`live.activeRun` 在同一处派生；三样缺一就是引擎 bug，
   同一行 throw。循环里的一切（落账、压缩、投影、事件）仍调 `this.sessionManager.*` /
   `this.contextManager.*`，袋只是它们的第一个实参——`prepareRequest` 因此多收一个 `session` 参数，它是
   `this.*` 的内部方法，不属于运行入参。
4. **其余照旧。** 命令路径（`snapshotOf`、abort、branch、审批、设置写入、冷读）仍各自 `open(id)` 现开一
   只、用完即弃；袋不进表这件事的判据从「表里没有这个字段」变成「运行结束即 `undefined`」。

## 被否决的两条

- **入参递整只袋**（0073 的形态）：形状不合格——签名里看不出运行用了哪两个值，而袋上另外十几个字段
  与请求无关。
- **不递袋、每次现开**（`open(sessionId)`）：对落盘会话正确，但每条消息、每个事件都要重放一次文件
  （一次长会话的发布是 O(n²)），而 `persist: false` 的会话根本没有文件可开——smoke 与内存会话直接崩。

## 代价

- [ADR-0013](0013-table-holds-live-half-only.md) 的「表里没有 session」放宽一格：`live` 多了**一个
  run-scoped 字段**。它不进任何快照、不被命令路径复用、运行结束即清空——但类型上确实存在，读代码的人
  要记住「它只在运行期间有意义」。
- 停驻（审批闸门）的运行不留袋：恢复运行由入口重新开袋、重放账本再跑。这与「停驻的是账本，不是内存」
  一致，也意味着恢复运行看不到上一次运行内存里的任何东西——本来也不该看到。
- 入参不再自带「这次读写哪只袋」，要看 `live`。这是换 id + cwd 这个形状的价钱。
- 若以后想让命令路径复用 `live.session` 省掉一次重放，那是**另一个**决定（会重新把「袋在表里」变成
  常态读取，风险回到 0013 当年反对的那种陈旧副本）。
