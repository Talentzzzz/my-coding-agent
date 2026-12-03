/**
 * 本包的导出类型集中地。
 *
 * 客户端散在各视图文件里的导出 interface / type 全部住在这里，各消费者经 `./types.ts`
 * （子目录 `../types.ts`）取用；协议词汇（`SessionSnapshot`、`ModelOption` 等）不复制，
 * 直接以 `import type` 来自 `@my-agent/domain` —— web 对其他包只有这一条 import 面。
 * 本模块没有运行时代码。
 */

import type {
	BashSettings,
	BranchGraph,
	ConnectionItem,
	SessionGroup,
	FileDiff,
	GlobalSettingsSnapshot,
	ModeSettings,
	ModelInput,
	ModelOption,
	PendingApproval,
	PromptBehavior,
	QueuedPrompt,
	ServerMessage,
	SessionSnapshot,
	UsageTotals,
	Message,
} from "@my-agent/domain";

// 分支图的协议词汇经这里转发给 render/*，视图文件只认 ./types.ts 一条 import 面。
export type { BranchGraph, BranchList, BranchNode } from "@my-agent/domain";

// ---------------------------------------------------------------------------
// 常驻通道（client.ts）
// ---------------------------------------------------------------------------

/**
 * 窗口对物理通道的认知。
 *
 * 三个状态，因为"能否连上服务端"有两个独立变化的答案：这个 socket 是否已打开**且被证明**可用，
 * 以及 REST 平面是否在应答。只有前者住在这里。
 *
 * - `connecting` —— 一次尝试正在进行，或尚未尝试过。
 * - `live` —— socket 已打开**且**本连接的第一个帧已到达。不是"已打开"：打开后陷入沉默的 socket
 *   正是客户端 otherwise 无法察觉的情形，把它叫 live 会让专门盯着这种情形的看门狗失效。
 * - `down` —— 上次尝试已结束、退避在休眠，或浏览器离线。
 */
export type ChannelState = "connecting" | "live" | "down";

/**
 * 这个窗口为什么在看一个会话。
 *
 * 引用计数在客户端按来源计数，因为服务的表只回答"这个连接订阅了什么"，刻意不回答"为什么" ——
 * 在那边计数会是没有人读的状态。存在两种来源，因为它们在真正不同的事件上释放：窗格的寿命与窗口
 * 看着会话的时长一致，send 的寿命与它开启的那次运行完全一致。
 */
export type SubscriptionSource = "pane" | "send";

/** 一条逻辑流在本连接上正在做什么。 */
export type SubscriptionStatus =
	/** `open` 已发出且服务端尚未结束它。 */
	| "subscribed"
	/**
	 * 服务端发送了 `end`，这条流已结束。
	 *
	 * 唯一一个在重连后不被重新打开而保留的状态：服务端已判定这条逻辑流结束，每次断线后再问一次，
	 * 对一个确实已消失的会话只会买回第二句"没有这个会话"。它在最后一个引用消失时清除，因此把
	 * 窗格指去别处再指回来会正常重新订阅 —— 收到新的 `retain` 时也会清除，于是一个窗格仍指着的
	 * 会话上新的一次 send 会复活这条流，而不是被记进一条死条目。
	 */
	| "ended";

/** socket 能引发的三个事件，按本层需要的形式。 */
export interface MuxSocketHandlers {
	onOpen(): void;
	onMessage(text: string): void;
	onClose(): void;
	onError(): void;
}

/** 本层的写入目标。浏览器的 socket，或冒烟测试里的假 socket。 */
export interface MuxSocket {
	send(text: string): void;
	close(code: number, reason: string): void;
}

/** 构造一个 socket。注入是为了让冒烟测试在没有服务端的情况下驱动状态机。 */
export type MuxSocketFactory = (muxSocketHandlers: MuxSocketHandlers) => MuxSocket;

/**
 * 本层的定时器。
 *
 * 与 socket 同样的接缝理由：看门狗和退避没法靠 sleep 来检验，等真实秒数的测试套件既慢又 flaky。
 * 生产环境用全局对象，之后再不想它。
 */
export interface MuxTimers {
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(handle: unknown): void;
}

/** 通道响应的两个网络事件。浏览器里是 `window`，冒烟测试里没有。 */
export interface NetworkEvents {
	addEventListener(type: "online" | "offline", listener: () => void): void;
	removeEventListener(type: "online" | "offline", listener: () => void): void;
}

export interface MuxOptions {
	/** 通道的位置。 */
	url: string;
	socket: MuxSocketFactory;
	/** 默认为全局对象。 */
	timers?: MuxTimers;
	/** 默认为 `Math.random`。只有退避的抖动读它。 */
	random?: () => number;
	/** 浏览器的 `window`，冒烟测试里没有。没有它就没有 online/offline 处理。 */
	network?: NetworkEvents;
	/** 见 {@link READY_TIMEOUT_MS}。 */
	readyTimeoutMs?: number;
	/** 任何心跳上报间隔之前的容忍度。见 {@link WATCHDOG_MULTIPLIER}。 */
	watchdogTimeoutMs?: number;
	/** 一次导航等待其基线的时长。见 {@link OPEN_TIMEOUT_MS}。 */
	openTimeoutMs?: number;
	/** 每次断线那一行日志的去向。默认为 console。 */
	log?: (line: string) => void;
}

export interface MuxHandlers {
	/** 通道变了。窗口唯一的窗口级状态机经由这里上报。 */
	onChannel(channelState: ChannelState): void;
	/** 不属于任何会话的载荷：行表、一行变更，或心跳。 */
	onConnectionItem(connectionItem: ConnectionItem): void;
	/**
	 * 某条会话流的一个帧。
	 *
	 * `baseline` 是那个一职两用的成员：它同时也是一次进行中导航的答案，所以向 `retain` 传了
	 * `series` 的窗口会被通知两次 —— 一次经 promise，一次经这个 handler。两者是同一个快照，
	 * 谁也不以谁为条件。
	 */
	onStreamMessage(sessionId: string, serverMessage: ServerMessage): void;
	/** 服务端结束了这条流。重连不会重开它；新的 retain 会复活它。 */
	onStreamEnd(sessionId: string): void;
	/**
	 * 一条流没有结束就失败了 —— 服务端拒绝的 `open`，或 `announce` 过的故障。
	 *
	 * 同时也是一次进行中导航的答案，所以等待基线的窗口可能听到同一个失败两次：一次在这里，一次
	 * 作为 `retain` 返回的 promise 的拒绝。
	 */
	onStreamError(sessionId: string, message: string): void;
}

// ---------------------------------------------------------------------------
// 会话视图状态（state.ts）
// ---------------------------------------------------------------------------

export interface ToolCard {
	toolCallId: string;
	toolName: string;
	args: unknown;
	output: string;
	isError: boolean;
	running: boolean;
	/**
	 * 该调用挂在台账里等待审批答复（ADR-0005 §5）。
	 *
	 * 在 end-restart 语义下，被门控的调用等待期间既不运行也不产出结果：运行在门处结束，答案经
	 * REST 到达，恢复的运行来关闭它 —— 允许则重跑它（其 `tool_execution_start` 会清掉这个状态），
	 * 拒绝则合成其理由所指的结果。既不运行也未结束，卡片自己说明这一点，而不是在一个没有执行的
	 * 工具上转圈，或在一个尚未落地的结果上定论。
	 */
	waiting?: boolean;
	/**
	 * 该调用在磁盘上改了什么，工具上报时才有。
	 *
	 * 上报是工具结果的一部分，所以它随循环的 `tool_execution_end` 事件到达，并连同结果一起记入
	 * transcript。卡片画它而不是工具的文本 —— 文本是为模型写的同一份变更 —— 没带报告的结果则
	 * 回退到文本：失败的调用、无操作的写入，或什么都没改的工具。
	 */
	diff?: FileDiff;
}

/**
 * 模型对某条消息的推理，与它引出的答案分开保存。
 *
 * 推理块和其后的文本在同一条消息上到达，但读取方式不同 —— 答案是要点，推理在它后面 —— 所以
 * transcript 把它们画成两行，且只有推理那行可折叠。`text` 是 provider 原样的 Markdown
 * （`packages/infra/src/llm/api/anthropic-messages.ts` 逐字拼接 delta），同一条消息里的多个推理块
 * 以空行连接，那正是段落断行的位置。
 */
export interface MessageThinking {
	/** 推理内容，Markdown，保留 provider 自己的换行。 */
	text: string;
	/** 这条消息的推理包含一个 redacted 块；其文本已经用文字说明了这一点。 */
	redacted?: boolean;
	/**
	 * 推理是否仍在到达。
	 *
	 * 文本本身不是 `running` 该管的事：它说的是这一行是否该保留动画，这与内容无关。thinking delta
	 * 置位它，text delta 清除它 —— 到那时推理已停，只有答案还在写 —— 消息结束也会清除它。基线的
	 * `partial` 可能带着推理而没有答案，那是窗口唯一必须猜测的情形：有思考没文本就仍在运行。
	 */
	running: boolean;
}

/**
 * 一次 assistant 请求上报的 token 用量，只保留底部信息条展示的字段。
 *
 * 它随 provider 返回它的那条消息到达，所以 chip 读的是那一轮自己的开销，而不是状态行携带的会话
 * 总计。
 */
export interface MessageUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export type Item =
	| {
			kind: "message";
			id: string;
			role: string;
			text: string;
			/** 消息被打上的时间戳，epoch 毫秒 —— 回合时钟的来源。 */
			timestamp?: number;
			/** 该请求上报的用量，当它是 assistant 消息且携带了用量时。 */
			usage?: MessageUsage;
			/** 这条消息文本之前的推理，provider 返回了才有。 */
			thinking?: MessageThinking;
			notice: boolean;
			streaming: boolean;
			/** 这条消息背后的存储条目，消息可从它派生分支时才有。 */
			forkEntryId?: string | null;
			/**
			 * 消息流式传输期间，最后一个 delta 落在的内容块。
			 *
			 * 完整消息以空行连接推理块、以空串连接文本块，所以打开*第二个* thinking 块的 delta 必须
			 * 自己携带那个空行 —— 这正是它与已打开块的又一个 delta 的区别。消息结束时丢弃它，因为
			 * 从那以后完整消息就是权威。
			 */
			streamBlock?: { kind: "text" | "thinking"; index: number };
	  }
	| { kind: "tools"; id: string; cards: ToolCard[] };

/**
 * 分支页的画法：主 list 平铺成一条横线（`BranchGraph.main`），分支 list 按各自的挂载点挂在
 * 横线或另一条分支的节点下。
 *
 * 数据就是协议的 {@link BranchGraph} 本体，窗口不再折叠：图的节点全是 user 消息，`main` 的最后
 * 一个节点就是叶子所在。分支随基线更新（基线是唯一携带图形状的帧），普通的尾追加在客户端把新
 * 的 user 消息接在 `main` 后面——见 state 的 `growBranchGraph`。
 */

/** 会话正在等待的一次退避，从 `retry_scheduled` 到 `retry_end`。 */
export interface RetryState {
	attempt: number;
	maxAttempts: number;
	delayMs: number;
}

/** transcript 还没有可以挂上去的 item 之前，服务端先指名的条目。 */
export interface PendingEntry {
	entryId: string;
	messageTimestamp?: number;
}

export interface ViewState {
	/**
	 * 服务端是否应答请求。
	 *
	 * 这是过去的 `connected`，换了个说出它度量什么的名字：一次成功的 `fetch` 置位它，一次根本没
	 * 到达服务器的 `fetch` 清除它。刻意*不*是 mux 通道可用的同一事实 —— 两者异步地给出不同答案，
	 * 从一个推导另一个是用已知事实换猜测。通道断开而它为真是正常状态：窗口仍然能发送，请求自己
	 * 会作答。
	 *
	 * 不被 {@link reduce} 触碰，因为它是关于连接的事实而不是关于某个会话的，而基线是关于一个
	 * 会话的。
	 */
	reachable: boolean;
	snapshot?: SessionSnapshot;
	items: Item[];
	/** 其消息还没有出现在 `items` 里的条目 id。 */
	pendingEntries: PendingEntry[];
	/**
	 * 账本尾部那条链折成的消息，baseline 一次 `sessionViewOf(entries, usage)` 得到，此后按
	 * `message_end` 追加。
	 *
	 * 窗口不维护链本身（ADR-0113）：链在快照里以行交付，投影只做一次。它服务「继续」横幅
	 * （`resumableOf(messages)` 现算）——服务端不再为这件事算一遍。
	 */
	messages: Message[];
	/** 会话的分支图：只在打开分支页时拉取，打开会话本身不再带图（ADR-0113）。 */
	branchGraph?: BranchGraph;
	/**
	 * 历史分页事实，随 baseline 更新：`items` 只画了链尾一页时说明往前还有没有、游标在哪。
	 *
	 * `oldestEntryId` 是本页最早一条消息背后的 entry id，下一次往上翻的 `before`；摘要消息位回落
	 * 到检查点行自己的 id。`null` 是「没有可定位的行，往前也没有历史」——只剩空会话一种情形。
	 * 全量交付的快照没有这个字段——历史就在 items 里，无可再翻。
	 */
	history?: { hasMore: boolean; oldestEntryId: string | null };
	/** 往上翻页的一页已经在路上：防重入，也让 transcript 画出加载中的状态。 */
	historyLoading?: boolean;
	streaming: boolean;
	usage: UsageTotals;
	approvals: PendingApproval[];
	/** 循环尚未排干的已接受消息，按服务端最后一次发布的版本。 */
	queued: QueuedPrompt[];
	/** 进行中的一次重试，供头部的重试行使用。 */
	retry?: RetryState;
	/** 用户导入的模型，供设置面板和会话的模型选择器使用。 */
	models: ModelOption[];
	/** 主题、字号和审批集。服务端应答过一次之前缺席。 */
	settings?: GlobalSettingsSnapshot;
	/** 本构建注册的工具名清单（ADR-0020），启动时从 `GET /api/tools` 取一次。拉取应答之前缺席。 */
	getToolNameList?: string[];
	error?: string;
}

// ---------------------------------------------------------------------------
// UI 设置（ui-settings.ts）
// ---------------------------------------------------------------------------

/** 一个目录的翻页状态，即侧边栏最后一次留下的样子。 */
export interface DirectoryPaging {
	/** 目录是否只显示标题。 */
	collapsed: boolean;
	/** 当前展开了多少页会话；上限是 `page * 5`。 */
	page: number;
	/** 目录标题最后一次被收起时展开到的页。 */
	savedPage: number;
}

export interface AppearanceSettings {
	/** `system` 跟随操作系统。 */
	theme: "system" | "light" | "dark";
	/** 正文字号的 px 值——字号阶梯里唯一允许移动的一档；外壳其余四档固定，不跟随它。 */
	fontSize: number;
	/** 侧边栏宽度的 px 值。用户拖过一次之前不存在——从未表达过的偏好不该在这里被凭空造出来。 */
	sidebarWidth?: number;
	/**
	 * 阅读列宽度的 px 值。存下的数字是*偏好*，不是实际显示宽度：绘制时把它钳制到当前布局允许的
	 * 范围内，更小的窗口压低显示而不毁掉选择，窗口变大时选择自己回来。
	 */
	contentWidth?: number;
	/** 侧边栏按目录的翻页状态，以目录绝对路径为键。某个目录真的被碰过之前不存在。 */
	directories?: Record<string, DirectoryPaging>;
}

/** UI 设置补默认后的视图：外观总是补齐，两个视图列表从未表达过时缺失。 */
export interface UiSettings {
	appearance: AppearanceSettings;
	/** 侧边栏不列出的目录，按绝对路径；缺失表示没有隐藏任何目录。 */
	hiddenDirectories?: string[];
	/** 侧边栏为目录显示的名字，按绝对路径；缺失表示没有改过任何一个名字。 */
	directoryNames?: Record<string, string>;
}

/** UI 设置的部分变更，只移动被点名的字段。 */
export interface UiSettingsPatch {
	appearance?: Partial<AppearanceSettings>;
	/** 整份列表：这个设置就是隐藏目录的集合，多藏一个目录就是之前的列表多一条。 */
	hiddenDirectories?: string[];
	/** 整份记录，携带变更的条目；空字符串收回一个名字。 */
	directoryNames?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// REST 命令面（api.ts）
// ---------------------------------------------------------------------------

/** 设置面板能改的东西。比服务端自己的补丁窄，这正是目的。 */
export interface PanelSettingsPatch {
	/** 新会话起始的行，格式为 `<name>/<wire id>`。 */
	model?: string;
	/** 新会话默认的思考档位（ADR-0044）：`off`/`low`/`high`/`max`，空串收回为「未设置」。 */
	thinkingLevel?: string;
	/** 新会话默认指向的模式（ADR-0044）：模式表里的一个名字或内置「默认」，空串收回为内置。 */
	mode?: string;
	/** 窗口"已种下内置默认"的标记；见 `Settings.defaultModelSeeded`。 */
	defaultModelSeeded?: boolean;
	/** 全局默认活跃工具集，像会话级端点自己的那样整体发送。 */
	tools?: string[];
	/**
	 * 用户的模式，像 `tools` 一样整体发送（ADR-0004）：面板编辑的是一个列表，半应用状态的列表
	 * 是谁也无法推理的唯一状态。
	 */
	modes?: ModeSettings[];
	approval?: Record<string, boolean>;
	/** Partial 是为了让一个超时可以单独提交而不必指名另一个。 */
	bash?: Partial<BashSettings>;
}

// ---------------------------------------------------------------------------
// 输入框（composer.ts）
// ---------------------------------------------------------------------------

export interface ComposerHandlers {
	onSubmit(text: string, promptBehavior: PromptBehavior): void;
	onAbort(): void;
	onSelectModel(ref: string): void;
	onSelectLevel(level: string): void;
	/**
	 * 在模式按钮上方打开模式菜单。菜单的行由窗口来构建 —— 存在哪些模式、哪个开着，都是 composer
	 * 不持有的状态 —— 所以这里只交出锚点，别无其他。
	 */
	onModes(anchor: HTMLElement): void;
	/** 对本窗口所在的会话应用一个模式：其工具集与审批表，整体生效。 */
	onSelectMode(name: string): void;
}

/** 模型席位：哪一行应答，以及要求它多用力思考。 */
export interface ComposerSelection {
	models: readonly ModelOption[];
	/**
	 * 屏幕上的 ref，它可能指向 `models` 中已不存在的一行 —— 或者在尚未选择任何东西时为空字符串，
	 * 即没有打开会话的窗口所处的状态。
	 */
	model: string;
	levels: readonly string[];
	level: string;
}

// ---------------------------------------------------------------------------
// 内置默认模型（default-model.ts）
// ---------------------------------------------------------------------------

/** 窗口对内置行能做什么，作为参数传入以保持决策可测试。 */
export interface DefaultModelHost {
	/** 已导入的行，按窗口最后一次读取时的样子。 */
	models: readonly ModelOption[];
	/** 之前的窗口是否已经种过那一行 —— 设置文件自己的标记。 */
	seeded: boolean;
	/** 整体保存列表；以服务端保留下来的行结算。 */
	save(rows: ModelInput[]): Promise<ModelOption[]>;
	/** 记录那一行已种下，让之后的删除成为一个决定而不是一个缺口。 */
	markSeeded(): Promise<void>;
}

// ---------------------------------------------------------------------------
// DOM 图标（dom.ts）
// ---------------------------------------------------------------------------

export type IconName =
	| "plus"
	| "panel"
	| "sliders"
	| "search"
	| "folder-add"
	| "send"
	| "stop"
	| "chevron"
	| "shield"
	| "sparkle"
	| "sidebar"
	| "folder"
	| "gear"
	| "close"
	| "trash"
	| "fork"
	| "tree"
	| "monitor"
	| "sun"
	| "moon"
	| "copy"
	| "check"
	| "database"
	| "clock"
	| "timer"
	| "archive";

// ---------------------------------------------------------------------------
// Markdown（render/markdown.ts）
// ---------------------------------------------------------------------------

/** 表格列的对齐；`undefined` 是未声明。与 markdown.ts 的同名局部别名同一形状。 */
type Align = "left" | "center" | "right" | undefined;

export type Block =
	| { kind: "heading"; level: number; text: string }
	| { kind: "paragraph"; lines: string[] }
	| { kind: "code"; language: string; code: string }
	| { kind: "quote"; lines: string[] }
	| { kind: "list"; ordered: boolean; start: number; items: string[] }
	| { kind: "table"; header: string[]; rows: string[][]; align: Align[] }
	| { kind: "rule" };

/**
 * {@link renderMarkdown} 在两次调用之间携带的东西。
 *
 * 流式消息每秒重渲染多次，每次重新解析整个答案的成本是 O(答案²)。这里保存解析结果：最后一个块
 * 之前的每个块都已落定 —— 追加文本不可能改变它 —— 所以下次调用保留它们、只重新解析尾部。尾部
 * 按字符偏移切，而不是重新切分整个文本，所以一帧的成本正比于仍在写的块，而不是到目前为止的
 * 答案。调用者为每条消息持有一个并传回来；它单独存在毫无意义。
 */
export interface MarkdownState {
	/** 这份状态解析自的文本。 */
	text: string;
	/** 从那份文本解析出的所有块，按序。 */
	blocks: Block[];
	/**
	 * 最后一个块开始的字符偏移 —— 唯一仍可能变化的块。
	 *
	 * 是偏移而不是行下标，因为下次调用绝不能为了找尾部而触碰整个文本：在这里切再切分切片的
	 * 成本是 O(尾部)，而行下标光是为了可用就得强制一次完整的 `split`。
	 */
	tailOffset: number;
}

// ---------------------------------------------------------------------------
// 设置面板（render/settings.ts）
// ---------------------------------------------------------------------------

/** 一条被编辑的行。`apiKey` 只有用户本次输入了新密钥时才存在。 */
export interface ModelDraft extends ModelOption {
	apiKey?: string;
}

export interface SettingsHandlers {
	onClose(): void;
	onTheme(theme: "system" | "light" | "dark"): void;
	onFontSize(size: number): void;
	onSaveModels(rows: ModelInput[]): Promise<void>;
	onSaveModes(modes: ModeSettings[]): Promise<void>;
	onDefaultModel(ref: string): void;
	/** 新会话默认的思考档位（ADR-0044）；空串即收回为「未设置」。 */
	onDefaultThinkingLevel(level: string): void;
	/** 新会话默认指向的模式（ADR-0044）；空串即收回为内置「默认」。 */
	onDefaultMode(mode: string): void;
	/** 全局默认活跃工具集，整体 —— 内置默认模式的保存写它。 */
	onGlobalTools(names: string[]): Promise<void>;
	/** 全局默认审批表的一个工具，内置默认模式读它。 */
	onGlobalApproval(tool: string, value: boolean): Promise<void>;
	onBashTimeouts(patch: Partial<BashSettings>): void;
}

export interface SettingsState {
	settings?: GlobalSettingsSnapshot;
	/**
	 * 本窗口的 UI 设置的外观半（ADR-0029）：它住在客户端自己的存储，不骑服务端的设置快照。
	 * 外观页从它读；主题与字号的变更经 handlers 立即写回。
	 */
	appearance?: AppearanceSettings;
	models: readonly ModelOption[];
	/**
	 * 屏幕上的会话，若有。会话级的选择（模式座位、审批增量）从这里读。
	 */
	snapshot?: SessionSnapshot;
	/**
	 * 本构建注册的工具名清单（ADR-0020），启动时从 `GET /api/tools` 取一次。名字清单是进程级
	 * 事实、不随会话走，所以不再经过快照；清单还没取到的一瞬是空表，六个内置顶上。
	 */
	getToolNameList: readonly string[];
}

// ---------------------------------------------------------------------------
// 视图选项与状态（render/*）
// ---------------------------------------------------------------------------

export interface BranchViewOptions {
	/**
	 * 把会话移到选中的节点并回到对话。
	 *
	 * `entryId` 是叶子落地的条目：节点的 `tail`（它的路走到下一条 user 消息之前的最后一行），
	 * 节点没有 tail 时是节点自己的 id——叶子落在问题上，下一条提示从那里另起一条路。
	 */
	onSwitch(entryId: string): void;
	/** 不移动、只回到对话。 */
	onBack(): void;
}

export interface SessionViewOptions {
	/**
	 * 一条用户消息被右键：它所代表的存储条目 —— 如果已经为它指名 —— 以及指针位置，菜单应在此
	 * 打开。菜单本身属于调用者；会话视图只知道指针下是哪条消息。
	 */
	onUserContext(entryId: string | undefined, x: number, y: number): void;
	/**
	 * 一条已结束的 assistant 回答下的派生按钮被按下。
	 *
	 * 条目在按下时读取，而不是构建时：消息的条目 id 可以比回合晚一帧到达，而底部是构建一次的。
	 * 一次按压*做什么* —— 回退会话让下一个提示从这条回答开启另一条路 —— 是调用者的事；
	 * 会话视图只知道指针下是哪条回答。
	 */
	onBranch(entryId: string): void;
}

export interface TranscriptOptions {
	/**
	 * 一条用户消息被右键：它所代表的存储条目 —— 如果已经为它指名 —— 以及指针位置，菜单应在此
	 * 打开。菜单本身属于调用者；会话记录只知道指针下是哪条消息。
	 */
	onUserContext(entryId: string | undefined, x: number, y: number): void;
	/**
	 * 一条已结束的 assistant 回答下的派生按钮被按下。
	 *
	 * 条目在按下时读取，而不是构建时：消息的条目 id 可以比回合晚一帧到达，而底部是构建一次的。
	 * 一次按压*做什么* —— 回退会话让下一个提示从这条回答开启另一条路 —— 是调用者的事；
	 * 会话记录只知道指针下是哪条回答。
	 */
	onBranch(entryId: string): void;
}

export interface SidebarHandlers {
	/**
	 * 开始一段对话。
	 *
	 * `cwd` 是请求发出*自*的目录，正是它让目录标题自己的「新建会话」落在右键所在处：
	 * 顶行的按钮要选择器的目录（无参数），标题指名自己的。一扇门而不是两扇，因为新会话无论在
	 * 哪里被要求都是同一件事。
	 */
	onNewSession(cwd?: string): void;
	onSelectSession(sessionId: string): void;
	onToggleCollapsed(): void;
	onOpenSettings(): void;
	/** 系统文件夹选择器，是新目录进入列表的唯一道路。 */
	onAddDirectory(): void;
	/** 把这一行指名的会话整个复制，并打开副本。 */
	onForkSession(sessionId: string): void;
	/** 删除这一行指名的会话，会话记录和一切。 */
	onDeleteSession(sessionId: string): void;
	/**
	 * 给这一行指名的会话一个存储在服务端的名字。
	 *
	 * 行不在这里变：名字是服务端的真实存储，行等到连接的 `session_row` 帧送达新名时才变 ——
	 * 所有其他行事实走的同一条路，刻意不是本地修改、之后还要这一列去协调。
	 */
	onRenameSession(sessionId: string, title: string): void;
	/** 目录标题被点击：折叠到标题，或以保存的页重新打开。 */
	onToggleDirectory(cwd: string): void;
	/** 目录的「展开其余」被点击：再显示一页它的对话。 */
	onPageDirectory(cwd: string): void;
	/** 目录的「收起」被点击：展开退回一页。 */
	onCollapseDirectory(cwd: string): void;
	/**
	 * 给一个**没有工作区身份**的目录一个新标签。
	 *
	 * 只有草稿的临时组走到这里（ADR-0114 之后，登记里的目录都带 `workspaceId`，它们的改名走
	 * {@link onRenameWorkspace}）。`cwd` 是卡片打开其上的组，`name` 是用户输入的。两者都不指名
	 * 磁盘上的任何东西：标签是本窗口设置记住的一个视图，所以窗口唯一的职责是存它、并重画戴着它
	 * 的标题。
	 */
	onRenameDirectory(cwd: string, name: string): void;
	/**
	 * 把这一行指名的目录从列表移除，磁盘上什么都不碰。
	 *
	 * 菜单里叫 `delete`，因为那正是用户从他所坐的位置在做的事；handler 的职责 —— 和端点的名字
	 * —— 是更窄的「hide」。
	 */
	onDeleteDirectory(cwd: string): void;
	/**
	 * 把这一行指名的会话移进归档。
	 *
	 * 归档只搬登记里的 id：会话记录、账本与文件都原地不动，所以这是一个关于列表的操作，不是一次
	 * 删除。缺省时行菜单不提供这一项 —— 冒烟脚本构造的侧栏没有归档的概念。
	 */
	onArchiveSession?(sessionId: string): void;
	/** 把一个归档会话移回它原来的工作区。 */
	onUnarchiveSession?(sessionId: string): void;
	/** 展开或收起列表底部的归档区。 */
	onToggleArchive?(): void;
	/**
	 * 给一个工作区换显示名（`workspace.json` 里的 `title`）。
	 *
	 * 与 {@link onRenameDirectory} 的区别是这个名字存在服务端：它跟着登记走，别的窗口也看得见，
	 * 而 `directoryNames` 只是本窗口的视图。
	 */
	onRenameWorkspace?(workspaceId: string, title: string): void;
}

export interface SidebarState {
	/** 登记里的活动工作区，最近活动在前；空工作区也在这里。 */
	directories: readonly SessionGroup[];
	activeSessionId?: string;
	/**
	 * 归档工作区及其会话，列表底部那一段的来源；缺失或为空表示没有归档区。
	 *
	 * 与 `directories` 同形，所以同一套行绘制、同一套菜单都直接用得上；区别只在两处：归档区是
	 * 平铺的（不分页、不折叠到标题），以及归档行多一个「取消归档」。
	 */
	archived?: readonly SessionGroup[];
	/** 归档区是否展开；只在 `archived` 非空时有意义。 */
	archiveOpen?: boolean;
	/**
	 * 归档会话的 id 集合，行的菜单按它分岔。
	 *
	 * 名单来自登记而不是行表：一个归档会话的行可能还没被要回来，菜单仍然该说「取消归档」。
	 */
	archivedIds?: ReadonlySet<string>;
	/**
	 * 本窗口的草稿会话，按本地 id；缺失表示没有草稿。
	 *
	 * 草稿是只存在于这个窗口里、还没发过第一条消息的会话：它的行由调用方直接混进 `directories`，
	 * 这里携带的是"哪些 id 是草稿"—— 行的样式（未发送的灰显）与菜单（只有丢弃，没有派生/重命名）
	 * 由它分岔。服务端对草稿一无所知，所以行事实的另一条路（`session_row` 帧）永远轮不到它。
	 */
	drafts?: ReadonlySet<string>;
	collapsed: boolean;
	/**
	 * 按目录路径分页的状态，本窗口 UI 设置持有的样子（ADR-0029）。
	 *
	 * 这里只读：侧栏从它绘制、上报点击，而拥有设置写入的窗口以新映射作答。它骑在 UI 设置上——
	 * 客户端自己的存储（外壳桥或 localStorage），而不是桌面外壳换端口就会搁浅的 origin 作用域
	 * `localStorage` 的裸读。
	 */
	paging: Record<string, DirectoryPaging>;
	/**
	 * 用户给目录起的名字，按路径，本窗口 UI 设置持有的样子。
	 *
	 * 组的标题按这个顺序取值：`directoryNames[cwd]` → 工作区登记的 `title` → 文件夹自己的名字。
	 * 第一条是 ADR-0029 时代留下的本地视图，仍然先说话（升级之后用户已有的名字不会突然消失），
	 * 一次改名把它清空；此后服务端的 `title` 是唯一来源。条目是一个 *视图*：磁盘上的文件夹从不
	 * 改名，所以这就是一次改名改变的全部 —— 也是它骑客户端自己的设置的原因。
	 */
	directoryNames?: Record<string, string>;
	/**
	 * 常驻通道是否可用。
	 *
	 * 一个画在这里而不是状态行上的窗口级事实，因为它属于窗口而不属于任何一段对话。住在
	 * `SidebarState` 而不是 `ViewState` 的理由与行相同：连接不是会话，所以不该是会话的基线能
	 * 覆盖的东西。
	 */
	channel: ChannelState;
}

export interface StatusState {
	usage: UsageTotals;
}

/** 菜单的一行。`separator` 类型画分隔线并忽略其余。 */
export interface MenuItem {
	label?: string;
	/**
	 * 行的第二行，当一个选择需要比名字更多的一个事实时 —— 模式选择器的摘要就是它存在的原因。
	 * 带 detail 的行把两行叠放；active 标记仍然落在第一行。
	 */
	detail?: string;
	icon?: IconName;
	/** 行携带的 tooltip，通常是一个标签被缩短前的完整路径。 */
	title?: string;
	/** 当前选择所在的那一行，标记出来而不是靠发现。 */
	active?: boolean;
	/** 破坏性的一行，用颜色和文字双重指名。 */
	danger?: boolean;
	onSelect?(): void;
	kind?: "separator";
}

/**
 * 菜单相对锚点的位置。
 *
 * 锚点下方是页面中间的选择器想要的；锚点上方是 composer 席位想要的，因为它们贴着窗口下边缘，
 * 挂在下面的菜单无处安放。无论哪种，选择都是偏好而不是承诺：被要求的那一侧放不下时菜单取另一
 * 侧，且都被夹进视口。
 *
 * `align` 选择与锚点对齐的边：`"start"`（默认）对左缘，`"end"` 对右缘，这正是输入条右端的席位
 * 让菜单留在它所属的卡片里而不是跑出窗口的方式。
 */
export interface MenuPlacement {
	placement?: "above" | "below";
	align?: "start" | "end";
}

/** 卡片被要求什么。 */
export interface TextDialogOptions {
	/** 标题，一句短话："重命名目录"。 */
	title: string;
	/** 字段上方的标签，也是字段被宣告为何的名字。 */
	label: string;
	/** 字段打开时的文本，已全选。 */
	value: string;
	/** 字段下面的一行，给用户从卡片本身看不到的那一件事。 */
	hint?: string;
	/** 确认按钮的词："重命名"。 */
	confirm: string;
}
