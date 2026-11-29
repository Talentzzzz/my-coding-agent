// 从 pi-ai（0.99.2）vendor 而来，随后收窄：校验只判断合不合法，不再替模型解释输入。
// `Value.Convert`（"50" → 50）、可选字段 null 的删除、以及给非 TypeBox schema 的强制转换都退场：
// 类型不对就带着「收到的原文」报错，由模型下一轮改；可选字段的 null 在声明里合法（见 optional.ts），
// 原样到达工具、由工具自己落到默认值。失败以返回值（一句说明）报告，不抛。文件头这段是唯一的偏离记录。
import { Compile } from "typebox/compile";
import type { TLocalizedValidationError } from "typebox/error";
import type { Tool, ToolCall, ToolResult } from "../types.ts";
import { createErrorToolResult } from "./result.ts";

const validatorCache = new WeakMap<object, ReturnType<typeof Compile>>();

function getValidator(schema: Tool["parameters"]): ReturnType<typeof Compile> {
	const key = schema as object;
	const cached = validatorCache.get(key);
	if (cached) {
		return cached;
	}
	const validator = Compile(schema);
	validatorCache.set(key, validator);
	return validator;
}

function formatValidationPath(error: TLocalizedValidationError): string {
	if (error.keyword === "required") {
		const requiredProperties = (error.params as { requiredProperties?: string[] }).requiredProperties;
		const requiredProperty = requiredProperties?.[0];
		if (requiredProperty) {
			const basePath = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
			return basePath ? `${basePath}.${requiredProperty}` : requiredProperty;
		}
	}
	const path = error.instancePath.replace(/^\//, "").replace(/\//g, ".");
	return path || "root";
}

/**
 * 对照工具的 TypeBox schema 校验 tool call 参数
 * @param tool 带有 TypeBox schema 的工具定义
 * @param toolCall LLM 发来的 tool call
 * @returns 校验失败时给模型的那条错误结果；通过时为 undefined
 */
export function validateToolArguments(tool: Tool, toolCall: ToolCall): ToolResult<unknown> | undefined {
	const validator = getValidator(tool.parameters);
	if (validator.Check(toolCall.arguments)) {
		return undefined;
	}

	const errors =
		validator
			.Errors(toolCall.arguments)
			.map((error) => `  - ${formatValidationPath(error)}: ${error.message}`)
			.join("\n") || "Unknown validation error";

	return createErrorToolResult(
		`Validation failed for tool "${toolCall.name}":\n${errors}\n\nReceived arguments:\n${JSON.stringify(toolCall.arguments, null, 2)}`,
	);
}
