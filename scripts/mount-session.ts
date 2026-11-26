// 手工把一个 session 挂到编排层的表上，供那些不需要 open 就要拿到 session 的 smoke 使用。
//
// 生产路径从不这么做：`Agent` 的入口会验证 id 对着磁盘上的会话记录，并经由编排层自己的配置
// 读取其设置。而 smoke 希望预先知道 session 的 id，所以这里替它走完两步：构建会话 bag 并让它
// 出生（ADR-0021：会话随第一条消息存在），经由与生产装配相同的门把它挂到编排层上。编排层随后
// 像对待其他 session 一样服务它，因为它应答的每个调用都会指名这个 id。
//
// 设置不属于 mount 可选的范围：配置归编排层所有，一份配置服务进程内的所有 session。想要自己
// 设置的 smoke——自己的 gate、自己的行——要在装配之前把配置种到它注入的 agentRepository
// （ADR-0036 的唯一存储端口）背后的文件里，它挂载的每个 session 都会经由那里读取。模型行同理：
// 会话打开在哪一行是「记录的选择 → 设置默认行 → 第一行」的现算答案，这里的出生消息不点名任何一行。
import { type Agent, type Session, createSession } from "@my-agent/domain";
import { internalsOf } from "./agent-internals.ts";

export interface MountOptions {
	/** session 的工具在其中解析的工作目录，也是其头部声明它所在的位置。 */
	root: string;
}

/** 挂载后的 session：每个调用指名的 id、其背后的会话袋。 */
export interface MountedSession {
	id: string;
	session: Session;
}

/**
 * 把一个 session 种入编排层的表并让它出生。
 *
 * session 处于 idle——正如 `createAndPrompt` 只返回 id 而不持有它，需要会话被运行着的调用方
 * 以自己的运行把它带进表。
 */
export async function mountSession(agent: Agent, options: MountOptions): Promise<MountedSession> {
	// store 目录是 agent 背后那份 agentRepository 自己的（分层重构 §4.1 的布局契约半）——挂载落进
	// 与它的其他会话同一个 store，袋的诞生命名从那里拼出。
	const session = createSession(options.root, internalsOf(agent).sessionManager.storeDir);
	// 出生（ADR-0021）：一条 user 消息落盘，`.json` 与 `.jsonl` 同时诞生——编排层按 id 现开
	// 文件，不经此步，挂载后的第一次 prompt / snapshot 都会被拒绝。
	internalsOf(agent).sessionManager.appendMessage(session, {
		role: "user",
		content: [{ type: "text", text: "the mounted session's birth message" }],
		timestamp: 1,
	});
	// 走入口，而不是组装后收养：session 经由与生产组装相同的门进入编排层，smoke 不会种下它不知道
	// 的东西——其上组装的服务都是它自己的，这正是 mount 不可见的原因。
	// 这扇门是 class-private（`hold` / `createAndPrompt` 是 host 会拼写的动词），所以 mount 和其他
	// 私有半区一样直达它。袋子自带工作目录，mount 的 `root` 就落在那里。
	const door = agent as unknown as {
		assembleAgentStateBySession(options: { session: Session }): Promise<unknown>;
	};
	await door.assembleAgentStateBySession({ session });
	return { id: session.sessionId, session };
}
