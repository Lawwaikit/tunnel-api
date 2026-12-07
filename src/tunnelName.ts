/**
 * 隧道名规范化：Worker 与同步脚本必须使用同一套规则。
 * 去首尾空白、把中间的空白折叠为下划线，然后转全大写。
 * cpolar 名字本身通常是 example_tunnel 这种形式，规范化后即 EXAMPLE_TUNNEL。
 */
export function normalizeTunnelName(raw: string): string {
	return raw.trim().replace(/\s+/g, "_").toUpperCase();
}

const MAX_KEY_BYTES = 512;

/** KV key 约束：不能为空 / "." / ".."，且不超过 512 字节。 */
export function isValidTunnelName(name: string): boolean {
	if (!name || name === "." || name === "..") {
		return false;
	}
	return new TextEncoder().encode(name).length <= MAX_KEY_BYTES;
}
