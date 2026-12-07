import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { isAuthorized } from "../auth";
import { log, requestFields } from "../logger";
import { isValidTunnelName, normalizeTunnelName } from "../tunnelName";
import { type AppContext } from "../types";

/**
 * 同步脚本会上报所有隧道，包含 tcp://1.tcp.cpolar.cn:1234 这类 TCP 地址。
 * 写入 KV 时只要求「有协议 + 有主机」；能否作为 webhook 目标由转发接口另行校验。
 */
export const TunnelUrl = z.string().refine(
	(value) => {
		try {
			return Boolean(new URL(value).hostname);
		} catch {
			return false;
		}
	},
	"tunnel_url 必须是带协议和主机的合法 URL（如 https://a.cpolar.top 或 tcp://a.cpolar.cn:1234）",
);

/** Cloudflare KV 的 expirationTtl 下限是 60 秒。 */
export const ExpirationTtl = z
	.number()
	.int()
	.min(60, "expiration_ttl 最小为 60 秒")
	.max(31_536_000, "expiration_ttl 最大为 31536000 秒（1 年）")
	.describe("KV 过期时间（秒），最小 60；不传则永不过期");

export const TunnelName = z
	.string()
	.trim()
	.min(1, "tunnel_name 不能为空")
	.max(255, "tunnel_name 最长 255 个字符")
	.describe("隧道名，写入 KV 前会转成全大写，例如 example_tunnel -> EXAMPLE_TUNNEL");

const UpdateTunnelBody = z.object({
	tunnel_name: TunnelName,
	tunnel_url: TunnelUrl.describe("要保存的隧道域名（http/https/tcp 等均可）"),
	expiration_ttl: ExpirationTtl.optional(),
});

export class UpdateTunnel extends OpenAPIRoute {
	schema = {
		tags: ["Tunnel"],
		summary: "更新单条隧道 URL（写入 TUNNEL KV）",
		request: {
			body: contentJson(UpdateTunnelBody),
		},
		responses: {
			"200": {
				description: "URL 已写入 KV",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							tunnel_name: z.string(),
							tunnel_url: z.string(),
							expiration_ttl: z.number().optional(),
							expires_at: z.string().optional(),
							updated_at: z.string(),
						}),
					},
				},
			},
			"400": {
				description: "tunnel_name 规范化后不是合法 KV key",
			},
			"401": {
				description: "Bearer Token 无效（仅在配置 UPDATE_TUNNEL_TOKEN 时生效）",
			},
		},
	};

	async handle(c: AppContext) {
		if (!isAuthorized(c)) {
			log.warn("update_tunnel.unauthorized", requestFields(c));
			return c.json({ success: false, error: "Unauthorized" }, 401);
		}

		const data = await this.getValidatedData<typeof this.schema>();
		const { tunnel_name, tunnel_url, expiration_ttl } = data.body;
		const key = normalizeTunnelName(tunnel_name);
		if (!isValidTunnelName(key)) {
			log.warn("update_tunnel.invalid_name", {
				...requestFields(c),
				tunnel_name,
				normalized_key: key,
			});
			return c.json(
				{ success: false, error: "tunnel_name 规范化后不是合法 KV key" },
				400,
			);
		}

		const updatedAt = new Date().toISOString();
		try {
			await c.env.TUNNEL.put(key, tunnel_url, {
				metadata: { updated_at: updatedAt, source_tunnel_name: tunnel_name },
				...(expiration_ttl === undefined ? {} : { expirationTtl: expiration_ttl }),
			});
		} catch (error) {
			log.error("update_tunnel.kv_put_failed", {
				...requestFields(c),
				tunnel_name: key,
				detail: error instanceof Error ? error.message : String(error),
			});
			throw error;
		}

		log.info("update_tunnel.written", {
			...requestFields(c),
			tunnel_name: key,
			tunnel_url,
			expiration_ttl: expiration_ttl ?? null,
		});

		return c.json({
			success: true,
			tunnel_name: key,
			tunnel_url,
			...(expiration_ttl === undefined
				? {}
				: {
						expiration_ttl,
						expires_at: new Date(Date.now() + expiration_ttl * 1000).toISOString(),
					}),
			updated_at: updatedAt,
		});
	}
}
