import type { AppContext } from "./types";

/**
 * 更新类接口的统一鉴权：未配置 UPDATE_TUNNEL_TOKEN 时不鉴权；
 * 配置后要求 `Authorization: Bearer <token>`。
 */
export function isAuthorized(c: AppContext): boolean {
	const token = c.env.UPDATE_TUNNEL_TOKEN;
	return !token || c.req.header("Authorization") === `Bearer ${token}`;
}
