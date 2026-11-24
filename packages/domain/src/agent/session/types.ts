// session 子包自用的形状：`SessionManager` 的构造端口、会话簇设置与袋的值类型 `Session`；会话行
// 的公开词汇（快照、行、分支族）也住这里（ADR-0043：单主子包的类型住该包的 types.ts，编排层与
// case/infra 从这里导入）。压缩算法的四件公开类型自 2026-11-22 起随决策半搬回 context 包
// （ADR-0037）。`SessionLedgerView` 是唯一的例外：context 子包也消费它（ContextManager 的进件），
// R2 不许子包互指，它留在根 types.ts 的共享内核。
import type { Message, QueueMode, Usage } from "../types.ts";
import type { AgentRepository } from "../agent-repository.ts";

/**
 * {@link SessionManager} 的构造端口（分层重构 spec §5.2）：会话文件对的读写与 会话簇设置文件的
 * 读写，全部必填——domain 造不出 infra，「缺省真实 home」不再是 domain 的知识。
 */
export interface SessionManagerOptions {
	/** domain 对存储的唯一端口（ADR-0036）：会话文件对与 home JSON 文件族都从它现取。 */
	agentRepository: AgentRepository;
}

/**
 * 会话簇的设置：**新会话的默认配置**，`<home>/sessions.json` 补默认后的视图（设置归属重构
 * spec §5；ADR-0044 起从两条队列扩成新会话默认的全份——模型、思考档位与模式指针收编进本簇，
 * `defaultModel` 自 `models.json` 出走）。本票只加 global 侧的这一份；会话自己的选择仍住在它
 * `.json` 快照的设置半（`Session.settings`），那份格式不动（ADR-0008/0018）。
 *
 * 三个可选字段都遵守同一条缺席规则：缺席即「跟随内置默认」——`model` 缺席开在内置默认行
 * （`DEFAULT_MODEL_NAME` → 第一行），`thinkingLevel` 缺席请求不带档位，`mode` 缺席开在内置
 * 「默认」模式。文件是手可写的，坏值在读取半被吸收（读成缺席），解析的校验发生在组合层。
 */
export interface SessionDefaultSetting {
	/** 新会话默认打开的模型行：`name`，或 `<name>/<model-id>` ref。 */
	model?: string;
	/** 新会话默认的思考档位；缺席即会话从未选择时请求不带档位。 */
	thinkingLevel?: string;
	/** 新会话默认指向的模式：`modes` 表里的一个名字；缺席即内置「默认」。 */
	mode?: string;
	/** 一个取走点注入多少条 steer 消息。 */
	steeringMode: QueueMode;
	/** 一个取走点注入多少条 followUp 消息。 */
	followUpMode: QueueMode;
}

// ============================================================================
// 会话行与分支词汇（ADR-0043 自根 types.ts 迁入：被 case/protocol、infra 与快照消费，但只有
// session 子包以它们为「自己的语言」，所以定义住这里；编排层与上层从本包导入）
//
// ADR-0035：六种 entry 行已整体下沉 infra 的 session-rows.ts（私有实现），domain 在边界上只见
// 会话视图与记录动词；本节留守的是 case/web 消费的形状与政策——快照、行、分支点。
// ============================================================================

/**
 * session 的 `.json` 那一半：session 的**持久状态**——它是谁（身份半）加上它此刻的所有选择
 * （选择半），作为一个原子重写的快照。名字里的 state 对着账本说：`.json` 回答「这个会话**现在**
 * 是什么」，`.jsonl` 回答「它经历过什么」；也对着 `AgentState` 说：那是活的一半（盘上没有、重启
 * 即丢），这里是盘上的那一半。
 *
 * 前五个字段是 v4 header 携带的身份——session 是谁、何时创建、在哪儿打开、从哪个文件 fork 而来。
 * 其余是 session 自己的当前选择，即 v≤4 用 last-wins 条目（`rename`、`model_change`、
 * `thinking_level_change`、`tool_config`）记录的那些：只保留生效值，那些条目承载的历史刻意消失
 * ——从没人读过它。字段缺席意味着「从未选择」，这让读者能区分选了 `off` 的 session 和从未选的。
 * 唯一不是选择的字段是 `pendingApproval`：一个可重建的展示缓存，缺席即 false。
 *
 * 每次变更都整体重写文件（temp + rename），因为它是快照不是日志——旁边的 JSONL 才是日志，两者按
 * stem 配对：两个文件都在，session 才存在。
 *
 * 这是**磁盘**形状。内存中 session 把选择字段重组为 `settings` 字段——thinking level 折进
 * `model`——两者之间的翻译只存在于两处：fill 路径在进入时合并，`stateOf`（session-manager.ts）在输出
 * 时拆开。盘上再无其他变化：版本号不动，旧 session 照旧读取。
 */
export interface SessionState {
	version: number;
	id: string;
	/** session 创建时的 ISO 时间戳；文件名以同一时刻开头。 */
	timestamp: string;
	/** session 打开时所在的工作目录，绝对路径。 */
	workDir: string;
	/** 会话自己的名字，由人起的；缺席即「去派生」。 */
	title?: string;
	/** session 最后一次运行的模型行，以其标识名记录。 */
	model?: { name: string; modelId: string };
	/** session 最后一次请求的 thinking level；缺席即「从未选择」。 */
	thinkingLevel?: string;
	/**
	 * 会话所在的模式：settings `modes` 表里的一个名字，会话的工具与审批随它活态解析（ADR-0018）。
	 * 缺席即「跟随全局默认」——「默认」模式的指针形态就是缺席。指针指向的名字消失（改名/删除）时
	 * 读作全局默认，指针本身保留：模式再出生时重新挂上。
	 */
	mode?: string;
	/**
	 * session 是否需要审批——有 tool call 停在审批闸门处等待答案；只在 true 时写入，缺席即 false。
	 *
	 * 列表冷启动用的展示缓存：扫描只读快照，把 tool call 与 result 配对要对每个账本做完整重放。
	 * 账本始终是权威——这个字段随时可从账本重建，且没有任何控制流读它。没有该字段的旧快照按
	 * false 读，所以版本号不动，也没有迁移。
	 */
	pendingApproval?: true;
}

// ============================================================================
// 会话行与分支词汇（ADR-0043 自根 types.ts 迁入：被 case/protocol、infra 与快照消费，但只有
// session 子包以它们为「自己的语言」，所以定义住这里；编排层与 case/infra 从这里导入）
//
// ADR-0035：六种 entry 行已整体下沉 infra 的 session-rows.ts（私有实现），domain 在边界上只见
// 会话视图与记录动词；本节留守的是 case/web 消费的形状与政策——快照、行、分支图。
// ============================================================================

/**
 * 分支标签携带消息第一句话的多少。
 *
 * 节点只显示一行省略号截断的文字，别的什么都没有——没有悬停展开——所以界限按一句真实的话来定，
 * 而不是按一行定，需要更长的句子由样式表直接截断：分支图随每个快照传递，这些整体随行，这正是
 * 预览只是提示而不是消息本身的原因。图上每个节点都是图发出时已存在的那条 user 消息自己，没有
 * 更长的回落可言。
 */
export const BRANCH_LABEL_MAX = 200;

/** 分支图上的一个节点：一条 user 消息。图上只画「人做过的决定」。 */
export interface BranchNode {
	/** 这条 user 消息的条目 id：切换的落点，选中即把叶子移向它。 */
	entryId: string;
	/** 消息第一行文本，截到 {@link BRANCH_LABEL_MAX} 字，供节点标签。 */
	preview: string;
	/**
	 * 落点：这条路从本节点走到**下一条 user 消息之前**的最后一行——通常是本回合的回答，也含
	 * 中间的状态行（一次移动写下的 leaf 记录、压缩检查点）。
	 *
	 * 选中本节点时叶子落到它，下一条消息便接在本回合之后、而不是成为它的兄弟分叉；对话回来时
	 * 显示问题*和*它产出的内容。缺席读作落在本节点自己：它和下一条 user 消息之间没有别的行
	 * （还没有回答，或紧挨着），或者它本身是岔口——往下不止一条路，没有唯一的落点，选中即从
	 * 这个问题另起一条路。
	 */
	tail?: string;
}

/**
 * 一条分支路：一个节点 list，加上它挂在哪个节点上。
 *
 * `attachTo` 指名的节点在主 list 或另一条分支 list 里；`nodes` 从挂载点分出去的链外孩子开始，
 * 按链序平铺，走到这条路上第一个再分叉的节点为止——它的孩子们各自另起一条 list，挂回这个节点。
 * 所以每个节点在全图恰好出现一次，list 之间不重复；`branches` 按文件顺序、祖先的路先到，任何
 * 一条分支被处理时，它的挂载点必然已经在更早的 list 里出现过。
 */
export interface BranchList {
	/** 挂载点：这条分支从哪个节点岔出来（主链或另一条分支上的一个节点）。 */
	attachTo: string;
	/** 这条路的节点，按链序。 */
	nodes: BranchNode[];
}

/**
 * 一个会话的分支图：主 list 是当前那条路，分支 list 各自带挂载点。
 *
 * 图只由 user 消息组成——assistant 回合与状态行（工具结果清理、压缩、leaf 记录）被折叠进边里：
 * 边的语义是「从这里分出去」，不是「下一跳是谁」。子树里一条 user 消息都没有的备选（实践中几乎
 * 不会发生——分支由 user 追加产生）没有节点可挂，从图上消失，这是刻意的省略。不落盘的会话没有
 * 树可导航：leaf 永远推进，主 list 为空、分支不存在。
 */
export interface BranchGraph {
	/** 主 list：活跃链上的 user 消息按链序平铺成一条横线，最后一个节点就是叶子所在。 */
	main: BranchNode[];
	/** 其余的路，每条自带挂载点，按文件顺序（祖先的路先到）。 */
	branches: BranchList[];
}

/**
 * 侧边栏的一行，wire 上唯一的行形状：整行与增量发同一个类型。`GET /api/sessions` 为脚本与诊断
 * 作答，`GET /api/directories` 与通道的行帧为侧栏作答，冷扫描、出生/fork/改名的探测、快照发布的
 * 增量，用的都是它（ADR-0045）。
 *
 * 除 `id` 外全部可选：服务端不为行养存储（ADR-0027），推送只携带事件自己说得出的字段——想发什么
 * 发什么，缺席的字段读作「没动」，客户端逐字段合并、保持自己手里那一份。整行（冷扫描、探测、
 * overview）永远带全所有字段；同一行到达两次或乱序到达，得到的都是同一张表。对表中从未持有的
 * id，只有带全字段的行才被收进表里——增量是关于「那一行现在怎样」的话，没听过这一行就无从合并。
 *
 * `modifyTime` 由存储为排序算好；`running` 完全没有存储形态——它是*本*进程循环的事实，从来不
 * 是会话记录的；`pending` 是带存储缓存的账本事实：快照的 `pendingApproval` 标记把冷行点亮（冷行
 * 没有更细的计数），开着该会话的进程用从账本派生的精确有无覆盖它。
 *
 * 一个字段能在这里占位，仅当没有任何东西订阅内容时它仍然为真：一旦无人注视就冻结的行，正是这个
 * 类型要防的失败。token 计数有意不够格——它们属于会话自己的流，抬到这里就是给每个窗格发一整列
 * 数字。fork 出来的会话与普通会话没有区别——没有出身字段，每行就是它自己的标题。
 */
export interface SessionRow {
	/** 哪一行。整行与增量都以它为地址。 */
	id: string;
	/** 本会话工作的目录，绝对路径：增量归组、整行分组都靠它。 */
	workDirAbsPath?: string;
	/** 创建时刻的毫秒时间戳：快照头部的时间，写下后永不再变。 */
	createTime?: number;
/** 会话的名字，人在快照上记下的；首条 user 消息到来时由追加派生落档，之后只有改名才换。 */
title?: string;
/** 最近活动：账本流（`.jsonl`）自己的文件修改时间。只前进。 */
modifyTime?: number;
	/** 本进程此刻正在运行它。 */
	running?: boolean;
	/** 有没有工具调用正停在审批闸门处等答案——侧栏要的只有这个有无，不是几个。 */
	pending?: boolean;
}

/**
 * 一个目录的已存会话，用于侧边栏的分组。
 *
 * 分组来自存储而不是服务器自己的根：一个进程在一个目录里启动，但这台机器跑过的每个目录的会话都
 * 在磁盘上各自待着。
 */
export interface DirectoryGroup {
	workDirAbsPath: string;
	sessions: SessionRow[];
}

/**
 * 一次追加的收据：行 id 以它为准（撞车时 infra 重发自己的），`branched` 说这次追加是否发生在已有
 * 后继的消息处——新的备选分支，发布半据此发 `branch_changed`；`created` 说这次追加是否让文件对
 * 诞生，袋上的 `fileCreated` 由它翻转。
 */
export interface SessionAppendResult {
	/** 落账的行 id。 */
	readonly id: string;
	/** 追加发生在已有后继的消息处（含 leaf 记录）：一条新的备选分支。 */
	readonly branched: boolean;
	/** 行落账时间（ms）。 */
	readonly at: number;
	/** 这次追加让文件对诞生（两文件 `wx`、快照最后写）。 */
	readonly created: boolean;
}

// ============================================================================
// 袋的值类型（2026-11-23 自 session.ts 并入：同一条 ADR-0043 纪律——谁的语言住谁的 types.ts，
// 原「文件名 = 主角类型」的独门文件让位给统一的家）
//
// 袋不再持有条目流（ADR-0035）：六种 entry 行、树与投影是 infra 的私有实现，domain 只见「会话视图
// + 记录动词」。袋的消息半就是 `load` 交给它的那份 `SessionLedgerView`。本文件不 import 任何
// Manager 模块。
// ============================================================================

/**
 * 一个 session 的纯数据状态：session 操作读写的东西，仅此而已。
 *
 * 每个 session 操作都是一个以 `Session` 为第一参数的文件级函数——没有任何方法在调用之间持有这个
 * 状态（session-manager.ts 底部的 `SessionManager` 类是这些函数之上的无状态服务）。状态刻意是纯
 * 数据：哪个函数碰哪个字段在签名里一目了然，测试可以直接构造一个裸状态并对它调用任何操作。
 *
 * 这些字段是两个文件重放进去的内容。身份是袋自己的——id、创建时间戳、两个文件路径——
 * `settings` 字段持有 `.json` 快照的当前选择，在内存里重新组合：盘上文件保持扁平，load 路径
 * 和 `stateOf`（session-manager.ts）是仅有的翻译点。消息半是账本的活跃链投影（ADR-0035）：
 * `messages` 是发给模型的那份，`messageIds` / `stamps` 与它逐位对齐（检查点投影出的消息 id 为
 * null），`leafId` 是对话此刻所在的位置，`usageRecords` 按文件序收整份文件的开销事实。分支与
 * 压缩施加半都不在袋上——`branch` 与记录动词经端口改文件、用返回的视图整体替换这些数组；
 * 不落盘的会话（`persist: false`）由 domain 自己维护同一些字段。
 */
export interface Session {
	sessionId: string;
	/** session 创建时的 ISO 时间戳；快照携带它，文件名不带。 */
	timestamp: string;
	/** `.jsonl` 账本的路径，绝对；`.json` 快照在同一个 stem 上。 */
	sessionFileAbsPath?: string;
	/**
	 * 本 session 写入的 store，绝对路径——`<id>.jsonl` 和 `<id>.json` 所在的目录。从不落盘的
	 * session 为 null。
	 */
	sessionDirAbsPath: string | null;
	persist: boolean;
	/**
	 * 本 session 的文件已存在且持有最后一次写入时的日志后为 true。
	 *
	 * 它决定下一次写入如何发生：false 表示还没写过任何东西，所以第一条值得保留的消息在端口上
	 * 一次性创建两个文件（诞生的唯一地点是端口的 `appendMessage`）；true 表示消息追加、state 变更
	 * 重写快照。袋上的这个字段由追加收据的 `created` 翻转。
	 */
	fileCreated: boolean;
	/**
	 * session 自己的选择——`.json` 快照的设置半，从盘上快照的扁平字段（`SessionState`，上文）在
	 * 内存里重新组合；load 路径和 `stateOf`（session-manager.ts）是盘↔内存仅有的两个翻译点。
	 * thinking level 住在 `model` 里面而不是旁边：session 的 level 和它的行是输入框一起发送的
	 * 一个选择，所以内存把它们作为一个对象持有。每个选择字段在选定之前缺席，与盘上字段一致；
	 * `pendingApproval` 是唯一的例外——是推导出的事实而不是选择，始终存在。
	 * （原是独立的 `SessionSettings` 接口，2026-11-21 内联——它本质上只在说 `Session`。）
	 */
	settings: {
		/** session 打开时所在的工作目录，绝对路径。 */
		workDirAbsPath: string;
		/** 会话自己的名字，由人起的；缺席即「去派生」。 */
		title?: string;
		/**
		 * 生效的模型选择，连同请求它的 level：`name` / `modelId` 指名行，`thinkingLevel` 是 session 最后
		 * 一次选择的级别。每部分选定之前缺席——记下了 level 但没记行，就是一个只有 `thinkingLevel` 的
		 * model，输出到盘上时再拆回两个字段。
		 */
		model?: { name?: string; modelId?: string; thinkingLevel?: string };
		/**
		 * 会话所在的模式：settings `modes` 表里的一个名字，工具与审批随它活态解析；缺席即跟随全局默认
		 * （ADR-0018）。
		 */
		mode?: string;
		/**
		 * session 是否需要审批——有 tool call 停在审批闸门处等待答案。可重建的展示缓存，不是用户
		 * 选择：账本的悬空 call 才是权威，这个字段只是给列表的冷扫描省一次完整重放。它住在这里是因为
		 * 盘↔内存的翻译恰好只有两个点，一个推导字段不值得开第三个。内存中始终存在（无需审批即
		 * false）；只有 true 才会写到盘上。没有任何控制流读它。
		 */
		pendingApproval: boolean;
	};
	/** 活跃链投影后的消息：发给模型的那份，压缩切口/截短/清空都已应用（ADR-0035）。 */
	messages: Message[];
	/** 与 `messages` 对齐的行 id；压缩检查点投影出的消息为 null。 */
	messageIds: (string | null)[];
	/** 与 `messages` 对齐的行落账时间（ms），缓存过期判定用。 */
	stamps: number[];
	/** 对话此刻所在的位置：一个行 id，null 即「第一条之前」。 */
	leafId: string | null;
	/** 整份文件、文件序的 usage 事实（assistant 消息 + 压缩记录 + usage 行三处来源）。 */
	usageRecords: Usage[];
	/** 活跃链第一条「`shortenTitle` 后非空」的 user 消息原文；没有则为 undefined。标题回落。 */
	firstUserText?: string;
	/** 整份文件最大的消息时间戳（ms）：`nextStamp` 的下限，防同一毫秒的 echo 撞戳。 */
	lastStamp: number;
}

