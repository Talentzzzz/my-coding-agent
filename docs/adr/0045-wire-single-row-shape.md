# 0045：wire 只剩一种行——SessionRef 删除，birth/fork/current 的应答收窄为 sessionId

日期：2026-11-23 · 状态：已接受，**已落地**

## 背景

wire 上的会话行有两种形状：`SessionRef`（id、workDirAbsPath、createTime、title）与
`SessionRow`（前者加上 modifyTime、running、pending）。`SessionRef` 由 `toSessionRef` 从
`SessionInfo` 收窄而来，住在四个 REST 应答上：`GET /api/sessions`、`GET /api/sessions/current`、
`POST /api/sessions`（birth）、`POST /api/sessions/{id}/forks`。

分歧在消费者一侧早已存在。唯一的窗口客户端（`packages/web`）**刻意不读** birth/fork/current
应答里的列表——`api.ts` 的 `sessionId()` 助手收窄到 id，注释写明理由：侧栏的行有唯一写入者
（通道可用时是通道，不可用时是 `GET /api/directories`，ADR-0027），采用应答里的列表会招来第二个
写入者，而第二个写入者就是一行说一个正在工作的会话空闲的行。所以 `SessionRef` 的四个落点上，
三个是一份没人读的死载荷；唯一真正被消费的列表端点是 `GET /api/sessions`（脚本与诊断），
而它从 web 侧一次也没有被调用过。

两种行形状并存的成本是永久的：协议词汇每多一种行，types、网关转发、收窄函数、文档表就各多一份
要一起维护的东西，而它们回答的是同一个问题——「一个会话在列表里长什么样」。

## 决定

**wire 上只剩 `SessionRow` 一种行；`SessionRef` 与 `toSessionRef` 删除；birth / fork /
current 的应答收窄为 `{ sessionId }`。**

1. **`SessionRow` 独立声明。** 身份四字段（id、workDirAbsPath、createTime、title）并入正文，
   不再 extends。它同时是侧栏行与列表端点的行——两种形状合一，收窄函数只剩一个
   `buildSessionRow`（session-manager.ts，扫描直接产出 wire 行——同日续定：`SessionInfo`
   中间形状删除，收窄函数随之消失）。

2. **`GET /api/sessions` 成为唯一的列表端点。** 应答从 `SessionRef[]` 改为 `SessionRow[]`
   ——对脚本与诊断，行多了 `modifyTime` / `pending`，比原形状更有用。

3. **birth / fork / current 不再携带列表。** 应答都是 `{ sessionId }`（current 可空）。这是
   对既有 REST 契约的实质变更：带列表的应答没有外部消费者——web 刻意不读（见背景），侧栏行
   随通道的 `session_row` 帧到达（birth/fork 的 listener 同一拍刷新行）；脚本要列表走
   `GET /api/sessions`。信息没有丢，只是不再重复在两个写入者都够不到的地方。

4. **web 侧注释随新契约改写。** `sessionId()` 不再描述「收窄一份被丢弃的列表」——端点本来就
   只答 id；`currentSession()` 删除「随之返回的列表留着不读」一段。客户端行为零变化。

## 后果

- 协议词汇少一种行：`SessionRef` 从 domain / case 网关 / trigger 全链消失，ADR-0043 记录的
  行词汇家族收窄为 `SessionRow` / `DirectoryGroup`：整行与增量发同一个形状，`id` 之外全部可选，缺席读作「没动」（同日续定）。
- wire 载荷净减：三个命令应答从「id + 一份派生列表」瘦成 id；`GET /api/sessions` 的行略增三
  字段，换来的正是行应有的活动事实。
- 外部脚本若曾从 birth/fork 应答里读 `sessions`，需改走 `GET /api/sessions`。本仓库内无此
  消费者（smoke 走 id 通道路径）。
- `docs/architecture.md` 的 REST 表同步改写。
