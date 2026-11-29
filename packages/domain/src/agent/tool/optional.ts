import { Type, type TSchema } from "typebox";

/**
 * 可选字段的唯一写法：可以不给；给了 `null` 也算「没给」，由工具自己落到默认值。
 *
 * 为什么不直接 `Type.Optional(...)`：模型常按 OpenAI strict 模式的口径把缺省参数发成 `null`（那里
 * 可选项只能用 `null` 表达），所以 `null` 必须合法。而「合法」必须写在声明里——引擎不再替模型删掉
 * `null`，校验只判断合不合法，工具拿到什么就是模型给的什么。
 *
 * 代价是工具要自己处理 `null`：`params.limit ?? MAX_LINES` 就行，`params.limit === undefined` 不行。
 */
export function NullableOptional<T extends TSchema>(schema: T) {
	return Type.Optional(Type.Union([schema, Type.Null()]));
}
