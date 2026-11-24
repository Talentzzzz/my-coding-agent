// @my-agent/infra 的自有类型（自 session-store.ts 与 home-json.ts 搬出）：两个存储实现的构造
// options。store 类留在各自的实现文件；类型声明集中在这一份文件，src/index.ts 从这里转发。

/** {@link SessionFileStore} 的构造 options：会话文件对所在的扁平 store 目录，绝对路径。 */
export interface SessionFileStoreOptions {
	/** store 根——`<id>.jsonl` 与 `<id>.json` 并排所在的目录。组合根递 `<settingsHome>/sessions`。 */
	storeDir: string;
}

/** {@link HomeJsonStore} 的构造 options：文件族所在的 agent home，绝对路径。 */
export interface HomeJsonStoreOptions {
	home: string;
}

/** {@link SkillStore} 的构造 options：全局技能根 `<home>/skills` 所在的 agent home，绝对路径（ADR-0042）。 */
export interface SkillStoreOptions {
	home: string;
}

/** {@link AgentFileStore} 的构造 options：home JSON 文件族所在的 agent home 与会话文件对的 store 目录，绝对路径。 */
export interface AgentFileStoreOptions {
	home: string;
	storeDir: string;
}
