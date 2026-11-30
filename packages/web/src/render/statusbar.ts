import { element } from "../dom.ts";
import type { UsageTotals } from "@my-agent/domain";
import type { StatusState } from "../types.ts";

/**
 * composer 下面的一行。
 *
 * 它恰好携带三个数字，全是这个会话花掉的 token：会话总计、整个会话里 provider 由自己缓存服务的
 * 提示占比、模型上下文窗口有多满。三个都是扫一眼就读的，且都不是控件，所以它们坐在 composer
 * 下面而不是阅读对话的头部里。
 *
 * 三个无条件绘制。过去服务端不应答时这一行会清空它们，理由是过时的百分比比没有更糟 —— 但
 * token 计数不是关于服务端的声明，它是本窗口最后一次看到这个会话做的事，清掉它是为了不显示
 * 过时的东西而丢掉一个真实的事实。死通道是另一个事实，由侧栏的连接指示器单独报告，那里不需要
 * 窗口忘掉它所知道的。
 *
 * 数字由 infra 在重放时折进 `UsageTotals`（ADR-0098）；这里只格式化，不求和。
 */
export class StatusBar {
	readonly element: HTMLElement;
	private readonly total: HTMLElement;
	private readonly cache: HTMLElement;
	private readonly context: HTMLElement;
	private readonly meterFill: HTMLElement;

	constructor() {
		this.element = element("div", "status-bar");
		this.total = element("span", "status-stat");
		this.cache = element("span", "status-stat");
		this.context = element("span", "status-stat");
		this.meterFill = element("span", "status-meter-fill");
		const meter = element("span", "status-meter");
		meter.append(this.meterFill);
		// 上下文读数和它的条是一组，因为条只关于那个数字：它坐在自己度量的数字右侧。另外两个读数
		// 各占一席，这一行从左到右分成三等份：总计、缓存、上下文。
		const group = element("span", "status-group");
		group.append(this.context, meter);
		this.element.append(this.total, this.cache, group);
	}

	render(statusState: StatusState): void {
		this.element.dataset.state = "up";

		const usage = statusState.usage;
		this.total.textContent = usage.totalTokens > 0 ? `total ${formatTokens(usage.totalTokens)}` : "total —";
		this.total.title =
			usage.totalTokens > 0
				? `${formatTokens(usage.uncachedInput)} uncached input, ` +
					`${formatTokens(usage.cacheRead)} read from cache, ${formatTokens(usage.output)} output`
				: "no request has been made yet";

		const hit = usage.cacheHitRate;
		// 这个席位读的是**会话的总计**，不是单次请求。按请求的读数会随每个回合的形状来回摆 ——
		// 每个携带大块新内容（工具结果、文件读取）的请求按定义几乎全是未缓存 token，所以数字摆动，
		// 而对话其实被缓存得很好 —— 看着这一行的人想知道的是这段对话的缓存是否正常工作，这正是
		// 终身比率回答的问题。按请求的数字留在总计席位的 tooltip 里，账单在那里。
		this.cache.textContent = hit === undefined ? "cache —" : `cache ${Math.round(hit * 100)}%`;
		this.cache.title =
			hit === undefined
				? "no request has been made yet"
				: `${Math.round(hit * 100)}% of the session's ${formatTokens(promptTokens(usage))} prompt tokens ` +
					`came from the provider's cache — ${formatTokens(usage.cacheRead)} read, ` +
					`${formatTokens(usage.uncachedInput)} uncached`;

		const percent = usage.contextWindow > 0 ? Math.min(100, (usage.contextTokens / usage.contextWindow) * 100) : 0;
		this.context.textContent =
			usage.contextWindow > 0 ? `context ${Math.round(percent)}%` : "context —";
		this.context.title =
			usage.contextWindow > 0
				? `${formatTokens(usage.contextTokens)} of ${formatTokens(usage.contextWindow)} tokens`
				: "no request has been made yet";
		this.meterFill.style.width = `${percent.toFixed(1)}%`;
		this.element.classList.toggle("warn", percent > 75);
	}
}

/**
 * 会话提示的 token 总数：缓存命中率的分母。
 *
 * 汇总不单存这个和（`totalTokens` 还含输出），所以在这里由它唯一的一处算法拼出：未缓存输入加
 * 缓存读取。命中率本身是汇总里折好的 0–1 原始比值。
 */
function promptTokens(usageTotals: UsageTotals): number {
	return usageTotals.uncachedInput + usageTotals.cacheRead;
}

function formatTokens(count: number): string {
	if (count < 1000) return String(count);
	if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}
