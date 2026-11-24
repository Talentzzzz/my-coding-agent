# 实施记录与遗留问题

这份文件收集**从三份已删除的 handoff 文档中救出的内容**：用户拍板的决定、踩过的坑、尚未解决的问题，以及一处技术债。原 handoff 文档里的分步实施指令已随代码落地而失效，因此不再保留；但下面这些一旦丢失就必须重新踩一遍。

原文是英文，且引用了删除前的 handoff 章节号（§ 编号）。**本文件用中文，但代码标识符、路径、行号、API 名一律保持原样。**

---

## 一、重开过的，与不得重开的决定

这些决定在 `split-the-claim` 与 `run-scoped-stream` 两个阶段各记录过一次，结论一致。之所以单独列出来，是因为它们看起来"可以改得更好"，而每一次都已经被否决过——直到 2026-10-12 那一次。

**2026-10-12：本节被有意重开过一次。** 下面带「~~删除线~~ + **取代** / **失效** / **部分失效**」的条目已经作废，**不要照它办**。标记与"换成了什么"在这里；**理由在 [ADR-0001：传输改为一条常驻的 WebSocket mux](adr/0001-transport-websocket-mux.md) 或它引的票里**。原文一律保留、当场标注，因为一节标题曾经写着"不得重开"——删掉就没人看得出这里发生过一次逐个称过的推翻。

### 传输形态不变 —— **被 ADR-0001 取代**

- ~~命令走 REST，事件走每个会话一条 `text/event-stream`：`GET /api/sessions/{id}/events`。~~ **取代**：命令仍走 REST，事件改走**每个标签页一条常驻的 WebSocket mux**。
- ~~不用 WebSocket，不做多路复用，不加第二个流式端点，`/events` 这个 URL 不改。~~ **取代**：传输改为 WebSocket，**必须**多路复用；旧 `/events` 端点删除，不留第二条流式端点。
- ~~每个标签页最多一条流。~~ **取代**：每个标签页一条**连接**，其上是 N 条逻辑流。

### 不做序列号、游标、重放缓冲或缺口修复 —— **保留**

错过帧的查看者**从快照恢复，不从游标恢复**。会话日志仍然是那份 JSONL。

### `claim` 保留原义 —— **保留，但有一条失效**（现名 `hold`，2026-11-10）

`claim` 只用于"这个请求必须跑在活跃会话上"。它不再是"记录是否存在"的答案，也不再（第二阶段之后）决定审批能否被回答。~~**不要重命名** `claim`、`HostedSession`、`SessionHub`。~~ **（2026-11-10）**：`claim` 已改名为 `hold`（语义一字未动，wire 不动），`HostedSession` / `SessionHub` 两个名字不动——本条其余部分与下面那句"原样有效"仍成立。

**部分失效**：~~"每条事件流一个 claim"~~ 这一句**失效**——claim 本身原样活着，新版 claim 的持有者只有两类（会改变会话的请求，以及**在飞的运行**）。上面那句"`claim` 只用于……"与重命名禁令原样有效；订阅不拿 claim 也是在这条之上定的。

### `packages/llm` 与 `packages/loop` 一行都不改 —— **已被整体取代（2026-11-03）**

`packages/llm` 是 vendored 代码；这些改动属于 core + server 范围。不引入 plugin / MCP 机制。

~~`packages/llm` 与 `packages/loop` 一行都不改~~ **部分取代**（2026-11-02，[ADR-0007](adr/0007-loop-merged-into-agent.md)）：`packages/loop` 已删除，引擎并入 core 的 `agent.ts`，不再跟踪上游。（2026-11-04 补：引擎随后一度搬进独立对象 `LoopManager`——`packages/loop` 与「不跟踪上游」两条未变，变的只是引擎住在哪个对象里。2026-11-13 再补：引擎随 [ADR-0016](adr/0016-loop-is-orchestration.md) 并回 Agent，loop-manager.ts 已删除。）~~`packages/llm` 仍然一行都不改~~ **失效**（2026-11-03，用户拍板）：ADR-0007 放弃上游对照之后，"vendored" 已不再是任何约束——`packages/llm` 就是本仓库自己维护的裁剪子集，禁令随之撤销；「不引入 plugin / MCP 机制」原样有效。

（2026-11-06 补：撤销禁令之后，那个包本身也退场了——`packages/llm` 整棵目录并进 `packages/core/src/llm/`，全树只剩一个 `Context` 与一个 `Tool`，[ADR-0010](adr/0010-llm-folded-into-core.md)。本节原文按本文件第一节的规矩保留，不再逐句改写。）

### 测试一次运行不需要供应商密钥 —— **保留**

`scripts/fake-transport.ts` 就是那个脚本化传输层。

### 不要"顺手修好" `scripts/smoke-approval.ts` 前半段那个怪异之处 —— **已失效（2026-11-03）**

~~它构造 `new SessionHub({ workspaceRoot: root })`，而 `HubOptions` 声明的是 `absCwd`（改名前是 `cwd`）。它能通过，是因为该脚本自己驱动自己构建的会话。**保持原样**——第二阶段新增的测试台用的是正确的 `cwd`，别去动旧的那个。~~ **失效**：workspace 概念整体删除后，`HubOptions` 只剩 `workDirAbsPath`，该调用已改为 `new SessionHub({ workDirAbsPath: root })`——"别去修"的豁免随 workspace 一起退场，脚本本身"自己 mount 会话"的结构未变。

### 第四阶段的四个决定（均于 2026-02-19 拍板）—— **D1 保留，D0 / D2 / D3 被 ADR-0001 取代**

| 编号 | 问题 | 结论 |
|---|---|---|
| D0 | 是否采纳"流随运行存活" | ~~**采纳。**~~ **取代**：流改随**订阅者**存活——D0 当时明知并接受的那项代价（看不到别处启动的运行），正是 ADR-0001 换来的那项收益 |
| D1 | `GET /api/sessions/current` 是否停止创建会话 | **继续创建（保留）。** `resolveCurrentId()` 在无历史时仍回落到 `SessionManager.create(this.absCwd)`，`SystemController.current()` 的 `sessionId` 保持必填 |
| D2 | 空闲流如何结束，才能让浏览器不重连 | ~~**合用一个终帧 `{ type: "stream_end" }`。**~~ **取代**：终帧改叫 `end`、不带原因，判据是"这条逻辑流上有没有过 `baseline`" |
| D3 | 发送路径无法挂上流时，还要不要发送 | ~~**报告失败且不发送。**~~ **取代**：订阅改在 POST 之前建立，失败改按形状落到会话记录或 `item.error` |

**D1 的一个已知后果（已消解）**：`GET /api/sessions/current` 在空目录仍然会创建一条会话（`resolveCurrentId()` 回落到 `SessionManager.create(this.absCwd)`；客户端每页只调一次），但那条会话不再落盘——`create()` 不写盘，两份文件随第一条消息同时出现（`.json` 是 commit marker，[ADR-0008](adr/0008-session-two-file-format.md)）。于是"读形状的请求带写副作用"这件事今天不再成立：读一份空历史只换来进程内的一份 manager，盘上没有任何文件。

**本节只记"哪些结论作废"，不记理由。** 理由在 [ADR-0001](adr/0001-transport-websocket-mux.md) 或它引的票里；另外，上面那句"对浏览器而言两种结束是同一个事实"是 `EventSource` 时代的事实，随传输切换一并退场。

---

## 二、验证过的陷阱（别重新发现一遍）

按原文保留。**行号是当时的快照**，代码改动后可能偏移，但行为事实不变。

**ADR-0001 之后的读法**：第 1–3、5 条讲的是 `EventSource` 时代与旧订阅模型的机制。**没有一条被删掉**——事实本身仍然有效，它们解释了当初为什么会把 D2、D3 当成决定——但那些机制随传输切换一起退场（不再有"流"这个对象，订阅先于 POST 建立），所以别把这几条当成"当前客户端行为"来读。第 4、6–8 条与传输无关，原样承重；其中第 6 条"挂上一条流"读作"在飞的运行持一个 claim"，第 8 条的语言规则已由 `AGENTS.md` 的 `## 约定` 接管。

按 ADR-0001 的要求，这八条再按**机制事实 / 结论**两栏读一遍——机制是"当时为何成立"，结论是"今天还算不算数"：

| # | 机制事实（当时如此） | 结论（今天的状态） |
|---|---|---|
| 1 | `EventSource` 正常结束后仍会重连，退出方式只有 204 | **随传输退场**：继任者 `end` 不带原因，判据是"这条逻辑流上有没有过 `baseline`" |
| 2 | 客户端的 `stopped` 是类级的，拿它抑制单次重连会杀死该标签页余生所有流 | **载体在、含义变了**：`MuxClient.stopped` 仍是类级，但它现在就是"这个客户端已被关掉"，不再用于抑制单次重连 |
| 3 | `error` 处理器对自己关闭的流也会重连，所以要一个代计数器 | **换个载体留下**：`MuxClient` 仍用同一个 `generation` 计数器让一次已被放弃的尝试失效（`onFrame` / `onLost` 都先比对它） |
| 4 | `hub.live` 证明不了"这次读取没拿 claim" | **保留**：要验证就数 `hub.claim` 的调用次数——这仍是订阅路径的正确手法 |
| 5 | `announce` 不做缓冲，瞬时失败只在已挂上的接收者上可见 | **机制在、结论被取代**：订阅先于 POST 建立，收件人为空时**日志**是唯一还听得见的落点（D3 的继任者） |
| 6 | 停在审批上的运行仍报 `running: true`，所以它保着一条 claim | **保留**（"挂上一条流"读作"在飞的运行持一个 claim"），宽限的含义仍是"被遗弃" |
| 7 | `SystemController.current()` 的 `sessionId` 必填，`firstSession()` 在它缺失时抛错 | **保留** |
| 8 | 窗口文案是简体中文，写在用到它的地方 | **保留**；语言规则的权威写法已移到 `AGENTS.md` 的 `## 约定` |

1. **`EventSource` 在流正常结束后仍会重连。** 没有"干净关闭"信号；协议里唯一的退出方式是 204，而快照帧已经提交了 200 并冲刷了响应头，所以 204 用不了。这正是 D2 是一个"决定"而不是一个"细节"的原因。
2. **`client.ts` 的 `stopped` 是类级（class-wide）的。** `connect()` 在它被置位时直接返回（`:71`），所以拿它来抑制单次重连，会把该标签页余生中的所有流都杀死。
3. **`error` 处理器对客户端自己关闭的流也会重连。** 它检查 `stream.readyState !== EventSource.CLOSED`（`:130`），否则就落到 `window.setTimeout(() => void this.connect(), RECONNECT_MS)`（`:151`）。因此**关闭 `EventSource` 本身并不能阻止重连**，必须让这次尝试失效——现有的 `generation` 计数器（`:44`、`:72`、`:89`）就是为此准备的机制。
4. **`hub.live` 无法证明一次读取没有拿 claim。** 在 `finally` 里释放的 claim 会在一个 tick 内被回收，快到客户端还没读到响应。要验证就**数 `hub.claim` 的调用次数**。
5. **`announce` 不做缓冲。** 所以"先 attach 再 POST"是承重结构，不是风格偏好——瞬时失败的运行只在**已经挂上**的流上可见。见 D3。
6. **停在审批上的运行仍然报告 `running: true`。** 所以它会挂上一条流——这既让审批横幅能工作，也让第二阶段的宽限成为"你人在别处时"保护它的那个东西。
7. **`SystemController.current()` 的 `sessionId` 今天是必填的**，`firstSession()` 在它缺失时抛错：D1 的选项 B 是**两侧**改动，不是只改服务端。
8. **窗口文案是简体中文，写在用到它的地方。** 新增的空状态或错误字符串要**写成中文**；源码注释与线上协议里的一切保持英文，而 `docs/`、`README.md`、`AGENTS.md` 的正文是中文——这条规则现在的权威写法在 `AGENTS.md` 的 `## 约定`。

---

## 三、已解决：会话无持有者时发生的分支移动

`Agent.branchTo()` 移动的是 leaf，而 leaf **曾经只在内存里**：它不是 entry，存储层不记录它，重新加载会从文件最后一条 entry 恢复。在本阶段之前，窗口的流是常驻订阅，所以一个"回退分支然后再输入"的窗口在两个请求之间一直持有会话——以及那次移动。传输切换之后，运行结束就结束它的订阅，最后一个 claim 随之消失，会话被回收——**在这段窗口期内做出的分支移动会被静默丢弃**，下一个 prompt 会从文件末尾继续，而不是从你选的那个分支点。当时 `scripts/smoke-api.ts` 的绕法是"为移动之后的那次运行 attach 一条流"，那个绕法本身就是这个洞的形状。

**2026-10-13 闭洞**：leaf 落盘为一条状态 entry（kind `leaf`，`leafId: string | null`），由 `branch()` / `resetLeaf()` 在位置**真的移动**时写出（`recordSelection` 同款守卫：移动到当前所在之处不写），`buildIndex()` 重放它——文件序是最后的裁判。一次移动从此活过回收与进程退出：冷读的快照报出移动后的 leafId，重开的进程从记录的位置继续。老文件不补写（读路径不得为补一条记录而开始写），`CURRENT_SESSION_VERSION` 保持 3（**当时如此**；现版本 5 的判定落在 `.json` 快照上，见 [ADR-0008](adr/0008-session-two-file-format.md)）；`leaf` entry 是状态不是会话记录，不进消息、不发 `entry_appended`，`protocol.ts` 一个字节不改。

为什么是 entry 而不是 header 字段或 sidecar、票 09 那条"有未落盘 leaf 的会话不回收"守卫为什么**永不落地**（它从未存在于源码，且其判据在 leaf entry 落地后不可定义）——理由与逐项取舍见 `.scratch/client-server-refactor/issues/18-leaf-durability.md` 的 Answer；落地票是 `.scratch/mux-landing/issues/06-leaf-durability.md`。`smoke-api.ts` 的树段已落成它的最终形式：移动之后不 attach 任何东西，等会话被回收，一条冷读报出移动后的 leafId，下一条 prompt 仍从它继续。

---

## 四、技术债：`packages/domain/src/agent/agent.ts` 是重建的，不是原文

原文 §8.2 的记录，必须留着，否则未来会误以为手上的就是原始文本。

在做变异测试时，有两个源文件经过了 PowerShell 的 **ANSI 代码页往返**，导致换行被删除、非 ASCII 字符被破坏。`packages/core/src/agent.ts`（事发时的路径；该文件今住 `packages/domain/src/agent/agent.ts`，五模块分层搬迁不改内容）是**重建**而非恢复的。

- 重建删掉的是换行而不是内容：事后测量，重建文件的扁平化文本与受损版除 **93 个字符**（在文档注释边界补的 `*`）之外完全相同，逐 token 比对显示**代码零差异**。
- 真正的损伤在**形状**：import、union 成员、成员边界、文档注释段落被挤在一起，约一百条文档注释丢失了段落分隔。
- 已从该内容重新格式化。**会话日志保有原文的那些行（约 350 行，分布在五个区间）已逐字恢复**；其余是保留每一条语句、重新折行的重建。
- 跑过的验证：与修复前文件做 token 流比对（除一个 union 成员闭合花括号后新增的 `;`——重建版写 `;}` 而原文写 `};`——完全一致）；`npm run check` 与全部 smoke 通过；差分检查（改一个字段名，或删掉 `Agent.prompt` 里运行末尾的 `publish()`，`tsc` / `scripts/smoke-stream.ts` 分别报错）。
- **诚实的限度**：交付的散文是**忠实的重建，不是原文**。如果哪天出现该文件的完好副本，值得恢复，并重新施加本阶段给 `Agent.prompt` 和 `Agent.abort` 加上的那两行 `publish()`。

---

## 五、实施阶段查出的三个 bug（记录顺序即发现顺序）

1. **`scripts/smoke-approval.ts` 的构造函数过期。** 它的两个测试台都构造 `new EventController(streams)`，而该控制器接受 `(registry, hub)`——404 修复需要 hub 在 registry 认领之前回答"没有这个会话"。单参数构造会让 `this.hub.has(...)` 抛错，于是 `GET /api/sessions/{id}/events` 返回 **500**，响应在错误体之后就结束了。这正是 smoke 报告的现象（"流一直开着" / "看到 []"）：**帧没有丢，是流从未打开。** 这是唯一一个看起来像 `Agent` bug 但实际不是的问题。
2. **`scripts/smoke-api.ts` 的看门狗按"瞬时失败"来设定。** 该脚本故意把运行打向一个不可达端点，但连接被拒匹配 pi 的可重试模式（`connection.?refused`），默认策略是三次重试、2 s / 4 s / 8 s 退避，所以每次运行约需 14 秒。当脚本驱动两次运行时，这就超过了旧的 60 秒看门狗。现在改为 150 s，按"卡死"而非按退避来定尺寸，注释也这么写了。
3. **`scripts/smoke-api.ts` 假定了一个能活过一次运行的 claim。** 它的树检查在两次运行之间一直持有一条流。在新行为下流只对应一次运行，于是第一次运行结束了流，会话在分支移动被用到之前就被回收，而那次移动——活在内存里的 leaf 中——在第二个 prompt 到达时已经没了。检查报错是**对的**，见第三节。脚本当时为每次运行都 attach 一条流，并在第二次运行的 claim 内做那次移动——那两个绕法已随 leaf 落盘移除（见第三节）。

---

## 六、被否决的方案为什么输了

保留下来，免得同样的地面被重新争论一遍。比较对象是 DSH（`C:\dsh\resources\app.asar`），它的传输是**多路复用 WebSocket**——是另一个量级的工作，此处仅为说明修复的形状而引用。

**2026-10-12：这一节整节讲的那件事已经发生了**——传输改成了多路复用 WebSocket（[ADR-0001](adr/0001-transport-websocket-mux.md)）。所以下面三条现在的身份变了：前两条仍然成立，是**当时**的对照；第三条（"多路复用流能买到的唯一东西……留在范围之外"）**已被推翻**——那一项正是本次换传输的主要收益，而 ADR-0001 记的是为什么这次称下来它值这个价。原文保留，因为"被否决的方案为什么输了"是一份历史，不是一份现状。

- DSH 读历史从不激活 Agent，切换会话只销毁查看器。本仓库用第一阶段加本阶段拿到了这件事**便宜的那一半**，且没有动传输层。
- DSH 的审批接缝**完全没有定时器**，它把回答者和请求自身的 abort 信号赛跑。本仓库保留定时器，因为它的传输是每个查看者一条 HTTP 响应：一个没人在上面的会话没有人能回答，而合上的笔记本不能让一次运行永远停驻。第二阶段改变了这个定时器的**含义**（是"被遗弃"，不是"没人在看"），这是对同一个约束的诚实解读。
- ~~多路复用流能买到的唯一东西，正是本阶段放弃的那一项——**看到别处启动的运行**。那是更大的工程，留在范围之外。~~ **推翻**：那一项改由常驻 mux 提供，代价与收益见 ADR-0001。

---

## 七、一处刻意留下的不一致（客户端）

`packages/web/src/api.ts` 的 `exists()` 与 `read()` 都曾定义却无调用者。`read()` 在第一阶段后有了调用者；`exists()` 在 404 探测被移除后失去意义。若它确实没人用，删掉它——但**不要在第一阶段的 `read` 路径落地之前删**。

---

## 八、为什么「订阅原语上移 hub」没有新 ADR

按 [`adr/README.md`](adr/README.md) 的三条门槛逐条自查，三条没有同时成立：

1. **难以逆转？** 不够格。公开面只换了订阅动词——`watch` 退场，`subscribe` / `rebaseline` 上桌——帧协议、wire 格式、REST 表与客户端一个字未动；要退回去，把活冷分岔写回 `open` 路径、删掉这两个动词即可，改动面就是 hub 与 mux 两个文件，没有盘上格式或数据迁移。
2. **没有上下文会让人困惑？** 不够格。读代码的人会问"为什么分岔不留在 mux"，但答案在实况里而不在历史里：分层判据（离开 HTTP/WS 还成立的问题归 hub）与两半保证的各半归属，是 [`architecture.md`](architecture.md) *谁拥有一个会话*与 *wire* 两节的内容，不需要靠一条 ADR 才解得开。
3. **是一次真实取舍的结果？** 不够格。搬什么、不搬什么（backlog、teardown、失败措辞留给 mux）已在 `.scratch/hub-subscribe-baseline/spec.md` 逐条记录；被放弃的选项——继续让 mux 自己守住「注册后同拍写 baseline」的约定——没有留下需要未来读者绕开的坑，因为 smoke 已改测 hub 缝上的机制。

结论：不写新 ADR，实况写进 `architecture.md` 的对应两节。与 [ADR-0013](adr/0013-table-holds-live-half-only.md) 的关系是**延伸而非矛盾**：那条定的是 per-session 的簿记归宿主，这次只是把「baseline 的读法」也归给宿主——`watchers` / `feedMap` 的形状与归属（[ADR-0023](adr/0023-holds-into-session-manager-veto-delete.md)）原样不动。

---

## 九、为什么「`snapshot.ts` 并入 `agent.ts`」没有新 ADR

2026-11-22，与 [ADR-0039](adr/0039-request-prompt-inlined.md)（`request-prompt.ts`）、[ADR-0040](adr/0040-settings-folded-into-agent.md)（`settings.ts`）同一批收的账：`packages/domain/src/agent/snapshot.ts` 退场，`EMPTY_USAGE` / `addUsage` / `sessionSnapshot` / `sessionUsage` 住进 `agent.ts` 新增的「快照」一节，位置在设置组合节之后、装配节之前——`readSessionSnapshot` 就在下一节，类上的 `projectionOf` 靠函数声明提升照旧可用。语义一字未动，公开面仍是同样四个名字（`index.ts` 的来源从 `./agent/snapshot.ts` 改成并入既有的 `agent.ts` 导出块）。

按 [`adr/README.md`](adr/README.md) 的三条门槛逐条自查：

1. **难以逆转？** 不够格。退回去要动的是：新开一个 98 行的文件、`agent.ts` 去掉一节并补一条 import、`index.ts` 换回来源、五处注释（本节节头、`types.ts` 三处、`index.ts` 一处）与四处文档（`AGENTS.md` 布局行、`architecture.md` 的目录布局、`packages/web/vite.config.ts` 的替身表注释、这里）改回按文件名指路。没有 wire、盘上格式、公开面或行为要跟着改。
2. **没有上下文会让人困惑？** 不够格。读代码的人会问「快照的构造为什么住编排层」，答案在实况里：它只有两个读者，而两个读者都在这个文件里——活半 `projectionOf`（发布与 `snapshot` 都从这里回答）与冷半 `readSessionSnapshot`；节头把这件事写明了。0039 / 0040 之所以各开一条，是因为它们**部分取代**了明文把「一个文件」写成决定的旧 ADR（0038 的「根上多一个文件」是记过的代价、0019 的「一处纯函数」是决定的一部分），不写就会显得两篇 ADR 互相矛盾。这里没有那样一条旧 ADR：[0006](adr/0006-services-drop-instance-state.md) 与 [0033](adr/0033-per-package-types.md) 提到 `snapshot.ts` 只是当时的住址，不是一条决定。
3. **是一次真实取舍的结果？** 不够格。取舍是真的（见下），但它没留下需要未来读者绕开的坑：四个函数仍是纯函数、不读文件、不持有任何东西，被放弃的选项（继续单占一个文件）也没有「下次别再试」的理由。

代价如实记在这里，不另开一节：

- **`agent.ts` 变长**：3414 → 3525 行，它已经是本仓库最长的文件。缓解的是位置与章节头，和 0040 的处置同一套。
- **出包门面的路变宽了一点点**：`addUsage` / `EMPTY_USAGE` 仍由 `index.ts` 转出，窗口客户端仍在 `turn_end` 上按同一个加法折 usage（与服务端总额对得上，正因为是同一个函数）；但客户端模块图里提供这两个名字的模块从「98 行的叶子」变成了编排层本身。这不吃亏：barrel 本来就静态 import `agent.ts`（`createSessionAgent` / `openAgent` 一族），vite 的 `node:*` 替身表也早已覆盖 `node:path`——`npm run build:web` 907 个模块、122.72 kB，与并入前同一量级。
- **验证**：`npm run check` 四棒绿（两处 tsc、tokens、layering）；smoke-projection / smoke-sessions / smoke-branch / smoke-session-view / smoke-sidebar 全绿，脚本一行未改；`npm run build:web` 通过。`smoke-sessions` 首跑报过一条失败、复跑即绿（同一条断言两次结果不同，与本次改动无因果关系，留下当观察项）。

