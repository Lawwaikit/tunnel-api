import { contentJson, OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { isAuthorized } from "../auth";
import { log, requestFields } from "../logger";
import { isValidTunnelName, normalizeTunnelName } from "../tunnelName";
import { type AppContext } from "../types";
import { ExpirationTtl, TunnelName, TunnelUrl } from "./updateTunnel";

const TunnelEntry = z.object({
	tunnel_name: TunnelName,
	tunnel_url: TunnelUrl.describe("要保存的隧道域名（http/https/tcp 等均可）"),
	/** 单条覆盖顶层 expiration_ttl */
	expiration_ttl: ExpirationTtl.optional(),
});

const UpdateTunnelsBody = z.object({
	tunnels: z
		.array(TunnelEntry)
		.min(1, "tunnels 不能为空")
		.max(1000, "单批最多 1000 条隧道"),
	/** 本批统一使用的 KV 过期时间（秒）；不传则永不过期 */
	expiration_ttl: ExpirationTtl.optional(),
});

export class UpdateTunnels extends OpenAPIRoute {
	schema = {
		tags: ["Tunnel"],
		summary: "批量更新隧道 URL（全部隧道一次写入 TUNNEL KV）",
		request: {
			body: contentJson(UpdateTunnelsBody),
		},
		responses: {
			"200": {
				description: "全部 URL 已写入 KV",
				content: {
					"application/json": {
						schema: z.object({
							success: z.boolean(),
							count: z.number(),
							tunnels: z.array(
								z.object({
									tunnel_name: z.string(),
									tunnel_url: z.string(),
									expiration_ttl: z.number().optional(),
								}),
							),
							updated_at: z.string(),
						}),
					},
				},
			},
			"400": {
				description: "存在规范化后不是合法 KV key 的 tunnel_name",
			},
			"401": {
				description: "Bearer Token 无效（仅在配置 UPDATE_TUNNEL_TOKEN 时生效）",
			},
		},
	};

	async handle(c: AppContext) {
		if (!isAuthorized(c)) {
			log.warn("update_tunnels.unauthorized", requestFields(c));
			return c.json({ success: false, error: "Unauthorized" }, 401);
		}

		const data = await this.getValidatedData<typeof this.schema>();
		const { tunnels, expiration_ttl } = data.body;
		log.info("update_tunnels.received", {
			...requestFields(c),
			received: tunnels.length,
			expiration_ttl: expiration_ttl ?? null,
		});

		/**
		 * KV 对同一个 key 每秒只能写一次，重复写会 429。
		 * 用 Map 按规范化后的 key 去重（后出现的覆盖前面的）。
		 */
		const entries = new Map<
			string,
			{ tunnel_name: string; tunnel_url: string; expiration_ttl?: number }
		>();
		for (const item of tunnels) {
			const key = normalizeTunnelName(item.tunnel_name);
			if (!isValidTunnelName(key)) {
				log.warn("update_tunnels.invalid_name", {
					...requestFields(c),
					tunnel_name: item.tunnel_name,
					normalized_key: key,
				});
				return c.json(
					{
						success: false,
						error: `tunnel_name ${JSON.stringify(item.tunnel_name)} 规范化后不是合法 KV key`,
					},
					400,
				);
			}
			const ttl = item.expiration_ttl ?? expiration_ttl;
			entries.set(key, {
				tunnel_name: key,
				tunnel_url: item.tunnel_url,
				...(ttl === undefined ? {} : { expiration_ttl: ttl }),
			});
		}

		const updatedAt = new Date().toISOString();
		const written: Array<{
			tunnel_name: string;
			tunnel_url: string;
			expiration_ttl?: number;
		}> = [];

		// 顺序写：即便将来同一 key 出现重复也能避免 429
		for (const [key, entry] of entries) {
			try {
				await c.env.TUNNEL.put(key, entry.tunnel_url, {
					metadata: { updated_at: updatedAt },
					...(entry.expiration_ttl === undefined
						? {}
						: { expirationTtl: entry.expiration_ttl }),
				});
			} catch (error) {
				log.error("update_tunnels.kv_put_failed", {
					...requestFields(c),
					tunnel_name: key,
					written_before_failure: written.length,
					detail: error instanceof Error ? error.message : String(error),
				});
				throw error;
			}
			written.push(entry);
		}

		log.info("update_tunnels.written", {
			...requestFields(c),
			received: tunnels.length,
			written: written.length,
			deduped: tunnels.length - written.length,
			keys: written.map((entry) => entry.tunnel_name),
		});

		return c.json({
			success: true,
			count: written.length,
			tunnels: written,
			updated_at: updatedAt,
		});
	}
}
