# 0064：列表读取按客户端 `cwd` 收窄——REST 两张表与 mux 握手同一个过滤词，快照字段 `workDir` 改名 `cwd`

日期：2026-11-27 · 状态：已接受，**已落地**（同日：两个 tsc 工程、`check-tokens`、`check-layering` 绿；
smoke-sessions / mux / mux-live / subscribe / tools / approval-recovery / approval-queue /
approval-endpoint / backpressure / branch / default-model / frame / ledger-view / mux-client /
liveness / modes / model-* / session* / settings / sidebar / skills / tool-settings / desktop-* 绿。
已知红与本次无关：`smoke-projection` 的一条票前既有红；`smoke-stream` / `smoke-approval` /
`smoke-boot` 仍在调 HEAD `c014b76` 已删除的 `GET /api/sessions/:id`；两处子进程检查要求 Node ≥ 22.19，
本机 22.14）

取代：[0062](0062-subscriptions-own-delivery-order.md) 决定 5 的 `baseline?(rows)` 可选形与「全局列表
是这台机器上的列表」的读法（改为 `cwd` 必填、`baseline` 必填）；[0027](0027-rows-computed-not-stored.md)
后果里「mux 无法再按目录压制增量……依赖客户端的『未知 id 丢弃』」那半；收窄
[0014](0014-flat-session-store.md) 的「列表按 `workDir` 过滤」为「过滤词必填、缺席即服务器默认」。

## 背景

行存储与订阅的旧契约（[0027](0027-rows-computed-not-stored.md)、[0029](0029-ui-settings-move-to-client.md)、
[0062](0062-subscriptions-own-delivery-order.md)）是**整机视角**：`/api/directories` 与 `/api/sessions`
答本机所有项目，`/mux` 的全局首部也是整张表；目录的搁置与取回是客户端自己的视图决定，服务端不替
任何人过滤。客户端因此必须持有全部项目，并在本地按隐藏目录压制。

这条契约在窗口只有一个项目时付两笔账：每次打开侧栏都要扫全机的会话目录；而「这个窗口在看哪个
项目」这个客户端已经知道的事实，服务端却只能靠猜（它自己的 `start({cwd})`）。对齐
Codex / opencode / Claude Code 的形状——**客户端说它正在看哪个项目，服务端只答那一份**——把这两笔
账一起消掉。

## 决定

1. **三个读取面都收 `cwd`**：`GET /api/directories?cwd=`、`GET /api/sessions?cwd=` 与
   `/mux?cwd=`（握手 URL 的 query）。缺席或空白**落回服务器自己的目录**（`start(options.cwd)`），
   不是「全部项目」——没有「整机列表」这种答案。
2. **过滤在服务端。** `SessionManager.getSessionRowList(cwd)` / `getSessionGroupList(cwd)` 的 `cwd`
   必填；行属于哪个项目由它自己快照的 `cwd` 回答，不由它碰巧坐落的文件夹回答。分组之后至多一组，
   组形状保留只为窗口与 REST 兜底共用一条渲染路径。
3. **后端术语统一为 `cwd`。** `Agent` / `SessionManager` 的参数、行与组的字段、快照字段、REST body
   与 query 名一律 `cwd`。`--workDir` CLI flag 与 `MY_AGENT_WORKDIR` 保留（它们是启动器的接口）。
4. **快照字段 `workDir` → `cwd`，版本号不动、不迁移。** 读取侧兼容 `raw.cwd ?? raw.workDir`，写盘
   一律新名；旧快照照常打开，下一次写快照自然换成新名。不引入迁移，也不因此删掉一个会话。
5. **全局订阅的过滤词与首部都是必填的。** `GlobalSubscription.cwd` 必填；
   `GlobalSubscription.baseline` 从可选改为**必填**——行增量只带变化的字段（缺席读作「没动」），
   「这一行属不属于本订阅」只能由首部建立的名单回答。首部为每条记录播种 `sessionIds`；完整行自带
   `cwd`，相等才收并加进名单、不等则移出；增量只对名单内的 id 放行；`gone` 也只对名单内的 id 放行
   ——别的目录的删除不会在这条流上露面。
6. **窗口把项目带在 URL 上。** 桌面外壳加载页面时写 `?cwd=`（`pageUrl`），浏览器直接打开时由
   `GET /api/health` 的 `cwd` 补上；REST 与 `/mux` 都从这一个事实出发。切换项目是一次整页导航
   （`location.assign(?cwd=<picked>)`）——通道没有运行时换 scope 的动词，重载就是那个动词。

## 后果

- **换来的**：一条连接只为一个项目服务，首部扫描的范围与它服务的范围一致；服务端替客户端做掉了
  目录过滤，「这条行属不属于当前视图」不再依赖客户端的「未知 id 丢弃」；术语 `workDirAbsPath` /
  `workDir` 在活文档与活代码里消失，`cwd` 只有一个意思。
- **背上的**：侧栏只显示窗口当前项目的历史，不再是「本机所有项目」；没有项目注册表，切换到别处后
  之前打开过的目录不会留在菜单里；目录 chip 的「添加目录…」实际上是「切换项目并重载」，标签沿用
  旧词（产品文案可另行决定）；要看别的项目必须再开一个窗口/导航，当前契约里没有「所有项目」入口。
- **一个已知的耦合**：出生后的新会话要进入一条已存在的全局订阅，靠的是 trigger 的
  `sessionListeners.onCreated` 调 `refreshRow`（完整行带 `cwd`）；`Agent.createAndPrompt` 自己只发
  不带 `cwd` 的 `{id, phase}`。自组装、不接 listener 的调用方（测试的 `openAgent`）需要自己
  `refreshRow`，`smoke-subscribe` 就是这么做的。
- **没有变的**：目录的隐藏与改名仍然是客户端自己的视图决定（[0029](0029-ui-settings-move-to-client.md)）；
  `cwd` 仍然不是围栏，工具可以碰目录之外的任何路径；快照仍不记出身字段；fork 仍复制源快照的 `cwd`。

## 不可逆性与代价

改回去要把 `cwd` 从三个读取面的契约里拿掉、恢复「不传 = 整机」的列表读法、把全局订阅的过滤与
`baseline` 必填一起拆掉，并让客户端重新持有全部项目——一次跨 domain / trigger / web / desktop 的
反向手术，不止一处。盘上字段的改名是单向的（写盘只出新名），但兼容读让旧文件无损打开，所以代价
只落在「读代码的人要知道两个名字曾并存」，不落在用户的数据上。放弃的是「服务端对列表零过滤」的
简单与「客户端持有整机视图」的旧能力，换来的是一条连接与它服务的项目同宽。
