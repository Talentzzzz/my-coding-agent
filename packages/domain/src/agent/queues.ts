// 队列的两个词汇（`QueuedPrompt` / `PromptBehavior`）自 2026-11-22 类型归拢起住根 types.ts 的编排节；
// 这里只留队列本身。
import type { QueueMode, QueuedPrompt, UserContent } from "./types.ts";

/**
 * 带有取走宽度的待处理消息队列。
 *
 * 队列属于接收消息的 session；引擎在自己的取走点直接读它，因为两者在同一个进程里，中间不需要缝。
 *
 * 它装的是**内容**（`UserContent`），不是消息：`Message` 要到取走的那一刻才成立——它的时间戳由
 * {@link Agent.drainTranscribed} 在取走点盖上（ADR-0002、ADR-0092），而盖章需要账本，入队处手里
 * 没有。于是入队这一步不必打开会话文件，队列也不必替一条还没写下的消息保管一个时刻。
 */
export class PendingMessageQueue {
	private contents: UserContent[] = [];
	public mode: QueueMode;

	constructor(queueMode: QueueMode) {
		this.mode = queueMode;
	}

	/** 有多少条内容在等。composer 展示的深度就是 follow-up 队列的。 */
	get size(): number {
		return this.contents.length;
	}

	/**
	 * 等待中的消息按 wire 携带的形式：只有文本。
	 *
	 * 这是队列变更发布的读取面——`queue_update`、`status` 帧和快照都带它——这样窗口看到的是队列
	 * 本身，而不是它的一个计数。没有时间戳可带：那要等取走点盖章，而那之前它还不是一条消息。
	 */
	previews(): QueuedPrompt[] {
		return this.contents.map((userContent) => ({ text: promptText(userContent) }));
	}

	enqueue(userContent: UserContent): void {
		this.contents.push(userContent);
	}

	/** 取走当前取走宽度选中的内容，其余留下。 */
	drain(): UserContent[] {
		const drained =
			this.mode === "all" ? this.contents.slice() : this.contents.slice(0, 1);
		this.contents = this.contents.slice(drained.length);
		return drained;
	}

	clear(): void {
		this.contents = [];
	}
}

/** 排队内容的文本，与 {@link Agent.userMessageOf} 折出的那条消息正文同形：字符串去首尾空白，blocks 原样拼。 */
function promptText(userContent: UserContent): string {
	if (typeof userContent === "string") return userContent.trim();
	let text = "";
	for (const block of userContent) {
		if (block.type === "text") text += block.text;
	}
	return text;
}
