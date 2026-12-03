// 一次跑完 README「验证一次构建」清单里的 smoke，逐条记录退出码。用完即删。
import { spawn } from "node:child_process";

const scripts = [
	"smoke-tools",
	"smoke-ledger-view",
	"smoke-sessions",
	"smoke-prompt-content",
	"smoke-models",
	"smoke-model-manager",
	"smoke-model-settings",
	"smoke-default-model",
	"smoke-settings",
	"smoke-tool-settings",
	"smoke-skills",
	"smoke-instructions-nested",
	"smoke-session-settings",
	"smoke-session",
	"smoke-replay",
	"smoke-projection",
	"smoke-subscribe",
	"smoke-stream",
	"smoke-mux",
	"smoke-mux-client",
	"smoke-mux-live",
	"smoke-liveness",
	"smoke-backpressure",
	"smoke-frame",
	"smoke-sidebar",
	"smoke-modes",
	"smoke-session-view",
	"smoke-branch",
	"smoke-model-form",
	"smoke-approval",
	"smoke-approval-endpoint",
	"smoke-approval-queue",
	"smoke-approval-recovery",
	"smoke-resume",
	"smoke-boot",
];

const results = [];
for (const name of scripts) {
	const started = Date.now();
	const exitCode = await new Promise((resolve) => {
		const child = spawn(process.execPath, [`scripts/${name}.ts`], { stdio: ["ignore", "pipe", "pipe"] });
		let tail = "";
		child.stdout.on("data", (chunk) => {
			tail = (tail + chunk.toString("utf8")).slice(-4000);
		});
		child.stderr.on("data", (chunk) => {
			tail = (tail + chunk.toString("utf8")).slice(-4000);
		});
		child.on("close", (code) => resolve({ code, tail }));
	});
	const seconds = ((Date.now() - started) / 1000).toFixed(0);
	const failures = exitCode.tail.split("\n").filter((line) => line.includes("FAIL")).slice(0, 12).join("\n");
	results.push({ name, code: exitCode.code, seconds });
	console.log(`${exitCode.code === 0 ? "PASS" : "FAIL"} ${name} (${seconds}s)`);
	if (exitCode.code !== 0) console.log(failures);
}

const failed = results.filter((result) => result.code !== 0);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length > 0) console.log(`failed: ${failed.map((result) => result.name).join(", ")}`);
