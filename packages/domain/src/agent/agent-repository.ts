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
	ProjectInstructionFile,
	SessionEntry,
	SessionEntryReceipt,
	SessionRecord,
	SessionRecordPatch,
	Skill,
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

// ── 会话文件对的那一半（分层重构 spec §4.1；ADR-0106 起端口只搬行）──唯一消费者是编排层自己的
// 会话服务（SessionManager）。同步/异步划分保今天：袋式写路径同步（引擎轮次中同步追加），发现半
// 与 remove 异步。
//
// **缝的形状（ADR-0106，反转了 ADR-0035 的两半）**：行词汇（{@link SessionEntry} 族）、树与施加半
// （投影/分支/截短/清空/切口）都是 domain 的词汇，住同包的 session/。端口在边界上只见「JSONL 的行
// 流 + 文件对机械」：读两面（`load` 交回全部行、`readEntries` 哑读全部行）、写两面（`appendEntry` /
// `createSessionPair` 各搬行），返回的收据只说行 id 与这一行是否落在已有孩子的父行下。投影、分支图、
// 历史分页、叶子移动都不在端口上——它们是行的纯函数；袋只持叶子的那条链（ADR-0106），所以树与历史
// 读 `readEntries`，不读袋。
//
// **出生是端口的事（ADR-0111）。** 域不再持「是否落盘」「文件是否已存在」的字段，也不再在每次追加上
// 声明诞生意图：`beginSession` 登记一个新 id，文件在端口认定该诞生的时候创建。域只交 id、行与当前
// 快照，其余是实现的自由。
//
// **会话的地址只在实现里（ADR-0110）。** domain 只知道 id：它不拼路径、不持目录、不知道文件叫什么、
// 放在哪个目录。文件对的命名与布局是实现的私有知识（infra 的扁平 store：`<storeDir>/<id>.jsonl` 装
// *说过什么*，同 stem 的 `<id>.json` 装*是什么*），换一种存储（数据库、对象存储、不同的命名规则）只
// 换实现，端口与全部调用方一字不动。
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
// 会话行的盘上形状（`SessionRecord`）自 2026-11-22 类型归拢起住根 types.ts；账本的行词汇自
// ADR-0106 起也住那里（ADR-0035 曾把它下沉 infra）。

/**
 * domain 对存储的唯一端口。一个端口读写不分（读的一半也是写的同伴——配对、提交标记、prune 都属于
 * 同一份格式知识）；会话文件对、home JSON 文件族、tool-results 归档、项目指示收集与技能收集住在
 * 同一个接口上，注入面只有一只对象。实现见 `@my-agent/infra` 的 `agent-repository.ts`：一个
 * `AgentFileStore` 类直接实现这一个接口；hold 闸住它的内部。
 */
export interface AgentRepository {
	// ── 会话文件对（ADR-0008 的两个文件就是会话本身）──每个方法只收 id：文件在哪、叫什么、怎么配对
	// 是实现的布局知识（ADR-0110），domain 不传路径也不问路径。
	/** 这个 id 是否指名一个盘上的会话——一次存在性检查，不是一次搜索。 */
	hasSession(id: string): boolean;

	/** 这个会话的删除是否正跨着闸（ADR-0023 的 `closing` 在场那一拍）：读作「没有这个会话」。 */
	isDeleting(id: string): boolean;

	/**
	 * 把一个会话的两个文件重放成它的行流：配对检查、版本拒绝、打不开的配对先 prune（契约 #2/#3）。
	 *
	 * 返回快照（袋的设置半）与**全部行**（文件序、原样）——两者由同一次读取裁决。行之后怎么投影、
	 * 叶子在哪里、usage 怎么折，都是 domain 的事（ADR-0106：端口不认识行的语义）。
	 */
	load(id: string): { record: SessionRecord; entries: SessionEntry[] };

	/**
	 * 哑读一个会话账本的全部行：不 prune、不配对裁决、不投影（ADR-0106）。
	 *
	 * fork 的源半用它——今天 fork 不 prune，复用它会是行为变化；它只回答「这个会话有哪些行」，
	 * 缺席或空文件回答空数组而不是抛错，由调用方决定空源意味着什么。
	 */
	readEntries(id: string): SessionEntry[];

	/** `.json` 快照读半（不 prune、不进闸——读不拿锁）：身份与当前选择。打不开以普通错误拒绝，调用方决定怎么读它。 */
	readSnapshot(id: string): SessionRecord;

	/**
	 * 登记一个新会话：id 从此属于本次调用，文件由实现按自己的时机创建（ADR-0111）。
	 *
	 * 这是域**唯一**一句关于出生的话——它刚造出这个 id，所以不必问任何文件是否存在。实现拿它当
	 * 「这个 id 是新的」的凭据：随后到达的写入可以创建文件，而一个从未 begin 过、盘上又没有配对的
	 * id 的写入读作「没有这个会话」（复活守卫）。快照是登记那一刻的值，未诞生前的选择变更由随后的
	 * `patchSnapshot` 覆盖它。
	 */
	beginSession(id: string, sessionRecord: SessionRecord): void;

	/**
	 * 给 `.json` 快照打一个补丁：实现读旧 record、把补丁的键合进去、原子写回（ADR-0113）。
	 *
	 * 这是域唯一的快照写动词。它的意义是**只陈述变动的键**：改名不必重述模型与档位，换模型不必重述
	 * 模式指针，未知键（更年轻构建写下的）原样留在盘上。合出来的值与旧值相同时不写文件。`mode: null`
	 * 是唯一删除写法——回到内置「默认」。对一个已登记、还没诞生的 session，合并结果更新登记值、
	 * 文件不动（诞生写入带上它）；对未登记且盘上也没有配对的 id，以 {@link UnknownSessionError} 拒绝。
	 *
	 * 返回合并后的整份 record，调用方不必再读一次。
	 */
	patchSnapshot(id: string, patch: SessionRecordPatch): SessionRecord;

	/** 删除一个 id 指名的会话：闸罩全程，先删提交标记、后删流；未知 id 以 {@link UnknownSessionError} 拒绝。 */
	remove(id: string): Promise<void>;

	/**
	 * store 的发现冷半：扫描 + 配对 + 清除打不开的一切（未配对半边、版本不对、空流）。
	 * 缺失或读不了的目录回答空表。行只带 id 与快照——路径是实现的内部形状。
	 */
	getSessionPairList(): Promise<{ id: string; record: SessionRecord }[]>;

	/**
	 * 追加一行账本；配对在它该诞生的地方诞生（**唯一诞生者**，ADR-0111）。
	 *
	 * 实现按自己的知识决定这一拍的形状，调用方只说「把这一行记在 `id` 名下」：
	 *
	 * - 配对已在：单行追加。`parentId` 由实现按文件的 recorded 叶子补上，调用方交来的那一份只是候选。
	 * - 配对缺席、但 id 经 `beginSession` 登记过：这一行若是 user / assistant / system 的**消息行**，
	 *   就是诞生的一拍——建对（先写行后写快照，提交标记最后写；半途夭折的半边由 store 扫描清除），
	 *   快照取**登记值**（出生值由 `beginSession` 回答，此后的选择经 `patchSnapshot` 留下）。别的种类
	 *   不建对，文件不动，收据照常回答（调用方的袋照常推进）。
	 * - 配对缺席、也没有登记：复活守卫的相遇点——以 {@link UnknownSessionError} 拒绝，读作「没有这个
	 *   会话」。没有这道复核，一次陈旧追加会把文件对造回来，被删的会话无声诈尸成半个会话。一次删除
	 *   完成后的陈旧袋走的正是这一条。
	 *
	 * 行 id 默认取 `entry.id`（domain 的候选）；与文件里任何一行撞车时 infra 重发自己的——
	 * **收据 id 为准**，调用方的袋以收据更新。`branched` 也在收据上（ADR-0106）：判据是「父行在文件里
	 * 已有孩子（含 leaf 行）」，而这一问只有在闸内重读文件时才成立——袋只持叶子的那条链，看不出叶子
	 * 在文件里已有孩子。没有文件可读的那一拍（诞生）答 `false`。
	 */
	appendEntry(id: string, entry: SessionEntry): SessionEntryReceipt;

	/**
	 * 把给定的一批行写成一对新文件（`wx`、快照最后写）——fork 的写目标半。
	 *
	 * 行原样写入，保留源写入的 id 与 parent 链接；调用方拼好的快照随之落盘。行从哪来、为什么是这
	 * 一批、新会话叫什么 id，是调用方（domain 的 fork）的事；文件放在哪儿是实现的。
	 */
	createSessionPair(id: string, entries: readonly SessionEntry[], sessionRecord: SessionRecord): void;

	/**
	 * 账本流自己的文件修改时间，毫秒——侧栏冷行的活动时间就取它（与资源管理器同一问法，不读内容）。
	 * 文件此刻不存在时以原错误拒绝，调用方决定怎么读它。
	 */
	mtimeOf(id: string): number;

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
	 * 读一份项目指示文件的正文（懒加载的存储半，ADR-0101）。
	 *
	 * 只认一个绝对路径：不查清单、不走目录链、也不判断它在不在 `cwd` 之下——那三样都是编排层的决定
	 * （2026-12-01：`collectBelow` 退出端口，「碰过哪个目录、按什么顺序读」回编排层，端口只剩读）。
	 * 文件不在、不是普通文件、超过懒加载的单文件字节上限或正文为空时回答 `undefined`；内容已 trim。
	 */
	readInstruction(absPath: string): Promise<string | undefined>;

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
