import { readFileSync, writeFileSync } from "node:fs";

const files = {
	"scripts/smoke-prompt-content.ts": (text) => {
		let next = text.replace(
			'import { createFakeTransport, fakeAssistantMessage } from "./fake-transport.ts";',
			'import { createFakeTransport, fakeAssistantMessage } from "./fake-transport.ts";\nimport { messagesOf } from "./agent-internals.ts";',
		);
		next = next.split("snapshot.messages").join("messagesOf(snapshot)");
		next = next.split("agent.snapshot(id).messages").join("messagesOf(agent.snapshot(id))");
		next = next.split("afterImageOnly.messages").join("messagesOf(afterImageOnly)");
		return next;
	},
	"scripts/smoke-boot.ts": (text) => {
		const next = text.replace(
			'import { internalsOf } from "./agent-internals.ts";',
			'import { internalsOf, messagesOf } from "./agent-internals.ts";',
		);
		return next.split("baseline.messages").join("messagesOf(baseline)");
	},
};

for (const [path, apply] of Object.entries(files)) {
	const text = readFileSync(path, "utf8");
	const next = apply(text);
	writeFileSync(path, next, "utf8");
	console.log(`${path}\t${next === text ? "unchanged" : "changed"}`);
}
