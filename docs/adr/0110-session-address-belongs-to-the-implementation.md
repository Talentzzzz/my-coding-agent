# 0110：会话的地址归实现——端口、袋与全部调用方只认 id

日期：2026-12-02 · 状态：已接受，已落地（`npm run check` 四步全 exit 0；十四条 smoke exit 0，
`smoke-projection` 一条为改动前既有失败，见「验证」）

> **2026-12-02 注记**：本篇字段表里的 `Session.leafId` / `graphCache?` 两格已由
> [0112](0112-leaf-is-the-chain-tail.md) 取代——叶子用 `leafIdOf(session)` 现算，分支图在打开态快照
> 上现读现算；地址归实现、端口全收 id、`hasSession(id)` 与两文件布局全部不变。

取代的：

- [0035](0035-ledger-sinks-below-port.md) 决定 2 的「端口改说会话的语言」里把**绝对路径**交给端口的
  那一半：`load(absPath)` / `readEntries(absPath)` / `readSnapshot(absPath)` / `writeSnapshot(absPath,
  …)` / `appendEntry(absPath, …)` / `createSessionPair(absPath, …)` / `mtimeOf(absPath)` 改收 id。
- [0106](0106-session-entries-back-into-domain.md) 端口表里的 `storeDir` 属性与 `locate` 方法（从
  「11 个方法 + `storeDir`」收成 11 个方法，全收 id），以及 `Session` 字段表里的
  `sessionFileAbsPath` / `sessionDirAbsPath` 两格。
- [0014](0014-flat-session-store.md) 里「扁平 store、id 就是地址」作为**domain 也知道的规则**那一半：
  布局本身没变（`<storeDir>/<id>.jsonl` + 同 stem 的 `.json`），变的是谁知道它。
- [0021](0021-lazy-session-identity.md) / [0046](0046-case-layer-retired.md) 的 `Agent.fileAbsPathOf(id)`
  与 `SessionManager.getSessionFilePathById(id)`：存在性检查只剩一个动词 `hasSession(id): boolean`。

注记（2026-12-02）：决定 2 的 `Session` 字段表里，`persist` / `fileCreated` / `settings` 三格由
[0111](0111-birth-belongs-to-the-port.md) 取代——字段平铺成快照的五个值，出生与文件创建归端口；
「地址只在实现里」与其余字段不变。

没有被取代的（读者不要顺手一起重开）：

- [0008](0008-session-two-file-format.md) 的两文件格式、`CURRENT_SESSION_VERSION = 6`、提交标记
  「诞生时最后写、删除时最先删」。
- [0023](0023-holds-into-session-manager-veto-delete.md) 的 hold 三条契约（每个方法对该文件对原子、
  `UnknownSessionError` 的错误语义、`load` 的 prune 副作用），以及闸簿记住 infra。
- [0106](0106-session-entries-back-into-domain.md) 的行词汇、「袋 = 叶子链 + `leafId` + `usage`」、
  `readEntries` 的哑读语义。
- [0065](0065-session-birth-needs-a-directory.md) / [0068](0068-no-directory-recreation.md) 的出生落点
  判定：`cwd` 是工作目录，不是存储位置，也不是围栏。
- [0013](0013-table-holds-live-half-only.md) 的「进程里没有会话副本」与 [0109](0109-creation-time-belongs-to-the-file.md)
  的「创建时刻是文件的事实」。

## 背景

两文件格式立起来的时候，袋上带着两格路径：`sessionFileAbsPath`（`.jsonl` 的绝对路径）与
`sessionDirAbsPath`（它所在的 store 目录）。端口的会话半边跟着收路径——`load(absPath)`、
`readEntries(absPath)`、`createSessionPair(absPath, …)`——并把 store 目录本身作为 `storeDir` 属性
交出去。domain 的每一处构造（`fillSession`、`newSession`、`forkFrom`）都要把这两格填对，`forkFrom`
还要自己拼新文件的名字（`newSessionPairPath(storeDir, newId)`），测试从袋上读路径去看盘上的行。

代价是三重的，而且都在一处显形：

1. **换一种存储要改 domain。** 数据库、对象存储、换一套命名规则——端口签名、袋的两格字段、三处构造
   点、全部读路径的调用方都要跟着动。而这几样本来只有一个所有者：存储实现。
2. **一条没有读者的搬运链。** 两格字段在 domain 里没有任何决定读它们（没有排序、没有投影、没有
   投影规则看路径），它们只被原样填进下一个构造、再原样递回端口。这与 0109 删掉创建时刻时记下的
   形状是同一个：每条重写都要端一遍、少搬一次就出错。
3. **路径让「配对」有了两个说法。** 同一个会话可以经 `<id>.jsonl` 到达，也可以经袋上的绝对路径
   到达；两者在大小写、`~`、相对路径上可以不一致，而端口必须按路径再解析一次才能给出同一个文件键。

一次中间尝试先把两格字段删掉、留一个 `sessionFilePath(session)` 在 domain 里现算
`join(storeDir, id)`——被明确否掉：**现算路径也是 domain 在关心位置**，只是把字段换成了函数。
于是方向定成：端口与袋都只认 id，地址是实现的私有知识。

## 决定

1. **端口会话半边只收 id。** `hasSession(id)` / `isDeleting(id)` / `load(id)` / `readEntries(id)` /
   `readSnapshot(id)` / `writeSnapshot(id, record)` / `remove(id)` / `getSessionPairList(): { id, record }[]` /
   `appendEntry(id, entry, { record, birth })` / `createSessionPair(id, entries, record)` / `mtimeOf(id)`。
   `storeDir` 与 `locate` 从端口删除。
2. **`Session` 不再有路径。** 字段表只剩 `sessionId` / `persist` / `fileCreated` / `settings` /
   `entries` / `leafId` / `usage` / `graphCache?`；袋的身份就是那一格 id。
3. **布局归实现，并且只有一处。** infra 的 `sessionPath(id, storeDir)` 与 `sessionRecordPath(path)`
   仍是 id → 路径规则的唯一住处；`locate(id)` 留在 `AgentFileStore` 上（供 smoke 直接问路径），
   **不在端口声明里**；端口的存在性检查是新增的 `hasSession(id)`：快照在场才是「配对存在」。
4. **domain 的动词形状跟着收窄。** `fillSession(id, repo)`；`newSession(session): void`；
   `SessionManager.forkFrom(sourceId, entryId): string`（返回新 id，不再返回路径）；`open(id)` 直接
   `fillSession(id, repo)`（未知 id 由端口的 `load` 以 `UnknownSessionError` 拒绝）；
   `SessionManager.hasSession(id)` 与 `Agent.hasSession(id)` 取代 `getSessionFilePathById` /
   `fileAbsPathOf`；`getSessionRowById` 先 `hasSession(id)` 再 `readSnapshot(id)`；
   `buildSessionRow(repo, id, record)` 用 `mtimeOf(id)`。
5. **测试要路径时从 infra 取。** `sessionPath(id, storeDir)` / `sessionRecordPath(path)` 是导出函数，
   smoke 直接 import；写进 store 之外的 fixture 必须搬进 store——`load` 现在只按 id 找，写在别处的
   配对是找不到的（这些 fixture 本来就该在 store 里：它们模仿的是一次手写的诞生）。

## 后果

- **换存储只换实现。** 数据库、对象存储、另一套命名规则：只改 `AgentFileStore`，端口、门面、控制器
  与全部调用方一字不动；`forkFrom` 也不再需要知道「源住在哪」才能把新文件放过去。
- **一条搬运链消失。** `fillSession` / `newSession` / `forkFrom` 各少两行；`stateOf` 不用再绕开路径
  字段；测试里「路径从哪来」这个问题只剩一个答案（infra 的规则函数）。
- **代价一：袋不知道自己属于哪个 store。** 把一只袋交给另一只 store 的 `SessionManager`，写入会落到
  那只 store（或按 id 找不到）。此前袋上的目录让「用哪个实现」跟着袋走；现在这是调用方的责任，而
  生产里本来就只有一个 store，所以行为不变。smoke 里对应的写法是：由创建该袋的那个 service 追加。
- **代价二：`createSessionPair` 的落点由实现决定。** 此前 `forkFrom` 从端口的 `storeDir` 取目录、
  自己拼新文件名（`newSessionPairPath`）；现在这两件事都归实现。要「fork 到另一个 store」得换实现，
  不是加参数。
- **代价三：`forkFrom` 的源先要存在。** 源从「一对文件」变成一个 id，所以 `Agent.forkFrom` 先
  `hasSession(sourceId)` 再调，未知 id 仍是 404 家族的拒绝；端口内部 `readSnapshot(id)` /
  `readEntries(id)` 的失败语义与按路径时相同。
- **零线上变化。** 窗口与 REST 从来没有拿到过会话文件路径（`Agent.fileAbsPathOf` 只在 controller
  的删除预检与 smoke 里用），所以帧、快照、行都没有改形；改的只是内部谁算地址。

## 不可逆性与代价

- **回退要同时改六处**：端口 11 个方法的签名与 `Session` 的两格字段、`fillSession` / `newSession` /
  `forkFrom`、`SessionManager.hasSession` 与 `Agent.hasSession`、trigger 删除预检、全部 smoke
  取路径的方式、两份现行文档。盘上格式与版本没动，所以回退**不需要迁移数据**——但「地址归谁」这个
  取舍要重新想一遍，这正是本篇记下来的东西。
- **失去一种便利**：domain 里再没有一处能算出「这个会话的文件在哪」。要路径的测试必须 import infra；
  这些测试本来就同时 import 两层（fake 端口、假 transport），所以没有新的越界，但分层守卫多了一条要
  盯的边：domain 的 `src` 不能出现 `sessionPath`，`storeDir` 只是实现构造里的一格。
- **未来若要加第二种存储布局**：在实现里改 `sessionPath` / `sessionRecordPath` 两行即可，端口与袋
  不需要再看见路径；若哪天某个消费者真的需要路径（例如导出、归档），它应该向实现要一个动词，而不是
  让袋重新长出一格字段——0109 的「未来若要显示它」是同一句忠告。

## 验证

`npm run check` 四步全 exit 0（两次 `tsc` + token 审计 + 分层守卫 `ok`）。十四条 smoke exit 0：
`smoke-ledger-view` / `smoke-sessions` / `smoke-session` / `smoke-tools` / `smoke-instructions-nested` /
`smoke-replay` / `smoke-session-view` / `smoke-branch` / `smoke-settings` / `smoke-session-settings` /
`smoke-prompt-content` / `smoke-approval` / `smoke-resume` / `smoke-sidebar`。
`smoke-projection` 1 条失败（「a new root is named from the message it started with」）是改动前的既有红，
见 0106 的同一条记录。

落地时顺带改掉的断言形状：`smoke-tools` 的「finds the file by id」改成「finds the session by id」
（`hasSession`）；`smoke-sessions` 的「two opens answer the same file」改成「the same session」；
`smoke-ledger-view` 的 fork 断言改读 `forkFrom` 返回的 id 与 `readSnapshot(id)`；两处写在 store 之外的
手写 fixture（`smoke-session` 的 `fixture-no-leaf`、`smoke-ledger-view` 的 `empty-source`）搬进 store，
因为按 id 打开只在 store 里找。
