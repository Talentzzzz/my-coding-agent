// @my-agent/infra 的类型之家（2026-11-29 自 agent-repository.ts 拆出）：构造 options 是包的
// 公开面，src/index.ts 从这里转发；七种 entry JSON、已解析行索引与子树描述是账本实现的私有词汇
// （ADR-0035：JSON 词汇是 infra 的私有实现），只为跨文件共享而导出，不进包门面。
import type { Message, Usage } from "@my-agent/domain";

/** {@link AgentFileStore} 的构造 options：home JSON 文件族、技能全局根所在的 agent home 与会话文件对的 store 目录，绝对路径。 */
export interface AgentFileStoreOptions {
	home: string;
	storeDir: string;
}

// ============================================================================
// 会话账本的 JSON 词汇（ADR-0035 起是 infra 的私有实现）
//
// jsonl 的每一行就是一只 JSON，所以七种 kind 都以 `Json` 命名：名字说的是它在盘上的形状，不是
// 表格的一行。这也把它与协议层的 `SessionRow`（侧栏的一行会话）分开——两者不是同一件东西。
// ============================================================================

/** 七种 JSON 共有的骨架：id 即地址，parentId 把它们串成一棵树。 */
export interface SessionJsonBase {
	type: string;
	id: string;
	parentId: string | null;
	timestamp: string;
}

export interface MessageJson extends SessionJsonBase {
	type: "message";
	message: Message;
}

export interface CompactionJson extends SessionJsonBase {
	type: "compaction";
	summary: string;
	/** 模型仍然看得见的第一条行；它之前的一切都折进了 `summary`。 */
	firstKeptEntryId: string;
	tokensBefore: number;
	/** 生成摘要那次调用的 usage，若可知。 */
	usage?: Usage;
}

/**
 * 本构建从视图中清出的 tool result 的记录。
 *
 * result 留在文件里——这个格式从不重写一行——所以记录只指名它们，由投影施加。形状与压缩相同：
 * 一条改变更早行含义而不改变其本身的行，这让文件保持完整记录、会话视图保持它的一个投影。
 */
export interface ClearToolResultJson extends SessionJsonBase {
	type: "clear_tool_result";
	/** 本记录清空其 result 的行：仍在文件里，不再在视图里。 */
	clearedEntryIds: string[];
	/** 清空前的预估 prompt 大小，让记录说明自己值多少。 */
	tokensBefore: number;
}

/**
 * 本构建在视图中截短 tool call 参数的记录。
 *
 * 与 clear 相同的决策形状：参数在文件里保持完整——这个格式从不重写一行——记录指名其记录参数被
 * 截短的消息行，由投影施加。`write` 或 `edit` 携带的重正文活在它们改的文件里；视图只保留足以说明
 * 写了什么、写到哪的部分。
 */
export interface TrimToolCallArgJson extends SessionJsonBase {
	type: "trim_tool_call_arg";
	/** 本记录截短其记录参数的消息行。 */
	trimmedEntryIds: string[];
	/** 截短前的预估 prompt 大小，让记录说明自己值多少。 */
	tokensBefore: number;
}

/**
 * 对话移动位置的记录：`moveLeaf` 把叶子留在哪里，位置真的移动时才写入。
 *
 * 追加本身就推进叶子、不需要记录——文件最后一条就是位置——所以这个行是唯一的例外，它让一次移动
 * 活得比创建它的进程更久。和每条状态行一样，它不是会话记录：它不产生任何消息，新读者重放它来把
 * 叶子放回对话去过的位置。
 */
export interface LeafJson extends SessionJsonBase {
	type: "leaf";
	/** 对话移动到的位置：一个行 id，null 表示「第一条之前」。 */
	leafId: string | null;
}

/**
 * 不拥有消息行的模型开销记录：本会话里引擎从未挂到 assistant 消息上的 usage。
 *
 * 这个种类存在的意义，是让没有自己消息的开销有地方落脚——会话属于另一个文件的 run、为压缩写的
 * 摘要——`operation` 按读者会问的方式指名这笔开销。usage 行是钱，不是对话：它不产生任何消息，并且
 * 按文件顺序跨所有分支计数，因为在被放弃的树路径上烧掉的 token 同样烧掉了。未知的 `operation`
 * 按普通 usage 读取而不是拒绝——与文件对未知种类的前向兼容规则相同。
 */
export interface UsageJson extends SessionJsonBase {
	type: "usage";
	/** 开销归因于什么，按写入方命名。 */
	operation: string;
	/** 开销运行的模型行，按其名字。 */
	model: string;
	usage: Usage;
}

/**
 * 一行懒加载的项目指示（第七种）：`read` / `write` / `edit` 碰过 `cwd` 之下的某个目录之后（不论
 * 执行成败），那个目录链上还没加载过的指示文件被折进对话（ADR-0101）。
 *
 * 它是**状态行**，与压缩、清空、截短同族：不产生「一条消息行」的身份（投影出来的 user 消息没有
 * `id`），但贡献一条属于对话历史的内容。`text` 已经带好 `<system-reminder>` 外框——外框是 domain 的
 * 政策（`instructions/manager.ts`），本实现不认识那个标签，只把 `text` 变成一条消息。`absPath` 是
 * 「哪些目录已经加载过」的判定键，它也是这行在视图里的投影（`loadedInstructions`）。
 */
export interface InstructionJson extends SessionJsonBase {
	type: "instruction";
	/** 加载的是哪一份文件，绝对路径——去重键，也是视图 `loadedInstructions` 的元素。 */
	absPath: string;
	/** 已带 `<system-reminder>` 外框的正文，落账原样。 */
	text: string;
}

/**
 * 一行 JSON 可能的形状：七种本构建认识的 kind，或一个更年轻的构建写下的行——后者按骨架原样穿过，
 * 携带它自己的一切字段。判定 kind 时以谓词收窄（字面量与骨架 union 对 `.type` 的判别不可收窄）。
 */
export type SessionJson =
	| MessageJson
	| CompactionJson
	| ClearToolResultJson
	| TrimToolCallArgJson
	| LeafJson
	| UsageJson
	| InstructionJson
	| SessionJsonBase;

// ============================================================================
// 读路径的私有形状
// ============================================================================

/** 一个 stem 的两个文件，按 store 扫描所见。 */
export interface SessionFilePair {
	absJson?: string;
	absJsonl?: string;
}

/** 一次重放产出的行（jsonl 每行一只 JSON）与随它算好的树索引——现读现析，不缓存。 */
export interface JsonIndex {
	jsons: SessionJson[];
	byId: Map<string, SessionJson>;
	/** 每一行已有的孩子数（一切行种类都算）：追加收据的 `branched` 由此 O(1) 作答。 */
	childCounts: Map<string, number>;
	/** 记录的叶子：leaf 行按它指名的位置解析，其余每种行靠被追加这件事就是位置。 */
	leafId: string | null;
}

/** 一行之下的子树的总和，供分支图与 tip 用。 */
export interface SubtreeDescription {
	/** 行下方最新的 tip，没有后续时就是行本身。 */
	tip: string;
	/** 可达一条消息行时为 true，这是孩子算作真实延续的条件。 */
	message: boolean;
}
