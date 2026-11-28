import type { DiffLine, FileDiff } from "@my-agent/domain";
import { element } from "../dom.ts";

/**
 * 工具改过的文件，作为其卡片的正文。
 *
 * 报告来自做出变更的工具，已经精简到值得显示的行：哪些行新增、哪些删除、内容是什么、在各文件
 * 中的位置。所以这里没有任何东西决定*什么*变了 —— 那会是对模型同样看到的这份 diff 的第二种
 * 意见 —— 这里的一切都是关于如何阅读它：每个文件一列行号、每行独占的行、以及重写行中实际不同
 * 部分的标记。
 *
 * 卡片的摘要行是指名文件的地方，所以正文不再重复它。
 */
export function renderFileDiff(fileDiff: FileDiff): HTMLElement {
	const body = element("div", "diff");
	// 每列行号同宽，从显示的最宽行号量出：行号沟槽中途变宽的 diff，读起来像两张表而不是一个
	// 文件。
	body.style.setProperty("--diff-number-width", `${numberWidth(fileDiff)}ch`);

	for (const line of fileDiff.lines) body.append(renderLine(line));
	if (fileDiff.omitted > 0) {
		body.append(element("div", "diff-row omitted", `另有 ${fileDiff.omitted} 行未显示`));
	}
	return body;
}

/** 一行的变化量：`+12` 新增、`-3` 删除，供卡片的摘要行。 */
export function diffStat(fileDiff: FileDiff): HTMLElement {
	const stat = element("span", "diff-stat");
	if (fileDiff.created) stat.append(element("span", "diff-count created", "新文件"));
	if (fileDiff.added > 0) stat.append(element("span", "diff-count add", `+${fileDiff.added}`));
	if (fileDiff.removed > 0) stat.append(element("span", "diff-count del", `-${fileDiff.removed}`));
	return stat;
}

/** 一行：它曾有的行号、它现在的行号、符号和文本。 */
function renderLine(diffLine: DiffLine): HTMLElement {
	if (diffLine.kind === "skip") {
		const count = diffLine.skipped ?? 0;
		return element("div", "diff-row skip", `⋯ ${count} 行未改动`);
	}

	const row = element("div", `diff-row ${diffLine.kind}`);
	row.append(
		element("span", "diff-num", diffLine.oldLine === null ? "" : String(diffLine.oldLine)),
		element("span", "diff-num", diffLine.newLine === null ? "" : String(diffLine.newLine)),
		element("span", "diff-sign", diffLine.kind === "add" ? "+" : diffLine.kind === "remove" ? "-" : " "),
		text(diffLine),
	);
	return row;
}

/**
 * 一行的文本，标记出实际变化的部分。
 *
 * 标记范围来自工具，它逐字符比较了两行；由客户端去猜差异，展示的就是意见而不是变更。
 */
function text(diffLine: DiffLine): HTMLElement {
	const cell = element("span", "diff-text");
	const range = diffLine.changed;
	if (!range || range[0] >= range[1] || range[1] > diffLine.text.length) {
		cell.textContent = diffLine.text;
		return cell;
	}
	cell.append(
		document.createTextNode(diffLine.text.slice(0, range[0])),
		element("mark", "diff-mark", diffLine.text.slice(range[0], range[1])),
		document.createTextNode(diffLine.text.slice(range[1])),
	);
	return cell;
}

/** 最宽行号需要的位数，且绝不少于三位。 */
function numberWidth(fileDiff: FileDiff): number {
	let widest = 0;
	for (const line of fileDiff.lines) widest = Math.max(widest, line.oldLine ?? 0, line.newLine ?? 0);
	return Math.max(3, String(widest).length);
}
