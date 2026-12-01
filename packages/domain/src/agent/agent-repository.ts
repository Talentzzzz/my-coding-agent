// 端口声明的归一文件（ADR-0034 起），ADR-0036 起只有一个接口：domain 对存储只认自己声明的端口
// （ADR-0030）——infra 实现、组合根注入，domain 造不出 infra，端口全必填。六份端口声明曾按消费方
// 各住子包一份 xxx-repository.ts，ADR-0034 把它们归一成 agent 根的这一份文件（与根 types.ts 同一条
// 纪律，子包不再自带仓储），ADR-0036 再把六份并成一个接口 AgentRepository：会话文件对、home JSON
// 文件族（sessions.json / models.json / tools.json 及迁移源，三簇同形、一对 read/write）、tool-results
// 归档（只写）、项目指示收集与技能收集（ADR-0042）住在同一个接口上——注入面只有一只对象，消费方
// 各取自己用到的那几行。infra 只有一个实现文件（agent-repository.ts），其中一个
// `AgentFileStore` 类直接实现这一个接口。端口面 = 触盘动词，袋子上的树操作不进端口。
// 全部形状都住根 types.ts（2026-11-24 起 agent 包的限界上下文只有那一份：子包的 types.ts 已并入）
// ——端口说的是会话的语言，从它取用；`SessionLedgerView` 与 session 行/分支族现在同住那里。
import type {
	BranchGraph,
	Message,
	ProjectInstructionFile,
	SessionAppendResult,
	SessionHistory,
	SessionLedgerView,
	SessionRecord,
	Skill,
	Usage,
} from "./types.ts";

/**
 * 「这个 id 不指名任何 session」这一失败，以类型而不是句子的形式——错误语义（契约 #2）的那半
 * 词汇：infra 抛出，传输层认领。
 *
 * 它存在的意义是让传输层不必先*问*再行动。要先检查存在性的调用方，是可能把答案搞错两次的调用方
 * ——问的时候错一次，问题和命令之间答案变化时再错一次——而且这个检查必须在每个端点的同一处拼写。
 * 在这里由命令本身拒绝，传输层把一个类型映射到一个状态码，这就是每条 unknown-id 路径的形状：读取、
 * 删除、hold、prompt 都一样。
 *
 * 消息保持稳定，因为它同时也是客户端展示的 404 body：`Unknown session: <id>`。
 */
export class UnknownSessionError extends Error {
	/** 没指名任何东西的 id，给需要区分多个 id 的调用方。 */
	readonly sessionId: string;

	constructor(sessionId: string) {
		super(`Unknown session: ${sessionId}`);
		this.name = "UnknownSessionError";
		this.sessionId = sessionId;
	}
}

/**
 * 「这个落点不是一个可用的目录」——出生路径的拒绝词汇，与 {@link UnknownSessionError} 同一性质：
 * 类型归 domain（消费方词汇），传输层把它映射成一个状态码（400），而不是先问再行动。
 *
 * 判定归编排层（`Agent.createAndPrompt`）：程序从不替用户创建目录——缺席的路径（哪怕本机已有
 * 会话把它当工作目录，ADR-0068）与挡在路上的非目录都以这里拒绝；用户把文件夹放回来即可。
 */
export class InvalidDirectoryError extends Error {
	readonly path: string;
	readonly reason: "missing" | "not-a-directory";

	constructor(path: string, reason: "missing" | "not-a-directory") {
		super(reason === "missing" ? `No such directory: ${path}` : `Not a directory: ${path}`);
		this.name = "InvalidDirectoryError";
		this.path = path;
		this.reason = reason;
	}
}

// ── 会话文件对的那一半（分层重构 spec §4.1；ADR-0035 起改说会话的语言）──唯一消费者是编排层自己的
// 会话服务（SessionManager）。同步/异步划分保今天：袋式写路径同步（引擎轮次中同步追加），发现半
// 与 remove 异步。
//
// **缝的形状（ADR-0035）**：六种 entry 行、树与投影是 infra 的私有实现——domain 在边界上只见
// 「会话视图 + 记录动词」。读一面 `load` 收会话视图（配置之外的 messages + 对齐的 id/戳 + leaf +
// usage 事实），写一面是记录动词（`appendMessage` / `recordXxx` / `moveLeaf` / `forkLedger`），除
// 追加快据外一律返回重投影后的视图——domain 用它整体替换袋的对齐数组，不存在两份投影逻辑互为
// 镜像。施加半（截短/清空/切口/摘要标签）只有一个家（infra）；决策半（哪些该收缩）留守 domain。
//
// **hold 契约三条**（ADR-0023 的簿记住 infra 后，进闸出闸变成端口方法的原子性承诺；domain 连闸的
// 存在都不知道，只见拒绝与错误种类）：
//
// 1. **原子性**：每个触碰文件对的方法对该文件对原子；闸、closing、复活守卫是实现内部细节；跨方法
//    无事务（与文件系统时代的语义一致）。
// 2. **错误语义**：{@link UnknownSessionError} 类型声明归 domain（消费方词汇），infra 抛出。撞闸、
//    复活守卫失败、load 打不开、remove 未知 id——全部读作「没有这个会话」。
// 3. **load 的副作用**：load 是一次可能删除文件的读取——打不开的配对先 prune 再抛；编排层接受这个
//    事实但不依赖其细节。
//
// 文件对布局契约：store 是**扁平**目录，id 就是地址——`<storeDir>/<id>.jsonl` 装*说过什么*，
// `<storeDir>/<id>.json` 装*是什么*（诞生的提交标记，最后写）。诞生命名（`createSession` /
// `forkFrom` 的目标半）由此在 session 子包内以 `join(storeDir, `${id}.jsonl`)` 拼出，infra 的
// `sessionPath` 实现同一规则——两侧同源，改布局先改这份契约。
// 会话行的盘上形状（`SessionRecord`）自 2026-11-22 类型归拢起住根 types.ts；行词汇（六种 kind）自
// ADR-0035 起是 infra 的私有实现，domain 一概不认识。

/**
 * domain 对存储的唯一端口。一个端口读写不分（读的一半也是写的同伴——配对、提交标记、prune 都属于
 * 同一份格式知识）；会话文件对、home JSON 文件族、tool-results 归档、项目指示收集与技能收集住在
 * 同一个接口上，注入面只有一只对象。实现见 `@my-agent/infra` 的 `agent-repository.ts`：一个
 * `AgentFileStore` 类直接实现这一个接口；hold 闸住它的内部。
 */
export interface AgentRepository {
	// ── 会话文件对（ADR-0008 的两个文件就是会话本身）──
	/**
	 * 存放会话文件对的扁平目录，绝对路径。
	 *
	 * 布局契约的声明半：诞生命名与 fork 的写目标由此拼出（`join(storeDir, `${id}.jsonl`)`），实现
	 * 侧以同一规则定位既有会话（`locate`）。目录按需创建——第一次诞生写入时由实现负责，构造时不建。
	 */
	readonly storeDir: string;

	/** 一个 session id 指名的那条 `.jsonl` 流路径——一次存在性检查，不是一次搜索；没有配对的名字回答 `undefined`。 */
	locate(id: string): string | undefined;

	/** 这个会话的删除是否正跨着闸（ADR-0023 的 `closing` 在场那一拍）：读作「没有这个会话」。 */
	isDeleting(id: string): boolean;

	/**
	 * 把一个会话的两个文件重放成会话视图：配对检查、版本拒绝、打不开的配对先 prune（契约 #2/#3）。
	 *
	 * 路径可指两半中的任何一个——手里拿着 `.json` 的调用方传它，流在同一 stem 上找到。返回快照
	 * （袋的设置半）与视图（袋的消息半）——两者由同一次读取裁决，`fill` 的原样继任。
	 *
	 * `at` 把叶子放在一个指定位置上读（不写盘）：`id` 是目标行，null 即「第一条之前」（空视图）；
	 * `descend` 让实现从该行走到它子树最新的 tip。这是 `getBranchTip` 的问法——目标未知以
	 * `Entry <id> not found` 拒绝（在 prune 的 `UnknownSessionError` 包裹之外抛出，两种失败可区分）。
	 */
	load(
		absPath: string,
		at?: { id: string | null; descend?: boolean },
	): { record: SessionRecord; view: SessionLedgerView };

	/** `.json` 快照读半（不 prune、不进闸——读不拿锁）：身份与当前选择。打不开以普通错误拒绝，调用方决定怎么读它。 */
	readSnapshot(absPath: string): SessionRecord;

	/** 整体重写 `.json` 快照（同目录 temp + rename——读者要么看到旧要么看到新，绝不看到撕裂的）。 */
	writeSnapshot(absJsonl: string, sessionRecord: SessionRecord): void;

	/** 删除一个 id 指名的会话：闸罩全程，先删提交标记、后删流；未知 id 以 {@link UnknownSessionError} 拒绝。 */
	remove(id: string): Promise<void>;

	/**
	 * store 的发现冷半：readdir + 按 stem 配对 + 清除打不开的一切（未配对半边、版本不对、空流）。
	 * 缺失或读不了的目录回答空表。
	 */
	getSessionPairList(): Promise<{ absJsonl: string; record: SessionRecord }[]>;

	/**
	 * 追加一条消息行，并让配对在它该诞生的地方诞生（**唯一诞生者**）。
	 *
	 * `request.birth` 是调用方袋上的事实（`fileCreated` 的反面）：只有它为 true 且配对缺席时才
	 * 建对——先写行后写快照（提交标记最后写）——半途夭折的诞生留下未配对的半边，由 store 扫描
	 * 清除。`request.record` 只在诞生那一拍被写上快照，所以诞生之前做出的选择得以存活。配对缺席而
	 * 调用方记得自己已诞生过（一次删除完成后的陈旧袋），是复活守卫的相遇点：以
	 * {@link UnknownSessionError} 拒绝，读作「没有这个会话」——没有这道复核，一次追加会把文件对
	 * 造回来，被删的会话无声诈尸成半个会话。其余情况单行追加；叶子就是当前 recorded 的位置——
	 * 追加在它之下、推进到新行。
	 *
	 * **写侧**：行 JSON 的 `timestamp` 原样采用**消息体自己的** `timestamp`
	 * （`new Date(message.timestamp).toISOString()`），实现不再生成自己的时刻，盘上一行只有一个时间。
	 * 前提是消息自带一个**有限**的 `timestamp`——非有限值（`NaN` / `Infinity`）会让 `toISOString()`
	 * 抛 `RangeError`，写盘以它拒绝。行的其余形状（`id` / `parentId` / 消息体）一个字节不变。
	 *
	 * **读侧**（`load` / `projectView`）：消息行原样交出消息体，时间就是消息自己的 `timestamp`；压缩
	 * 摘要与懒加载指示这两类状态行没有消息体可依，取**那一行**自己的 `timestamp`。这是全仓唯一保留
	 * 「读行时间」的地方。`usage` / 截短 / 清空 / leaf 这些记录动词从不投影成消息，它们的行时间只
	 * 属于行自己，读侧不需要它。
	 *
	 * 行 id 默认取 `request.id`（domain 的候选）；与文件里任何一行撞车时 infra 重发自己的——
	 * **收据 id 为准**，调用方的袋以收据更新。`branched` 在追加前按当前叶子已有的孩子数（含 leaf
	 * 记录）裁决。
	 */
	appendMessage(
		absJsonl: string,
		message: Message,
		request: { id: string; record: SessionRecord; birth: boolean },
	): SessionAppendResult;

	/**
	 * 记录一个压缩检查点：`firstKeptId` 之前的一切被 `summary` 替换。`firstKeptId` 为 null 表示不
	 * 保留任何更早的条目，检查点自指。返回重投影后的视图——切口已在其中，袋整体替换。
	 */
	recordCompaction(
		absJsonl: string,
		record: { summary: string; firstKeptId: string | null; tokensBefore: number; usage?: Usage },
	): SessionLedgerView;

	/** 记录 tool call 参数被截短：指名的行保住文件里的位置，在视图里失去参数的重正文。返回重投影后的视图。 */
	recordTrimmedArgs(absJsonl: string, record: { ids: readonly string[]; tokensBefore: number }): SessionLedgerView;

	/** 记录 tool result 被清空：指名的行保住文件里的位置，在视图里失去正文。返回重投影后的视图。 */
	recordClearedResults(absJsonl: string, record: { ids: readonly string[]; tokensBefore: number }): SessionLedgerView;

	/** 记录不拥有消息行的模型开销，归因于 `operation`。零 usage 的记录由调用方自行跳过。返回重投影后的视图。 */
	recordUsage(absJsonl: string, record: { operation: string; model: string; usage: Usage }): SessionLedgerView;

	/**
	 * 把叶子移到 `id`（null 即「第一条之前」），位置真的改变时写一条 leaf 记录——记录以它所离开的
	 * 叶子为孩子，不推进叶子；树位置说的是追加发生在哪，叶子说的是对话去了哪。`descend` 让实现从
	 * `id` 走到它子树最新的 tip（回退的手势一半：落到一条工作线的尽头）。已在位置不写。
	 *
	 * 目标未知以 `Entry <id> not found` 拒绝；返回重投影后的视图（`leafId` 是移动后的位置）。
	 */
	moveLeaf(absJsonl: string, id: string | null, descend?: boolean): SessionLedgerView;

	/**
	 * 历史分页的一页：`before` 行的祖先链上、**严格在它之前**的消息行，按链序旧→新取最靠近
	 * `before` 的 `limit` 条（{@link SessionHistory}）。
	 *
	 * 这是**原始链**读法，与 `load` 的投影视图不同：压缩切口、清空的 tool result、截短的参数都不
	 * 施加——每条消息按文件里写下的原样交付，切口之前的历史也照常到达。翻页的游标就是
	 * `before`（上一页最早一条的行 id），它自己落在哪条链上，页就沿哪条链走——分支由游标携带，
	 * 不需要单独指名。`hasMore` 说明朝链根方向还有没有更多消息。
	 *
	 * `before` 未指名任何行以 `Entry <id> not found` 拒绝（与 `moveLeaf` 同一措辞）；消息与 id
	 * 逐位对齐，每一项都是真实行 id——原始历史里没有投影才有的 null 位。
	 */
	loadHistoryPage(
		absJsonl: string,
		options: { before: string; limit: number },
	): SessionHistory;

	/**
	 * 日志的分支图（{@link BranchGraph}）：主 list 是活跃链（`leafId` 定位）上的 user 消息，
	 * `branches` 是离开它的每条路，挂载点指名主链或另一条分支上的节点。遍及**每一条**行而不只是
	 * 活跃链的——树是对话的属性，不是叶子当前位置的属性：挪动 leaf 不改变图的形状，只改变哪条路
	 * 平铺成主 list。一个孩子只有当消息经它可达时才算延续；assistant 与状态行被折叠进边里。
	 */
	branchGraph(absJsonl: string): BranchGraph;

	/**
	 * 把源的分支（`atId` 结尾的链，null 即整份日志）复制成一个写在 `target` 的新会话：被复制的行
	 * 保留源写入的 id 与 parent 链接，快照用调用方拼好的 `state`。源半是哑读（不走 prune 编排——
	 * 今天 fork 不 prune）；空源与未知 id 的两条报错文案由实现拼出（它自己读源的快照）。两文件在
	 * 返回前同步写完、快照最后写。
	 */
	forkLedger(source: string, target: string, atId: string | null, sessionRecord: SessionRecord): void;

	/**
	 * 账本流（`.jsonl`）自己的文件修改时间，毫秒——侧栏冷行的活动时间就取它（与资源管理器同一
	 * 问法，不读内容）。文件此刻不存在时以原错误拒绝，调用方决定怎么读它。
	 */
	mtimeOf(absJsonl: string): number;

	// ── home JSON 文件族（分层重构 spec §4.2）──三个设置簇同形：会话簇（`sessions.json`，两条队列
	// 的全局默认模式）、模型簇（`models.json` 的行 + 默认模型 + retry，ADR-0028 修正）与工具簇
	// （`tools.json`，全局默认工具集、模式表、审批与 bash 超时）的读与写是同一份字节级机械，一对
	// read/write 服务全部。`file` 是**文件名**——什么时候迁移、捡哪些键、补不补默认，编排原样留在
	// 持有者里；实现只管 join home + temp+rename 落盘，不懂哪份是 legacy。
	/**
	 * 一份 home JSON 文件的对象内容，按它写下的原样——未知键也在。
	 *
	 * `undefined` = 文件不存在（正常的首次运行）；空文件是一个空层（`{}`）；读不出的 JSON 以普通
	 * 错误拒绝，从不被覆盖——本构建无法解析的设置文件不得以「未配置设置」的形态抵达调用方。其余
	 * 读错误（权限、挡在路上的目录）同样拒绝。
	 */
	read(file: string): Record<string, unknown> | undefined;

	/** 原子落盘：目录不存在时创建，同目录 temp + rename——读者要么看到旧文件要么看到新文件。 */
	write(file: string, layer: Record<string, unknown>): void;

	// ── tool-results 归档（分层重构 spec §4.3）──过大的 tool result 整体离开 context、落到工作目录
	// 之下的 `.my-agent/tool-results/`。**只写**——今天没有任何代码读归档（模型用 read 工具），读
	// 不进端口；**清理不发明**（今天不存在这套逻辑，零行为变化约束下不做）。实例由编排层持有
	// （构造注入），经参数表递给 `ContextManager`（`spillIfOversized` 的写半）。
	/**
	 * 整体写一个归档文件：不存在才写 + mkdir；写入失败（含目录建不出）返回 false，调用方回落到
	 * 硬截断，而不是展示一条指名了不存在文件的通知。
	 */
	writeIfAbsent(absPath: string, text: string): boolean;

	// ── 项目指示收集（ADR-0031 端口化、ADR-0032 随 prompt 子包并入、ADR-0038 归 instructions 子包）
	// ── 请求装配对磁盘只认这个动词：每次运行开始之前经它收一次项目指示文件，折成请求开头那条 user
	// ── 消息（ADR-0096）。
	/**
	 * 收集作用于一个工作目录的项目指示文件。
	 *
	 * 认哪些名字由 domain 的 `PROJECT_INSTRUCTION_FILES` 决定（AGENTS.md / CLAUDE.md / GEMINI.md /
	 * .cursorrules / .github/copilot-instructions.md，ADR-0038）——实现按那份清单找，不自己发明名字。
	 * **只读 `cwd` 这一层，不向祖先爬**：这是刻意的收窄（2026-11-30），规则来源可预测，请求开头那条
	 * 检查点的位置也因此恒定；子目录 / 路径限定规则不在范围内。返回顺序是清单的先后。单个文件过大或
	 * 读不出来时静默跳过；内容已 trim，空文件不进结果。技能不受影响：`collectSkills` 仍按祖先收集。
	 */
	collect(cwd: string): Promise<ProjectInstructionFile[]>;

	/**
	 * 收集 `cwd` **之下**、`absDirectory` 自己及以上每一层命中的项目指示文件（懒加载的存储半，
	 * ADR-0101）。
	 *
	 * 与 {@link collect} 是同一条清单、同一个单文件上限，方向相反：从 `absDirectory` 沿父目录往上
	 * 走到 `cwd` 为止（**不含** `cwd`——那一层属于启动集，两条通路在路径上不重叠），返回顺序由浅到
	 * 深，最后一份最具体。`cwd` 之外、正好是 `cwd`、或不是一个目录时回答空表：绝对路径指向别的仓库
	 * 不该把那里的规矩带进来。
	 *
	 * 为什么归端口：判定「严格在 `cwd` 之下」要路径算术与逐目录 stat，都是存储事实（ADR-0036）；
	 * domain 的 `InstructionsManager` 只做排序、去重、套外框与截断。
	 */
	collectBelow(cwd: string, absDirectory: string): Promise<ProjectInstructionFile[]>;

	/**
	 * 写一行懒加载的项目指示记录（账本的第七种行），返回重投影后的视图。
	 *
	 * `absPath` 是去重键，`text` 是已经带好 `<system-reminder>` 外框的正文——外框由 domain 的
	 * `instructionsBelow` 拼好，实现不认识那个标签，只把 `text` 变成一条没有行 id 的 user 消息。行
	 * 挂在当前叶子之下并推进叶子，与其余状态行同形；投影之后它落在触发它的工具结果之后。
	 */
	recordInstructionLoaded(absJsonl: string, record: { absPath: string; text: string }): SessionLedgerView;

	// ── skill 的收集（ADR-0042）──两级作用域（全局住 home、项目级沿工作目录向上），位置约定与
	// 文件名住 `skill/manager.ts` 的约定常量，实现按那两行拼路径。返回的是**已按名字去重**的表——同名时
	// 近的那一级赢。只有一个动词：正文由模型用 `read` 按清单里的路径取，收集方不带它。
	/**
	 * 收集对一个工作目录生效的技能，每条带全 {@link Skill} 的所有字段。
	 *
	 * 全局技能在 `<agent home>/skills/<name>/SKILL.md`（home 是实现的构造事实，domain 不认识真实
	 * home）；项目级技能在 `cwd` 及其每一层祖先的 `.my-agent/skills/<name>/SKILL.md`。
	 * 顺序是**由近及远、全局最后**，同名只留第一条：近的定义盖过远的。读不出、名字非法或正文为空的
	 * 目录静默跳过——一个坏技能不该连累清单。
	 *
	 * 正文不在返回值里，也没有点名参数：用户 `/名字` 点名只是让模型去 `read` 那份文件，不是让收集方
	 * 把正文装进记录。清单里的路径就是模型递给 `read` 的实参。
	 */
	collectSkills(cwd: string): Promise<Skill[]>;

	// ── 出生落点的目录校验（ADR-0065、ADR-0068）──「这个目录存在吗、是不是目录」的**判定**住
	// 编排层（`createAndPrompt`）；程序从不替用户创建目录（ADR-0068 撤掉了重建半），所以这里只剩
	// 一个触盘原语：fs 是 infra 的，domain 只看见三态。
	/**
	 * 一个绝对路径的现状（不抛错）：存在且是目录 / 缺席 / 是一个非目录的东西。
	 *
	 * 与 `stat` 同一问法，误差折进「缺席」：权限之类读不出的路径同样回答 `missing`，让编排层走
	 * 同一条拒绝判定，而不是把一次 stat 失败变成另一种错误。
	 */
	directoryStatus(absPath: string): Promise<"directory" | "missing" | "not-a-directory">;
}
