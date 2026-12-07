import type { AppContext } from "./types";

/**
 * 结构化日志：Cloudflare Workers Logs 会自动把 JSON 对象的字段索引，
 * 可在 dashboard -> Worker -> Observability 里按 event / level / 字段查询。
 * 约定：所有日志都带 level / event / request_id / ts。
 */

export type LogLevel = "INFO" | "WARN" | "ERROR";

export type LogFields = Record<string, unknown>;

/** 生成一次请求内的关联 ID，便于把同一请求的多条日志串起来 */
export function newRequestId(): string {
	return crypto.randomUUID().replaceAll("-", "").slice(0, 12);
}

function emit(level: LogLevel, event: string, fields: LogFields = {}): void {
	const record = {
		level,
		event,
		ts: new Date().toISOString(),
		...fields,
	};
	// console.* 在 Workers Logs 和 `wrangler tail` 里都能看到
	if (level === "ERROR") {
		console.error(record);
	} else if (level === "WARN") {
		console.warn(record);
	} else {
		console.log(record);
	}
}

export const log = {
	info: (event: string, fields?: LogFields) => emit("INFO", event, fields),
	warn: (event: string, fields?: LogFields) => emit("WARN", event, fields),
	error: (event: string, fields?: LogFields) => emit("ERROR", event, fields),
};

/** 从请求上下文里取日志公共字段 */
export function requestFields(c: AppContext): LogFields {
	return {
		request_id: c.get("requestId"),
		method: c.req.method,
		path: c.req.path,
	};
}
