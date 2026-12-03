// 工作区登记 + 归档的 HTTP 面：钉住「窗口先读 workspace.json，再按名单要行」这条列表契约。
//
// 一次进程只对账一次——把盘上已有、两份登记都没提到的会话收养进活动列表，把登记里已经不在盘上的
// id 摘掉——而归档只挪 id，会话文件一个字节都不碰。这两条一旦破，升级后的侧栏会是空的，已经删掉的
// 会话会以幽灵行的形状留下来，归档则等于偷偷搬了一次文件。
//
// 全程打真 HTTP（只有两处手工动盘：造「升级前的 home」与模拟用户在进程之外删文件），服务器起在
// 自己的临时 agent home 上，跑完连目录一起删，绝不碰这台机器真正的 home。不需要供应商密钥：模型
// 端口是脚本化的假端口，出生那一轮只用它走完，不向任何端点发请求。
//
// 跑法：node scripts/smoke-workspaces.ts
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
	ARCHIVE_FILE,
	SessionManager,
	WORKSPACE_FILE,
	type Message,
	type ModelConfig,
	type SessionRow,
	type Workspace,
	type WorkspaceRegistry,
} from "@my-agent/domain";
import { start, type BootedServer } from "@my-agent/app";
import { AgentFileStore, sessionMetaPath, sessionTranscriptPath } from "@my-agent/infra";
import { createFakeModelPort } from "./fake-model-port.ts";

const root = await mkdtemp(join(tmpdir(), "my-agent-workspaces-"));
// home 与 store 都从这一只根派生：`start()` 按 `<settingsHome>/sessions` 派生 store（组合根唯一的翻译
// 表），手工造盘上会话时用的是同一条规则——两处各拼一个路径，只会让「盘上有会话」这句话失真。
const home = join(root, "agent-home");
const storeDir = join(home, "sessions");
const alpha = join(root, "proj-alpha");
const beta = join(root, "proj-beta");
const gamma = join(root, "proj-gamma");
const emptyDir = join(root, "proj-empty");
/** 从没存在过的目录：钉「程序从不替用户建目录」（ADR-0068）。 */
const missingDir = join(root, "proj-missing");

/** 出生那一轮用的最小行：脚本化端口作答，`baseUrl` 永不被打到。 */
const BIRTH_ROW: ModelConfig = {
	name: "faux",
	baseUrl: "http://127.0.0.1:1/v1",
	apiKey: "unused-by-the-scripted-port",
	id: "faux-1",
	contextWindow: 128_000,
	maxTokens: 16_384,
};

let failures = 0;

function check(label: string, condition: boolean, detail = ""): void {
	process.stdout.write(`${condition ? "  ok  " : "  FAIL"} ${label}${condition ? "" : ` ${detail}`}\n`);
	if (!condition) failures += 1;
}

/** 一条用户消息：这些会话只测列表，从不发请求。 */
function userMessage(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

/** 一条请求打到当前这台服务器上，返回状态与 JSON body。 */
function call(method: string, target: string, body?: unknown): Promise<{ status: number; payload: Record<string, unknown> }> {
	return new Promise((resolvePromise, reject) => {
		const headers: Record<string, string> = { accept: "application/json" };
		if (body !== undefined) headers["content-type"] = "application/json";
		const call_ = request(target, { agent: false, method, headers }, (response) => {
			let text = "";
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => {
				text += chunk;
			});
			response.on("end", () => {
				resolvePromise({
					status: response.statusCode ?? 0,
					payload: text.length === 0 ? {} : (JSON.parse(text) as Record<string, unknown>),
				});
			});
		});
		call_.on("error", reject);
		call_.end(body === undefined ? undefined : JSON.stringify(body));
	});
}

/**
 * 轮询到 `ready` 成立。
 *
 * 删除的收尾是 202 之后才跑的（文件对在闸内删、摘登记排在它后面），所以「删完」的断言不能是
 * 应答后的下一拍——这里等到事实落地，而不是赌调度器的时机。
 */
async function until(ready: () => Promise<boolean>, ms = 5_000): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await ready()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return ready();
}

/** 两个路径是不是同一个目录：Windows 的盘符与文件名大小写不敏感（与 `WorkspaceManager` 同一条判定）。 */
function samePath(left: string, right: string): boolean {
	const a = resolve(left);
	const b = resolve(right);
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** 一份登记里按路径找工作区：卡片读它，脚本也读它，判定只能有一份。 */
function workspaceByPath(registry: WorkspaceRegistry, path: string): Workspace | undefined {
	return registry.workspaceIds
		.map((id) => registry.workspaces[id])
		.find((workspace): workspace is Workspace => workspace !== undefined && samePath(workspace.path, path));
}

/** 同一路径上有几条工作区：重新收养会在这里造出第二条，正是「重启不丢身份」要防的失败。 */
function workspaceCountAtPath(registry: WorkspaceRegistry, path: string): number {
	return registry.workspaceIds.filter((id) => {
		const workspace = registry.workspaces[id];
		return workspace !== undefined && samePath(workspace.path, path);
	}).length;
}

/** 一份登记里的全部 session id，按 `workspaceIds` 的顺序。 */
function allSessionIds(registry: WorkspaceRegistry): string[] {
	return registry.workspaceIds.flatMap((id) => registry.workspaces[id]?.sessionIds ?? []);
}

/**
 * 一份登记的成员形状：索引顺序、每条的身份、路径、标题与成员，时间戳排除在外。
 *
 * 时间戳会随任何一次登记写入前进，把它钉进「重启前后一致」里，会让「对账有没有重写」和「成员有没有
 * 变形」混成一条断言——这条 smoke 要钉的是后者。
 */
function registryShape(registry: WorkspaceRegistry): string {
	return JSON.stringify(
		registry.workspaceIds.map((id) => {
			const workspace = registry.workspaces[id];
			return workspace === undefined ? id : [workspace.id, workspace.path, workspace.title, workspace.sessionIds];
		}),
	);
}

/** 一次名单读取交回的行 id，按交回的顺序——查顺序就用它，而不是自己再排一遍。 */
function rowIdsOf(payload: Record<string, unknown>): string {
	const rows = Array.isArray(payload.sessions) ? (payload.sessions as SessionRow[]) : [];
	return rows.map((row) => row.id).join(",");
}

/** 活动工作区登记：端点直接交 `workspace.json` 的形状，不解包。 */
async function workspacesOf(): Promise<WorkspaceRegistry> {
	const answer = await call("GET", `${url()}/api/workspaces`);
	if (answer.status !== 200) throw new Error(`GET /api/workspaces answered ${answer.status}`);
	return answer.payload as unknown as WorkspaceRegistry;
}

/** 归档工作区登记：与活动那份同形。 */
async function archiveOf(): Promise<WorkspaceRegistry> {
	const answer = await call("GET", `${url()}/api/archive`);
	if (answer.status !== 200) throw new Error(`GET /api/archive answered ${answer.status}`);
	return answer.payload as unknown as WorkspaceRegistry;
}

// 盘上的会话对先于任何登记存在：这正是「从旧版本升级」的形状（home 里只有会话文件，`workspace.json`
// 一个字都没有）。这里经 store 直接落盘、不经出生端点，所以工作区登记一格都没被写过。
const seedStore = new AgentFileStore({ home, storeDir });
const seedSessions = new SessionManager({ agentRepository: seedStore });
for (const dir of [alpha, beta, emptyDir]) await mkdir(dir, { recursive: true });

/** 在 `cwd` 里造一对已落盘的会话（`.json` 快照 + `.jsonl` 账本），返回它的 id。 */
function seedSession(cwd: string, text: string): string {
	const session = seedSessions.createSession(cwd);
	seedSessions.appendMessage(session, userMessage(text));
	return session.sessionId;
}

const a1 = seedSession(alpha, "alpha 里的第一个会话");
const a2 = seedSession(alpha, "alpha 里的第二个会话");

check("第一次启动前 home 里还没有 workspace.json（升级前的形状）", !existsSync(join(home, WORKSPACE_FILE)));

const fakePort = createFakeModelPort();
// 出生要跑完一轮才返回；这条 smoke 只关心列表，所以给足「说完了」的剧本。
fakePort.program([
	{ stopReason: "stop", text: "收到" },
	{ stopReason: "stop", text: "收到" },
	{ stopReason: "stop", text: "收到" },
]);

let http: BootedServer | undefined;

/** 当前这台服务器（重启会换一台）的地址。 */
function url(): string {
	if (http === undefined) throw new Error("服务器还没起");
	return http.url;
}

/** 在同一个临时 home 上起一台服务器——「重启」也不是另一条路，就是再 `start()` 一次。 */
async function boot(): Promise<void> {
	http = await start({ cwd: root, port: 0, settingsHome: home, modelPort: fakePort.port });
	// 出生必须点名一行；行只用来让引擎拼出 Model，不会真的出发。
	http.agent.replaceModels([BIRTH_ROW]);
}

/** 关掉当前这台（没有就什么都不做），下一次 `boot()` 会起一台新的。 */
async function stop(): Promise<void> {
	if (http !== undefined) await http.close();
	http = undefined;
}

try {
	await boot();

	process.stdout.write("第一次启动：盘上的会话被对账收养进工作区\n");
	// 升级的现场就是这样：home 里只有会话文件。列表若只信 `workspace.json`，用户升级之后看到的侧栏
	// 会是空的——所以第一次读取必须先扫一遍盘、把会话收养进来。
	const firstAnswer = await call("GET", `${url()}/api/workspaces`);
	check("GET /api/workspaces 被接受（200）", firstAnswer.status === 200, `status=${firstAnswer.status}`);
	const first = firstAnswer.payload as unknown as WorkspaceRegistry;
	const alphaWs = workspaceByPath(first, alpha);
	check(
		"收养出一个工作区，它的 id 在 workspaceIds 里",
		alphaWs !== undefined && first.workspaceIds.includes(alphaWs.id),
		JSON.stringify(first.workspaceIds),
	);
	// 标题没有别的来源：没有名字时目录名就是唯一的事实。取 id 或空串都会让侧栏读不出这是哪个项目。
	check("标题取目录的 basename", alphaWs?.title === basename(alpha), String(alphaWs?.title));
	check("工作区的 path 是那个目录的绝对路径", alphaWs !== undefined && samePath(alphaWs.path, alpha), String(alphaWs?.path));
	check(
		"盘上的两个会话都在它的 sessionIds 里",
		[a1, a2].every((id) => (alphaWs?.sessionIds ?? []).includes(id)),
		JSON.stringify(alphaWs?.sessionIds),
	);
	// 对账要把结果写回文件：下一次读取（以及下一个进程）不必再扫全 store——这是「一次性」的另一半。
	check("收养的结果写回了 home 的 workspace.json", existsSync(join(home, WORKSPACE_FILE)));
	check("再读一次：索引顺序与成员都不动（对账只做一次）", registryShape(await workspacesOf()) === registryShape(first));

	process.stdout.write("POST /api/sessions/lookup：名单是权威，顺序也照名单\n");
	// 窗口先用登记拿到 id 名单，再一次性换回行；登记可能比文件旧一拍（删除的收尾还在后台跑），所以
	// 名单读取必须按顺序回答、把缺席的安静跳过，而不是整份失败或替调用方重排。
	const looked = await call("POST", `${url()}/api/sessions/lookup`, { sessionIds: [a2, a1] });
	check("名单读取被接受（200）", looked.status === 200, `status=${looked.status}`);
	check("行按名单顺序交回，不按最近活动排", rowIdsOf(looked.payload) === `${a2},${a1}`, rowIdsOf(looked.payload));
	const skimmed = await call("POST", `${url()}/api/sessions/lookup`, { sessionIds: [a1, "no-such-session", a2] });
	check(
		"不在盘上的 id 被安静跳过，其余照旧按名单",
		skimmed.status === 200 && rowIdsOf(skimmed.payload) === `${a1},${a2}`,
		`status=${skimmed.status} ids=${rowIdsOf(skimmed.payload)}`,
	);

	process.stdout.write("出生：新会话出现在它目录的工作区里\n");
	// 出生与登记是同一拍（编排层先登记再让运行落盘）。少这一拍，刚说完话的会话要等某次全量扫描才
	// 出现在侧栏——对一个刚出生的会话，那个窗口就是「发了消息却找不到对话」。
	const born = await call("POST", `${url()}/api/sessions`, {
		text: "在 beta 里出生",
		cwd: beta,
		model: BIRTH_ROW.name,
		modelId: BIRTH_ROW.id,
	});
	check("出生被接受（201）", born.status === 201, `status=${born.status}`);
	const bornId = String(born.payload.sessionId ?? "");
	check("应答点名新会话", bornId.length > 0, JSON.stringify(born.payload));
	const betaWs = workspaceByPath(await workspacesOf(), beta);
	check("新目录成为一条工作区，标题仍是目录名", betaWs?.title === basename(beta), String(betaWs?.title));
	check("新会话出现在对应工作区的 sessionIds 里", (betaWs?.sessionIds ?? []).includes(bornId), JSON.stringify(betaWs?.sessionIds));

	process.stdout.write("fork：副本留在源会话的工作区里\n");
	// 工作区是目录的事实，不是某一次对话的事实：fork 另写一对文件、另有一行，但它活在同一段对话的
	// 同一个目录里，所以它必须登记进同一个工作区，而不是凭空长出一条新的。
	const forked = await call("POST", `${url()}/api/sessions/${bornId}/forks`, { entryId: null });
	check("复制整份日志被接受（201）", forked.status === 201, `status=${forked.status}`);
	const forkedId = String(forked.payload.sessionId ?? "");
	check("副本是一个新 id", forkedId.length > 0 && forkedId !== bornId, forkedId);
	const betaWsAfterFork = workspaceByPath(await workspacesOf(), beta);
	check("副本登记在同一个工作区里", (betaWsAfterFork?.sessionIds ?? []).includes(forkedId), JSON.stringify(betaWsAfterFork?.sessionIds));
	check("源会话也还在那里", (betaWsAfterFork?.sessionIds ?? []).includes(bornId));

	process.stdout.write("删除：id 从两份登记里一起摘掉\n");
	// 会话被删之后还留在工作区名单里，侧栏就会点开一个 404——所以删除要从活动与归档两份登记里都
	// 摘掉这个 id，而不是只让文件消失。
	const deleted = await call("DELETE", `${url()}/api/sessions/${forkedId}`);
	check("删除被接受（202，收尾在后台跑）", deleted.status === 202, `status=${deleted.status}`);
	check("应答说这个会话被删了", deleted.payload.removed === true, JSON.stringify(deleted.payload));
	const goneEverywhere = await until(async () => {
		const active = await workspacesOf();
		const archived = await archiveOf();
		return !allSessionIds(active).includes(forkedId) && !allSessionIds(archived).includes(forkedId);
	});
	check("id 从活动与归档两份登记里都消失", goneEverywhere);
	const lookedAfterDelete = await call("POST", `${url()}/api/sessions/lookup`, { sessionIds: [forkedId] });
	check("按名取行也取不到它了（文件已删）", rowIdsOf(lookedAfterDelete.payload) === "", rowIdsOf(lookedAfterDelete.payload));

	process.stdout.write("归档：只挪 id，会话文件不动\n");
	// 归档是列表操作：它不重写账本、不搬文件，所以它必须很快（200，不是删除那种 202），而且归档之后
	// 这个会话仍然可以按 id 打开——「归档」对用户是收起，不是删掉。
	const archived = await call("POST", `${url()}/api/sessions/${a2}/archive`);
	check("归档被接受（200，没有 202 的分离收尾）", archived.status === 200, `status=${archived.status}`);
	check("应答说它进了归档", archived.payload.archived === true, JSON.stringify(archived.payload));
	const activeAfterArchive = await workspacesOf();
	const alphaAfterArchive = workspaceByPath(activeAfterArchive, alpha);
	check(
		"它从活动工作区里移走了，同目录的另一个会话还在",
		!(alphaAfterArchive?.sessionIds ?? []).includes(a2) && (alphaAfterArchive?.sessionIds ?? []).includes(a1),
		JSON.stringify(alphaAfterArchive?.sessionIds),
	);
	// 归档区里那条工作区保住同一个 id：归档前后它是同一个目录的同一个条目，不是另一条记录。
	const archivedAlpha = workspaceByPath(await archiveOf(), alpha);
	check(
		"归档区按同一条工作区身份收下它",
		archivedAlpha?.id === alphaAfterArchive?.id && (archivedAlpha?.sessionIds ?? []).includes(a2),
		`${archivedAlpha?.id} vs ${alphaAfterArchive?.id}`,
	);
	const lookedArchived = await call("POST", `${url()}/api/sessions/lookup`, { sessionIds: [a2] });
	check("会话文件仍在：按名取行还有它", rowIdsOf(lookedArchived.payload) === a2, rowIdsOf(lookedArchived.payload));
	// `GET /api/sessions/{id}` 在路由表里并不存在（那条路径上只有 PATCH / DELETE），所以「仍然能打开」
	// 用同一份文件对的另一条读取钉：分支图对存在的会话 200、对没有文件的 id 404。
	const graph = await call("GET", `${url()}/api/sessions/${a2}/branch-graph`);
	check("而且仍能按 id 打开（分支图 200）", graph.status === 200, `status=${graph.status}`);

	process.stdout.write("取消归档：回到原工作区，空掉的归档工作区整条退场\n");
	// 归档区不是垃圾桶：退回来之后它不该留下一个没有成员的空条目，否则归档面板会越用越长。
	const unarchived = await call("POST", `${url()}/api/sessions/${a2}/unarchive`);
	check("取消归档被接受（200）", unarchived.status === 200, `status=${unarchived.status}`);
	check("应答说它回到活动列表", unarchived.payload.archived === false, JSON.stringify(unarchived.payload));
	const activeAfterUnarchive = await workspacesOf();
	const alphaAfterUnarchive = workspaceByPath(activeAfterUnarchive, alpha);
	check(
		"它回到原工作区（同一个 id，同一个目录）",
		alphaAfterUnarchive?.id === alphaWs?.id && (alphaAfterUnarchive?.sessionIds ?? []).includes(a2),
		`${alphaAfterUnarchive?.id} vs ${alphaWs?.id}`,
	);
	const archiveAfterUnarchive = await archiveOf();
	check("归档里不再有它", !allSessionIds(archiveAfterUnarchive).includes(a2), JSON.stringify(allSessionIds(archiveAfterUnarchive)));
	check(
		"空掉的归档工作区整条退场（索引与内容都没有它）",
		archiveAfterUnarchive.workspaceIds.length === 0 && Object.keys(archiveAfterUnarchive.workspaces).length === 0,
		JSON.stringify(archiveAfterUnarchive.workspaceIds),
	);

	process.stdout.write("添加目录与改名：登记是列表，不碰磁盘\n");
	// 「添加目录」只增加一条列表记录：它不铸会话、不建目录（目录必须已经存在），所以一条空工作区是
	// 合法的。这也是用户在侧栏里放进一个还没说过话的项目的方式。
	const added = await call("POST", `${url()}/api/workspaces`, { path: emptyDir });
	check("一个已存在的空目录被登记（201）", added.status === 201, `status=${added.status}`);
	const addedWs = added.payload.workspace as Workspace | undefined;
	check(
		"应答带回 { workspace }：标题是目录名，成员为空",
		addedWs !== undefined && addedWs.title === basename(emptyDir) && addedWs.sessionIds.length === 0,
		JSON.stringify(added.payload),
	);
	check("它出现在下一次登记读取里", (await workspacesOf()).workspaceIds.includes(addedWs?.id ?? ""), String(addedWs?.id));
	const renamed = await call("PATCH", `${url()}/api/workspaces/${addedWs?.id ?? ""}`, { title: "改过的名字" });
	check("改名被接受（200）", renamed.status === 200, `status=${renamed.status}`);
	check("应答带回新名字", (renamed.payload.workspace as Workspace | undefined)?.title === "改过的名字", JSON.stringify(renamed.payload));
	check(
		"下一次读取读到的是新名字",
		(await workspacesOf()).workspaces[addedWs?.id ?? ""]?.title === "改过的名字",
		String((await workspacesOf()).workspaces[addedWs?.id ?? ""]?.title),
	);
	const unknownRename = await call("PATCH", `${url()}/api/workspaces/0123456789abcdef`, { title: "x" });
	check("未知工作区 id 是 404", unknownRename.status === 404, `status=${unknownRename.status}`);
	const refused = await call("POST", `${url()}/api/workspaces`, { path: missingDir });
	check("不存在的目录被拒绝（400）", refused.status === 400, `status=${refused.status}`);
	check("而且没有替用户把目录建出来（ADR-0068）", !existsSync(missingDir));

	process.stdout.write("重启：登记住在文件里，不在进程的内存里\n");
	// 登记是 home 里的一个文件，重启（同一只 home 上再 start() 一次）之后必须原样回来：不重新收养、
	// 不丢 id、改名还在。重新收养会为同一个目录造出第二条工作区并复制成员，那是侧栏里长出两个
	// 同名项目的最短路径。
	const activeBeforeRestart = await workspacesOf();
	const archiveBeforeRestart = await archiveOf();
	await stop();
	await boot();
	const activeAfterRestart = await workspacesOf();
	const archiveAfterRestart = await archiveOf();
	check(
		"活动登记逐条一致（id 顺序、路径、标题、成员）",
		registryShape(activeAfterRestart) === registryShape(activeBeforeRestart),
		registryShape(activeAfterRestart),
	);
	check(
		"归档登记也一致",
		registryShape(archiveAfterRestart) === registryShape(archiveBeforeRestart),
		registryShape(archiveAfterRestart),
	);
	check(
		"没有为同一个目录重新收养出第二条工作区",
		workspaceCountAtPath(activeAfterRestart, alpha) === 1 && workspaceCountAtPath(activeAfterRestart, beta) === 1,
		JSON.stringify(activeAfterRestart.workspaceIds),
	);
	check(
		"改名还在",
		activeAfterRestart.workspaces[addedWs?.id ?? ""]?.title === "改过的名字",
		String(activeAfterRestart.workspaces[addedWs?.id ?? ""]?.title),
	);
	// 文件层面的一次证据：重启读到的东西确实来自 home 里的 workspace.json，而不是别处。
	const onDisk = JSON.parse(await readFile(join(home, WORKSPACE_FILE), "utf8")) as WorkspaceRegistry;
	check(
		"home 里的 workspace.json 就是这份登记的盘上形状",
		JSON.stringify(onDisk.workspaceIds) === JSON.stringify(activeAfterRestart.workspaceIds),
		JSON.stringify(onDisk.workspaceIds),
	);

	process.stdout.write("手工动过盘之后：下次启动把登记修回来\n");
	// 关掉服务器之后再动盘：模拟的是「进程不在时，用户或另一个进程改了 home 与 store」。
	await stop();
	// 用户（或另一个进程）删掉了 a1 的两个文件：登记里留着一个不再指名任何东西的 id。下一次启动的
	// 第一次读取要把它摘掉——否则侧栏点开就是一个 404，而那个会话已经谁都不在了。
	const a1Transcript = sessionTranscriptPath(a1, storeDir);
	await rm(sessionMetaPath(a1Transcript), { force: true });
	await rm(a1Transcript, { force: true });
	// 盘上还多出一对登记从没听说过的会话（在一个新目录里）：升级、或用户从别处拷回来的形状。
	await mkdir(gamma, { recursive: true });
	const gammaId = seedSession(gamma, "gamma 里新出现的会话");
	// 归档文件里放一条「成员全是活动登记也有的 id」的工作区：进程死在两次写之间、或文件被手工改过时
	// 就是这个形状。对账按活动优先摘掉那唯一的成员，而它被摘空之后必须在同一趟里退场——晚一趟就是
	// ADR-0114 说不要的「归档里积累空目录」。
	await writeFile(
		join(home, ARCHIVE_FILE),
		JSON.stringify({
			workspaceIds: ["w-dup"],
			workspaces: {
				"w-dup": {
					id: "w-dup",
					path: alpha,
					title: "重叠的工作区",
					sessionIds: [a2],
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
				},
			},
		}),
		"utf8",
	);
	check(
		"盘上：a1 的一对已经没了，gamma 的一对写好了",
		!existsSync(a1Transcript) && existsSync(sessionTranscriptPath(gammaId, storeDir)),
	);
	await boot();
	const repaired = await workspacesOf();
	const alphaRepaired = workspaceByPath(repaired, alpha);
	check(
		"被删掉的会话从它工作区的名单里摘掉了",
		alphaRepaired !== undefined && !alphaRepaired.sessionIds.includes(a1) && alphaRepaired.sessionIds.includes(a2),
		JSON.stringify(alphaRepaired?.sessionIds),
	);
	// 工作区本身不动：它还有成员，身份也不该因为少了一个会话就换掉。
	check("工作区还在，id 没换", alphaRepaired?.id === alphaWs?.id, `${alphaRepaired?.id} vs ${alphaWs?.id}`);
	const gammaWs = workspaceByPath(repaired, gamma);
	check(
		"盘上多出的会话被收养进它自己的目录",
		gammaWs?.title === basename(gamma) && (gammaWs?.sessionIds ?? []).includes(gammaId),
		JSON.stringify(gammaWs),
	);
	check(
		"其余登记原样：改名还在、beta 的工作区身份没变",
		repaired.workspaces[addedWs?.id ?? ""]?.title === "改过的名字" && workspaceByPath(repaired, beta)?.id === betaWs?.id,
		`${repaired.workspaces[addedWs?.id ?? ""]?.title} / ${workspaceByPath(repaired, beta)?.id} vs ${betaWs?.id}`,
	);
	const archiveRepaired = await archiveOf();
	check(
		"两份登记同 id 时活动优先，被摘空的归档工作区同一趟退场",
		!archiveRepaired.workspaceIds.includes("w-dup") && archiveRepaired.workspaces["w-dup"] === undefined,
		JSON.stringify(archiveRepaired.workspaceIds),
	);
} finally {
	await stop();
	// 这一只根下就是这次运行写过的全部东西：agent home、store、几个项目目录。删它就够了。
	await rm(root, { recursive: true, force: true });
}

process.stdout.write(failures === 0 ? "\nworkspaces ok\n" : `\n${failures} failure(s)\n`);
process.exit(failures === 0 ? 0 : 1);
