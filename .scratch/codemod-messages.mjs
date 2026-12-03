// 一次性机械替换（用完即删）：把 smoke 里 `snapshot.messages` / `snapshot.resumable` 换成
// `messagesOf(snapshot)` / `resumableOf(messagesOf(snapshot))`。用类型检查器判定接收者是不是
// SessionSnapshot，避免误伤账本视图的 `.messages` 或别的同名属性。
import ts from "typescript";
import { readFileSync, writeFileSync } from "node:fs";

const configPath = ts.findConfigFile(".", ts.sys.fileExists, "tsconfig.json");
const config = ts.readConfigFile(configPath, ts.sys.readFile);
const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, ".");
const program = ts.createProgram(parsed.fileNames, parsed.options);
const checker = program.getTypeChecker();

/** 这个类型（含联合的每一支）是不是 SessionSnapshot。 */
function isSessionSnapshot(type) {
	const parts = type.isUnion() ? type.types : [type];
	return parts.some((part) => {
		const symbol = part.getSymbol() ?? part.aliasSymbol;
		return symbol?.getName() === "SessionSnapshot";
	});
}

const changedFiles = new Map();

for (const sourceFile of program.getSourceFiles()) {
	const path = sourceFile.fileName.replaceAll("\\", "/");
	if (!path.includes("scripts/smoke-")) continue;

	const edits = [];
	const visit = (node) => {
		if (ts.isPropertyAccessExpression(node) && (node.name.text === "messages" || node.name.text === "resumable")) {
			const receiverType = checker.getTypeAtLocation(node.expression);
			if (isSessionSnapshot(receiverType)) {
				const receiver = node.expression.getText(sourceFile);
				const replacement =
					node.name.text === "messages"
						? `messagesOf(${receiver})`
						: `resumableOf(messagesOf(${receiver}))`;
				edits.push({ start: node.getStart(sourceFile), end: node.getEnd(), replacement });
			}
		}
		ts.forEachChild(node, visit);
	};
	visit(sourceFile);
	if (edits.length === 0) continue;

	let text = readFileSync(sourceFile.fileName, "utf8");
	edits.sort((a, b) => b.start - a.start);
	const touched = new Set(edits.map((edit) => edit.replacement));
	for (const edit of edits) text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);

	const needsMessages = [...touched].some((line) => line.includes("messagesOf("));
	if (needsMessages) {
		text = text.replace(
			/import \{([^}]*)\} from "\.\/agent-internals\.ts";/,
			(match, names) => {
				const list = names.split(",").map((name) => name.trim()).filter(Boolean);
				if (!list.includes("messagesOf")) list.push("messagesOf");
				list.sort();
				return `import { ${list.join(", ")} } from "./agent-internals.ts";`;
			},
		);
	}
	if ([...touched].some((line) => line.startsWith("resumableOf("))) {
		// 加进已有的 @my-agent/domain 值导入；没有的话在类型导入旁边新起一条。
		if (/import \{[\s\S]*?\} from "@my-agent\/domain";/.test(text)) {
			text = text.replace(/import \{([^}]*)\} from "@my-agent\/domain";/, (match, names) => {
				const list = names.split(",").map((name) => name.trim()).filter(Boolean);
				if (!list.includes("resumableOf")) list.push("resumableOf");
				list.sort();
				return `import { ${list.join(", ")} } from "@my-agent/domain";`;
			});
		} else {
			text = `import { resumableOf } from "@my-agent/domain";\n${text}`;
		}
	}

	writeFileSync(sourceFile.fileName, text, "utf8");
	changedFiles.set(path, edits.length);
}

for (const [path, count] of changedFiles) console.log(`${count}\t${path}`);
