// wire 信封（ADR-0046：随会话应用层退场回到本包，owner 只剩一个）——传输面与窗口客户端都从这里取，
// 文件本身只有类型、零 node 依赖。
export type {
	ApprovalAnswer,
	ClientFrame,
	ConnectionFrame,
	ConnectionItem,
	ServerFrame,
	ServerMessage,
	StreamFailure,
	StreamFrame,
	StreamId,
} from "./wire.ts";
export { Agent } from "./agent/agent.ts";
// 恢复机件随 ADR-0016 住进 `agent.ts`、随 ADR-0072 收成私有方法（smoke 经 agent-internals 探针驱动）；
// 这里只出账本词汇的纯函数。
export { danglingToolCallsOf } from "./agent/agent.ts";
// 编排的类型之家（2026-11-22 类型归拢）：AgentConfig、运行契约、live 半、事件面、快照族、
// 设置组合与工厂 options 一起住根 `agent/types.ts` 的编排节；Agent 类仍住 `agent.ts`，包对外的
// 名字不变。
export type {
	ActiveRun,
	AgentConfig,
	AgentSessionEvent,
	CreateSessionAgentOptions,
	MessageDelta,
	OpenAgentOptions,
	PendingApproval,
	PromptBehavior,
	QueuedPrompt,
	SessionEventListener,
	SessionListener,
	SessionHistory,
	SessionPhase,
	SessionSnapshot,
	SessionState,
	SessionSubscription,
	GlobalSubscription,
	SubscriptionOwner,
	Settings,
	UsageSummary,
	UsageTotals,
} from "./agent/types.ts";
// 模型行的公开词汇（ModelConfig / ModelOption / ModelInput / ModelSelection）与档位随类型归拢住
// 共享内核；`ModelChoice` 随票 01 的词汇半归根 model-wire.ts——包对外的名字不变。
export {
	type ModelConfig,
	type ModelInput,
	type ModelOption,
	type ModelSelection,
	type ThinkingLevel,
} from "./agent/types.ts";
export type { AgentEvent } from "./agent/types.ts";
export type { Message } from "./agent/types.ts";
export type { AssistantMessage } from "./agent/types.ts";
export { contentText } from "./agent/types.ts";
// core 之外的调用方仍会直接点名的出口：smoke 像引擎那样驱动流和模型。消息与工具词汇自分层重构步 4
// 起定义在共享内核（agent/types.ts，§2.3）；词汇半（事件流与工厂、`Context`、消息构造器）随票 01
// 归根 model-wire.ts。传输机械已随票 02 搬 infra——`anthropicMessages` / `SimpleStreamOptions`
// 之类的机械符号从 `@my-agent/infra` 取，`ChatTransport` 随端口统一消亡——唯一正路是
// `ModelPort.request`（实现在 infra 的 `createModelPort()`）。
export {
	// 类本体的值出口为 infra 的机械保留：anthropic-messages 构造它（`new AssistantMessageEventStream`），
	// smoke 则用工厂 `createAssistantMessageEventStream`。
	AssistantMessageEventStream,
	createAssistantMessageEventStream,
	getInitialSystemMessage,
	getSystemMessageText,
	toToolDefinition,
	type AssistantMessageEvent,
	type Context,
} from "./agent/model-wire.ts";
export { type Api, type CacheRetention, type StopReason } from "./agent/types.ts";
export {
	type ImageContent,
	type TextContent,
	type ThinkingContent,
	type UserContent,
	type Tool,
	type ToolCall,
	type ToolDefinition,
	type ToolExecutionMode,
	type ToolResult,
	type ToolResultMessage,
	type Usage,
} from "./agent/types.ts";
// 设置的形状与默认值已随原 `config.ts` 并入 `types.ts`（原独立文件，曾短暂住过 agent.ts），
// 包对外的名字不变。原 `protocol.ts` 已随分层重构步 2 解散：它的域词汇各归属主（行与快照归
// session、模型选择归 llm、diff 归 tool、设置快照与审批政策归根 `types.ts`）；wire 信封曾住
// `@my-agent/case/protocol`，随该层退场回到本包 `wire.ts`（ADR-0046）。
// `RetrySettings` 的定义随票 01 归根 model-wire.ts（所有权归 ModelManager、ADR-0028）。
// `AGENT_HOME` / `APP_NAME` / `settingsPath` / `modelsPath` 已随步 5 端口化迁出 domain
// （§2.3）：home 的解析住组合根（@my-agent/app），文件名的 join 住 infra 的实现——domain
// 从此不知道「真实的 home」。
export {
	APPROVAL_TOOLS,
	DEFAULT_MODE_NAME,
	DEFAULT_BASH_SETTINGS,
	DEFAULT_GLOBAL_SETTINGS,
	normalizePath,
	resolvePath,
	stringListOrUndefined,
	type ConfigPatch,
	type GlobalSettings,
	type GlobalSettingsSnapshot,
	type QueueMode,
	type SettingsPatch,
} from "./agent/types.ts";
export type { RetrySettings } from "./agent/model-wire.ts";
// 端口声明（分层重构 spec §4；ADR-0034 起归一成 agent 根的一份 agent-repository.ts，ADR-0036 起
// 只剩一个接口）：domain 对存储只认自己声明的端口，infra 实现、组合根注入。
export {
	InvalidDirectoryError,
	UnknownSessionError,
	type AgentRepository,
} from "./agent/agent-repository.ts";
// 模型端口的归一文件（spec：模型端口；票 01：端口统一——`ModelPort.request(model, context, options)`
// 是唯一正路）：domain 对模型的兄弟端口，与存储端口并排、同级。接口声明住 agent 根的 model-port.ts；
// 实现随票 02 的机械半搬 infra（`createModelPort()`，与 AgentFileStore 同构）——domain 只声明端口，
// 组合根从 `@my-agent/infra` 构造注入，端口面与消费者不动。
export type { ModelPort } from "./agent/model-port.ts";
export type { ModelPortRequestOptions } from "./agent/model-wire.ts";
// ProjectInstructionFile 是 `collect` 的返回形状，与端口一并转出（类型本身住 agent 根的 types.ts，
// 随 2026-11-24 的合并从 instructions 子包迁入，ADR-0038）；`PROJECT_INSTRUCTION_FILES` 是认哪些文件名的政策，infra 的收集实现按它走
// ——加一家约定只改这一行。`InstructionsManager` 是这一段文本的唯一生产者：收取（转发端口的
// `collect`）与折段（32k 预算）都在它身上，与 `SkillManager` 同形（ADR-0048）。
export type { ProjectInstructionFile } from "./agent/types.ts";
export { InstructionsManager, PROJECT_INSTRUCTION_FILES } from "./agent/instructions/index.ts";
// 懒加载项目指示（ADR-0101）：标题常量与谓词是注入身的「读写两侧共用一份定义」——write 侧在
// instructions 子包套外框，读侧（快照过滤、标题派生、窗口之外的一切消费者）靠谓词认它，与
// `compactionSummaryOf` 同址同形。
export { NESTED_INSTRUCTIONS_TITLE, nestedInstructionOf } from "./agent/types.ts";
// skill 子包（ADR-0042）：磁盘约定（全局 `<agent home>/skills`、项目级 `.my-agent/skills`）、
// skill 子包的公开面是一只无状态的 `SkillManager`：清单折叠与 `/名字` 点名的提取都在它身上
// （全是实例方法）；磁盘约定（目录位置与文件名）随它一并出包，infra 的 `AgentFileStore` 按约定拼路径。
// `SKILL.md` 的解析与名字校验住 infra 的 `agent-repository.ts`——它们的消费者只有存储实现，这里不开
// 静态例外。
export { GLOBAL_SKILLS_DIR, PROJECT_SKILLS_DIR, SKILL_FILE_NAME, SkillManager } from "./agent/skill/index.ts";
// 技能的唯一形状住 agent 根的 types.ts（2026-11-24 自 skill 子包迁入）：`Skill` 是一份 `SKILL.md` 的全部事实（端口的收集面，prompt
// 折清单取名字、描述与相对路径；正文不进记录，点名只是让模型用 `read` 去读；作用域只是收集方的遍历顺序，不是字段）
// ——与 `ProjectInstructionFile` 的住址纪律同形。
export type { Skill } from "./agent/skill/index.ts";
// RetrySettings 已随 retry 簇迁入 types.ts、所有权归 ModelManager（ADR-0028 修正），
// `EngineSettings` 随 engine.json 退场，包对外的类型名不变。
// UI 簇已迁往客户端存储（ADR-0029）：UiSettingsManager、UI 类型与规范化器随簇退场。
export { ModelManager, type ModelManagerOptions } from "./agent/model/index.ts";
// 上下文阶梯自 2026-11-22 起住 context 子包（ADR-0037，2026-11-21 曾并入 session、ADR-0031）：
// 服务 `ContextManager` 跑阶梯并记录每一步（落盘经 AgentRepository 写 entry、摘要经构造收进的
// ModelPort，spec：模型端口——Summarize 接缝退场），编排层只解析设置值并递入、只发事件出口。
// 子包公开面收敛为两个作用对应的符号；三个 fact 类型内联进 `ContextOutcome`（字段名不变，事件
// 消费方零改动）。下面从 compaction / trim / clear / spill 实现文件直出的算法层函数是「smoke
// 测试缝」——不再是子包公开面，经根门面以这个身份继续可达（scripts 豁免守卫的既有先例，同
// `removeGate`），smoke 的 import 零改形。system prompt 拼装与项目指示各自住 systemprompt /
// instructions 两个平级子包（ADR-0038，曾同住 prompt 包、ADR-0032），两者的组合点在
// `Agent.prepareRequest` 里、不是公开面（ADR-0039 取消了中间文件）；公开面只有端口（见上）。
export { ContextManager } from "./agent/context/manager.ts";
export type {
	ContextManagerOptions,
	ContextOutcome,
	ContextRequest,
	RequestPrefix,
	SpillRequest,
} from "./agent/types.ts";
// 压缩决策半的算法层（smoke 测试缝）：触发、折叠准备与摘要产出，供演练直接驱动。
// 两段摘要指令文本随同一身份转出（spec：模型端口与 context 包收敛，Implementation Decision 6
// 的「逐字节不变」pin）：canned 假端口记录到的请求面对同一常量来源断言，避免 smoke 里硬编码副本。
// 摘要专用的 system prompt 已随 ADR-0100 退场——指令就是末尾那条 user 消息。
export {
	compact,
	checkpointBudgetFor,
	compactionThresholdFor,
	shouldCompact,
	SUMMARIZATION_PROMPT,
	UPDATE_SUMMARIZATION_PROMPT,
} from "./agent/context/compaction.ts";
// 纯测量住 context 包的叶子 `tokens.ts`（ADR-0100）：决策半与检查点组成半共用同一把尺子，
// 依赖是 compaction → checkpoint → tokens，没有环；包对外的名字不变。
export { estimateContextTokens, estimateTextTokens, estimateTokens } from "./agent/context/tokens.ts";
// 检查点四块的组成半（ADR-0100，「smoke 测试缝」）：拼装、选取、预算与降级、跨压缩续传的解析。
// 纯函数，不接进 `compact()`——那一步在 `compaction.ts`；这里只让 smoke 能直接驱动它。
export { buildCheckpoint, checkpointBlocksOf } from "./agent/context/checkpoint.ts";
// 截短与清空的决策半（smoke 测试缝）：不再是子包公开面，经根门面继续可达（spec：模型端口与
// context 包收敛）。截短的施加半（`ARG_KEEP_CHARS` / `ARG_TRIM_MARKER` 的用法）自 ADR-0106 起住
// session/ledger.ts——政策常量仍留根 types.ts，决策半与施加半都从它取。
export {
	ARG_KEEP_CHARS,
	ARG_TRIM_MARKER,
} from "./agent/types.ts";
export {
	ARG_TRIM_THRESHOLD_CHARS,
	ARG_TRIM_TOOLS,
	clearedToolResultText,
	describeToolCall,
} from "./agent/types.ts";
export { trimmableMessageIds } from "./agent/context/trim.ts";
export {
	clearableToolResultIds,
	isCacheProbablyExpired,
	isClearedToolResult,
	REFETCHABLE_TOOLS,
} from "./agent/context/clear.ts";
// 超大结果归档自 2026-11-22 随上下文策略一起搬进 context 包（ADR-0037）；2026-11-23 起写侧的判定
// 收进 `ContextManager.spillIfOversized`（ADR-0049），这里只剩归档路径推导（smoke 与 infra 的注释
// 用它核对布局）。落盘仍走 AgentRepository 的 `writeIfAbsent`。「smoke 测试缝」——不再是子包公开面，
// 经根门面继续可达。
export { spillPathFor } from "./agent/context/spill.ts";
// 写边界的两个上限随 `truncate` 的复用折进 `agent.ts` 的「写边界」一节。
export { boundToolContent, MAX_TOOL_RESULT_BYTES } from "./agent/agent.ts";
export type { ToolResultContent } from "./agent/types.ts";
// 模型行的公开词汇（ModelConfig / ModelOption / ModelInput / ModelSelection）与档位随类型归拢住
// 根 types.ts；wire 半（`Model` 纯记录、`createModel`、`ModelChoice`、档位表）住 model-wire.ts，
// 行与目录的管理词汇住 model 子包（ADR-0054）——包对外的名字不变。`unconfiguredStream`（占位流）
// 是编排逻辑，随词汇搬家住编排层（agent.ts）。
export {
	coerceModelConfig,
	DEFAULT_MODEL_NAME,
	isUnconfigured,
	modelFor,
	NEW_MODEL_DEFAULTS,
	placeholderModel,
	rowFor,
	rowOrPlaceholder,
} from "./agent/model/index.ts";
export {
	createModel,
	getSupportedThinkingLevelList,
	normalizeThinkingLevel,
	type Model,
	type ModelChoice,
} from "./agent/model-wire.ts";
export { unconfiguredStream } from "./agent/agent.ts";
// 设置组合的四个纯函数自 2026-11-22 起住编排层（原 settings.ts，ADR-0040）：调用方只有
// `Agent` 各方法里的现算与装配的 `assemble`，但 smoke-settings / smoke-sessions 也直接驱动这条
// 解析链，所以公开面照旧从本文件出。
// 快照的构造半（`sessionSnapshot` 一生只此一处）与用法加法也在这里（原 snapshot.ts，2026-11-22
// 并入，docs/notes.md 第九节）；`addUsage` / `EMPTY_USAGE` 出门面只为一件事——窗口客户端按同一个
// 加法增量折 usage。
export {
	addUsage,
	approvalToolsOf,
	createSessionAgent,
	defaultToolNames,
	EMPTY_USAGE,
	isBusyPhase,
	openAgent,
	readSessionSnapshot,
	resolveSettings,
	resumableOf,
	selectModelRow,
} from "./agent/agent.ts";
// 路径语义自 paths.ts 迁入根 types.ts（§2.3）；`sessionTranscriptPath` / `sessionMetaPath` 迁
// infra 的 agent-repository.ts（文件对命名规则是存储布局知识），`sessionsDir` / `setSessionsDir`
// 随端口注入消亡。
// 会话的值类型与服务的出口（ADR-0106 反转了 ADR-0035 的两半）：行词汇、树与施加半都回到 domain
// （session 包的 ledger.ts / branch.ts / title.ts），包对外的面因此多出整族行类型——infra 的端口实现
// 只把它们当 JSON 搬运，`SessionLedgerView` 仍是视图那一个形状。`fillSession` 保留为 load 的薄壳
// （smoke 与冷读的入口），只收 id；会话的文件名与目录是存储实现的布局知识（ADR-0110），不再从包面
// 出任何拼路径的函数——要路径的测试从 infra 取 `sessionTranscriptPath` / `sessionMetaPath`。
export {
	CURRENT_SESSION_VERSION,
	SessionManager,
	deriveTitle,
	fillSession,
	shortenTitle,
} from "./agent/session/session-manager.ts";
// 工作区登记（workspace.json / archive.json）的持有者与它的两个文件常量。会话文件不因工作区
// 改变：登记只记 id，归档是列表事实。
export {
	ARCHIVE_FILE,
	UnknownWorkspaceError,
	WORKSPACE_FILE,
	WorkspaceManager,
} from "./agent/workspace/manager.ts";
// 会话行的公开词汇（快照行、分支族）与袋的值类型 `Session` 住 agent 根的 types.ts（2026-11-24 自
// session 子包迁入；ADR-0043 的分工被「agent 包一份限界上下文」取代）。`SessionLedgerView` 与它们
// 现在同住一份，context 子包也从那里取（ContextManager 的进件）。
export { BRANCH_LABEL_MAX } from "./agent/types.ts";
// 用量汇总的离线加法与空值：infra 在重放时折整份文件（只走包入口，不走深路径），窗口与服务端
// 因此共用同一个口径（ADR-0098）。
export { addUsageSummary, EMPTY_USAGE_SUMMARY } from "./agent/types.ts";
// 侧栏的分组规则：服务端与窗口共用这一份（窗口必须自己分组——通道一帧只到达一行），所以它随行族
// 出包，两条路都不再各写一份。
export { groupSessionsByDirectory } from "./agent/types.ts";
export {
	type BranchGraph,
	type BranchList,
	type BranchNode,
	type SessionGroup,
	type Session,
	type SessionAppendResult,
	type SessionRecord,
	type SessionRecordPatch,
	type SessionRow,
	type Workspace,
	type WorkspaceManagerOptions,
	type WorkspaceRegistry,
} from "./agent/types.ts";
export { type SessionLedgerView } from "./agent/types.ts";
// 账本的行词汇（ADR-0106 自 infra 请回 domain）：八种 kind 的轮廓、收据与投影的入口。infra 的端口
// 实现经包门面取这些类型（只当 JSON 搬运）；`sessionViewOf`、`usageOf` 与树导航的纯函数供 smoke 直接
// 驱动（`usageOf` 是「袋上的用量 == 整份文件折出来的那份」这条断言的对照半）。
export {
	type ClearToolResultEntry,
	type CompactionEntry,
	type InstructionEntry,
	type LeafEntry,
	type MessageEntry,
	type SessionEntry,
	type SessionEntryBase,
	type SessionEntryReceipt,
	type TrimToolCallArgEntry,
	type UsageEntry,
} from "./agent/types.ts";
// 袋上的叶子位置是链尾的导数值（ADR-0112）：没有 `Session.leafId` 这一段，读者用 `leafIdOf`。
// `rawMessagesOf` 是「把一页行折成消息」的那一半：更早的历史页按原始历史渲染（不施加切口/截短/
// 清空），窗口客户端与 smoke 都直接用它。
export { leafIdOf, rawMessagesOf, sessionViewOf, usageOf } from "./agent/session/ledger.ts";
// 行种类的谓词：字面量与骨架 union 对 `.type` 的判别不可收窄，收窄只能靠它们（与行类型同一家）。
// infra 的诞生闸问「这一行是不是 user/assistant 消息」用的就是 `isMessageEntry`。
export {
	isClearToolResultEntry,
	isCompactionEntry,
	isInstructionEntry,
	isLeafEntry,
	isMessageEntry,
	isTrimToolCallArgEntry,
	isUsageEntry,
} from "./agent/session/ledger.ts";
export { branchGraphOf, sessionHistoryPageOf, subtreeTipOf } from "./agent/session/branch.ts";
export {
	type SessionDefaultSetting,
	type SessionManagerOptions,
} from "./agent/types.ts";
export { createSessionState } from "./agent/session-state.ts";
// 压缩检查点作为包在这些标签里的 user 消息穿过快照 `messages` 走上 wire，所以标签是 wire 事实：
// 客户端靠它们认出摘要。
export {
	COMPACTION_SUMMARY_PREFIX,
	COMPACTION_SUMMARY_SUFFIX,
	compactionSummaryOf,
} from "./agent/types.ts";
export { recordedSelectionOf } from "./agent/session/session-manager.ts";
export {
	type BashSettings,
	type ExecutedToolCallBatch,
	type ModeSettings,
	type BeforeToolCallResult,
	createToolManager,
	fillTools,
	narrowToKnown,
	ToolManager,
	type ToolDefaults,
	type ToolDefaultsPatch,
} from "./agent/tool/index.ts";
// 工具自用的形状住 agent 根的 types.ts（2026-11-24 自 tool 子包迁入）——包对外的名字不变。
export { type ToolManagerOptions, type ToolState } from "./agent/types.ts";
export {
	DIFF_CONTEXT,
	DIFF_MAX_ROWS,
	DIFF_TEXT_MAX_ROWS,
	diffText,
	fileDiff,
} from "./agent/tool/diff.ts";
export { type DiffLine, type FileDiff } from "./agent/types.ts";
export { type DiffOptions } from "./agent/types.ts";
export { defaultLauncher } from "./agent/tool/shell.ts";
export { type Launcher } from "./agent/types.ts";

// `prepareCompaction` 是决策半的演练缝（ADR-0037 自 session 包拆回 context；ADR-0106 起对账本此刻
// 的投影 `messages` 作答，行地址骑在每条消息的 `id` 上），smoke 直接驱动它——同为「smoke 测试缝」，
// 不再是子包公开面。
export { prepareCompaction } from "./agent/context/compaction.ts";
