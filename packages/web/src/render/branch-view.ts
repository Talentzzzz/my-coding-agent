import { element } from "../dom.ts";
import type { BranchGraph, BranchNode, BranchViewOptions } from "../types.ts";

/*
 * 分支页：**主 list 平铺成一条横线，从左往右画，离开它的路挂在各节点的下面** —— 列 = 右边一个
 * 节点，行 = 另一条路。
 *
 * 图就是协议的 `BranchGraph` 本体，窗口不折叠：`main` 是正在读的那条路，`branches` 各自带挂载点。
 * 主 list 永远画出，即使什么都没派生过：没有分支的对话仍然有它的问题，而"我想回到哪个问题"正是
 * 这个页面回答的问题。一条分支是挂在它离开的节点下面的节点链，祖先的路先到，所以挂载点在处理时
 * 总已放好。
 *
 * 交互是原型定下的两拍：点击节点只是**选中**，固定头部的按钮才移动会话并回到对话。主链上的节点
 * 回退到它自己（落点随后顺到它产出的回答，那一步归调用者），分支上的节点沿它走到那条路停下的
 * 地方 —— 页面本身不带任何说明文字：节点就是全部的解释。
 *
 * 画布表现得像地图而不是滚动盒：层只带一个 `translate` 和一个 `scale`，按住直接移动 translate，
 * 滚轮平移。平移没有范围前提：比窗口小的地图照样能拖。
 */

const NODE_W = 268; // 卡片宽度。
const STEP_X = 300; // 下一个节点再向右多少。
const DOT_R = 4.5; // 线上的圆点。
const DOT_X = 12; // 圆点距其卡片左缘的距离。
const PAD = 24; // 图被装下时四周保留的空隙。
const ZOOM_MIN = 0.4;
const ZOOM_MAX = 3;
/** 卡片和头部条目都显示的短 id：条目 id 的前几个字符。 */
const SHORT_ID = 7;
const SVG_NS = "http://www.w3.org/2000/svg";

/** 一个已布局的节点：图上的一个 user 消息，放在网格里。 */
interface LaidNode {
	node: BranchNode;
	depth: number;
	lane: number;
	/** 主 list 上的节点为 true，画实线、亮圆点。 */
	onMain: boolean;
}

/** 一条已布局的分支 list：挂载点加上它自己的节点链。 */
interface LaidList {
	attach: LaidNode;
	nodes: LaidNode[];
}

interface Layout {
	nodes: LaidNode[];
	byId: Map<string, LaidNode>;
	lists: LaidList[];
	width: number;
	height: number;
}

/** 分支页，以及固定头部自己的分支工具行。 */
export class BranchView {
	/** 页面本身：平移缩放视口，上面没有任何东西。 */
	readonly element: HTMLElement;
	/** 住在固定头部、标题之下的工具行。 */
	readonly toolsBar: HTMLElement;

	private readonly options: BranchViewOptions;
	private readonly viewport = element("div", "graph-viewport");
	private readonly zoomLayer = element("div", "graph-zoom");
	private readonly zoomValue = element("span", "zoom-value", "100%");
	private readonly back: HTMLButtonElement;
	private readonly zoomOut: HTMLButtonElement;
	private readonly zoomIn: HTMLButtonElement;
	private readonly zoomFit: HTMLButtonElement;

	private graph: BranchGraph | undefined;
	private streaming = false;
	/** 页面是否是屏幕上的那一个；绘制等它，因为装下需要尺寸。 */
	private open = false;
	private zoom = 1;
	/** 层的平移量，视口像素 —— 平移的全部。 */
	private x = PAD;
	private y = PAD;
	/** 页面已选中但尚未应用的节点；从叶子所在的那一个开始。 */
	private selected: string | undefined;
	private laid: Layout | undefined;

	/** 平移簿记：按压开始的位置，以及它开始时的平移量。 */
	private drag: { x: number; y: number; atX: number; atY: number } | undefined;
	private dragged = false;

	constructor(branchViewOptions: BranchViewOptions) {
		this.options = branchViewOptions;
		this.viewport.append(this.zoomLayer);
		this.element = element("div", "branch-view");
		this.element.append(this.viewport);

		this.zoomOut = element("button", "zoom-button", "−", { type: "button", title: "缩小" });
		this.zoomIn = element("button", "zoom-button", "＋", { type: "button", title: "放大" });
		this.zoomFit = element("button", "zoom-button", "适应", { type: "button", title: "缩放到刚好装下并居中" });
		this.back = element("button", "back-button", "回到对话", { type: "button" });
		const zoomGroup = element("div", "zoom-group");
		zoomGroup.append(this.zoomOut, this.zoomValue, this.zoomIn, this.zoomFit);
		this.toolsBar = element("div", "branch-tools");
		this.toolsBar.append(element("span", "header-spacer"), zoomGroup, this.back);
		// 工具行属于分支页；页面显示时它才显示，之前绝不。
		this.toolsBar.hidden = true;

		this.zoomOut.addEventListener("click", () => this.zoomAt(this.zoom / 1.2));
		this.zoomIn.addEventListener("click", () => this.zoomAt(this.zoom * 1.2));
		this.zoomFit.addEventListener("click", () => this.homeZoom());
		this.back.addEventListener("click", () => this.applySelection());

		this.viewport.addEventListener("pointerdown", (event) => {
			if (event.button !== 0) return;
			this.drag = { x: event.clientX, y: event.clientY, atX: this.x, atY: this.y };
			this.dragged = false;
		});
		this.viewport.addEventListener("pointermove", (event) => {
			if (this.drag === undefined) return;
			const dx = event.clientX - this.drag.x;
			const dy = event.clientY - this.drag.y;
			// 小于 4px 仍算"按压"；超过它按压变成平移，捕获指针让拖动在视口外也能持续跟踪。
			if (!this.dragged && Math.abs(dx) + Math.abs(dy) < 4) return;
			if (!this.dragged) {
				this.dragged = true;
				this.viewport.classList.add("panning");
				this.viewport.setPointerCapture(event.pointerId);
			}
			this.x = this.drag.atX + dx;
			this.y = this.drag.atY + dy;
			this.applyTransform();
		});
		// 松开是把从未拖动的按压变成点击的地方：由指针决定，而不是 `click` 事件 —— 否则一次平移会
		// 以选中它停下的卡片收场。
		window.addEventListener("pointerup", (event) => {
			if (this.drag === undefined) return;
			const wasDrag = this.dragged;
			this.drag = undefined;
			this.dragged = false;
			this.viewport.classList.remove("panning");
			if (wasDrag || !(event.target instanceof Element)) return;
			const card = event.target.closest<HTMLButtonElement>(".gnode");
			if (card !== null && !card.disabled) this.select(card.dataset.id);
		});
		window.addEventListener("pointercancel", () => {
			this.drag = undefined;
			this.dragged = false;
			this.viewport.classList.remove("panning");
		});
		// 滚轮是地图的另一只手：Ctrl / ⌘ 在指针下缩放，裸滚轮 —— 或触控板双指滑动 —— 平移。
		// 两者都没有可耗尽的滚动范围。
		this.viewport.addEventListener(
			"wheel",
			(event) => {
				event.preventDefault();
				if (event.ctrlKey || event.metaKey) {
					this.zoomAt(this.zoom * (event.deltaY < 0 ? 1.12 : 1 / 1.12), event.clientX, event.clientY);
					return;
				}
				this.x -= event.deltaX;
				this.y -= event.deltaY;
				this.applyTransform();
			},
			{ passive: false },
		);
		// 一张卡片上按两下：一个手势里完成选中和应用 —— "就它了"。
		this.viewport.addEventListener("dblclick", (event) => {
			if (!(event.target instanceof Element)) return;
			const card = event.target.closest<HTMLButtonElement>(".gnode");
			if (card === null || card.disabled) return;
			this.select(card.dataset.id);
			this.applySelection();
		});
	}

	/**
	 * 折入最新的分支图。
	 *
	 * 什么都不动时很便宜：图只在基线上变化，所以未变的引用只花一次比较。页面隐藏期间变化的图
	 * 在进入时绘制，那也是唯一能测量视口的时刻。
	 */
	render(graph: BranchGraph | undefined, streaming: boolean): void {
		const changed = graph !== this.graph;
		this.graph = graph;
		if (changed) this.selected = graph?.main.at(-1)?.entryId;
		if (streaming !== this.streaming) {
			this.streaming = streaming;
			this.paintTools();
		}
		if (!changed) return;
		if (this.open) {
			this.paint();
			this.homeZoom();
		}
	}

	/** 显示页面：画最新的图、装下它、把工具行放进头部。 */
	enter(): void {
		this.open = true;
		this.toolsBar.hidden = false;
		this.paint();
		this.homeZoom();
	}

	leave(): void {
		this.open = false;
		this.toolsBar.hidden = true;
	}

	/**
	 * 重读样式表的几何并重画，应对图无法报告的变化。
	 *
	 * 卡片的高度和所在的行是 token（`cardMetrics`），唯一移动它们的是窗口的字号设置 —— 那不是
	 * 一张新图，所以 `render` 的那一次比较会跳过绘制，让每张卡片保持滑块移动前的高度。未打开的
	 * 页面什么都不需要：`enter` 会在进来时绘制。
	 */
	remeasure(): void {
		if (this.open) this.paint();
	}

	// ------------------------------------------------------------------ 绘制

	private paint(): void {
		const graph = this.graph;
		if (graph === undefined || graph.main.length === 0) {
			// 没有图就没有图：页面空等第一个问题落地。
			this.zoomLayer.replaceChildren();
			this.laid = undefined;
			this.paintTools();
			return;
		}

		const metrics = cardMetrics(this.viewport);
		const laid = (this.laid = layout(graph, metrics));

		const svg = document.createElementNS(SVG_NS, "svg");
		svg.setAttribute("class", "graph-svg");
		svg.setAttribute("width", String(laid.width));
		svg.setAttribute("height", String(laid.height));

		const colors = laneColors();
		const dotX = (depth: number) => depth * STEP_X + DOT_X;
		const dotY = (lane: number) => lane * metrics.lane + metrics.lane / 2;

		const drawEdge = (d: string, lane: number, solid: boolean): void => {
			const edge = document.createElementNS(SVG_NS, "path");
			edge.setAttribute("d", d);
			edge.setAttribute("fill", "none");
			edge.setAttribute("stroke", colors[lane % colors.length] ?? "currentColor");
			edge.setAttribute("stroke-width", "1.6");
			edge.setAttribute("stroke-opacity", solid ? "1" : "0.4");
			svg.append(edge);
		};

		// 路 = 一条横线：主 list 与每条分支 list 的相邻节点之间，一条水平边。
		const rows: LaidNode[][] = [
			laid.nodes.filter((node) => node.onMain),
			...laid.lists.map((list) => list.nodes),
		];
		for (const row of rows) {
			for (let at = 1; at < row.length; at += 1) {
				const from = row[at - 1]!;
				const to = row[at]!;
				drawEdge(
					`M${dotX(from.depth) + DOT_R},${dotY(from.lane)} H${dotX(to.depth) - DOT_R}`,
					to.lane,
					from.onMain,
				);
			}
		}

		// 挂载边：从挂载节点沿主干跑到分支自己那一列之前的空隙，从空隙落下，再向右拐进卡片。
		// 空隙 —— 父列的卡片在 `NODE_W` 处结束、分支列的卡片从下一步开始之间 —— 是主干行之下没有
		// 卡片会占据的唯一一条 x 带，所以下降绝不会切在卡片背后。扇形从空隙右缘往回数，所以更晚的
		// 兄弟总是从更早兄弟的进入路径**左侧**下降，两者永不相交；超出空隙宽度时，下降共享最左的
		// 行而不是另开。
		laid.lists.forEach((list, index) => {
			const to = list.nodes[0];
			if (to === undefined) return;
			const from = list.attach;
			const ax = dotX(from.depth) + DOT_R;
			const ay = dotY(from.lane);
			const by = dotY(to.lane);
			const bx = dotX(to.depth) - DOT_R;
			const gapLeft = from.depth * STEP_X + NODE_W + 4;
			const gapRight = (from.depth + 1) * STEP_X - 16;
			const drop = Math.max(gapRight - (index % 12) * 6, gapLeft);
			const pre = 14;
			const sign = by > ay ? 1 : -1;
			drawEdge(
				`M${ax},${ay} H${drop - pre}` +
					` Q${drop},${ay} ${drop},${ay + sign * 10}` +
					` V${by - sign * 10}` +
					` Q${drop},${by} ${drop + 10},${by}` +
					` H${bx}`,
				to.lane,
				false,
			);
		});

		for (const node of laid.nodes) {
			const color = colors[node.lane % colors.length] ?? "currentColor";
			const dot = document.createElementNS(SVG_NS, "circle");
			dot.setAttribute("cx", String(dotX(node.depth)));
			dot.setAttribute("cy", String(dotY(node.lane)));
			dot.setAttribute("r", String(node.node.entryId === this.selected ? DOT_R + 1.5 : DOT_R));
			dot.setAttribute("fill", node.onMain ? color : "none");
			dot.setAttribute("stroke", color);
			dot.setAttribute("stroke-width", "1.8");
			dot.setAttribute("stroke-opacity", node.onMain ? "1" : "0.6");
			svg.append(dot);
		}

		const currentId = graph.main.at(-1)?.entryId;
		const htmlElementList: HTMLElement[] = laid.nodes.map((node) => {
			const card = element("button", "gnode", undefined, { type: "button", "data-id": node.node.entryId });
			card.style.left = `${node.depth * STEP_X}px`;
			card.style.top = `${dotY(node.lane) - metrics.node / 2}px`;
			card.style.width = `${NODE_W}px`;
			card.style.height = `${metrics.node}px`;
			// 没有 `title`：卡片就是页面关于一条路要说的一切，悬停时把消息再展开一遍会盖住树 ——
			// 而树正是页面存在的理由。
			if (node.node.entryId === currentId) card.dataset.current = "";
			if (node.node.entryId === this.selected) card.dataset.selected = "";
			if (node.onMain) card.dataset.onPath = "";

			// 开场没有文字的问题（比如只带了图）用短 id 指名：卡片只有一行，没有名字的卡片是树上
			// 的一个洞。
			const label = element("span", "lbl", node.node.preview.length > 0 ? node.node.preview : shortId(node.node.entryId));
			const meta = element("span", "meta");
			meta.append(element("span", undefined, shortId(node.node.entryId)));
			if (node.node.entryId === currentId) meta.append(element("span", "tag", "当前"));
			else if (node.node.entryId === this.selected) meta.append(element("span", "tag", "已选中"));
			card.append(label, meta);
			return card;
		});

		this.zoomLayer.replaceChildren(svg, ...htmlElementList);
		this.applyTransform();
		this.paintTools();
	}

	/**
	 * 如果按下出口按钮，页面将移到的落点；没有图、没有选中、或选中的就是叶子所在的那一个时为
	 * `undefined`。
	 *
	 * 按钮的标签、主色调、禁用状态和按下的行为都取决于这一个事实，所以它在这里推导一次，而不是
	 * 在它们各自那里再写一遍。
	 */
	private moving(): { entryId: string; onMain: boolean } | undefined {
		const graph = this.graph;
		const id = this.selected;
		if (graph === undefined || id === undefined || graph.main.length === 0) return undefined;
		// 落点住在节点上：tail 是这条路走到下一条 user 消息之前的最后一行（含终端的状态行），
		// 缺席落在问题自己身上。
		const onMain = graph.main.find((node) => node.entryId === id);
		if (onMain !== undefined) {
			// 链尾无路可移——选中的就是叶子所在的那一问。
			return onMain === graph.main.at(-1) ? undefined : { entryId: onMain.tail ?? id, onMain: true };
		}
		const off = graph.branches.flatMap((list) => list.nodes).find((node) => node.entryId === id);
		return off === undefined ? undefined : { entryId: off.tail ?? id, onMain: false };
	}

	/** 固定头部的那一行：缩放兜底，和唯一的出路。 */
	private paintTools(): void {
		const moving = this.moving();
		this.back.textContent =
			moving === undefined ? "回到对话" : moving.onMain ? "从这里继续" : "切到这一条并回到对话";
		this.back.classList.toggle("primary", moving !== undefined);
		// 运行正在写按钮要移动的图，所以移动等它结束 —— 但只有*移动*等。「回到对话」是窗口更换
		// 显示的页面，永远允许，按钮说出它拒绝的是两者中的哪个，而不是看起来能按却毫无反应。每次
		// 绘制都重写它，所以运行的结束就是把它重新打开的东西。
		this.back.disabled = moving !== undefined && this.streaming;
		// 允许移动时刻意为空而不是缺失：一个不携带自己 `title` 的按钮，悬停时仍会显示上一次拒绝的
		// tooltip。
		this.back.title = this.back.disabled ? "这一轮还在写，等它结束再切" : "";
	}

	// --------------------------------------------------------------- 选中

	private select(id: string | undefined): void {
		if (id === undefined || id === this.selected) return;
		this.selected = id;
		this.paint();
	}

	/**
	 * 离开页面的唯一出路：应用选中的，或者只是回去。
	 *
	 * 运行检查只守**移动**。回到对话是本窗口更换显示的页面，没有运行能半途拦住这件事。
	 */
	private applySelection(): void {
		const moving = this.moving();
		if (moving === undefined) {
			this.options.onBack();
			return;
		}
		if (this.streaming) return;
		this.options.onSwitch(moving.entryId);
	}

	// ------------------------------------------------------------------ 地图

	/** 写层的唯一 transform —— 平移和缩放的全部。 */
	private applyTransform(): void {
		this.zoomLayer.style.transform = `translate(${this.x}px, ${this.y}px) scale(${this.zoom})`;
		this.zoomValue.textContent = `${Math.round(this.zoom * 100)}%`;
	}

	/**
	 * 缩放，保持指针下（或视口中心）的点钉在原处。
	 *
	 * 视口点下的图点是 `(px - x) / zoom`；缩放后它必须落在同一个像素上，所以平移量由它解出，而不是
	 * 微调。没有滚动盒、没有可夹住的内容尺寸：地图不需要。
	 */
	private zoomAt(next: number, clientX?: number, clientY?: number): void {
		if (this.laid === undefined) return;
		const box = this.viewport.getBoundingClientRect();
		const px = clientX === undefined ? this.viewport.clientWidth / 2 : clientX - box.left;
		const py = clientY === undefined ? this.viewport.clientHeight / 2 : clientY - box.top;
		const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, next));
		if (zoom === this.zoom) return;
		this.x = px - ((px - this.x) / this.zoom) * zoom;
		this.y = py - ((py - this.y) / this.zoom) * zoom;
		this.zoom = zoom;
		this.applyTransform();
	}

	/** 装下整张图的缩放比例，宽和高都装下。 */
	private fitScale(): number {
		const laid = this.laid;
		if (laid === undefined) return 1;
		const byWidth = (this.viewport.clientWidth - PAD * 2) / laid.width;
		const byHeight = (this.viewport.clientHeight - PAD * 2) / laid.height;
		return Math.min(byWidth, byHeight);
	}

	/** 进入页面和按"适应"都落到这里：整张图，居中，绝不超过 100%。 */
	private homeZoom(): void {
		const laid = this.laid;
		if (laid === undefined) return;
		this.zoom = Math.min(1, this.fitScale());
		this.x = (this.viewport.clientWidth - laid.width * this.zoom) / 2;
		this.y = (this.viewport.clientHeight - laid.height * this.zoom) / 2;
		this.applyTransform();
	}
}

// --------------------------------------------------------------------- 布局

/**
 * 卡片的高度与它所在的行，按样式表解析出的值。
 *
 * 每次绘制读取，理由与调色板相同：绘制很少发生，而字号滑块能在两次绘制之间同时移动两者。
 */
interface CardMetrics {
	node: number;
	lane: number;
}

/**
 * 图的几何，从一次性元素量出，而不是从 token 解析。
 *
 * `--dsw-branch-node-h` 是一条 `calc()` 链，而**未注册**自定义属性的计算值就是留着 `calc()` 未求值
 * 的 token 流 —— `getComputedStyle(root).getPropertyValue()` 返回
 * `"calc(calc(13px + calc(22px - 15px)) * 18 / 13) + ..."`，`parseFloat` 读成 `NaN`。探针以该 token
 * 作为自己的高度，返回的就是布局给真实卡片的盒子 —— 必须挂载才能测量，所以放进视口再立刻取出。
 * 它在的期间由 `.branch-metric` 保持不可见、脱离文档流。
 */
function cardMetrics(host: HTMLElement): CardMetrics {
	const measure = (height: string): number => {
		const probe = element("div", "branch-metric");
		probe.style.height = height;
		host.append(probe);
		const measured = probe.getBoundingClientRect().height;
		probe.remove();
		return measured;
	};
	return { node: measure("var(--dsw-branch-node-h)"), lane: measure("var(--dsw-branch-lane-h)") };
}

/**
 * 放置节点：主 list 沿第 0 行走，每个节点一列；每条分支 list 占据它挂载节点下面的一行。
 *
 * 只有一条规则 —— **`main` 保有行，`branches` 开新行** —— 正是它让正在读的路成为一条水平直线、
 * 其余挂在上面。分支 list 的节点在自己的行里向右一列一列排下去；分支挂分支（挂载点在另一条分支
 * 的节点上）落在那一行的下面，与任何其他路一样向右一列。挂载点不在图上的 list 被丢弃 —— 数据
 * 保证它先到，这一条只是手改文件的兜底。
 */
function layout(branchGraph: BranchGraph, cardMetrics: CardMetrics): Layout {
	const laidNodeList: LaidNode[] = [];
	const byId = new Map<string, LaidNode>();
	const laidListList: LaidList[] = [];
	let lane = 1;

	branchGraph.main.forEach((node, depth) => {
		const laidNode: LaidNode = { node, depth, lane: 0, onMain: true };
		laidNodeList.push(laidNode);
		byId.set(node.entryId, laidNode);
	});

	for (const list of branchGraph.branches) {
		const attach = byId.get(list.attachTo);
		if (attach === undefined) continue;
		const row = lane++;
		const laidNodes: LaidNode[] = [];
		let depth = attach.depth;
		for (const node of list.nodes) {
			depth += 1;
			// 节点 id 全图唯一（服务端的前缀路规则保证）；重见即被手改成环的文件，丢掉多余的。
			if (byId.has(node.entryId)) continue;
			const laidNode: LaidNode = { node, depth, lane: row, onMain: false };
			laidNodes.push(laidNode);
			laidNodeList.push(laidNode);
			byId.set(node.entryId, laidNode);
		}
		if (laidNodes.length > 0) laidListList.push({ attach, nodes: laidNodes });
	}

	const depths = laidNodeList.reduce((max, node) => Math.max(max, node.depth), 0) + 1;
	const lanes = Math.max(lane, 1);
	return {
		nodes: laidNodeList,
		byId,
		lists: laidListList,
		width: (depths - 1) * STEP_X + DOT_X + NODE_W,
		height: lanes * cardMetrics.lane,
	};
}

/** 卡片和头部条目都显示的短 id：条目 id 的前几个字符。 */
export function shortId(entryId: string): string {
	return entryId.slice(0, SHORT_ID);
}

/**
 * 行调色板，从 token 读出，让两种主题各自作答。
 * 每次绘制读取而不是缓存：绘制很少发生，且主题切换不该与缓存谈判。
 */
function laneColors(): string[] {
	const styles = getComputedStyle(document.documentElement);
	return [1, 2, 3, 4].map((lane) =>
		styles.getPropertyValue(`--dsw-lane-${lane}`).trim() || "currentColor",
	);
}
