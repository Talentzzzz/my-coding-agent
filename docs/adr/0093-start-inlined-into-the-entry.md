# 0093：起点并入运行入口——删掉 `runFromStart`，恢复遍与起点消息平铺在 `startRun`

日期：2026-11-30 · 状态：已接受，已落地（同日；`npm run check` exit 0——根 tsc + web tsc + token 审计
`137 defined, 111 referenced` + 分层守卫 `ok`；`smoke-session` / `smoke-approval-recovery` /
`smoke-approval-queue` / `smoke-resume` / `smoke-tools` / `smoke-prompt-content` / `smoke-replay` /
`smoke-ledger-view` / `smoke-subscribe` 九条全 exit 0）

取代：[0079](0079-start-fenced-off-from-the-loop.md) 决定 1（新私有方法 `runFromStart`）与「后果」一节里
「读一次运行多一层跳转」的那笔代价；[0080](0080-runinput-frozen-half.md) 决定 2 的**住址**半——「`runFromStart`
是起点消息的写者」这个方法与它的七样实参（写盘位置、写盘顺序与 202 语义都不动）；[0002](0002-queued-writes-at-drain.md)
2026-11-29 注记里「入口的 `runFromStart`」这个指路名（同一件事，改称入口 `startRun`）。

没有被取代的：0079 的「起点是入口的事」与「恢复遍不在循环里」；0080 的「起点消息由入口、循环之前写与回显」
与「`runLoop` 只跑循环」；[0005](0005-stateless-session-architecture.md) §5 的结束重启与一次批量投递；
[0070](0070-resume-run-start-and-live-approvals.md) 的「继续」语义与只停不弃；[0066](0066-prompt-written-at-first-drain.md)
的「失败的出生不写成会话」；[0085](0085-agent-end-carries-nothing.md) 的「运行不返回产出」；
[0090](0090-atomic-tool-batch.md) 的整批停驻与挂起出口。

## 背景

[0079](0079-start-fenced-off-from-the-loop.md) 把恢复遍从循环里搬出来，为此在入口下面加了一层私有方法
`runFromStart`；[0080](0080-runinput-frozen-half.md) 又把起点消息的写与回显搬进去。两次搬迁的理由是阅读上的
分界：**「这次运行怎么开始」与「一轮一轮怎么跑」是两件事**。这个分界成立，也保住了另一条性质——循环不认识
「继续」与审批答案。

但 `runFromStart` 只落成了一条**没有边界的方法**：

- 它只有一个调用点，就在 `startRun` 的 `try` 里，紧接 `prepareContext` 与 `recordSelection` 之后；
- 它的六样实参全是 `startRun` 的局部值，其中三样是入口刚派生出来、原样交回去的（`prepared.prompt`、
  `prepared.context`、`signal`）；
- 它不藏任何东西、不做 `startRun` 不会做的决定，连抛出都由 `startRun` 的同一个 `catch` 统一处置
  （`InputWriteError` 原样穿出、其余走失败报告）。

于是 0080 自己记下的那笔代价成了这个方法的全部收益：「读一次运行多一层跳转」。读一次运行要在两页文档、
两份注释之间往返，而第二页的注释第一页已经说过一遍。

## 决定

1. **删掉 `runFromStart`，把它的身体平铺进 `startRun` 的 `try`**：恢复遍、挂起出口、起点消息的写与回显、
   `runLoop` 的调用，依次跟在 `prepareContext` / `recordSelection` 之后。
2. **起点仍然只被入口解释。** `RunStart` 的三个变体仍在任何 `turn_start` 之前兑现，循环依旧不认识起点，
   只认识队列与请求——变的只是这些行住在一个方法里，不是它们的时刻或顺序。
3. **挂起分支的 `return` 直接退出 `startRun`。** 它照样穿过同一个 `finally`（退模型、丢弃没人取走的队列、
   发布结束状态、没有后继时把 live 半出表）；与「`runFromStart` 返回、`startRun` 继续走到 `finally`」等价。

## 后果

- **一次运行只剩一跳**：`Agent.prompt → startRun → runLoop`。`startRun` 的 JSDoc 现在就是「怎么开始」的完整
  说明，起点的三条恢复路径不再需要第二份注释。
- **实参清单消失**：起点、起点消息、会话状态、账本、窗口与 signal 不再作为值旅行——它们就是入口的局部值。
- **`startRun` 变长**（多约五十行）。这是交换的另一半：少一层间接，换一段直读。入口本来就已经拥有清零、
  登记、同步准备、错误处理与收尾，起点的兑现与它们共用同一段代码与同一个 `catch`。

## 不可逆性与代价

- **顺序现在只靠一段直线与 smoke 守住。** 恢复遍 → 起点消息的写与回显 → 循环，这条顺序是承重的（第一个
  请求非法、出生写失败不留孤立 `turn_start`），此前方法边界至少是个提醒；现在靠同一段代码里的注释与
  `smoke-session` 的顺序断言。
- **若第二个调用点出现**（例如测试探针要单独驱动恢复遍），恢复遍需要重新长出一个有名字、有实参清单的入口。
  那时候它应该按那个新用途设计边界，而不是把「平铺」再拆回来。
- 反转这篇的成本很低：把同一段身体抽回一个私有方法即可，因为它读的仍然全是 `startRun` 的局部值。
