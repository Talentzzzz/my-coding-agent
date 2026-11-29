import { readFile, stat, writeFile } from "node:fs/promises";
import type { Tool } from "../types.ts";
import { Type, type Static } from "typebox";
import { displayToolPath, resolveToolPath } from "./workdir.ts";
import { NullableOptional } from "./optional.ts";
import { DIFF_MAX_ROWS, diffText, fileDiff } from "./diff.ts";
import { textResult, throwIfAborted } from "../types.ts";

const parameters = Type.Object({
	path: Type.String({ description: "File path. Relative paths resolve against the working directory; absolute paths are taken as they are." }),
	old_string: Type.String({ description: "Exact text to replace, including indentation, as it appears in read" }),
	new_string: Type.String({ description: "Replacement text. Use an empty string to delete the matched text." }),
	replace_all: NullableOptional(Type.Boolean({ description: "Replace every occurrence. Defaults to false." })),
});

export type EditParams = Static<typeof parameters>;

/**
 * `edit` 替换精确文本。匹配前先归一化行尾，所以 CRLF 文件也能匹配模型在 `read` 里看到的 LF 文本；
 * 文件保留其原始行尾。
 */
export function createEditTool(): Tool<typeof parameters> {
	return {
		name: "edit",
		label: "Edit",
		description:
			"Replace an exact string in a file. Fails when the string is missing or ambiguous, so include enough surrounding context to match once.",
		parameters,
		executionMode: "sequential",
		async execute(_toolCallId, params, cwd, _config, signal) {
			return runEdit(cwd, { ...params, replace_all: params.replace_all ?? false }, signal);
		},
	};
}

export async function runEdit(
	cwd: string,
	editParams: EditParams,
	signal?: AbortSignal,
): Promise<ReturnType<typeof textResult>> {
	throwIfAborted(signal);
	if (editParams.old_string === editParams.new_string) {
		throw new Error("old_string and new_string are identical; there is nothing to change.");
	}
	if (editParams.old_string.length === 0) {
		throw new Error("old_string must not be empty.");
	}

	const absPath = resolveToolPath(cwd, editParams.path);
	const relPath = displayToolPath(cwd, absPath);
	const info = await stat(absPath).catch(() => undefined);
	if (!info) throw new Error(`File not found: ${relPath}`);
	if (info.isDirectory()) throw new Error(`Not a file (it is a directory): ${relPath}`);

	const raw = await readFile(absPath, "utf8");
	const usesCrlf = raw.includes("\r\n");
	const original = normalize(raw);
	const needle = normalize(editParams.old_string);
	const replacement = normalize(editParams.new_string);

	const occurrences = countOccurrences(original, needle);
	if (occurrences === 0) {
		throw new Error(`old_string not found in ${relPath}.${hintFor(original, needle)}`);
	}
	if (occurrences > 1 && editParams.replace_all !== true) {
		throw new Error(
			`old_string appears ${occurrences} times in ${relPath}. Add surrounding context to make it unique, or pass replace_all: true.`,
		);
	}

	const updated = editParams.replace_all === true ? original.split(needle).join(replacement) : original.replace(needle, replacement);
	await writeFile(absPath, usesCrlf ? updated.replace(/\n/g, "\r\n") : updated, "utf8");
	throwIfAborted(signal);

	const replaced = editParams.replace_all === true ? occurrences : 1;
	// 变更从整个文件读出而不是从 needle 读出：真正的 diff 必须知道变更落在文件的哪里，这就是卡片
	// 行号的来源。
	const diff = fileDiff(relPath, original, updated, { maxLines: DIFF_MAX_ROWS });
	const text = diffText(diff);
	const header = `Edited ${relPath}: ${replaced} replacement${replaced === 1 ? "" : "s"}.`;
	return textResult(text.length > 0 ? `${header}\n${text}` : header, {
		path: relPath,
		replacements: replaced,
		diff,
	});
}

function normalize(text: string): string {
	return text.replace(/\r\n/g, "\n");
}

function countOccurrences(haystack: string, needle: string): number {
	let count = 0;
	let index = haystack.indexOf(needle);
	while (index !== -1) {
		count += 1;
		index = haystack.indexOf(needle, index + needle.length);
	}
	return count;
}

/** 解释最可能的近似匹配，而不是只说「没找到」。 */
function hintFor(original: string, needle: string): string {
	const originalLines = original.split("\n");
	const needleFirst = needle.split("\n")[0] ?? "";
	const trimmed = needleFirst.trim();
	if (trimmed.length > 0) {
		const loose = originalLines.findIndex((line) => line.trim() === trimmed);
		if (loose !== -1) {
			return ` A line with the same text exists at line ${loose + 1}, but the indentation or trailing whitespace differs; copy the exact line from read.`;
		}
	}
	const first = originalLines.findIndex((line) => needle.trim().length > 0 && line.includes(needle.trim().slice(0, 24)));
	if (first !== -1) {
		return ` The closest match starts at line ${first + 1}; read that region and copy the exact text.`;
	}
	return " Read the file first and copy the exact text, including indentation.";
}