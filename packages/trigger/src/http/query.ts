import type { IncomingMessage } from "node:http";
import { httpStatus } from "./errors.ts";

/**
 * 请求 URL 的 query 表。
 *
 * query 是过滤器而不是路由（routing.ts 的 `pathOf` 就把它切掉了），所以它不归 Router 解释：每个
 * 端点在自己的路由 entry 里把要用的参数读成值，controller 只收值、不收请求对象。这与 body 的
 * 处理同形——`readObjectBody` 也在路由表里先跑，controller 永远见不到原始请求。
 */
export function queryOf(request: IncomingMessage): URLSearchParams {
	return new URL(request.url ?? "/", "http://localhost").searchParams;
}

/** 必填的字符串 query：缺席、或 trim 之后为空，都按 400 拒绝。 */
export function requiredQueryString(query: URLSearchParams, name: string, message: string): string {
	const value = query.get(name)?.trim() ?? "";
	if (value.length === 0) throw httpStatus.badRequest(message);
	return value;
}

/** 可选的字符串 query：缺席、或 trim 之后为空，都返回 `undefined`（由 controller 落回服务器默认值）。 */
export function optionalQueryString(query: URLSearchParams, name: string): string | undefined {
	const value = query.get(name)?.trim();
	return value === undefined || value.length === 0 ? undefined : value;
}

/** 有界整数 query：缺席取 `fallback`；不是整数或落在 `[min, max]` 之外按 400 拒绝。 */
export function boundedQueryInteger(
	query: URLSearchParams,
	name: string,
	options: { fallback: number; min: number; max: number; message: string },
): number {
	const raw = query.get(name);
	const value = raw === null ? options.fallback : Number(raw);
	if (!Number.isInteger(value) || value < options.min || value > options.max) {
		throw httpStatus.badRequest(options.message);
	}
	return value;
}
