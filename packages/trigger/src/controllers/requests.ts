// 请求 body 到 controller 参数的那一步。
//
// 路由表先经 `readObjectBody` 拿到一条记录，这里把每个端点用到的字段读成类型、把形状错误变成 400，
// controller 因此只收值——`Record<string, unknown>` 不到它手上，与 query / path params 同一条纪律。
//
// 需要读 agent 才判得了的语义（未知模型、未知模式、模型行与已存密钥的合并）不在这里：它们要现读
// 目录或设置，且一次拒绝该是哪个 status 是 controller 的决定。
import {
	type ApprovalAnswer,
	type ConfigPatch,
	DEFAULT_MODE_NAME,
	type ImageContent,
	type ModeSettings,
	type ModelInput,
	type SettingsPatch,
	type UserContent,
} from "@my-agent/domain";
import { httpStatus } from "../http/errors.ts";
import type { BirthRequest, PromptRequest } from "../types.ts";

/** 出生请求：第一条消息与随它出发的选择。`mode` / `model` / `thinkingLevel` 缺席即不覆盖会话默认。 */
export function birthRequest(body: Record<string, unknown>): BirthRequest {
	const content = userContentOf(body);
	const cwd = body.cwd;
	if (cwd !== undefined && typeof cwd !== "string") {
		throw httpStatus.badRequest("`cwd` must be a string");
	}
	const mode = body.mode;
	if (mode !== undefined && typeof mode !== "string") {
		throw httpStatus.badRequest("`mode` must be a string");
	}
	const model = body.model;
	if (model !== undefined && typeof model !== "string") {
		throw httpStatus.badRequest("`model` must be a string");
	}
	const modelId = body.modelId;
	if (modelId !== undefined && typeof modelId !== "string") {
		throw httpStatus.badRequest("`modelId` must be a string");
	}
	const thinkingLevel = body.thinkingLevel;
	if (thinkingLevel !== undefined && typeof thinkingLevel !== "string") {
		throw httpStatus.badRequest("`thinkingLevel` must be a string");
	}
	return {
		content,
		...(cwd === undefined ? {} : { cwd }),
		...(mode === undefined ? {} : { mode }),
		...(model === undefined ? {} : { model }),
		...(modelId === undefined ? {} : { modelId }),
		...(thinkingLevel === undefined ? {} : { thinkingLevel }),
	};
}

/**
 * 按登记名单批量要行：`{ sessionIds: string[] }`。
 *
 * 名单只收非空字符串；重复项在 controller 侧按顺序去重不重要（行表以 id 键控），所以这里只拒绝
 * 形状错误。空名单是合法请求——回答空数组，让「工作区全是空的」不必成为一种错误。
 */
export function sessionIdsRequest(body: Record<string, unknown>): string[] {
	const raw = body.sessionIds;
	if (!Array.isArray(raw)) throw httpStatus.badRequest("`sessionIds` must be an array");
	const sessionIds: string[] = [];
	for (const value of raw) {
		if (typeof value !== "string" || value.length === 0) {
			throw httpStatus.badRequest("`sessionIds` must contain non-empty strings");
		}
		sessionIds.push(value);
	}
	return sessionIds;
}

/** 登记或改名工作区时要的那一个字段：路径 / 显示名。 */
export function workspacePathRequest(body: Record<string, unknown>): string {
	const path = body.path;
	if (typeof path !== "string" || path.trim().length === 0) {
		throw httpStatus.badRequest("`path` must be a non-empty string");
	}
	return path;
}

/** 改名请求：`{ title }`，与模板里的两个 `title` 端点同一条规则。 */
export function workspaceTitleRequest(body: Record<string, unknown>): string {
	const title = body.title;
	if (typeof title !== "string" || title.trim().length === 0) {
		throw httpStatus.badRequest("`title` must be a non-empty string");
	}
	return title;
}

/** 一条 prompt：内容、运行中怎么排、以及 composer 随消息带来的模型选择。 */
export function promptRequest(body: Record<string, unknown>): PromptRequest {
	const content = userContentOf(body);
	const behavior = body.behavior;
	if (behavior !== undefined && behavior !== "steer" && behavior !== "followUp") {
		throw httpStatus.badRequest('`behavior` must be "steer" or "followUp"');
	}
	const model = body.model;
	if (model !== undefined && typeof model !== "string") {
		throw httpStatus.badRequest("`model` must be a string");
	}
	const modelId = body.modelId;
	if (modelId !== undefined && typeof modelId !== "string") {
		throw httpStatus.badRequest("`modelId` must be a string");
	}
	const thinkingLevel = body.thinkingLevel;
	if (thinkingLevel !== undefined && typeof thinkingLevel !== "string") {
		throw httpStatus.badRequest("`thinkingLevel` must be a string");
	}
	return {
		content,
		...(behavior === undefined ? {} : { behavior }),
		...(model === undefined ? {} : { model }),
		...(modelId === undefined ? {} : { modelId }),
		...(thinkingLevel === undefined ? {} : { thinkingLevel }),
	};
}

/** 这条 wire 收的图片类型（Anthropic Messages 认识的四种）。 */
const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** 一条消息能带几张图：与 body 上限一起兜住内存，不是产品配额。 */
const MAX_MESSAGE_IMAGES = 6;

/** 单张图的 base64 字符上限：约 1.95 MiB 原始字节（base64 膨胀 4/3）。 */
const MAX_IMAGE_BASE64_CHARS = 2_600_000;

/** 带补齐的 base64：客户端递原始数据，不接受 `data:` URL 前缀。 */
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * body 里的 `text` 与 `images` 合成本次请求的内容。
 *
 * 两半至少有一半非空：只带图不带字是合法的一条消息（截图往往就是一句话）。`images` 是客户端随
 * 消息带来的附件，每项 `{ data, mimeType }`——`type: "image"` 的账本词汇由这里补上，客户端不写。
 * 个数、单张大小与 MIME 在这里定死，坏形状在落盘之前变成 400。
 */
function userContentOf(body: Record<string, unknown>): UserContent {
	const text = body.text;
	if (text !== undefined && typeof text !== "string") {
		throw httpStatus.badRequest("`text` must be a string");
	}
	const images = promptImagesOf(body.images);
	if (text === undefined || text.trim().length === 0) {
		if (images.length === 0) throw httpStatus.badRequest("`text` or `images` must be provided");
		return images;
	}
	return images.length === 0 ? text : [{ type: "text", text }, ...images];
}

/** `images` 字段 → 图片块；缺席即没有附件。 */
function promptImagesOf(raw: unknown): ImageContent[] {
	if (raw === undefined) return [];
	if (!Array.isArray(raw)) throw httpStatus.badRequest("`images` must be an array");
	if (raw.length > MAX_MESSAGE_IMAGES) {
		throw httpStatus.badRequest(`A message can carry at most ${MAX_MESSAGE_IMAGES} images`);
	}
	return raw.map((entry) => imageContentOf(entry));
}

/** 一张附件图 → `ImageContent`，形状与上限在这里一次校验完。 */
function imageContentOf(raw: unknown): ImageContent {
	if (typeof raw !== "object" || raw === null) {
		throw httpStatus.badRequest("Each image must be an object with `data` and `mimeType`");
	}
	const { data, mimeType } = raw as { data?: unknown; mimeType?: unknown };
	if (typeof data !== "string" || data.length === 0) {
		throw httpStatus.badRequest("Each image needs a non-empty base64 `data` string");
	}
	if (data.length > MAX_IMAGE_BASE64_CHARS) {
		throw httpStatus.badRequest(`Each image must be at most ${MAX_IMAGE_BASE64_CHARS} base64 characters`);
	}
	if (data.length % 4 !== 0 || !BASE64_PATTERN.test(data)) {
		throw httpStatus.badRequest("Each image `data` must be padded base64 without a data: URL prefix");
	}
	if (typeof mimeType !== "string" || !IMAGE_MIME_TYPES.has(mimeType)) {
		throw httpStatus.badRequest("Each image `mimeType` must be image/jpeg, image/png, image/gif or image/webp");
	}
	return { type: "image", data, mimeType };
}

/** fork 的落点：一个 entry id，或 null（复制整份日志）。 */
export function forkRequest(body: Record<string, unknown>): string | null {
	const entryId = body.entryId;
	if (entryId !== undefined && entryId !== null && typeof entryId !== "string") {
		throw httpStatus.badRequest("`entryId` must be a string or null");
	}
	return typeof entryId === "string" ? entryId : null;
}

/** 一次改名要写下的名字（折叠与空名判定归 controller，它调存储自己的缩短规则）。 */
export function titleRequest(body: Record<string, unknown>): string {
	const title = body.title;
	if (typeof title !== "string") throw httpStatus.badRequest("`title` must be a string");
	return title;
}

/** 分支移动：落在哪个 entry，以及是否走到它子树最新的 tip。 */
export function branchRequest(body: Record<string, unknown>): { entryId: string; descend: boolean } {
	const entryId = body.entryId;
	if (typeof entryId !== "string" || entryId.length === 0) {
		throw httpStatus.badRequest("`entryId` must be a non-empty string");
	}
	const descend = body.descend;
	if (descend !== undefined && typeof descend !== "boolean") {
		throw httpStatus.badRequest("`descend` must be a boolean");
	}
	return { entryId, descend: descend ?? true };
}

/** 会话配置补丁：`patch` 包裹或直接就是字段表。字段本身由编排层的 `applyConfig` 判定。 */
export function configPatchRequest(body: Record<string, unknown>): ConfigPatch {
	const patch = body.patch ?? body;
	if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
		throw httpStatus.badRequest("`patch` must be a JSON object");
	}
	return patch as ConfigPatch;
}

/** 导入的模型列表：整份发送的 `models` 数组，每一行必须是一个对象（行的事实由 `coerceModelConfig` 判定）。 */
export function modelInputsRequest(body: Record<string, unknown>): ModelInput[] {
	const value = body.models;
	if (!Array.isArray(value)) throw httpStatus.badRequest("`models` must be an array");
	return value.map((entry) => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			throw httpStatus.badRequest("Every model must be a JSON object");
		}
		return entry as ModelInput;
	});
}

/**
 * 应用级设置补丁的形状半：字段类型、模式表的结构与撞名、bash 的正整数毫秒。
 *
 * 指名一个不存在于目录/设置里的模型或模式不在这里判——那要现读 agent（`Unknown model` /
 * `Unknown mode` 是 controller 给 409 的事）。
 */
export function settingsPatchRequest(body: Record<string, unknown>): SettingsPatch {
	const patch = body.patch ?? body;
	if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
		throw httpStatus.badRequest("`patch` must be a JSON object");
	}
	const fields = patch as Record<string, unknown>;
	const settingsPatch: SettingsPatch = {};

	if (fields.tools !== undefined) {
		if (!Array.isArray(fields.tools) || fields.tools.some((name) => typeof name !== "string")) {
			throw httpStatus.badRequest("`tools` must be an array of tool names");
		}
		settingsPatch.tools = fields.tools as string[];
	}

	if (fields.modes !== undefined) {
		// 列表整份发送——与导入模型相同的契约，理由也相同：面板编辑的是一份列表，半应用的列表是唯一谁都无法推理的状态。名字是一个模式的身份（ADR-0004），所以空名和撞名——与内置默认或其他行——都被拒绝而不是变得唯一。
		if (!Array.isArray(fields.modes)) throw httpStatus.badRequest("`modes` 必须是模式对象数组");
		const modeSettingsList: ModeSettings[] = [];
		for (const entry of fields.modes) {
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
				throw httpStatus.badRequest("每个模式必须是一个 JSON 对象");
			}
			const record = entry as Record<string, unknown>;
			const name = typeof record.name === "string" ? record.name.trim() : "";
			if (name.length === 0) throw httpStatus.badRequest("每个模式都要有自己的名字");
			if (name === DEFAULT_MODE_NAME) {
				throw httpStatus.badRequest(`「${DEFAULT_MODE_NAME}」是内置默认模式的名字，不能另用`);
			}
			if (modeSettingsList.some((mode) => mode.name === name)) {
				throw httpStatus.badRequest(`模式名「${name}」已经在用`);
			}
			if (!Array.isArray(record.tools) || record.tools.some((tool) => typeof tool !== "string")) {
				throw httpStatus.badRequest(`模式「${name}」的 \`tools\` 必须是工具名数组`);
			}
			if (typeof record.approval !== "object" || record.approval === null || Array.isArray(record.approval)) {
				throw httpStatus.badRequest(`模式「${name}」的 \`approval\` 必须是布尔映射`);
			}
			const approval: Record<string, boolean> = {};
			for (const [tool, value] of Object.entries(record.approval as Record<string, unknown>)) {
				if (typeof value !== "boolean") {
					throw httpStatus.badRequest(`模式「${name}」的 \`approval.${tool}\` 必须是布尔值`);
				}
				approval[tool] = value;
			}
			modeSettingsList.push({ name, tools: record.tools as string[], approval: approval as ModeSettings["approval"] });
		}
		settingsPatch.modes = modeSettingsList;
	}

	if (fields.model !== undefined) {
		if (typeof fields.model !== "string") throw httpStatus.badRequest("`model` must be a string");
		settingsPatch.model = fields.model;
	}

	if (fields.thinkingLevel !== undefined) {
		if (typeof fields.thinkingLevel !== "string") throw httpStatus.badRequest("`thinkingLevel` must be a string");
		settingsPatch.thinkingLevel = fields.thinkingLevel;
	}

	if (fields.mode !== undefined) {
		if (typeof fields.mode !== "string") throw httpStatus.badRequest("`mode` must be a string");
		settingsPatch.mode = fields.mode;
	}

	if (fields.defaultModelSeeded !== undefined) {
		// 一个标记，不是偏好：客户端在植入内置默认行之后写一次，只有它的真假影响下次启动的播种决定。
		if (typeof fields.defaultModelSeeded !== "boolean") {
			throw httpStatus.badRequest("`defaultModelSeeded` must be a boolean");
		}
		settingsPatch.defaultModelSeeded = fields.defaultModelSeeded;
	}

	if (fields.approval !== undefined) {
		if (typeof fields.approval !== "object" || fields.approval === null || Array.isArray(fields.approval)) {
			throw httpStatus.badRequest("`approval` must be a JSON object");
		}
		const approval: Record<string, boolean> = {};
		for (const [tool, value] of Object.entries(fields.approval as Record<string, unknown>)) {
			if (typeof value !== "boolean") throw httpStatus.badRequest(`\`approval.${tool}\` must be a boolean`);
			approval[tool] = value;
		}
		settingsPatch.approval = approval as SettingsPatch["approval"];
	}

	if (fields.bash !== undefined) {
		if (typeof fields.bash !== "object" || fields.bash === null || Array.isArray(fields.bash)) {
			throw httpStatus.badRequest("`bash` must be a JSON object");
		}
		const bash: Partial<Record<"defaultTimeoutMs" | "maxTimeoutMs", number>> = {};
		for (const key of ["defaultTimeoutMs", "maxTimeoutMs"] as const) {
			const value = (fields.bash as Record<string, unknown>)[key];
			if (value === undefined) continue;
			if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
				throw httpStatus.badRequest(`\`bash.${key}\` must be a positive integer of milliseconds`);
			}
			bash[key] = value;
		}
		settingsPatch.bash = bash;
	}

	return settingsPatch;
}

/**
 * 读一批审批答案。
 *
 * 信任边界只在这里：`body.answers` 是数组，每一项带一个非空 `toolCallId` 与布尔 `approved`；
 * `reason` 可有可无，但在场时必须是字符串。未知字段忽略而不是拒绝——与 mux 的上行帧同一条策略。
 */
export function approvalAnswersRequest(body: Record<string, unknown>): ApprovalAnswer[] {
	const value = body.answers;
	if (!Array.isArray(value) || value.length === 0) {
		throw httpStatus.badRequest("`answers` must be a non-empty array");
	}
	const answers: ApprovalAnswer[] = [];
	for (const item of value) {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw httpStatus.badRequest("every answer must be an object");
		}
		const record = item as Record<string, unknown>;
		if (typeof record.toolCallId !== "string" || record.toolCallId.length === 0) {
			throw httpStatus.badRequest("every answer needs a non-empty `toolCallId`");
		}
		if (typeof record.approved !== "boolean") {
			throw httpStatus.badRequest("every answer needs an `approved` boolean");
		}
		if (record.reason !== undefined && typeof record.reason !== "string") {
			throw httpStatus.badRequest("`reason` must be a string");
		}
		answers.push({
			toolCallId: record.toolCallId,
			approved: record.approved,
			...(record.reason === undefined ? {} : { reason: record.reason }),
		});
	}
	return answers;
}
