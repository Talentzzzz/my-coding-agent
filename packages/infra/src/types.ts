// @my-agent/infra 的类型之家（2026-11-29 自 agent-repository.ts 拆出；ADR-0106 起账本行词汇回到
// domain，本文件只剩实现自己的形状）：构造 options 与一个 stem 两个文件那一对（transcript / meta）
// 的词汇都从这里出，src/index.ts 转发公开的那一份。
import type { SessionEntry, SessionRecord } from "@my-agent/domain";

/** {@link AgentFileStore} 的构造 options：home JSON 文件族、技能全局根所在的 agent home 与会话文件对的 store 目录，绝对路径。 */
export interface AgentFileStoreOptions {
	home: string;
	storeDir: string;
}

/**
 * 一个 stem 的两个文件，按 store 扫描所见：`.jsonl` 是 transcript（只会追加的行流），`.json` 是
 * meta（身份与当前选择，整份原子重写）。
 */
export interface SessionFilePair {
	absTranscript?: string;
	absMeta?: string;
}

/** `.jsonl` 的全部内容：只会追加、按行重放的行流——一个会话说过什么全在这一份里。 */
export type SessionTranscript = SessionEntry[];

/**
 * `.json` 的盘上形状：domain 的 `SessionRecord` 加上文件对自己的**创建时刻**（ADR-0109）。
 *
 * 创建时刻是文件的事实，不是 domain 的字段：domain 的 `SessionRecord` 不声明它，本实现在诞生写对
 * 时盖下、之后每次重写沿用。
 */
export interface SessionMeta extends SessionRecord {
	/** session 创建时的 ISO 时间戳。 */
	timestamp: string;
}
